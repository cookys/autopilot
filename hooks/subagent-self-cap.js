#!/usr/bin/env node
/**
 * subagent-self-cap — PostToolUse * (default-on). A per-subagent hard usage ceiling.
 *
 * WHY: subagent transcripts summed ~606M cache_read tokens in 6 hours across one seat with
 * no single-subagent limit (2026-12). hooks/subagent-budget.js caps LANE dispatches and
 * turns at dispatch time; hooks/context-budget.js deliberately exits 0 when
 * payload.agent_id is set (depth-0 only). Nothing watched what ONE subagent burns. This
 * hook is that per-subagent cap, measured from the subagent's own transcript.
 *
 * SCOPE: only fires when payload.agent_id is a non-empty string (a subagent's own tool
 * call). Depth-0 payloads exit 0 always, so the depth-0 context-budget behaviour is
 * unchanged.
 *
 * COUNTS come from the subagent's own transcript
 * (<dirname(payload.transcript_path)>/<payload.session_id>/subagents/agent-<agent_id>.jsonl,
 * the same layout subagent-budget.js collects; when transcript_path already IS an
 * agent-*.jsonl it is used directly). One streaming pass, line by line — never a
 * whole-file JSON.parse:
 *   - cacheReadSum: the sum of every assistant message.usage.cache_read_input_tokens;
 *   - ctx: the LAST usage's input_tokens + cache_read_input_tokens +
 *     cache_creation_input_tokens (the size of the context the next turn would enter).
 *
 * CEILING (defaults; env AUTOPILOT_SUBAGENT_CAP_CACHE_READ=8000000,
 * AUTOPILOT_SUBAGENT_CAP_CTX=250000): cacheReadSum >= 8000000 or ctx >= 250000. Over the
 * ceiling the hook exits 2 (PostToolUse stderr reaches the model) with one Traditional
 * Chinese directive: stop making new tool calls, report a handoff summary to the
 * dispatcher. Per agent at most 3 reminders; the 4th and later breaches exit 0 silently
 * (no nag loop — the agent has been told; it may need tool calls to actually hand off).
 * The counters live in the live-state dir (<liveBase>/subagent-self-cap/<sid>.json,
 * context-budget's state-file recipe: corrupt state resets, atomic tmp+rename, sandbox-HOME
 * safe). AUTOPILOT_SUBAGENT_SELF_CAP=0 turns the whole hook off.
 *
 * FAIL-OPEN: a missing/unreadable transcript, a line that does not parse, or any internal
 * error => exit 0 with one stderr line, never an exception. The cap never breaks a tool
 * call; it only ever adds a directive.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_CAP_CACHE_READ = 8_000_000;
const DEFAULT_CAP_CTX = 250_000; // PM 01M9F4Q9WY: 120k stopped foremen after 2 tool calls (base ~82k).
// Remind at most this many times per agent; after that exit 0 silently.
const MAX_REMINDERS = 3;

// Same transcript shape subagent-budget.js collects: the session's subagents dir, one
// agent-<id>.jsonl per subagent.
const OWN_TRANSCRIPT_RE = /(?:^|[\\/])subagents[\\/]agent-([^\\/]+)\.jsonl$/;

// Positive integer from env/config, else null (junk, 0, negatives, fractions ignored).
function posInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
  if (typeof v !== 'string' || !/^\d+$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function capsFromEnv(env = process.env) {
  return {
    cacheRead: posInt(env.AUTOPILOT_SUBAGENT_CAP_CACHE_READ) || DEFAULT_CAP_CACHE_READ,
    ctx: posInt(env.AUTOPILOT_SUBAGENT_CAP_CTX) || DEFAULT_CAP_CTX,
  };
}

// Pure accumulator: fold one parsed transcript record into { cacheReadSum, ctx }.
// Only assistant messages carry usage in a Claude Code transcript.
function accumulateRecord(rec, acc) {
  if (!rec || typeof rec !== 'object' || rec.type !== 'assistant') return acc;
  const u = rec.message && rec.message.usage;
  if (!u || typeof u !== 'object') return acc;
  const cr = Number(u.cache_read_input_tokens);
  if (Number.isFinite(cr) && cr > 0) acc.cacheReadSum += cr;
  const inp = Number(u.input_tokens);
  const ccr = Number(u.cache_creation_input_tokens);
  acc.ctx = (Number.isFinite(inp) ? inp : 0) + (Number.isFinite(cr) ? Math.max(cr, 0) : 0) + (Number.isFinite(ccr) ? ccr : 0);
  return acc;
}

// Pure: the cacheReadSum / ctx pair for an iterable of raw transcript lines, for sizing
// before/after changes without spawning the hook. null when a non-empty line does not parse.
function usageFromLines(lines) {
  const acc = { cacheReadSum: 0, ctx: 0 };
  for (const line of lines) {
    if (line === undefined || line === null || !String(line).trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { return null; }
    accumulateRecord(rec, acc);
  }
  return acc;
}

// Stream the file once, line by line (1 MiB chunks; only per-line JSON.parse, never the
// whole file). fn(line) runs for every line including the possible unterminated tail.
function forEachLine(file, fn) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let carry = '';
    for (;;) {
      let n;
      try {
        n = fs.readSync(fd, buf, 0, buf.length, null);
      } catch (e) {
        if (e && e.code === 'EAGAIN') continue; // transient on some pipes; retry the same read
        throw e;
      }
      if (n === 0) break;
      carry += buf.toString('utf8', 0, n);
      let idx;
      while ((idx = carry.indexOf('\n')) >= 0) {
        fn(carry.slice(0, idx));
        carry = carry.slice(idx + 1);
      }
    }
    if (carry) fn(carry);
  } finally {
    fs.closeSync(fd);
  }
}

// One streaming pass over the transcript. Returns the usage pair, or null when the file is
// unreadable or a line does not parse (both fail-open).
function readUsage(file) {
  const acc = { cacheReadSum: 0, ctx: 0 };
  let corrupt = false;
  try {
    forEachLine(file, (line) => {
      if (!line || !line.trim()) return;
      let rec;
      try { rec = JSON.parse(line); } catch { corrupt = true; return; }
      accumulateRecord(rec, acc);
    });
  } catch {
    return null;
  }
  return corrupt ? null : acc;
}

function ownTranscriptPath(payload) {
  const tp = payload.transcript_path;
  if (OWN_TRANSCRIPT_RE.test(tp)) return tp; // already the subagent's own transcript
  return path.join(path.dirname(tp), String(payload.session_id), 'subagents', `agent-${payload.agent_id}.jsonl`);
}

// Reminder counters, one file per session, under the live-state dir (context-budget's
// state-file recipe: corrupt state resets and continues, writes are atomic tmp+rename).
function stateFile(sessionId) {
  const L = require('./live-session-lib.js');
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  return path.join(L.liveBase(), 'subagent-self-cap', `${sanitizeSessionId(sessionId)}.json`);
}

function loadState(file) {
  try {
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (st && typeof st === 'object' && !Array.isArray(st)) return st;
  } catch { /* corrupt/absent ⇒ reset-and-continue */ }
  return {};
}

function saveState(file, st) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* a counter that cannot be written only costs a repeat reminder, never a tool call */ }
}

// 0 while the hook keeps reminding (exit 2), MAX_REMINDERS once it must stay silent.
function reminderCount(file, agentId) {
  const st = loadState(file);
  const n = st[agentId];
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0;
}

function recordReminder(file, agentId, count) {
  const st = loadState(file);
  st[agentId] = count;
  saveState(file, st);
}

// 0 = allow, 2 = block with the handoff directive. Never throws.
function run(payload) {
  if (!payload || typeof payload !== 'object') return 0;
  // Depth-0 (no non-empty agent_id) is context-budget's territory; this hook never acts there.
  if (typeof payload.agent_id !== 'string' || !payload.agent_id) return 0;
  if (typeof payload.session_id !== 'string' || !payload.session_id) return 0;
  if (typeof payload.transcript_path !== 'string' || !payload.transcript_path) return 0;
  if (String(process.env.AUTOPILOT_SUBAGENT_SELF_CAP ?? '').trim() === '0') return 0;

  const file = ownTranscriptPath(payload);
  const usage = readUsage(file);
  if (usage === null) {
    process.stderr.write('subagent-self-cap: transcript unreadable or unparsable, fail-open\n');
    return 0;
  }
  const caps = capsFromEnv();
  if (usage.cacheReadSum < caps.cacheRead && usage.ctx < caps.ctx) return 0;

  const sfile = stateFile(payload.session_id);
  const count = reminderCount(sfile, payload.agent_id);
  if (count >= MAX_REMINDERS) return 0; // told 3 times; stay quiet from the 4th on
  recordReminder(sfile, payload.agent_id, count + 1);
  process.stderr.write(
    `你已到子代理用量上限（cache_read ${usage.cacheReadSum}、ctx ${usage.ctx}）。`
    + `現在停止新工具呼叫，把已完成與未完成列成一段交接報告回給派你的人。\n`,
  );
  return 2;
}

module.exports = { run, usageFromLines, accumulateRecord, ownTranscriptPath, capsFromEnv, OWN_TRANSCRIPT_RE, DEFAULT_CAP_CACHE_READ, DEFAULT_CAP_CTX, MAX_REMINDERS };

if (require.main === module) {
  let code = 0;
  try {
    let payload = {};
    try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* fail-open: no/!JSON stdin */ }
    code = run(payload);
  } catch (e) {
    try { process.stderr.write(`subagent-self-cap: ${e && e.message ? e.message : e} (fail-open)\n`); } catch { /* ignore */ }
    code = 0;
  }
  process.exit(code);
}
