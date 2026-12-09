'use strict';

// pm-inbox-index.js — render the PM inbox as a one-line-per-item index (context inflow reduction, slice 7).
//
// Routine progress and batch items become `id | from | kind | age | <=N-char summary`; the full body is spilled to
// a 0600 file and only its path is shown. Items that carry the operator's own words or need a decision are kept
// whole: priority needs_human/urgent, kind/tag question|decision|ruling|operator, `from` containing "operator",
// or a body whose first line starts with `[操作員` / `[決定` / `[操作員決定]`. Fail-safe direction: an item that
// cannot be classified stays FULL (never hide a decision behind an index line).
// Node built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_MAX_SUMMARY = 80;
const FULL_KINDS = new Set(['question', 'decision', 'ruling', 'operator', 'card', 'needs_human']);
const FULL_PRIORITIES = new Set(['needs_human', 'urgent']);
const FULL_HEAD_RE = /^\s*\[(?:操作員|決定|操作員決定|副本)/;

function bodyOf(item) {
  const raw = item.body || item.text || item.content || item.summary || item.subject || item.title || '';
  return typeof raw === 'string' ? raw : String(raw);
}

function idOf(item) {
  return item.id || item.message_id || '(unknown)';
}

function fromOf(item) {
  return String(item.from || item.source || item.sender || '(unknown)');
}

function kindOf(item) {
  const meta = item.meta && typeof item.meta === 'object' ? item.meta : {};
  return String(item.kind || item.tag || meta.kind || meta.tag || 'msg').toLowerCase();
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

// true => keep the whole item in the context
function mustStayFull(item) {
  if (!item || typeof item !== 'object') return true;
  if (FULL_PRIORITIES.has(String(item.priority || '').toLowerCase())) return true;
  if (FULL_KINDS.has(kindOf(item))) return true;
  if (/operator|操作員/i.test(fromOf(item))) return true;
  if (FULL_HEAD_RE.test(bodyOf(item))) return true;
  return false;
}

function oneLine(text, max) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  if (!line) return '(no summary)';
  return line.length > max ? `${line.slice(0, Math.max(1, max - 1))}…` : line;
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
  const safe = String(idOf(item)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'item';
  const file = path.join(dir, `${safe}.txt`);
  fs.writeFileSync(file, bodyOf(item), { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

// -> { text, indexed, full, spilled }
function renderIndex(items, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now();
  const max = Number.isInteger(opts.maxSummary) && opts.maxSummary > 10 ? opts.maxSummary : DEFAULT_MAX_SUMMARY;
  const list = Array.isArray(items) ? items : [];
  const idxLines = [];
  const fullBlocks = [];
  let spilled = 0;
  for (const item of list) {
    if (mustStayFull(item)) {
      const head = item && typeof item === 'object'
        ? `## ${idOf(item)} [${fromOf(item)}] ${kindOf(item)} ${ageText(item, now)}`
        : '## (malformed item)';
      fullBlocks.push(`${head}\n${item && typeof item === 'object' ? bodyOf(item) : String(item)}`);
      continue;
    }
    let ref = '';
    if (opts.spill !== false) {
      try { ref = ` -> ${spillBody(item, env)}`; spilled += 1; } catch { ref = ''; }
    }
    idxLines.push(`${idOf(item)} | ${fromOf(item)} | ${kindOf(item)} | ${ageText(item, now)} | ${oneLine(bodyOf(item), max)}${ref}`);
  }
  const parts = [];
  if (fullBlocks.length) parts.push(`需決策／操作員原話（全文 ${fullBlocks.length} 則）\n${fullBlocks.join('\n\n')}`);
  if (idxLines.length) parts.push(`其餘 ${idxLines.length} 則（索引；全文在行尾路徑）\n${idxLines.join('\n')}`);
  return { text: parts.join('\n\n'), indexed: idxLines.length, full: fullBlocks.length, spilled };
}

module.exports = { renderIndex, mustStayFull, DEFAULT_MAX_SUMMARY };
