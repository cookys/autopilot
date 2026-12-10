'use strict';

// Per-request token rows from a disposable Claude CLI transcript.
// Output objects have exactly six keys. Message text, prompts, and tool output are never copied.
// Node built-ins only.

const fs = require('fs');
const path = require('path');

const SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;
const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,80}$/;
const MAX_ROWS = 5000;
const KEYS = ['model', 'ts', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'stream'];

// claude -p talks to the Anthropic-compatible endpoint with a streaming request, so every
// row collected from this transcript source records stream: true (never inferred from body text).
const STREAM_FROM_CLAUDE_CLI = true;

const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function intOrNull(v) {
  return isNonNegInt(v) ? v : null;
}

function modelOrNull(v) {
  return typeof v === 'string' && MODEL_RE.test(v) ? v : null;
}

function epochOrNull(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const s = v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    return s >= 0 && Number.isInteger(s) ? s : null;
  }
  if (typeof v === 'string' && v.length > 0 && v.length <= 40) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) {
      const s = Math.floor(t / 1000);
      return s >= 0 ? s : null;
    }
  }
  return null;
}

function maxOrNull(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

// Re-apply the six-key whitelist. A non-array becomes null. Bad types become null. Never fills 0.
function normalizeList(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const raw of list) {
    const g = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const model = g.model === '<synthetic>' ? null : modelOrNull(g.model);
    const entry = {
      model,
      ts: intOrNull(g.ts),
      input_tokens: intOrNull(g.input_tokens),
      cached_input_tokens: intOrNull(g.cached_input_tokens),
      output_tokens: intOrNull(g.output_tokens),
      stream: g.stream === true ? true : null,
    };
    out.push(entry);
  }
  return out.length > MAX_ROWS ? out.slice(-MAX_ROWS) : out;
}

function entryFromAssistant(o) {
  const msg = o && o.message;
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.model === '<synthetic>') return null;
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (!id || id.length > 200) return undefined;
  const usage = msg.usage;
  const hasUsage = usage && typeof usage === 'object' && !Array.isArray(usage);
  return {
    id,
    row: {
      model: modelOrNull(msg.model),
      ts: epochOrNull(o.timestamp),
      input_tokens: hasUsage ? intOrNull(usage.input_tokens) : null,
      cached_input_tokens: hasUsage ? intOrNull(usage.cache_read_input_tokens) : null,
      output_tokens: hasUsage ? intOrNull(usage.output_tokens) : null,
      stream: STREAM_FROM_CLAUDE_CLI,
    },
  };
}

function mergeRow(prev, next) {
  return {
    model: maxOrNull(prev.model, next.model),
    ts: maxOrNull(prev.ts, next.ts),
    input_tokens: maxOrNull(prev.input_tokens, next.input_tokens),
    cached_input_tokens: maxOrNull(prev.cached_input_tokens, next.cached_input_tokens),
    output_tokens: maxOrNull(prev.output_tokens, next.output_tokens),
    stream: prev.stream === true || next.stream === true ? true : null,
  };
}

// Read <configDir>/projects/*/<sessionId>.jsonl. null when sessionId is illegal or no file exists.
function collect(configDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_RE.test(sessionId)) return null;
  if (typeof configDir !== 'string' || !configDir) return null;
  let projects;
  try {
    projects = fs.readdirSync(path.join(configDir, 'projects'));
  } catch {
    return null;
  }
  projects.sort();
  const byId = new Map();
  const order = [];
  let found = false;
  for (const proj of projects) {
    if (proj === '.' || proj === '..') continue;
    const file = path.join(configDir, 'projects', proj, `${sessionId}.jsonl`);
    let txt;
    try {
      txt = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    found = true;
    for (const line of txt.split('\n')) {
      if (!line) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!o || o.type !== 'assistant') continue;
      const parsed = entryFromAssistant(o);
      if (parsed === undefined || parsed === null) continue;
      const cur = byId.get(parsed.id);
      if (!cur) {
        order.push(parsed.id);
        byId.set(parsed.id, parsed.row);
      } else {
        byId.set(parsed.id, mergeRow(cur, parsed.row));
      }
    }
  }
  if (!found) return null;
  const rows = order.map((id) => byId.get(id));
  return rows.length > MAX_ROWS ? rows.slice(-MAX_ROWS) : rows;
}

function cli(argv) {
  let configDir = '';
  let session = '';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config-dir') configDir = argv[++i] || '';
    else if (argv[i] === '--session') session = argv[++i] || '';
  }
  const rows = collect(configDir, session);
  process.stdout.write(`${JSON.stringify(rows)}\n`);
}

if (require.main === module) {
  try {
    cli(process.argv.slice(2));
  } catch {
    process.stdout.write('null\n');
  }
  process.exit(0);
}

module.exports = {
  collect,
  normalizeList,
  KEYS,
  MAX_ROWS,
  MODEL_RE,
};
