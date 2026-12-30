#!/usr/bin/env node
'use strict';
/**
 * decision-card-echo-warn — Stop (Claude Code). Default-on. BL-0436.
 *
 * Failure it prevents: the PM seat ends every reply by re-listing the whole row of open decision
 * cards. The instant window already shows the pending cards, so the list is a duplicate and buries
 * the cards actually opened or closed this turn.
 *
 * Rule: WARN (never block) when the final assistant reply of the turn lists more than
 * MAX_UNTOUCHED (2) decision-card ids (`d-` + 8 hex) that were neither opened nor closed this turn.
 * The check is transcript-only (no card store, no fleet):
 *   - the turn starts at the last user entry that is not a tool_result-only row; the final reply is
 *     the last assistant entry with text (the same walk as askpm-log.js lastAssistantText).
 *   - closed this turn: a tool_use input of the turn contains the id AND a close/answer verb
 *     (close|closed|done|answer|answered|claim|withdraw|dismiss) — `close --id <id>`,
 *     `fleet decision answer <id>`, `done --id <id>`, a panel dismiss, a withdraw, a claim.
 *   - opened this turn: the id never appears anywhere before the turn (so a card from an earlier
 *     turn, or one merely `show`/`list`ed this turn, is NOT "opened") and it appears in the turn in
 *     a tool_result or in injected non-assistant text (the open command prints the new id).
 *   - a card that predates the turn and is only re-listed is neither: it counts toward the warn.
 *   - the operator's own prompt is part of the turn, so a card the operator named is not a re-echo.
 * Fail-open on a windowed transcript read: if the pre-turn history fell out of the read window
 * (default 2 MiB, seam AUTOPILOT_CARD_ECHO_WINDOW_BYTES), a card opened long ago can look new and
 * drop out of the count — a missed warning, never a false block (this hook cannot block anyway).
 *
 * Delivery (the pm-backlog-stop-gate reminder split, docs/dev/hook-gate-classes.md):
 *   - operator turn: stdout {"systemMessage": ...} — the user sees it, the reply is not re-run.
 *   - fleet wake-up turn (last real user entry is a <channel source="fleet"> message): one row in
 *     the session's advisory queue (hooks/lib/tri-state.js hint; advisory-relay hands it to the
 *     model on the next prompt) plus one stderr line.
 * Never a Stop `decision`, never exit 2. Opt-out: AUTOPILOT_CARD_ECHO=off|0|false|no.
 * Fail-open: any error -> exit 0, no output. Node >= 20.10, built-ins only.
 */

const fs = require('fs');

const GATE = 'decision-card-echo-warn';
const MAX_UNTOUCHED = 2; // warn strictly above this many untouched cards
const DEFAULT_WINDOW_BYTES = 2 * 1024 * 1024;
const CARD_ID_RE = /\b[dD]-[0-9a-fA-F]{8}(?![0-9a-fA-F])/g;
const CLOSE_VERB_RE = /\b(close|closed|done|answer|answered|claim|withdraw|dismiss)\b/i;
const FLEET_WAKE_RE = /<channel\b[^>]*\bsource="fleet"/;

/** Lower-cased unique card ids found in a string. */
function idsOf(s) {
  const out = new Set();
  for (const m of String(s || '').matchAll(CARD_ID_RE)) out.add(m[0].toLowerCase());
  return out;
}

function roleOf(e) {
  if (typeof e.type === 'string' && e.type) return e.type;
  return e.message && typeof e.message.role === 'string' ? e.message.role : '';
}
const contentOf = (e) => (e && e.message ? e.message.content : undefined);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function isToolResultOnly(content) {
  return Array.isArray(content) && content.length > 0 && content.every((b) => b && b.type === 'tool_result');
}

/** The text carried by one tool_result block (string content or its text parts). */
function resultTextOf(block) {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return block.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  return '';
}

/** Card ids in the semantic content of one entry (text, tool_use inputs, tool_result payloads). */
function entryIds(e) {
  const content = contentOf(e);
  const parts = [];
  if (typeof content === 'string') parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'tool_use' && b.input !== undefined) parts.push(JSON.stringify(b.input));
      else if (b.type === 'tool_result') parts.push(resultTextOf(b));
    }
  }
  // system/summary/progress rows carry their payload outside message.content.
  if (!parts.length) parts.push(JSON.stringify(e));
  const out = new Set();
  for (const p of parts) for (const id of idsOf(p)) out.add(id);
  return out;
}

function parseEntries(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && typeof e === 'object' && !Array.isArray(e)) out.push(e);
  }
  return out;
}

/**
 * Pure. text: transcript tail (jsonl). Returns null when there is nothing to judge (no turn
 * boundary, no final reply, or no card id in it); else {
 *   replyIds, untouched, closed, opened, wake }.
 * untouched = the reply's ids that were neither opened nor closed this turn (the warn set).
 */
function evaluate(text) {
  const entries = parseEntries(text);
  if (!entries.length) return null;
  let turnStart = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (roleOf(entries[i]) === 'user' && !isToolResultOnly(contentOf(entries[i]))) { turnStart = i; break; }
  }
  if (turnStart < 0) return null;
  let replyText = '';
  for (let i = entries.length - 1; i >= turnStart; i -= 1) {
    if (roleOf(entries[i]) !== 'assistant') continue;
    const t = textOf(contentOf(entries[i]));
    if (t.trim()) { replyText = t; break; }
  }
  const replyIds = idsOf(replyText);
  if (!replyIds.length) return null;

  const before = new Set();
  for (let i = 0; i < turnStart; i += 1) for (const id of entryIds(entries[i])) before.add(id);

  const inTurn = new Set();
  const closed = new Set();
  for (let i = turnStart; i < entries.length; i += 1) {
    const e = entries[i];
    const role = roleOf(e);
    const content = contentOf(e);
    if (role === 'assistant') {
      // The model's own words are not evidence of an open/close; only its tool calls are.
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || b.type !== 'tool_use' || b.input === undefined) continue;
        const s = JSON.stringify(b.input);
        for (const id of idsOf(s)) inTurn.add(id);
        if (CLOSE_VERB_RE.test(s)) for (const id of idsOf(s)) closed.add(id);
      }
    } else if (role === 'user') {
      if (isToolResultOnly(content)) for (const b of content) for (const id of idsOf(resultTextOf(b))) inTurn.add(id);
      else for (const id of idsOf(textOf(content))) inTurn.add(id);
    } else {
      for (const id of idsOf(JSON.stringify(e))) inTurn.add(id);
    }
  }

  const opened = new Set();
  for (const id of inTurn) if (!before.has(id)) opened.add(id);
  const untouched = [...replyIds].filter((id) => !opened.has(id) && !closed.has(id)).sort();
  return {
    replyIds: [...replyIds].sort(),
    untouched,
    closed: [...closed].sort(),
    opened: [...opened].filter((id) => replyIds.has(id)).sort(),
    wake: FLEET_WAKE_RE.test(textOf(contentOf(entries[turnStart]))),
  };
}

/** Last windowBytes of a file; a truncated window drops its first partial line. */
function readTail(file, windowBytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, windowBytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    let raw = buf.toString('utf8');
    if (size > len) {
      const nl = raw.indexOf('\n');
      if (nl !== -1) raw = raw.slice(nl + 1);
    }
    return raw;
  } finally {
    fs.closeSync(fd);
  }
}

function warnText(ids) {
  const shown = ids.slice(0, 8).join('、');
  const more = ids.length > 8 ? ` 等 ${ids.length} 張` : '';
  return `[決策卡重列] 最終回覆重列了 ${ids.length} 張本輪未開未關的決策卡：${shown}${more}。即時窗已顯示待決卡；回覆只提本輪新開或結掉的卡即可。`;
}

/**
 * Entry. stdinText: the Stop payload. Returns { systemMessage } for an operator-turn warn,
 * null otherwise (a wake-turn warn goes to the advisory queue + stderr, not stdout). Never throws.
 */
function main(stdinText, env) {
  try {
    if (/^(off|0|false|no)$/i.test(String(env.AUTOPILOT_CARD_ECHO || '').trim())) return null;
    let payload = {};
    try {
      const p = JSON.parse(stdinText || '{}');
      if (p && typeof p === 'object' && !Array.isArray(p)) payload = p;
    } catch { /* non-JSON stdin: nothing to judge */ }
    const tp = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
    if (!tp) return null;
    let raw = String(env.AUTOPILOT_CARD_ECHO_WINDOW_BYTES || '').trim();
    const windowBytes = Number.isInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : DEFAULT_WINDOW_BYTES;
    let text;
    try { text = readTail(tp, windowBytes); } catch { return null; }
    const ev = evaluate(text);
    if (!ev || ev.untouched.length <= MAX_UNTOUCHED) return null;
    const warn = warnText(ev.untouched);
    if (ev.wake) {
      try { require('./lib/tri-state.js').hint(env, { session: payload.session_id, gate: GATE, text: warn, key: ev.untouched.join(',') }); } catch { /* queue unavailable: the stderr line below still warns */ }
      try { process.stderr.write(`decision-card-echo-warn: ${warn}\n`); } catch { /* ignore */ }
      return null;
    }
    return { systemMessage: warn };
  } catch {
    return null; // fail-open: a Stop is never held by this hook
  }
}

if (require.main === module) {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { /* empty */ }
  const out = main(input, process.env);
  if (out && out.systemMessage) {
    try { fs.writeSync(1, `${JSON.stringify({ systemMessage: out.systemMessage })}\n`); } catch { /* ignore */ }
  }
  process.exitCode = 0;
}

module.exports = { GATE, MAX_UNTOUCHED, DEFAULT_WINDOW_BYTES, CARD_ID_RE, CLOSE_VERB_RE, idsOf, evaluate, warnText, readTail, main };
