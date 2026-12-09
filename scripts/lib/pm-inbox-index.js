'use strict';

// pm-inbox-index.js — render the PM inbox as a one-line-per-item index (context inflow reduction, slice 7).
//
// Default is FULL. An item is collapsed to an index line only when ALL hold:
//   1. a kind-like field exists and every kind-like value (kind, tag, meta.kind, meta.tag) is a routine kind;
//   2. no sender field (from, source, sender, meta.from) contains "operator" / 操作員;
//   3. no priority field (priority, meta.priority) is needs_human / needs-human / urgent (trim + lowercase);
//   4. no body line carries a decision marker: `[操作員`, `[決定`, `[副本`, 需決策, 操作員原話, 操作員決定,
//      or a decision card id d-<8 hex>.
// Routine items are spilled to a 0600 file (wx, never overwritten) and shown as
//   id | from | kind | age | path=<file> | summary    (summary last; ' -> ' inside it is escaped).
// If the spill fails or --no-spill is set the item stays FULL. Node built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');

const crypto = require('crypto');

const DEFAULT_MAX_SUMMARY = 80;
const ROUTINE_KINDS = new Set(['progress', 'chat', 'fyi', 'status', 'info', 'heartbeat', 'ack', 'batch', 'notice']);
const FULL_PRIORITIES = new Set(['needs_human', 'needs-human', 'urgent']);
const FULL_BODY_RE = /\[(?:操作員|決定|副本)|需決策|操作員原話|操作員決定|d-[0-9a-f]{8}/im;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function clean(value, max) {
  const t = String(value).replace(CTRL_RE, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function metaOf(item) {
  return item.meta && typeof item.meta === 'object' ? item.meta : {};
}

function bodyOf(item) {
  const raw = item.body || item.text || item.content || item.summary || item.subject || item.title || '';
  return typeof raw === 'string' ? raw : String(raw);
}

function rawIdOf(item) {
  return String(item.id || item.message_id || '(unknown)');
}

function idOf(item) {
  return clean(rawIdOf(item), 64) || '(unknown)';
}

function senders(item) {
  return [item.from, item.source, item.sender, metaOf(item).from].filter((v) => v !== undefined && v !== null && v !== '').map(String);
}

function fromOf(item) {
  return clean(senders(item)[0] || '(unknown)', 64);
}

// every kind-like value actually present (lowercased, trimmed)
function kinds(item) {
  const m = metaOf(item);
  return [item.kind, item.tag, m.kind, m.tag].filter((v) => v !== undefined && v !== null && v !== '')
    .map((v) => String(v).trim().toLowerCase());
}

function kindOf(item) {
  const k = kinds(item);
  return clean(k.length ? k[0] : 'msg', 32);
}

function tsMs(item) {
  const raw = item.created_at || item.at || item.timestamp || item.ts;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === 'string' && raw.trim()) {
    const p = Date.parse(raw);
    if (Number.isFinite(p)) return p;
  }
  return null;
}

function ageText(item, now) {
  const t = tsMs(item);
  if (t === null) return '?';
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

// true => keep the whole item in the context (default); false only for positively-routine items
function mustStayFull(item) {
  if (!item || typeof item !== 'object') return true;
  const k = kinds(item);
  if (k.length === 0 || !k.every((x) => ROUTINE_KINDS.has(x))) return true;
  if (senders(item).some((v) => /operator|操作員/i.test(v))) return true;
  const m = metaOf(item);
  for (const p of [item.priority, m.priority]) {
    if (p !== undefined && p !== null && FULL_PRIORITIES.has(String(p).trim().toLowerCase())) return true;
  }
  if (FULL_BODY_RE.test(bodyOf(item))) return true;
  return false;
}

function oneLine(text, max) {
  const line = clean(text, Math.max(1, max));
  return line ? line.replace(/ -> /g, ' -\\> ') : '(no summary)';
}

function spillDir(env) {
  const xdg = env.XDG_RUNTIME_DIR;
  if (typeof xdg === 'string' && path.isAbsolute(xdg)) return path.join(xdg, 'autopilot', 'pm-inbox');
  const base = env.AUTOPILOT_STATE_DIR && path.isAbsolute(env.AUTOPILOT_STATE_DIR)
    ? env.AUTOPILOT_STATE_DIR
    : path.join(env.HOME || os.homedir(), '.local', 'state', 'autopilot');
  return path.join(base, 'pm-inbox');
}

function spillBody(item, env) {
  const dir = spillDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const prefix = rawIdOf(item).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'item';
  const sha = crypto.createHash('sha256').update(rawIdOf(item)).digest('hex').slice(0, 12);
  for (let n = 1; n < 1000; n += 1) {
    const file = path.join(dir, `${prefix}-${sha}${n > 1 ? `-${n}` : ''}.txt`);
    try {
      fs.writeFileSync(file, bodyOf(item), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(file, 0o600);
      return file;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error('spill name space exhausted');
}

// -> { text, indexed, full, spilled }
function renderIndex(items, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  const max = Number.isInteger(opts.maxSummary) && opts.maxSummary > 10 ? opts.maxSummary : DEFAULT_MAX_SUMMARY;
  // a non-array payload is never read as "empty": keep it whole
  if (!Array.isArray(items)) {
    const text = items === undefined || items === null ? '' : `需決策／操作員原話（全文 1 則）\n${typeof items === 'string' ? items : JSON.stringify(items, null, 2)}`;
    return { text, indexed: 0, full: text ? 1 : 0, spilled: 0 };
  }
  const idxLines = [];
  const fullBlocks = [];
  let spilled = 0;
  const pushFull = (item) => {
    const head = item && typeof item === 'object'
      ? `## ${idOf(item)} [${fromOf(item)}] ${kindOf(item)} ${ageText(item, now)}`
      : '## (malformed item)';
    fullBlocks.push(`${head}\n${item && typeof item === 'object' ? bodyOf(item) : String(item)}`);
  };
  for (const item of items) {
    if (mustStayFull(item)) { pushFull(item); continue; }
    let file = '';
    if (opts.spill !== false) {
      try { file = spillBody(item, env); } catch { file = ''; }
    }
    if (!file) { pushFull(item); continue; }
    spilled += 1;
    idxLines.push(`${idOf(item)} | ${fromOf(item)} | ${kindOf(item)} | ${ageText(item, now)} | path=${file} | ${oneLine(bodyOf(item), max)}`);
  }
  const parts = [];
  if (fullBlocks.length) parts.push(`需決策／操作員原話（全文 ${fullBlocks.length} 則）\n${fullBlocks.join('\n\n')}`);
  if (idxLines.length) parts.push(`其餘 ${idxLines.length} 則（索引；全文在 path= 欄位）\n${idxLines.join('\n')}`);
  return { text: parts.join('\n\n'), indexed: idxLines.length, full: fullBlocks.length, spilled };
}

module.exports = { renderIndex, mustStayFull, DEFAULT_MAX_SUMMARY };
