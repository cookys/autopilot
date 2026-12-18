#!/usr/bin/env node
// hooks/askpm-log.js — PM session only. UserPromptSubmit appends the operator's prompt.
// An injected prompt appends a turn marker instead of an ask. Stop appends the first
// two lines of the reply of the turn that ask started (the payload's
// last_assistant_message when that string is non-blank, else the last assistant
// text of that turn in transcript_path). A Stop for any other turn appends nothing.
// One reply per ask: the re-entry after another
// Stop hook blocked (stop_hook_active) still writes when the first Stop wrote nothing,
// and a second Stop in the same turn does not append again. One jsonl under the account
// state dir (absolute AUTOPILOT_STATE_DIR, else $XDG_STATE_HOME/autopilot, else
// ~/.local/state/autopilot). Silent: never writes stdout. Fail-open: one stderr line, exit 0.
//
// DEFAULT-ON since G6 P3 (plan project/plans/2026-12-04-g6-leak-gates.md sample 1; PM 01M8YC5KGA7TC2SKYHJ1R0R96V):
// isOn() below is true unless switched off explicitly: AUTOPILOT_HOOK_ASKPM_LOG=0|off|false|no or
// ~/.autopilot/config.json {"hooks":{"askpm-log":false}}. The PM console / PM session gates still apply, so other
// users record nothing. NOTE: advisory-relay.js (UserPromptSubmit host) and opt-in-multiplexer.js (Stop host) still
// call the opt-in-only _shared/opt-in.js isEnabled before they reach this file; flipping those two to isOn is the P5
// registration step (out of the P3 scope). handle() itself and the direct hooks.json Stop entry are default-on now.
//
// PM gate (after the on/off switch): the hook input cwd (when that string is
// empty, process.cwd()) has .claude/console.json in that directory or an ancestor
// up to the filesystem root, and the file parses as JSON with schema
// autopilot.console/1. FLEET_ADDRESS and FLEET_MEMBER are not read. No fleet
// whoami on this path.
//
// An injected prompt is not an ask. UserPromptSubmit appends {schema, kind:'turn',
// at, injected:true} for a first line starting with [待決回覆] or [待決回覆·更正],
// a harness prefix, a fleet <channel source="fleet"> turn, or advisory-relay's
// additionalContext JSON. That turn marker closes the open ask, so the following
// Stop records no reply. A fleet channel notification has no UserPromptSubmit;
// Stop then skips the reply when the transcript's last real user text is not the
// open ask. A payload that carries agent_id appends nothing.
//
// A scheduled prompt is not an ask either (Fleet-Task 01MA58W264K9D3BTW7GRM87NHY,
// PM ruling): a /loop or cron wake, a ScheduleWakeup wake (payload turnOrigin
// "scheduled" or wakeupSource "schedule_wakeup", same fields scheduled-wakeup-guard
// reads), the `<<autonomous-loop` sentinel and a fleet-watch/courier wake all get
// the same {kind:'turn'} marker with no ask_id — the register has no such id, so
// close/supersede would answer unknown while the Stop gate still demanded a
// disposition.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { configPath } = require('../scripts/lib/config-path.js');
const { isPmConsole } = require('./_shared/pm-console');
const { maskSecrets } = require('../scripts/lib/mask-secrets');
const { withWriteLock, appendRow } = require('../scripts/lib/jsonl-store');
const { groupKey } = require('../scripts/lib/ask-group-key');
const { stateDir } = require('../scripts/lib/state-dir');

const SCHEMA = 'autopilot.askpm/1';

/**
 * Default-on switch for the askpm hooks: an explicit off in env (AUTOPILOT_HOOK_<STEM>) or config (hooks.<stem>) wins,
 * an explicit on is on, nothing set is on.
 */
function isOn(stem) {
  const explicit = (v) => (v === true || v === 1 || (typeof v === 'string' && ['true', '1', 'yes', 'on'].includes(v.trim().toLowerCase())));
  const unset = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  try {
    const ev = process.env[`AUTOPILOT_HOOK_${stem.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`];
    if (!unset(ev)) return explicit(ev);
    const file = configPath();
    if (fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cv = cfg && cfg.hooks ? cfg.hooks[stem] : undefined;
      if (!unset(cv)) return explicit(cv);
    }
  } catch { /* unreadable config: keep the default */ }
  return true;
}
// mods/live/console.ts inlines this schema inside consoleModeOf and does not export it.
// That reader also requires mode "program" and stops at the first .git; this gate does neither.
const CONSOLE_SCHEMA = 'autopilot.console/1';
const MAX_TEXT = 4000;
const INJECTED_PREFIXES = ['<system-reminder>', '<task-notification>', '<local-command-', '<command-name>', '<command-message>', '<command-args>'];
// "read <path>/handoff/<id>.md 接續" is a restart instruction, not a question for the PM.
const HANDOFF_RESUME = /^read\s+\S*handoff\S*\.md\s+接續\s*$/i;
function isHandoffResume(text) { return typeof text === 'string' && HANDOFF_RESUME.test(text.trim()); }
const FLEET_CHANNEL = /<channel\b[^>]*\bsource\s*=\s*["']fleet["']/;

function consoleSchemaMatches(dir) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, '.claude', 'console.json'), 'utf8');
  } catch {
    return false;
  }
  let raw;
  try { raw = JSON.parse(text); } catch { return false; }
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && raw.schema === CONSOLE_SCHEMA;
}

// True when dir, or an ancestor up to the filesystem root, holds a matching console.json.
function hasPmConsole(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (consoleSchemaMatches(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function cwdOf(input) {
  const given = input && typeof input.cwd === 'string' ? input.cwd : '';
  return given !== '' ? given : process.cwd();
}

function isPmSession(input) {
  return hasPmConsole(cwdOf(input));
}

const SYSTEM_TAG_RE = /^<[A-Za-z][A-Za-z0-9]*[-_]/;

function typedText(prompt) {
  if (typeof prompt !== 'string') return '';
  return prompt
    .replace(/<pasted_content\b[^>]*>[\s\S]*?<\/pasted_content\b[^>]*>/g, '')
    .replace(/<pasted_content\b[^>]*>[\s\S]*$/g, '')
    .trim();
}

function isInjected(prompt) {
  if (typeof prompt !== 'string') return true;
  const typed = typedText(prompt);
  if (typed === '') return true;
  if (typed.startsWith('[fleet]')) return true;
  if (SYSTEM_TAG_RE.test(typed)) return true;
  const first = typed.split(/\r?\n/, 1)[0].trim();
  // [待決回覆·更正] does not start with [待決回覆]: the bracket closes before the dot.
  if (first.startsWith('[待決回覆]') || first.startsWith('[待決回覆·更正]') || first.startsWith('[voice call · unverified]')) return true;
  if (INJECTED_PREFIXES.some((p) => typed.startsWith(p))) return true;
  if (FLEET_CHANNEL.test(typed)) return true;
  if (isHandoffResume(typed)) return true;
  if (typed.startsWith('{') && (typed.includes('"additionalContext"') || typed.includes('"hookSpecificOutput"'))) return true;
  return false;
}

// A scheduled prompt is machine-driven, not a question from the operator: a /loop or cron wake, a
// ScheduleWakeup wake (payload turnOrigin "scheduled" or wakeupSource "schedule_wakeup" — the same
// fields scheduled-wakeup-guard.js reads), the `<<autonomous-loop` sentinel, or a fleet-watch/courier
// wake (the <channel source="fleet"> form isInjected already covers; a bare wake line is matched here).
// Like an injected prompt it gets a {kind:'turn'} row with no ask_id: the pm-ask register has no such
// id, so close/supersede would answer unknown while the Stop gate still demanded a disposition.
const AUTONOMOUS_LOOP_SENTINEL = '<<autonomous-loop';
const FLEET_WATCH_WAKE_RE = /^\[fleet (?:watch|courier) wake\b/i;
// The /loop skill and session crons deliver their prompt as a user turn whose first line
// starts with "/loop" (the slash command itself, echoed back) — a scheduled wake, not an
// operator question. The word "cron" alone is not matched: an operator may legitimately
// ask about crons; the wake lines carry the /loop form or the payload fields above.
const LOOP_PROMPT_RE = /^\/loop\b/i;

// Pure: returns true when this UserPromptSubmit input is a scheduled (machine-driven) prompt.
function isScheduledPrompt(input) {
  if (!input || typeof input !== 'object') return false;
  if (input.turnOrigin === 'scheduled' || input.wakeupSource === 'schedule_wakeup') return true;
  const typed = typedText(input.prompt);
  if (typed === '') return false; // empty: isInjected already treats it as injected
  const first = typed.split(/\r?\n/, 1)[0].trim();
  if (first.startsWith(AUTONOMOUS_LOOP_SENTINEL)) return true;
  if (LOOP_PROMPT_RE.test(first)) return true;
  if (FLEET_WATCH_WAKE_RE.test(first)) return true;
  return false;
}

function logFile(env) {
  return path.join(stateDir(env), 'askpm.jsonl');
}

function append(env, row) {
  const dir = stateDir(env);
  const file = logFile(env);
  withWriteLock(
    { storeDir: dir, lockFile: path.join(dir, 'askpm.jsonl.lock'), name: 'askpm' },
    () => appendRow(file, row),
  );
}

function clip(text) {
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

// Ask-row text, and the comparison against a transcript user entry: CRLF to LF, then clip.
function normClip(text) {
  const s = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : '';
  return clip(s);
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function onlyToolResult(content) {
  return Array.isArray(content) && content.length > 0 && content.every((b) => b && b.type === 'tool_result');
}

// All schema-matching rows. null when the log cannot be read (nothing recorded yet).
function readRows(env) {
  let raw;
  try { raw = fs.readFileSync(logFile(env), 'utf8'); } catch { return null; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch (err) {
      process.stderr.write(`askpm-log: skipping malformed jsonl line: ${err && err.message}\n`);
      continue;
    }
    if (!row || row.schema !== SCHEMA) continue;
    rows.push(row);
  }
  return rows;
}

// Turn-boundary rows (ask/reply/turn/void). null when the log cannot be read.
function relevantRows(env) {
  const all = readRows(env);
  if (all === null) return null;
  return all.filter((row) => row.kind === 'ask' || row.kind === 'reply' || row.kind === 'turn' || row.kind === 'void');
}

// The open ask is the newest ask that no later reply or turn row has closed.
// A turn row is an injected UserPromptSubmit: that Stop is not the operator's turn.
// null askText with closed false: no log yet, so a Stop still records (no ask to guard).
// closed true: a reply is already stored, or a turn row closed the ask.
function replyGate(env) {
  const rows = relevantRows(env);
  if (rows === null || rows.length === 0) return { closed: false, askText: null, ask: null };
  let ask = null;
  for (const row of rows) {
    if (row.kind === 'ask') ask = row;
    else ask = null;
  }
  if (!ask) return { closed: true, askText: null, ask: null };
  return { closed: false, askText: typeof ask.text === 'string' ? ask.text : '', ask };
}

// Last assistant text in the current turn, after the last real user entry.
// A tool_result-only user entry stays inside the turn. Walk from the end so the
// reply is the last assistant entry that has text, not an earlier one spoken
// before a tool call.
function lastAssistantText(transcript) {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    const content = e && e.message && e.message.content;
    if (role === 'user') {
      if (!onlyToolResult(content)) return null;
      continue;
    }
    if (role !== 'assistant') continue;
    const text = textOf(content);
    if (text.trim()) return text;
  }
  return null;
}

function isOperatorEntry(entry) {
  if (!entry || typeof entry !== 'object') return true;
  if (entry.isMeta === true) return false;
  if (entry.origin !== undefined && entry.origin !== null) {
    if (typeof entry.origin !== 'object' || entry.origin.kind !== 'human') return false;
  }
  if (typeof entry.promptSource === 'string' && entry.promptSource !== 'typed' && entry.promptSource !== 'queued') {
    return false;
  }
  return true;
}

// Last real user entry in the transcript, or null when every user entry is a tool result.
function lastRealUserEntry(transcript) {
  const lines = transcript.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    if (role !== 'user') continue;
    const content = e && e.message && e.message.content;
    if (onlyToolResult(content)) continue;
    return e;
  }
  return null;
}

// Last real user text in the transcript, or null when every user entry is a tool result.
function lastRealUserText(transcript) {
  const e = lastRealUserEntry(transcript);
  if (!e) return null;
  return textOf(e.message && e.message.content);
}

// Unreadable transcript: keep recording. Readable: record only when the last real
// user text is the open ask after the same typedText + clip + CRLF normalisation as the ask row.
function transcriptMatchesAsk(input, askText) {
  const tp = input.transcript_path;
  if (typeof tp !== 'string' || tp === '') return true;
  let raw;
  try { raw = require('./transcript-reader-lib.js').readTranscriptTail(tp); } catch { return true; }
  const user = lastRealUserText(raw);
  // A turn with more than the tail window of tool output after the prompt: the prompt is outside the
  // window, so this is unreadable (keep recording), not "no ask".
  if (user === null) {
    try { return require('./transcript-reader-lib.js').transcriptTruncated(tp); } catch { return true; }
  }
  return normClip(typedText(user)) === normClip(askText);
}

function computeAskId(sessionId, at, text) {
  const sid = typeof sessionId === 'string' ? sessionId : '';
  const hash = crypto.createHash('sha256').update(`${sid}\n${at}\n${text}`).digest('hex');
  return `a-${hash.slice(0, 8)}`;
}

const REEHO_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

function formatTaipeiTime(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function firstReplyLine(reply) {
  const candidates = Array.isArray(reply.lines) && reply.lines.length > 0
    ? reply.lines
    : (typeof reply.text === 'string' ? reply.text.split('\n') : []);
  for (const line of candidates) {
    if (typeof line !== 'string') continue;
    const trimmed = line.trim();
    if (trimmed) return trimmed.slice(0, 120);
  }
  return null;
}

function findReecho(env, text, currentAskId, nowIso) {
  const key = groupKey(text);
  if (!key) return undefined;
  const rows = readRows(env);
  if (!rows || rows.length === 0) return undefined;
  const nowMs = Date.parse(nowIso);
  const replyByAskId = new Map();
  for (const r of rows) {
    if (r.kind === 'reply' && typeof r.ask_id === 'string' && r.ask_id !== '' && !replyByAskId.has(r.ask_id)) {
      replyByAskId.set(r.ask_id, r);
    }
  }
  const voided = new Set();
  let lastAskIdx = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.kind === 'ask') {
      lastAskIdx = i;
    } else if (r.kind === 'void') {
      if (typeof r.ask_id === 'string' && r.ask_id !== '') {
        for (let j = i - 1; j >= 0; j -= 1) {
          if (rows[j].kind === 'ask' && rows[j].ask_id === r.ask_id) {
            voided.add(j);
            break;
          }
        }
      } else if (lastAskIdx >= 0) {
        voided.add(lastAskIdx);
      }
    }
  }
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (voided.has(i)) continue;
    const r = rows[i];
    if (r.kind !== 'ask') continue;
    if (r.ask_id === currentAskId) continue;
    if (typeof r.ask_id !== 'string' || r.ask_id === '') continue;
    if (typeof r.text !== 'string' || groupKey(r.text) !== key) continue;
    const askMs = Date.parse(r.at || r.ts);
    if (!Number.isFinite(askMs) || nowMs - askMs > REEHO_WINDOW_MS) continue;
    const reply = replyByAskId.get(r.ask_id);
    if (!reply) continue;
    const line = firstReplyLine(reply);
    if (!line) continue;
    const taipei = formatTaipeiTime(r.at || r.ts);
    if (!taipei) continue;
    return `你問過同一件事（台北時間 ${taipei}），上次的答案：${line}`;
  }
  return undefined;
}

function onPrompt(input, env) {
  if (input.agent_id) return null;
  const at = new Date().toISOString();
  if (isInjected(input.prompt)) {
    append(env, { schema: SCHEMA, kind: 'turn', at, injected: true });
    return { kind: 'turn' };
  }
  // A scheduled prompt (loop/cron wake, ScheduleWakeup wake, `<<autonomous-loop` sentinel,
  // fleet-watch/courier wake) gets the same turn treatment as an injected prompt: no ask_id,
  // so the Stop gate never demands a disposition for a turn no one asked.
  if (isScheduledPrompt(input)) {
    append(env, { schema: SCHEMA, kind: 'turn', at, scheduled: true });
    return { kind: 'turn' };
  }
  const text = normClip(typedText(input.prompt));
  if (!isPmConsole(input.cwd)) {
    append(env, { schema: SCHEMA, kind: 'ask', at, text: maskSecrets(text) });
    return { kind: 'ask' };
  }
  const sessionId = typeof input.session_id === 'string' ? input.session_id : '';
  const askId = computeAskId(sessionId, at, text);
  append(env, { schema: SCHEMA, kind: 'ask', at, ask_id: askId, session_id: sessionId, text: maskSecrets(text) });
  const reecho = findReecho(env, text, askId, at);
  return { kind: 'ask', ask_id: askId, reecho };
}

// The Stop payload's last_assistant_message is the reply of the turn that is
// stopping. The transcript can lag: its newest assistant entry may still be a
// previous turn, with no newer user line. Use the payload whenever it is a
// non-blank string, and read the transcript only when that field is missing
// or blank. A missing or unreadable transcript is not fatal.
function replyBody(input) {
  const direct = input.last_assistant_message;
  if (typeof direct === 'string' && direct.trim()) return direct;
  const tp = input.transcript_path;
  if (typeof tp === 'string' && tp !== '') {
    try {
      const text = lastAssistantText(require('./transcript-reader-lib.js').readTranscriptTail(tp));
      if (text) return text;
    } catch { /* fall through */ }
  }
  return null;
}

function writeReply(env, text, meta = {}) {
  const norm = text.replace(/\r\n/g, '\n');
  const now = new Date().toISOString();
  const askId = meta && typeof meta.ask_id === 'string' && meta.ask_id !== '' ? meta.ask_id : null;
  const sessionId = meta && typeof meta.session_id === 'string' && meta.session_id !== '' ? meta.session_id : null;
  const turn = meta && meta.turn !== undefined ? meta.turn : null;
  const row = {
    schema: SCHEMA,
    kind: 'reply',
    at: now,
    ts: now,
    ask_id: askId,
    session_id: sessionId,
    turn,
    lines: maskSecrets(norm).split('\n').slice(0, 2),
    text: maskSecrets(clip(norm)),
  };
  const dir = stateDir(env);
  const file = logFile(env);
  withWriteLock(
    { storeDir: dir, lockFile: path.join(dir, 'askpm.jsonl.lock'), name: 'askpm' },
    () => {
      if (askId) {
        const existing = readRows(env) || [];
        const dup = existing.some((r) => r.kind === 'reply' && r.ask_id === askId && r.turn === turn);
        if (dup) return;
      }
      appendRow(file, row);
    },
  );
}

const CLOSE_PHRASE = /(?:收到|好了|可以了|ok\s*結案|結案|關掉)/i;

function classifyDisposition(askText) {
  if (typeof askText !== 'string' || !askText.trim()) return 'progress';
  if (/[?？]/.test(askText)) return 'progress';
  return CLOSE_PHRASE.test(askText) ? 'close' : 'progress';
}

function writeDisposition(env, action, meta = {}) {
  const askId = meta && typeof meta.ask_id === 'string' && meta.ask_id !== '' ? meta.ask_id : null;
  if (!askId) return;
  const sessionId = meta && typeof meta.session_id === 'string' && meta.session_id !== '' ? meta.session_id : null;
  const turn = meta && meta.turn !== undefined ? meta.turn : null;
  const now = new Date().toISOString();
  const row = {
    schema: SCHEMA,
    kind: 'disposition',
    action: action === 'close' ? 'close' : 'progress',
    ask_id: askId,
    session_id: sessionId,
    turn,
    ts: now,
  };
  const dir = stateDir(env);
  const file = logFile(env);
  withWriteLock(
    { storeDir: dir, lockFile: path.join(dir, 'askpm.jsonl.lock'), name: 'askpm' },
    () => {
      const existing = readRows(env) || [];
      const dup = existing.some((r) => r.kind === 'disposition' && r.ask_id === askId && r.turn === turn);
      if (dup) return;
      appendRow(file, row);
    },
  );
}

function onStop(input, env) {
  if (input.agent_id) return;
  const gate = replyGate(env);
  if (!gate.closed && gate.askText !== null) {
    const tp = input.transcript_path;
    if (typeof tp === 'string' && tp !== '') {
      let raw = null;
      try { raw = require('./transcript-reader-lib.js').readTranscriptTail(tp); } catch { /* unreadable transcript */ }
      if (raw !== null) {
        const entry = lastRealUserEntry(raw);
        if (entry && !isOperatorEntry(entry)) {
          const entryTyped = typedText(textOf(entry.message && entry.message.content));
          if (normClip(entryTyped) === normClip(gate.askText)) {
            const voidAskId = gate.ask && typeof gate.ask.ask_id === 'string' && gate.ask.ask_id !== '' ? gate.ask.ask_id : null;
            append(env, { schema: SCHEMA, kind: 'void', at: new Date().toISOString(), ask_id: voidAskId });
            return;
          }
        }
      }
    }
  }
  // With askpm-remind on (and PM console gate passing), askpm-remind owns the reply row.
  if (isOn('askpm-remind') && isPmConsole(cwdOf(input))) return;
  // stop_hook_active true is the re-entry after another Stop hook blocked. That
  // call is the one that ends the turn, so it still records when the first Stop
  // wrote nothing. It does not record a second row for the same ask. A turn row
  // after the ask means this Stop ends a turn the operator did not start.
  if (gate.closed) return;
  if (gate.askText !== null && !transcriptMatchesAsk(input, gate.askText)) return;
  const text = replyBody(input);
  if (!text) return;
  const askId = gate.ask && typeof gate.ask.ask_id === 'string' && gate.ask.ask_id !== '' ? gate.ask.ask_id : null;
  const sessionId = typeof input.session_id === 'string' && input.session_id !== ''
    ? input.session_id
    : (gate.ask && typeof gate.ask.session_id === 'string' && gate.ask.session_id !== '' ? gate.ask.session_id : null);
  const turn = input.turn !== undefined && input.turn !== null ? input.turn
    : (gate.ask && gate.ask.turn !== undefined && gate.ask.turn !== null ? gate.ask.turn : null);
  writeReply(env, text, { ask_id: askId, session_id: sessionId, turn });
  if (askId) {
    const action = classifyDisposition(gate.askText);
    writeDisposition(env, action, { ask_id: askId, session_id: sessionId, turn });
  }
}

function handle(input, env) {
  if (!isOn('askpm-log')) return null;
  if (!input || typeof input !== 'object') return null;
  if (!isPmSession(input)) return null;
  if (input.hook_event_name === 'UserPromptSubmit') return onPrompt(input, env);
  if (input.hook_event_name === 'Stop') onStop(input, env);
  return null;
}

function main() {
  try {
    if (!isOn('askpm-log')) return;
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const res = handle(input, { AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR, XDG_STATE_HOME: process.env.XDG_STATE_HOME, HOME: process.env.HOME });
    if (res && typeof res.reecho === 'string') {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: res.reecho } })}\n`);
    }
  } catch (err) {
    process.stderr.write(`askpm-log: fail-open: ${err && err.message}\n`);
  }
}

if (require.main === module) main();
module.exports = {
  isOn,
  isHandoffResume,
  isPmSession,
  isInjected,
  isScheduledPrompt,
  typedText,
  isOperatorEntry,
  handle,
  lastAssistantText,
  stateDir,
  logFile,
  append,
  readRows,
  replyGate,
  replyBody,
  transcriptMatchesAsk,
  writeReply,
  writeDisposition,
  classifyDisposition,
  normClip,
  clip,
  cwdOf,
  computeAskId,
  SCHEMA,
};
