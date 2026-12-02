#!/usr/bin/env node
'use strict';
/**
 * rule-landing-inventory.js — M7 rule-landing inventory (plan mechanize-backlog-gates, M7).
 *
 * Scans CLAUDE.md and AGENTS.md (under --root, default this repo) and, when --memory-dir is given, the *.md files
 * there (MEMORY.md, the index, is skipped). Extracts rule sentences, classifies each, groups by owner and prints a
 * report. Default is dry-run: report only, no ticket is opened.
 *
 * Rule-sentence detection (isRuleSentence, deliberately conservative: better to miss than to over-report):
 *   a line counts only when it is a markdown heading or list item (`#`, `-`, `*`, `1.`), is outside a code fence,
 *   is 8..400 chars, and contains an imperative marker: 必須 不得 禁止 一律 絕不 不可 / never must "must not" don't
 *   "do not" (English markers match on word boundaries, case-insensitive). Plain prose paragraphs and table rows are
 *   never rules.
 *
 * Classification (classify):
 *   landed          the sentence names a gate with `[enforced:<id>]`, the id is registered (a row in hooks/gates.tsv,
 *                   or a hooks/<id>.js or scripts/<id>[.js|.sh] file) AND its entry is called (the id or the file name
 *                   appears in hooks/hooks.json, a non-test hooks/*.js, or a .githooks file). Mechanisms the plan lists
 *                   as already done (ALREADY_LANDED) count as landed without a tag.
 *   script_unwired  tag present and the id is registered but nothing calls it (or the id is not registered at all).
 *   text_only       no tag.
 *
 * Owner (ownerFor): CODEOWNERS (root, .github/, docs/; last matching line wins), else OWNER_MAP path patterns,
 * else PM.
 *
 * Usage: rule-landing-inventory.js [--root DIR] [--memory-dir DIR] [--json] [--open-tickets]
 *   --open-tickets opens ONE summary ticket per owner (title `[kind=mechanism] M7:<owner> ...`, C2: mechanism tickets
 *   count in no threshold). Dedup (C3): key `M7:<owner>` without a date; an unclosed ticket with that key is never
 *   reopened; lookup is done first, and a failed lookup opens nothing. The flag is built but NOT to be used until
 *   one week of dry-run calibration is done.
 * C1: on its own error the script exits 0 and sends a patrol notice (notifyPatrol). Every run appends one audit row.
 * Fleet binary: FLEET_BIN or `fleet`. Node >= 20, built-ins only.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { notifyPatrol, appendRow, auditPath } = require('../hooks/stop-aggregator-lib.js');

const GATE = 'rule-landing-inventory';
const TAG_RE = /\[enforced:([A-Za-z0-9_.\/-]+)\]/;
const ZH_RE = /必須|不得|禁止|一律|絕不|不可/;
const EN_RE = /\b(never|must|must not|don't|do not)\b/i;

// Plan lines 43-48: mechanisms already done; a rule sentence naming one counts as landed.
const ALREADY_LANDED = [
  'operator-quote-source-guard',
  'not-answered-before',
  'admin-cancel',
  'lost_aged',
  'closeout --delivered',
  'retired courier',
];

const OWNER_MAP = [
  [/^(CLAUDE|AGENTS)\.md$/, 'autopilot--claude'],
  [/^(scripts|hooks|skills|references|platforms|mods|docs)\//, 'autopilot--claude'],
];

function isRuleSentence(line) {
  const t = String(line).trim();
  if (t.length < 8 || t.length > 400) return false;
  if (!/^(#{1,6}\s|[-*]\s|\d+\.\s)/.test(t)) return false;
  return ZH_RE.test(t) || EN_RE.test(t);
}

function extractRules(text, file) {
  const out = [];
  let fence = false;
  String(text).split('\n').forEach((raw, i) => {
    if (/^\s*```/.test(raw)) { fence = !fence; return; }
    if (fence || !isRuleSentence(raw)) return;
    const m = raw.match(TAG_RE);
    out.push({ file, line: i + 1, text: raw.trim(), tag: m ? m[1] : null });
  });
  return out;
}

function readSafe(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }

function listFiles(dir, filter) { try { return fs.readdirSync(dir).filter(filter).map((f) => path.join(dir, f)); } catch { return []; } }

// The registry: where an id exists, and the haystack that proves something calls it.
function loadRegistry(root) {
  const gateIds = new Set(readSafe(path.join(root, 'hooks/gates.tsv')).split('\n').slice(1).map((l) => l.split('\t')[0]).filter(Boolean));
  const hay = [readSafe(path.join(root, 'hooks/hooks.json'))];
  const hookFiles = listFiles(path.join(root, 'hooks'), (f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  for (const f of hookFiles) hay.push(`\u0000${path.basename(f)}\u0000${readSafe(f)}`);
  for (const f of listFiles(path.join(root, '.githooks'), () => true)) hay.push(readSafe(f));
  return { root, gateIds, hay };
}

function fileFor(reg, id) {
  for (const rel of [`hooks/${id}.js`, `scripts/${id}.js`, `scripts/${id}.sh`, `scripts/${id}`]) {
    try { if (fs.statSync(path.join(reg.root, rel)).isFile()) return rel; } catch { /* absent */ }
  }
  return null;
}

// -> { registered, wired }
function gateState(reg, id) {
  const file = fileFor(reg, id);
  const registered = reg.gateIds.has(id) || !!file;
  if (!registered) return { registered: false, wired: false };
  const needles = [id];
  if (file) needles.push(path.basename(file));
  const own = file && file.startsWith('hooks/') ? path.basename(file) : null;
  const wired = reg.hay.some((h) => {
    if (own && h.startsWith(`\u0000${own}\u0000`)) return false; // a hook does not wire itself
    return needles.some((n) => h.includes(n));
  });
  return { registered, wired };
}

function classify(rule, reg) {
  const lower = rule.text.toLowerCase();
  if (ALREADY_LANDED.some((k) => lower.includes(k.toLowerCase()))) return { status: 'landed', reason: 'already_landed_list' };
  if (!rule.tag) return { status: 'text_only', reason: 'no_enforced_tag' };
  const g = gateState(reg, rule.tag);
  if (!g.registered) return { status: 'script_unwired', reason: `gate_not_registered:${rule.tag}` };
  if (!g.wired) return { status: 'script_unwired', reason: `entry_not_called:${rule.tag}` };
  return { status: 'landed', reason: `enforced:${rule.tag}` };
}

function parseCodeowners(root) {
  const rows = [];
  for (const rel of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']) {
    for (const l of readSafe(path.join(root, rel)).split('\n')) {
      const t = l.trim();
      if (!t || t.startsWith('#')) continue;
      const [pat, ...owners] = t.split(/\s+/);
      if (owners.length) rows.push([pat, owners[0]]);
    }
  }
  return rows;
}

function codeownersMatch(pat, rel) {
  const p = pat.replace(/^\//, '');
  if (p.endsWith('/')) return rel.startsWith(p);
  if (p.includes('*')) return new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`).test(rel);
  return rel === p;
}

function ownerFor(rel, codeowners, map = OWNER_MAP) {
  let hit = null;
  for (const [pat, o] of codeowners) if (codeownersMatch(pat, rel)) hit = o;
  if (hit) return hit.replace(/^@/, '');
  for (const [re, o] of map) if (re.test(rel)) return o;
  return 'PM';
}

function buildReport(opts) {
  const root = path.resolve(opts.root);
  const reg = loadRegistry(root);
  const co = parseCodeowners(root);
  const sources = [path.join(root, 'CLAUDE.md'), path.join(root, 'AGENTS.md')].filter((p) => fs.existsSync(p)).map((p) => ({ abs: p, rel: path.relative(root, p) }));
  if (opts.memoryDir) {
    for (const p of listFiles(opts.memoryDir, (f) => f.endsWith('.md') && f !== 'MEMORY.md')) sources.push({ abs: p, rel: `memory/${path.basename(p)}`, memory: true });
  }
  const rules = [];
  for (const s of sources) {
    for (const r of extractRules(readSafe(s.abs), s.rel)) {
      const c = classify(r, reg);
      rules.push({ ...r, ...c, owner: s.memory ? 'PM' : ownerFor(s.rel, co) });
    }
  }
  const owners = {};
  for (const r of rules) {
    const o = (owners[r.owner] = owners[r.owner] || { landed: 0, text_only: 0, script_unwired: 0 });
    o[r.status] += 1;
  }
  const counts = { total: rules.length, landed: 0, text_only: 0, script_unwired: 0 };
  for (const r of rules) counts[r.status] += 1;
  return { schema: 'rule-landing-inventory/1', root, counts, owners, rules };
}

function fleetBin(env) { return env.FLEET_BIN || 'fleet'; }
function fleet(env, args) {
  const r = spawnSync(fleetBin(env), args, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'], env });
  return { ok: !r.error && r.status === 0, stdout: r.stdout || '', error: r.error ? r.error.message : (r.stderr || '').trim().split('\n')[0] };
}

const TERMINAL = new Set(['done', 'cancelled', 'failed']);

// Lookup first, then open. A failed lookup opens nothing (cannot prove no unclosed ticket exists).
function openTickets(report, env) {
  const results = [];
  const look = fleet(env, ['tasks', '--all', '--json']);
  let tasks = null;
  if (look.ok) { try { tasks = JSON.parse(look.stdout); } catch { tasks = null; } }
  for (const [owner, c] of Object.entries(report.owners)) {
    const open = c.text_only + c.script_unwired;
    if (!open) continue;
    const key = `M7:${owner}`;
    if (!Array.isArray(tasks)) { results.push({ owner, key, action: 'lookup_failed' }); continue; }
    const dup = tasks.find((t) => String(t.title || '').includes(key) && !TERMINAL.has(t.state));
    if (dup) { results.push({ owner, key, action: 'exists', task_id: dup.task_id }); continue; }
    const title = `[kind=mechanism] ${key} 規則落地彙總：${open} 條規則未落地（text_only ${c.text_only}、script_unwired ${c.script_unwired}）`;
    const r = fleet(env, ['task', 'open', title]);
    results.push({ owner, key, action: r.ok ? 'opened' : 'open_failed', detail: r.ok ? r.stdout.trim().split('\n')[0] : r.error });
  }
  return results;
}

function human(report) {
  const c = report.counts;
  const lines = [`rule-landing inventory: ${c.total} rules (landed ${c.landed}, text_only ${c.text_only}, script_unwired ${c.script_unwired})`];
  for (const [o, n] of Object.entries(report.owners)) lines.push(`  ${o}: landed ${n.landed}, text_only ${n.text_only}, script_unwired ${n.script_unwired}`);
  for (const r of report.rules.filter((x) => x.status !== 'landed').slice(0, 50)) lines.push(`  [${r.status}] ${r.file}:${r.line} (${r.owner}) ${r.text.slice(0, 90)}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const o = { root: path.resolve(__dirname, '..'), memoryDir: null, json: false, openTickets: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') o.root = argv[++i];
    else if (a === '--memory-dir') o.memoryDir = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--open-tickets') o.openTickets = true;
    else throw new Error(`unknown_arg: ${a}`);
  }
  return o;
}

function main(argv, env = process.env) {
  try {
    const opts = parseArgs(argv);
    const report = buildReport(opts);
    if (opts.openTickets) report.tickets = openTickets(report, env);
    const row = { at: new Date().toISOString(), gate: GATE, verdict: 'report', mode: opts.openTickets ? 'open-tickets' : 'dry-run', ...report.counts, reason: 'inventory' };
    try { appendRow(auditPath(env), row); } catch (e) { notifyPatrol(env, GATE, `audit_write_failed: ${e && e.message}`); }
    process.stdout.write(`${opts.json ? JSON.stringify(report, null, 2) : human(report)}\n`);
  } catch (e) {
    notifyPatrol(env, GATE, `inventory_failed: ${e && e.message ? e.message : String(e)}`);
  }
  return 0;
}

module.exports = { isRuleSentence, extractRules, classify, ownerFor, parseCodeowners, loadRegistry, gateState, buildReport, openTickets, main, ALREADY_LANDED };

if (require.main === module) process.exit(main(process.argv.slice(2)));
