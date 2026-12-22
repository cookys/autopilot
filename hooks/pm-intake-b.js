#!/usr/bin/env node
/**
 * pm-intake-b — Stop, PM seat only (default-on).
 *
 * A reply needs an intake verdict when this turn (after the last real user entry)
 * either dispatched (a `mcp__fleet__dispatch` tool_use, or a Bash command containing
 * `fleet dispatch`), or the reply has an advice word (建議 / 推薦 / 我會派 / 派給) together
 * with an option marker (選項 / 方案 / `A)` / `(A)` / `推薦 X`). A status report with
 * advice words but no option marker and no dispatch is not asked.
 *
 * The verdict is recorded by `scripts/pm-intake-verdict.sh <verdict> <ref> [<3rd>]`,
 * which appends a `source:"script"` JSON line to `$PM_INTAKE_LOG` (default
 * `${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/pm-intake.jsonl`). A script record newer than
 * the last user entry passes. If transcript entries carry no timestamp, the last script
 * record within 10 minutes whose session_id matches (or is empty) passes.
 *
 * Legacy: a reply that carries its own `判定：已經有|部分有|沒有|衝突` line is checked as
 * before: evidence is on that line or the next (path@sha `[\w./-]+@[0-9a-f]{7,40}` or a
 * 26-char Crockford task id). `已經有` / `部分有` also need `待確認 <26-char id>` (or another
 * task id); `沒有` must name the lane (`擁有 lane：<name>`) or `requested.md`. Such a line is
 * logged after a host-name scan against `$PM_HOST_DENY_FILE` (default /etc/lab/deny.txt;
 * missing file = no scan; a hit refuses the write and blocks).
 *
 * Dispatch-body verdict (chores plan §3.7 item 2): a successful `mcp__fleet__dispatch` (no is_error,
 * message_id in the result) whose `task` own first 5 lines (any line break) carry a qualified `判定：` line
 * (same evidence / 待確認 / 擁有 lane rules, checked on those 5 lines only) is bound to that
 * dispatch. When EVERY dispatch of the turn has one, the turn passes without the script call.
 * If any dispatch lacks a qualified line, or the line is past line 5, the old rules apply
 * unchanged (script record, reply verdict, else block). Only structured dispatches are relaxed: any
 * Bash command mentioning both `fleet` and `dispatch` disables it for the turn. Even when relaxed, the
 * advice-with-options check still runs. Machine-written ledgers such as
 * `pm-intake-chore.jsonl` are never read here.
 *
 * Missing pieces block once: `{"decision":"block","reason":...}`. `stop_hook_active: true`
 * does not block again. A missing transcript (ENOENT) and other internal errors fail open
 * (one stderr line, exit 0). A transcript that exists but cannot be read (anything except
 * ENOENT, including a string past the V8 limit) writes `{"decision":"block","stop_unknown":true,...}`
 * so the Stop aggregator counts it as state-unknown; it is not a silent pass.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { readTranscriptTail } = require('./lib/read-transcript-tail.js');
const pmForce = require('./lib/pm-force.js');
const pmSeat = require('./lib/pm-seat.js');

const VERDICT_RE = /判定：(已經有|部分有|沒有|衝突)/;
const REF_RE = /[\w./-]+@[0-9a-f]{7,40}/gi;
const TASK_RE = /[0-9A-HJKMNP-TV-Z]{26}/g;
const ADVICE_WORD_RE = /建議|推薦|我會派|派給/;
const OPTION_RE = /選項|方案|\(A\)|\bA\)|推薦\s*[A-Z]/;
const FALLBACK_WINDOW_MS = 10 * 60 * 1000;
const LANE_RE = /擁有(?:的)?(?:\s*lane)?\s*[：:]\s*\S+|lane\s*[：:]\s*\S+|requested\.md/;

function parseEntries(raw) {
  const out = [];
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip */ }
  }
  return out;
}

function roleOf(entry) {
  return entry && (entry.type || (entry.message && entry.message.role));
}

function isRealUser(entry) {
  if (roleOf(entry) !== 'user') return false;
  const content = entry.message && entry.message.content;
  if (Array.isArray(content)) return content.some((b) => b && b.type !== 'tool_result');
  return true;
}

function tailHasRealUser(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].includes('"user"')) continue;
    try {
      if (isRealUser(JSON.parse(lines[i]))) return true;
    } catch { /* skip a partial or non-json line */ }
  }
  return false;
}

function lastUserIndex(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) if (isRealUser(entries[i])) return i;
  return -1;
}

function lastAssistantText(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    }
    return '';
  }
  return '';
}

function turnDispatched(entries, userIdx) {
  // Tool set that counts as a dispatch: mcp__fleet__dispatch and Bash `fleet dispatch` only.
  for (const entry of entries.slice(userIdx + 1)) {
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      if (b.name === 'mcp__fleet__dispatch') {
        // A dispatch with a result that failed does not need a verdict; no result found keeps the old rule.
        const r = b.id ? resultFor(entries, userIdx, b.id) : null;
        if (r && !dispatchSucceeded(r)) continue;
        return true;
      }
      if (b.name === 'Bash' && b.input && /fleet\s+dispatch/.test(String(b.input.command || ''))) return true;
    }
  }
  return false;
}

const BODY_HEAD_LINES = 5;
const LINE_SPLIT_RE = /\r\n|\r|\n|\u2028|\u2029/;

function resultFor(entries, userIdx, id) {
  for (const entry of entries.slice(userIdx + 1)) {
    if (roleOf(entry) !== 'user') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b && b.type === 'tool_result' && b.tool_use_id === id) return b;
    }
  }
  return null;
}

function resultText(r) {
  if (!r) return '';
  if (typeof r.content === 'string') return r.content;
  if (Array.isArray(r.content)) return r.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return '';
}

// Success = no is_error, result text parses as JSON, and message_id is a non-empty string.
// Anything unparseable counts as failure (fail closed: no relaxation).
function dispatchSucceeded(result) {
  if (!result || result.is_error === true) return false;
  try {
    const o = JSON.parse(resultText(result));
    return !!o && typeof o.message_id === 'string' && o.message_id.length > 0;
  } catch { return false; }
}

// Only structured `mcp__fleet__dispatch` calls that succeeded (see dispatchSucceeded).
function turnDispatchBodies(entries, userIdx) {
  const bodies = [];
  for (const entry of entries.slice(userIdx + 1)) {
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || b.name !== 'mcp__fleet__dispatch') continue;
      const r = resultFor(entries, userIdx, b.id);
      if (!dispatchSucceeded(r)) continue;
      bodies.push(String((b.input && b.input.task) || ''));
    }
  }
  return bodies;
}

// Known limitation (accepted, not fixed): this hook is a self-discipline prompt, not a security
// boundary; it only guards against non-adversarial wording. A read-only command whose text contains
// both `fleet` and `dispatch` falls back to the old rules for the turn; that trade-off is deliberate.
// Fail closed: any Bash command that mentions both words (quotes, backslashes, newlines ignored)
// disables the relaxation for the whole turn.
function turnHasBashDispatchWords(entries, userIdx) {
  for (const entry of entries.slice(userIdx + 1)) {
    if (roleOf(entry) !== 'assistant') continue;
    const content = entry.message && entry.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || b.name !== 'Bash' || !b.input) continue;
      const n = String(b.input.command || '').replace(/["'\\\r\n\u2028\u2029]/g, '').toLowerCase();
      if (n.includes('fleet') && n.includes('dispatch')) return true;
    }
  }
  return false;
}

// Returns {ok, kind, window} for one dispatch body: a qualified verdict in its first 5 lines.
function bodyVerdict(text) {
  const head = text.replace(/^\uFEFF/, '').split(LINE_SPLIT_RE).slice(0, BODY_HEAD_LINES).join('\n');
  const verdict = verdictAt(head);
  if (!verdict) return { ok: false };
  if (missingPieces(head, verdict).length) return { ok: false };
  return { ok: true, kind: verdict.kind, window: verdict.window };
}

function isAdvice(text) {
  return ADVICE_WORD_RE.test(text) && OPTION_RE.test(text);
}

function logPath() {
  return process.env.PM_INTAKE_LOG
    || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'autopilot', 'pm-intake.jsonl');
}

function scriptRecords() {
  let raw;
  try { raw = fs.readFileSync(logPath(), 'utf8'); } catch { return []; }
  return parseEntries(raw).filter((r) => r && r.source === 'script');
}

function scriptRecordedThisTurn(entries, userIdx, sessionId) {
  const records = scriptRecords();
  const userTs = userIdx >= 0 ? Date.parse(entries[userIdx].timestamp) : NaN;
  if (Number.isFinite(userTs)) return records.some((r) => Date.parse(r.ts) > userTs);
  const last = records[records.length - 1];
  if (!last) return false;
  const age = Date.now() - Date.parse(last.ts);
  const sidOk = !last.session_id || !sessionId || last.session_id === sessionId;
  return Number.isFinite(age) && age <= FALLBACK_WINDOW_MS && sidOk;
}

function verdictAt(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(VERDICT_RE);
    if (m) return { kind: m[1], index: i, window: [lines[i], lines[i + 1] || ''].join('\n') };
  }
  return null;
}

function taskIds(s) {
  return [...String(s).matchAll(TASK_RE)].map((m) => m[0]);
}

function missingPieces(text, verdict) {
  const missing = [];
  if (!verdict) {
    missing.push('判定行 `判定：已經有|部分有|沒有|衝突`');
    return missing;
  }
  const refs = verdict.window.match(new RegExp(REF_RE.source, 'gi')) || [];
  const windowIds = taskIds(verdict.window);
  if (refs.length === 0 && windowIds.length === 0) missing.push('證據 path@sha 或 26 字 task id（寫在判定行或下一行）');
  if (verdict.kind === '已經有' || verdict.kind === '部分有') {
    const pending = text.match(/待確認\s+([0-9A-HJKMNP-TV-Z]{26})/);
    const allIds = taskIds(text);
    const evidenceIsTask = refs.length === 0 && windowIds.length > 0;
    const extra = evidenceIsTask ? allIds.filter((id) => id !== windowIds[0]).length > 0 : allIds.length > 0;
    if (!pending && !extra) missing.push('擁有 lane 的確認 task id，或這一行：`待確認 <26 字 task id>`');
  }
  if (verdict.kind === '沒有' && !LANE_RE.test(text)) missing.push('擁有 lane（`擁有 lane：<name>`）或 `requested.md`');
  return missing;
}

function denyNames(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.length >= 2);
}

function hostHit(line, names) {
  return names.find((name) => line.includes(name)) || null;
}

// pm-force on a Stop hook (no tool_input of its own): the force reason rides on the model's most
// recent tool call in the just-ended turn. Scan the transcript tail newest-first for the first
// tool_use carrying a non-empty reason, but stop at the current turn's real user entry: a force
// carried in an EARLIER turn must not silently disarm this hook on later turns. Within one
// assistant message the content blocks are scanned newest-first too. Fail-open: any read/parse
// problem returns null (no force).
function forceCallFromTranscript(input) {
  const tp = input && input.transcript_path;
  if (typeof tp !== 'string' || !tp) return null;
  let tail;
  try { tail = readTranscriptTail(tp, undefined, tailHasRealUser).text; } catch { return null; }
  const entries = parseEntries(tail);
  const userIdx = lastUserIndex(entries);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    // Reached the current turn's real user boundary (or the start of the window): older entries
    // belong to earlier turns and must not contribute a force reason.
    if (i === userIdx) break;
    const e = entries[i];
    if (roleOf(e) !== 'assistant') continue;
    const content = e.message && e.message.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const b = content[j];
      if (!b || b.type !== 'tool_use' || !b.name) continue;
      if (pmForce.forceReason(b.name, b.input) !== '') return { toolName: b.name, toolInput: b.input };
    }
  }
  return null;
}

// The note-based PM force-pass on a Stop hook: the note rides on the model's MOST RECENT tool
// call in the just-ended turn (the MCP `note` field only — a Bash command string never
// supplies one), same turn boundary as forceCallFromTranscript — an earlier turn's note must
// not disarm this hook on later turns.
// Only that most recent call can carry the note: the backward scan returns at the FIRST
// tool_use it meets in reverse order, and when that call lacks a qualifying note the answer is
// null — an OLDER call's note is stale, not evidence that the latest call has a reason, so the
// intake block stands.
function noteCallFromTranscript(input) {
  const tp = input && input.transcript_path;
  if (typeof tp !== 'string' || !tp) return null;
  let tail;
  try { tail = readTranscriptTail(tp, undefined, tailHasRealUser).text; } catch { return null; }
  const entries = parseEntries(tail);
  const userIdx = lastUserIndex(entries);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    // Reached the current turn's real user boundary (or the start of the window): older entries
    // belong to earlier turns and must not contribute a note.
    if (i === userIdx) break;
    const e = entries[i];
    if (roleOf(e) !== 'assistant') continue;
    const content = e.message && e.message.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const b = content[j];
      if (!b || b.type !== 'tool_use' || !b.name) continue;
      // The first tool_use in reverse order is the turn's latest call: its note alone can
      // release the block; without one, return null rather than an older call's note.
      return pmSeat.noteOf(b.name, b.input) !== '' ? { toolName: b.name, toolInput: b.input } : null;
    }
  }
  return null;
}

function decide(input) {
  if (resolveFleetSeat(input) !== 'pm') return { action: 'silent' };
  if (input && input.stop_hook_active === true) return { action: 'pass' };
  const tp = input && input.transcript_path;
  if (typeof tp !== 'string' || !tp) return { action: 'pass' };
  let tailText;
  try {
    tailText = readTranscriptTail(tp, undefined, tailHasRealUser).text;
  } catch (err) {
    if (!err || err.code === 'ENOENT') throw err;
    return {
      action: 'unknown',
      reason: `pm-intake-b: transcript read failed (${(err && err.code) || 'ERROR'}): ${err && err.message ? err.message : err}`,
    };
  }
  const entries = parseEntries(tailText);
  const text = lastAssistantText(entries);
  if (!text.trim()) return { action: 'pass' };
  const userIdx = lastUserIndex(entries);
  const bodies = turnHasBashDispatchWords(entries, userIdx) ? [] : turnDispatchBodies(entries, userIdx);
  const checked = bodies.map(bodyVerdict);
  const relaxed = checked.length > 0 && checked.every((c) => c.ok);
  const verdict = verdictAt(text);
  if (!verdict) {
    const needs = isAdvice(text) || (turnDispatched(entries, userIdx) && !relaxed);
    if (!needs) {
      if (!relaxed) return { action: 'pass' };
      // Only here are dispatch bodies written to the log, so the host-name scan runs only here.
      const names = denyNames(process.env.PM_HOST_DENY_FILE || '/etc/lab/deny.txt');
      const bodyLogs = [];
      for (const c of checked) {
        const rec = JSON.stringify({ ts: new Date().toISOString(), verdict: c.kind, window: c.window, source: 'dispatch-body' });
        const h = hostHit(rec, names);
        if (h) return { action: 'block', reason: `主機名稱掃描命中 ${h}，拒絕寫入 intake 紀錄`, log: null };
        bodyLogs.push(rec);
      }
      return { action: 'pass', log: bodyLogs.join('\n') };
    }
    if (scriptRecordedThisTurn(entries, userIdx, input && input.session_id)) return { action: 'pass' };
    return {
      action: 'block',
      reason: 'intake 判定缺：請呼叫 scripts/pm-intake-verdict.sh <已經有|部分有|沒有|衝突> <task id 或 path@sha>',
      log: null,
    };
  }
  const missing = missingPieces(text, verdict);
  const denyFile = process.env.PM_HOST_DENY_FILE || '/etc/lab/deny.txt';
  const record = JSON.stringify({
    ts: new Date().toISOString(),
    verdict: verdict.kind,
    window: verdict.window,
  });
  const hit = hostHit(record, denyNames(denyFile));
  if (hit) {
    return { action: 'block', reason: `主機名稱掃描命中 ${hit}，拒絕寫入 intake 紀錄`, log: null };
  }
  if (missing.length) {
    return {
      action: 'block',
      reason: `intake 判定缺：${missing.join('；')}`,
      log: record,
    };
  }
  return { action: 'pass', log: record };
}

function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const obj = input && typeof input === 'object' ? input : {};
    const result = decide(obj);
    if (result.log) {
      const file = logPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${result.log}\n`);
    }
    if (result.action === 'block' || result.action === 'unknown') {
      let blockResult = result;
      if (result.action === 'block') {
        const fc = forceCallFromTranscript(obj);
        const pf = pmForce.decision(fc ? fc.toolName : '', fc ? fc.toolInput : {}, process.env);
        if (pf.bypass) {
          pmForce.audit({ op: pf.op, target: pf.target, skipped: ['pm-intake-b'], reason: pf.reason, session_id: obj.session_id }, process.env);
          process.stderr.write(`pm-intake-b: pm-force 放行（${pf.reason}），已寫稽核。\n`);
          return;
        }
        // Note-based PM force-pass: the note rides the current turn's most recent tool call.
        // Fail closed: no PM proof, no note, or an unwritable audit keeps the block.
        const nc = noteCallFromTranscript(obj);
        if (nc) {
          const np = pmSeat.notePass({
            toolName: nc.toolName,
            toolInput: nc.toolInput,
            hook: 'pm-intake-b',
            rule: 'intake-verdict',
            env: process.env,
          });
          if (np.ok) {
            process.stderr.write(`pm-intake-b: PM 席帶 note 放行（${np.record.reason}），稽核 ${np.file}。\n`);
            return;
          }
        }
        if (pf.notPm) blockResult = { ...result, reason: `${result.reason} ${pf.notPmTag}` };
      }
      if (blockResult.action === 'unknown') process.stderr.write(`pm-intake-b: unknown: ${blockResult.reason}\n`);
      process.stdout.write(`${JSON.stringify(blockResult.action === 'unknown' ? { decision: 'block', stop_unknown: true, reason: blockResult.reason } : { decision: 'block', reason: blockResult.reason })}\n`);
    }
  } catch (err) {
    process.stderr.write(`pm-intake-b: fail-open: ${err && err.message}\n`);
  }
}

if (require.main === module) main();

module.exports = { decide, isAdvice, missingPieces };
