'use strict';
// knowledge-library.js — the fleet-library half of the shared knowledge lookup
// (Fleet-Task 01MB001WDZ2GFREYMG8AYNV0H9). lib/knowledge-attach.js calls it for both
// callers: the dispatch rails and the sub-agent delivery hook.
//
// The library matches a query only when EVERY term is a substring of an entry, so a whole
// task text never matches. Identifiers are pulled out of the task text and queried one by
// one; entries are ranked by how many terms hit them.
//
// Visibility is enforced HERE, not by `fleet library` (it returns every entry), and before
// the top entries are picked:
//   audience 'fleet' (Claude, codex, local engines): every entry.
//   audience 'cn' (China cloud, and any engine that cannot be classified): only entries
//   marked exactly 雲端中國模型. Missing, empty or unknown marks are fleet-only.
//
// Outbound: every term is scanned before it is sent, and every entry block is scanned
// before it attaches. Nothing here writes a file or prints task text.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { scanText } = require('./outbound-secret-scan');
const { familyOfEngine } = require('./stage-write');

const CN_VISIBLE = '雲端中國模型';
const SOURCE_LINE = '來源：fleet library';
const MAX_TERMS = 6;
const MAX_ENTRIES = 3;
const MAX_CHARS = 600;
const PER_TERM_LIMIT = 50; // the CLI's own maximum: filtering happens after the query
const DEFAULT_BUDGET_MS = 2000;
const STDOUT_CAP = 4 * 1024 * 1024;
const TEXT_CAP = 200 * 1024;
const USAGE_MARKS = ['fleet — courier CLI', 'unknown command'];

const STOP = new Set([
  'fleet-task', 'read-only', 'sub-agent', 'e.g', 'i.e', 'the', 'and', 'for', 'not',
  'true', 'false', 'null', 'none', 'todo', 'task', 'lane', 'size', 'item', 'role',
  'brief', 'output', 'inputs', 'limits', 'goal', 'develop', 'main', 'origin', 'git', 'node',
]);

// Ids, hashes and numbers name one ticket or commit, never a reusable pit.
function isNoise(term) {
  return /^[0-9a-f]{7,64}$/i.test(term) || /^[0-9A-HJKMNP-TV-Z]{26}$/.test(term) ||
    /^[\d.:,_-]+$/.test(term);
}

function cleanTerm(raw) {
  let t = String(raw || '').trim();
  // A path is reduced to its base name: directories name hosts and accounts.
  if (t.includes('/')) t = t.split('/').filter(Boolean).pop() || '';
  t = t.replace(/^[-.'"(\[{<]+|[.,;:!?'")\]}>]+$/g, '');
  const len = [...t].length;
  if (len < 2 || len > 60 || /\s/.test(t)) return '';
  if (/^[\x00-\x7f]+$/.test(t) && len < 3) return '';
  if (STOP.has(t.toLowerCase()) || isNoise(t) || t.includes('@')) return '';
  return t;
}

// Identifiers worth querying, most specific kind first, then by how often they appear.
function extractTerms(text, max = MAX_TERMS) {
  const body = String(text || '').slice(0, TEXT_CAP)
    .split('\n').filter((l) => !/^\s*(Fleet-Task|Lane|Size|Co-Authored-By)\s*:/i.test(l)).join('\n');
  const kinds = [
    /`([^`\n]{2,80})`/g,
    /「([^「」\n]{2,12})」/g,
    /(?<![\w.-])([\w.-]*\w\.(?:js|cjs|mjs|ts|sh|py|rs|go|json|jsonl|md|ya?ml|toml|service|timer|lock))(?![\w])/g,
    /(?<![\w])([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?![\w])/g,
    /(?<![\w-])((?:[a-z][a-z0-9]*)(?:[_-][a-z0-9]+)+)(?![\w-])/g,
    /(?<![\w])([a-z]+[A-Z][A-Za-z0-9]+)(?![\w])/g,
    /(?<![\w-])(--[a-z][a-z0-9-]+)(?![\w-])/g,
  ];
  const seen = new Map();
  kinds.forEach((re, kind) => {
    for (const m of body.matchAll(re)) {
      const term = cleanTerm(m[1]);
      if (!term) continue;
      const key = term.toLowerCase();
      const hit = seen.get(key);
      if (hit) hit.count += 1;
      else seen.set(key, { term, kind, count: 1, at: m.index });
    }
  });
  return [...seen.values()]
    .sort((a, b) => a.kind - b.kind || b.count - a.count || a.at - b.at)
    .map((x) => x.term)
    // A term that would not be allowed out is never sent.
    .filter((t) => scanText(t).length === 0)
    .slice(0, max);
}

// Which visibility class an engine belongs to. `model` is the resolved model id, `env` the
// environment of the process that talks to it. Anything that cannot be classified is 'cn'.
function engineAudience({ model, env = process.env } = {}) {
  try {
    const gate = require('./cn-model-dispatch-gate');
    const names = require('./local-model-names');
    const id = String(model || env.ANTHROPIC_MODEL || '').replace(/\[[^\]]*\]$/, '');
    const family = id ? familyOfEngine(id) : 'unknown';
    const base = String(env.ANTHROPIC_BASE_URL || '');
    const rerouted = ['ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL'].some((k) => env[k]);
    if (!base) {
      // The vendor's own endpoint (including its Bedrock / Vertex forms) serves Claude
      // only, so no model id is still Claude; any other name is not one we can place.
      if (family === 'anthropic') return 'fleet';
      return !id && !rerouted ? 'fleet' : 'cn';
    }
    const host = gate.hostOf(base);
    if (!host) return 'cn';
    if (gate.isLocalHost(host, env) || gate.isRosterLanHost(host)) {
      const roster = names.load();
      if (id && names.rosterEndpointNames(roster).some((e) => names.isAcceptedName(roster, e, id))) return 'fleet';
      return ['anthropic', 'openai', 'google', 'xai', 'meta'].includes(family) ? 'fleet' : 'cn';
    }
    const inventory = JSON.parse(fs.readFileSync(path.join(__dirname, 'cloud-operators.json'), 'utf8'));
    const row = (inventory.operators || []).find((r) => (r.host_suffixes || [])
      .some((s) => host === s || host.endsWith(`.${s}`)));
    if (!row || row.restricted) return 'cn';
    if (row.operator === 'anthropic') return gate.BARRED_FAMILIES.includes(family) ? 'cn' : 'fleet';
    // A reseller can serve any vendor: the model has to say who it is.
    return family !== 'unknown' && !gate.BARRED_FAMILIES.includes(family) ? 'fleet' : 'cn';
  } catch {
    return 'cn';
  }
}

function visibleTo(entry, audience) {
  return audience === 'fleet' || entry.visibility === CN_VISIBLE;
}

// Same id as `fleet library` (Entry::id): FNV-1a over `<byte length>:<bytes>` of each of
// question, source, way, author.
function entryId(e) {
  let hash = 0xcbf29ce484222325n;
  for (const field of [e.question, e.source, e.way, e.author || '']) {
    const bytes = Buffer.from(String(field), 'utf8');
    for (const b of Buffer.concat([Buffer.from(`${bytes.length}:`), bytes])) {
      hash = ((hash ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

function usable(e) {
  return e !== null && typeof e === 'object' &&
    ['question', 'way', 'source'].every((k) => typeof e[k] === 'string' && e[k].length > 0);
}

function entryBlock(e) {
  return `${e.status === '不通' ? '（不通）' : ''}${e.question}\n${e.way}\n出處：${e.source}\n`;
}

// One query. Never rejects; resolves at exit, or at the deadline (killed).
function queryTerm(term, { deadline, env }) {
  return new Promise((resolve) => {
    let child;
    let done = false;
    let timer = null;
    let size = 0;
    const out = [];
    let err = '';
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        // A grandchild may still hold the pipes: drop our ends so it cannot keep us alive.
        try { child.stdout.destroy(); child.stderr.destroy(); child.unref(); } catch {}
      }
      resolve(result);
    };
    try {
      child = spawn('fleet', ['library', term, '--limit', String(PER_TERM_LIMIT), '--chars', String(MAX_CHARS), '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch {
      return finish({ kind: 'error' });
    }
    timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(1, deadline - Date.now()));
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > STDOUT_CAP) finish({ kind: 'error' });
      else out.push(d);
    });
    child.stderr.on('data', (d) => { if (err.length < 4096) err += d; });
    child.on('error', (e) => finish({ kind: e.code === 'ENOENT' ? 'command_missing' : 'error' }));
    child.on('close', (code) => {
      const text = Buffer.concat(out).toString('utf8');
      if (code !== 0) {
        const missing = USAGE_MARKS.some((m) => text.includes(m) || err.includes(m));
        return finish({ kind: missing ? 'command_missing' : 'error' });
      }
      try {
        const data = JSON.parse(text);
        const list = Array.isArray(data) ? data : data.results;
        return finish(Array.isArray(list) ? { kind: 'ok', list } : { kind: 'error' });
      } catch {
        return finish({ kind: 'error' });
      }
    });
    return undefined;
  });
}

// -> { result: attached|no_match|filtered|no_terms|timeout|command_missing|error,
//      entries: [{ id, block }], rules?, pick? }
async function queryLibrary({ text, audience = 'cn', budgetMs = DEFAULT_BUDGET_MS, env = process.env } = {}) {
  const terms = extractTerms(text);
  if (!terms.length) return { result: 'no_terms', entries: [] };
  const deadline = Date.now() + budgetMs;
  const answers = await Promise.all(terms.map((t) => queryTerm(t, { deadline, env })));
  for (const kind of ['command_missing', 'timeout']) {
    if (answers.some((a) => a.kind === kind)) return { result: kind, entries: [] };
  }
  if (!answers.some((a) => a.kind === 'ok')) return { result: 'error', entries: [] };

  const byId = new Map();
  answers.forEach((a, i) => {
    if (a.kind !== 'ok') return;
    for (const e of a.list.filter(usable)) {
      const id = entryId(e);
      if (!byId.has(id)) byId.set(id, { id, entry: e, hits: new Set(), first: byId.size });
      byId.get(id).hits.add(i);
    }
  });
  if (!byId.size) return { result: 'no_match', entries: [] };

  // Visibility first, ranking and the entry cap after.
  const ranked = [...byId.values()]
    .filter((x) => visibleTo(x.entry, audience))
    .sort((a, b) => b.hits.size - a.hits.size || a.first - b.first);
  if (!ranked.length) return { result: 'filtered', entries: [] };
  return { ...pick(ranked), pick: (limits) => pick(ranked, limits) };
}

// The top entries of an already filtered and ranked list, under the caps.
// `taken` is text already being attached (the repo's own lookup): an entry whose question
// or way is already in it is not repeated. `slots` / `room` are what is left of the caps.
function pick(ranked, { taken = '', slots = MAX_ENTRIES, room = MAX_CHARS } = {}) {
  const squash = (s) => String(s).replace(/\s+/g, '').toLowerCase();
  const already = squash(taken);
  const entries = [];
  const rules = new Set();
  let left = room - [...SOURCE_LINE].length - 1;
  for (const x of ranked) {
    if (entries.length >= slots) break;
    if (already && (already.includes(squash(x.entry.question)) || already.includes(squash(x.entry.way)))) continue;
    const block = entryBlock(x.entry);
    const len = [...block].length;
    if (len > left) continue; // an oversize entry is skipped; the ones after it still count
    const hit = scanText(block);
    if (hit.length) { hit.forEach((h) => rules.add(h.category)); continue; }
    entries.push({ id: x.id, block });
    left -= len;
  }
  if (entries.length) return { result: 'attached', entries };
  if (rules.size) return { result: 'filtered', entries, rules: [...rules].sort() };
  return { result: 'no_match', entries };
}

// The text of a library section: the entry blocks and the source line.
function sectionOf(entries) {
  return `${entries.map((e) => e.block).join('')}${SOURCE_LINE}\n`;
}

module.exports = {
  extractTerms, engineAudience, queryLibrary, sectionOf, entryId,
  SOURCE_LINE, MAX_ENTRIES, MAX_CHARS, CN_VISIBLE,
};
