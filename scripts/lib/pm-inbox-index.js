'use strict';

// pm-inbox-index.js — render the PM inbox as a one-line-per-item index (context inflow reduction, slice 7).
//
// Default is FULL. An item is collapsed to an index line only when ALL hold:
//   1. a kind-like field exists and every kind-like value (kind, tag, meta.kind, meta.tag) is a routine kind;
//   2. no sender field (from, source, sender, meta.from) contains "operator" / 操作員;
//   3. no priority field (priority, meta.priority) is needs_human / needs-human / urgent (trim + lowercase);
//   4. no body line carries a decision marker: `[操作員`, `[決定`, `[副本`, 需決策, 操作員原話, 操作員決定,
//      or a decision card id d-<8 hex>. Text is NFKC-normalised and zero-width characters are stripped first, so
//      full-width / corner brackets (［【〔〈《) count as `[`. Every body field (body, text, content, message,
//      summary, subject, title) is scanned; object/array bodies are flattened (depth/length capped; over the cap => FULL);
//      object-valued sender fields are flattened too.
// KNOWN LIMIT (heuristic classifier): a decision sentence with no bracket marker and no keyword
//   (e.g. "我決定了，走 B") is still indexed. The default-FULL whitelist only narrows this, it cannot close it.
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
const FULL_BODY_RE = /[\[［【〔〈《「『〖〘〚](?:操作員|決定|副本)|需決策|操作員原話|操作員決定|d-[0-9a-f]{8}/im;
const BODY_FIELDS = ['body', 'text', 'content', 'message', 'summary', 'subject', 'title'];
const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\u00ad\ufeff]/g;
const FLAT_MAX_DEPTH = 6;
const FLAT_MAX_CHARS = 200000;
const OVER_CAP = Symbol('over-cap');

function norm(t) {
  return String(t).replace(ZERO_WIDTH_RE, '').normalize('NFKC').replace(ZERO_WIDTH_RE, '');
}

// flatten strings out of any value; returns OVER_CAP when depth/length limits are hit
function flatten(value) {
  const out = [];
  let chars = 0;
  let over = false;
  const walk = (v, depth) => {
    if (over || v === undefined || v === null) return;
    if (depth > FLAT_MAX_DEPTH) { over = true; return; }
    if (typeof v === 'object') {
      const vals = Array.isArray(v) ? v : Object.entries(v).flat();
      for (const x of vals) walk(x, depth + 1);
      return;
    }
    const t = String(v);
    chars += t.length;
    if (chars > FLAT_MAX_CHARS) { over = true; return; }
    out.push(t);
  };
  walk(value, 0);
  return over ? OVER_CAP : out.join('\n');
}
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function clean(value, max) {
  const t = String(value).replace(CTRL_RE, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function metaOf(item) {
  return item.meta && typeof item.meta === 'object' ? item.meta : {};
}

function fieldText(raw) {
  if (typeof raw === 'string') return raw;
  const flat = flatten(raw);
  return flat === OVER_CAP ? JSON.stringify(raw) : flat;
}

function presentFields(item) {
  return BODY_FIELDS.map((f) => item[f]).filter((v) => v !== undefined && v !== null && v !== '');
}

// the first non-empty body field only (used for the one-line index summary)
function firstBody(item) {
  const all = presentFields(item);
  return all.length ? fieldText(all[0]) : '';
}

// every non-empty body field, so a marker in a secondary field is never dropped from the full block or the spill file;
// one field => exactly that field (unchanged)
function bodyOf(item) {
  return presentFields(item).map(fieldText).join('\n');
}

// already-indexed input (this module's own line format, or a header of it) passes through byte-for-byte
const INDEXED_LINE_RE = /^[^\n|]+ \| [^\n|]* \| [^\n|]* \| [^\n|]* \| path=\S+ \| [^\n]*$/;
const INDEXED_HEAD_RE = /^其餘 \d+ 則（索引；全文在 path= 欄位）$/;

function indexedLines(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (!lines.length) return null;
  const body = lines.filter((l) => !INDEXED_HEAD_RE.test(l));
  if (!body.length || !body.every((l) => INDEXED_LINE_RE.test(l))) return null;
  return body;
}

// lines to pass through, or null when the item is not already-indexed (an operator/needs_human/marker item never is)
function indexedPassthrough(item) {
  if (typeof item === 'string') return indexedLines(item);
  if (!item || typeof item !== 'object') return null;
  const fields = presentFields(item);
  if (fields.length !== 1 || typeof fields[0] !== 'string') return null;
  const lines = indexedLines(fields[0]);
  if (!lines) return null;
  if (senders(item).some((v) => /operator|操作員/i.test(norm(v)))) return null;
  const m = metaOf(item);
  for (const pr of [item.priority, m.priority]) {
    if (pr !== undefined && pr !== null && FULL_PRIORITIES.has(String(pr).trim().toLowerCase())) return null;
  }
  return lines;
}

// true when any body field (flattened, normalised) carries a decision marker, or cannot be scanned
function bodyHasMarker(item) {
  for (const f of BODY_FIELDS) {
    if (item[f] === undefined || item[f] === null) continue;
    const flat = flatten(item[f]);
    if (flat === OVER_CAP) return true;
    if (FULL_BODY_RE.test(norm(flat))) return true;
  }
  return false;
}

function rawIdOf(item) {
  return String(item.id || item.message_id || '(unknown)');
}

function idOf(item) {
  return clean(rawIdOf(item), 64) || '(unknown)';
}

function senders(item) {
  return [item.from, item.source, item.sender, metaOf(item).from].filter((v) => v !== undefined && v !== null && v !== '')
    .map((v) => { const f = flatten(v); return f === OVER_CAP ? 'operator(unscannable)' : f; });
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
  if (senders(item).some((v) => /operator|操作員/i.test(norm(v)))) return true;
  const m = metaOf(item);
  for (const p of [item.priority, m.priority]) {
    if (p !== undefined && p !== null && FULL_PRIORITIES.has(String(p).trim().toLowerCase())) return true;
  }
  if (bodyHasMarker(item)) return true;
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
    const pass = indexedPassthrough(items);
    if (pass) return { text: typeof items === 'string' ? items : pass.join('\n'), indexed: pass.length, full: 0, spilled: 0 };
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
    const pass = indexedPassthrough(item);
    if (pass) { idxLines.push(...pass); continue; }
    if (mustStayFull(item)) { pushFull(item); continue; }
    let file = '';
    if (opts.spill !== false) {
      try { file = spillBody(item, env); } catch { file = ''; }
    }
    if (!file) { pushFull(item); continue; }
    spilled += 1;
    idxLines.push(`${idOf(item)} | ${fromOf(item)} | ${kindOf(item)} | ${ageText(item, now)} | path=${file} | ${oneLine(firstBody(item), max)}`);
  }
  const parts = [];
  if (fullBlocks.length) parts.push(`需決策／操作員原話（全文 ${fullBlocks.length} 則）\n${fullBlocks.join('\n\n')}`);
  if (idxLines.length) parts.push(`其餘 ${idxLines.length} 則（索引；全文在 path= 欄位）\n${idxLines.join('\n')}`);
  return { text: parts.join('\n\n'), indexed: idxLines.length, full: fullBlocks.length, spilled };
}

module.exports = { renderIndex, mustStayFull, DEFAULT_MAX_SUMMARY };
