#!/usr/bin/env node
'use strict';

// subagent-refill — registered on PreToolUse(Agent|Task), SubagentStart and SubagentStop only (hook-slim C3, PM ruling
// 01M99DS50K). It is no longer on PostToolUse, UserPromptSubmit or Stop, and it never blocks a Stop.
//  - Default-on (Tier A): PreToolUse(Agent|Task) registers the brief's Fleet-Task; SubagentStart reads local files only
//    and queues `fleet child start` in the write outbox (scripts/lib/fleet-write-outbox.js); SubagentStop queues
//    `fleet child end` in the same outbox so start and end keep their order.
//  - Refill hints are default-on (sub-stem `subagent-refill-hint`): SubagentStop
//    computes a refill from cached console, writes pending.json and queues a hint in the parent session's advisory
//    queue (hooks/lib/tri-state.js hint; advisory-relay hands it over on the next UserPromptSubmit), and
//    PreToolUse(Agent|Task) delivers any leftover pending refill or queued pressure stop as additionalContext.
//    Turn them off with env `AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=0|false|off|no` (trimmed, case-insensitive), or
//    persistently with ~/.autopilot/config.json `{"hooks":{"subagent-refill-hint":false}}` (`0`/`"off"`/`"no"` work
//    too). `1|true|on|yes` forces them on regardless of the config file; an empty, unset or unrecognised env value
//    defers to the config file, and an absent or unreadable config means on.
//    When the stop has no fresh console cache or no cached address it defers: see deferRefill below.
//  - The Stop / UserPromptSubmit / PostToolUse code paths below are kept for a harness that still sends those events;
//    on Stop every former `decision: block` is a hint in the advisory queue (reminder class, docs/dev/hook-gate-classes.md).
// Former description (delivery now happens as stated above):
// SubagentStop writes a pending refill; the parent session's
// PostToolUse (no agent_id) or Stop delivers it once and remembers the task.
// SubagentStart consumes that record (younger than 120s) and reports child-start.
// PreToolUse(Agent|Task) appends a pending-start row (Fleet-Task id from the brief, or none,
// plus tool_use_id). A failed Agent/Task (PostToolUseFailure, or PostToolUse with is_error)
// retires that row. SubagentStart claims the row for this launch (tool_use_id, else the task id
// read from the child transcript) and reports child-start. With neither id it pops the only
// fresh row. Two or more fresh rows stay unclaimed until a start names one. The transcript
// task also picks which delivered id is consumed.
// UserPromptSubmit reads `fleet patrol floor --all --json` and, when running subagents are
// fewer than this seat's uncapped startable count, adds additionalContext naming the deficit
// and up to 20 tasks. productive is not a gate. The same UserPromptSubmit resets this
// session's stop-fill record to {launched:false, blocks:0}. Stop blocks while running is
// below that uncapped count. A launch flag alone does not allow the Stop. Two consecutive
// Stop blocks whose running count did not increase are the cap: the next Stop is allowed and
// one audit line is written for patrol. A higher running count resets that streak and keeps
// blocking. A fresh pending.json delivered on Stop shares that counter. Before that pending
// instruction is emitted, Stop applies the
// current floor qualification: a stale seat, capped === 'budget', every startable row
// budget_capped, the named pending ids all budget_capped, or (on the ctl courier) every
// remaining row a build/test kind, allows the Stop (the floor path writes the advisory). A
// fill instruction drops budget_capped ids; when none remain it is not emitted. An unreadable
// floor during that pending check is fail-open: one advisory, and that Stop is not blocked.
// AUTOPILOT_STOP_FILL=off skips that block.
// Floor JSON is `{seats:[{seat, queued, startable?, startable_tasks?, stale?, capped?, ...}]}`
// (older `{couriers:[{seats}]}` still accepted). `startable` stays an integer. The one list is
// the own seat's `startable_tasks` (`{task_id, title, budget_capped}`, oldest first). Rows with
// `budget_capped: true` are not named. That list is then checked against one `fleet tasks --all`
// batch (owner and state of this seat's rows and of any task: target). A row is not startable
// when hub `ball` is set and is not `self`, when state is `result_reported` (already handed in),
// or when `waiting_on` is `task:<id>` or `task:<id>@merged` and that id is a live task owned by
// another seat whose state is not `waiting`. Any other waiting_on (own task, a waiting target,
// external:/person:/card:/resource:, a missing or ended target) stays startable. A failed tasks
// read fail-opens this Stop with one advisory line. Stop also allows, with one advisory line,
// when the seat is `stale: true`, when `capped === 'budget'`, when every startable_tasks row is
// budget_capped, or when this seat's courier is the control-host courier and every remaining row is build/test.
// Without a `startable_tasks` array, legacyStartable keeps the integer / tasks --all filter
// and writes one advisory line. A fleet error, an 8s timeout, or a parse failure allows the Stop
// and writes one advisory line.
// AUTOPILOT_SUBAGENT_REFILL=off|0|false disables the hook.
// AUTOPILOT_AGENT_CHILD_REPORT=off|0|false disables the pending-start queue and the floor nudge.
// The delivered-record child-start path stays on unless AUTOPILOT_SUBAGENT_REFILL is off.
// SubagentStop queues a pressure stop in the session state dir and writes no
// stdout for it. The parent PostToolUse (no agent_id) emits that line, and only
// that emit marks stopped ids and advances appliedMinutes. SubagentStart
// never writes stdout. Both always exit 0.
// A background SubagentStop after the parent has already stopped writes pending.json only.
// Nothing delivers that file until a later parent PostToolUse or Stop. It does not refill
// the stopped session. patrol serial_queue is the backstop; this hook does not simulate one.
//
// Other harnesses (sources: references/multi-agent-portability.md, src/harness/capabilities/*.json,
// platforms/codex/hooks/hooks.json, platforms/opencode/README.md):
// - Subagent concurrency is capped at eight. Start children only for ready work. Seats can finish a
//   turn with unused capacity. This hook has no Stop registration and never blocks a Stop.
// - Claude Code: can run this hook (default-on PreToolUse queue + SubagentStart child-start +
//   SubagentStop child-end; refill hints are default-on too, off via `subagent-refill-hint=false`).
// - Grok: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop verified (grok 1.0.67 event log).
//   SubagentStart and SubagentStop are not in that verified set, and autopilot hooks.json execution is
//   not verified. The PreToolUse queue can run on a native Grok hook file; child-start/stop pairing is a gap.
// - Codex: documented events include PreToolUse, UserPromptSubmit, SubagentStart, SubagentStop, but the
//   shipped package only registers PostCompact, Stop and SessionEnd. It cannot run this hook. Live-fire
//   of the documented subagent events is unverified.
// - agy: native SessionStart, PreToolUse, PostToolUse, Stop verified. UserPromptSubmit and Subagent*
//   were not observed. autopilot's hooks/hooks.json is not loaded (agy reads hooks.json at the plugin
//   root). Equivalent hook cannot run as shipped.
// - OpenCode: tool hooks verified; session hooks unavailable (platforms/opencode/README.md). No
//   SubagentStart/Stop equivalent is verified, so the child-start/stop pair cannot run.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { classifyFleetRead } = require('../scripts/lib/pm-readback.js');

const TEN_MIN_MS = 10 * 60 * 1000;
const DELIVERED_TTL_MS = 120 * 1000;
const CONSOLE_MAX_BUFFER = 64 * 1024 * 1024;

// Refill hints are default-on. The knob is only ever used to turn them off:
//   - env `AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT` (trimmed, lower-cased): `0`/`false`/`off`/`no` off;
//     `1`/`true`/`on`/`yes` on; empty, unset or any other value falls through to the config file.
//   - config `~/.autopilot/config.json` `hooks["subagent-refill-hint"]`: `false`, `0` or those same four
//     off strings turn it off; absent, unreadable or corrupt means on.
// `isEnabled` itself is untouched: no other hook changes behaviour.
const REFILL_HINT_OFF = new Set(['0', 'false', 'off', 'no']);
const REFILL_HINT_ON = new Set(['1', 'true', 'on', 'yes']);

function refillHintEnabled() {
  const env = String(process.env.AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT || '').trim().toLowerCase();
  if (REFILL_HINT_OFF.has(env)) return false;
  if (REFILL_HINT_ON.has(env)) return true;
  try {
    const cfg = require('./_shared/opt-in').readUserConfig();
    const v = cfg && cfg.hooks ? cfg.hooks['subagent-refill-hint'] : undefined;
    if (v === false || v === 0) return false;
    if (typeof v === 'string' && REFILL_HINT_OFF.has(v.trim().toLowerCase())) return false;
  } catch { /* unreadable or corrupt config: the hint stays on */ }
  return true;
}

function disabled() {
  const v = String(process.env.AUTOPILOT_SUBAGENT_REFILL || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

function reportOff() {
  const v = String(process.env.AUTOPILOT_AGENT_CHILD_REPORT || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

function stopFillOff() {
  const v = String(process.env.AUTOPILOT_STOP_FILL || '').toLowerCase();
  return v === 'off' || v === '0' || v === 'false';
}

// R8: a hung hub must not hold a turn. One wall-clock budget per Stop / UserPromptSubmit invocation, shared by every
// fleet call of the hook (whoami, floor, hub rows). When it is spent the existing unknown / fail-open path runs; a
// spent budget is a timeout, never an empty list. Other events keep their own per-call timeouts.
const STOP_FILL_BUDGET_MS = 1000;
const PROMPT_BUDGET_MS = 700;
let hookDeadline = null;

function startBudget(ms) { hookDeadline = Date.now() + ms; }

// Milliseconds a call may still use: its own cap, bounded by the hook budget when one is running.
function callMs(capMs) {
  return hookDeadline === null ? capMs : Math.min(capMs, hookDeadline - Date.now());
}

// R8 follow-up: under a running hook budget one hub read may use at most this long. A hung hub is then found in 250 ms
// (the breaker opens, later turns return at once) instead of burning the whole 0.7 / 1 s budget, so the breaker-opening
// turn also stays under the PM per-event bar (p95 < 300 ms). A slower healthy read degrades to the same
// 狀態未知 / fail-open path as any timeout.
const HUB_READ_CAP_MS = 200;
function hubReadMs(capMs) {
  const ms = callMs(capMs);
  return hookDeadline === null ? ms : Math.min(ms, HUB_READ_CAP_MS);
}

// ownerAddress() with the call bounded by the hook budget (the shared helper has a fixed 3 s whoami).
function ownerAddressBudgeted() {
  const task = require('../scripts/lib/fleet-task.js');
  if (hookDeadline === null) return task.ownerAddress();
  const env = (process.env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  if (/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(env)) return env;
  const ms = callMs(3000);
  if (!(ms > 0)) return null;
  const r = task.whoamiSession(process.env.CLAUDE_CODE_SESSION_ID, { timeoutMs: ms });
  return r.ok ? r.address : null;
}

function fleetBin() {
  if (process.env.AUTOPILOT_FLEET_BIN) return process.env.AUTOPILOT_FLEET_BIN;
  return require('../scripts/lib/fleet-task.js').bin();
}

// fleet 7af5e28e: `console --json --seat-view` returns only this seat's rows (~260 KB, not 3.27 MB).
// An older fleet rejects the flag fast (non-zero exit, usage error in stderr); only that rejection falls back
// to the plain form, once, and is remembered on disk so later hook processes go straight to it. A timeout, a
// signal or any other failure never falls back: a second read would double the hang cost (R8 bar).
const SEAT_VIEW_REJECT_TTL_MS = 60 * 60 * 1000;
const FLAG_REJECTION = /unknown|unexpected|unrecognized|unrecognised|invalid (?:argument|option|flag)|usage:|not a valid|no such (?:option|flag)/i;

function seatViewRejectFile() {
  const { liveBase } = require('./live-session-lib.js');
  return path.join(liveBase(), 'subagent-refill', 'console-seat-view-rejected.json');
}

function seatViewRejected(bin) {
  try {
    const m = JSON.parse(fs.readFileSync(seatViewRejectFile(), 'utf8'));
    return m && m.bin === bin && Date.now() - m.at < SEAT_VIEW_REJECT_TTL_MS;
  } catch { return false; }
}

function rememberSeatViewRejected(bin) {
  try {
    const file = seatViewRejectFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ bin, at: Date.now() }));
  } catch { /* the next call just tries the flag again */ }
}

// scope: `--seat-view` answers for the calling seat and seats of one account share a uid, so its cache entry is keyed
// on this seat (address, else session id); the plain full console is the same for every caller and stays unscoped.
function runConsole(bin, scope, timeoutMs = 4000) {
  // Fallback branch below: remove it, and the reject marker, once fleet ships 7af5e28e everywhere.
  if (seatViewRejected(bin)) return runFleetCached(bin, ['console', '--json'], timeoutMs, CONSOLE_MAX_BUFFER);
  const res = runFleetCached(bin, ['console', '--json', '--seat-view'], timeoutMs, CONSOLE_MAX_BUFFER, undefined, scope);
  const fastReject = !res.error && !res.signal && typeof res.status === 'number' && res.status !== 0 && FLAG_REJECTION.test(res.stderr || '');
  if (!fastReject) return res;
  rememberSeatViewRejected(bin);
  return runFleetCached(bin, ['console', '--json'], timeoutMs, CONSOLE_MAX_BUFFER);
}

// Local-cache-only console read for SubagentStop (hook-slim): never spawns a fleet process.
// Checks fresh cached `console --json --seat-view` (scoped to this seat) first, then plain `console --json`.
function readCachedConsole(bin, scope) {
  const frc = require('../scripts/lib/fleet-read-cache.js');
  const tri = require('./lib/tri-state.js');
  const env = process.env;
  const bins = [...new Set([bin, env.FLEET_BIN || '', 'fleet'].filter(Boolean))];
  const probes = scope
    ? [
      { argv: ['console', '--json', '--seat-view'], scope },
      { argv: ['console', '--json'], scope: undefined },
    ]
    : [{ argv: ['console', '--json'], scope: undefined }];
  for (const probe of probes) {
    for (const b of bins) {
      const hit = frc.peekEntry(probe.argv, { env, bin: b, scope: probe.scope, ttlMs: tri.FRESH_MS });
      if (hit && hit.status === 0) return { ok: true, stdout: hit.stdout, ageMs: hit.ageMs };
    }
    if (env.FLEET_ADDRESS) {
      const envNoAddr = { ...env, FLEET_ADDRESS: '' };
      for (const b of bins) {
        const hit = frc.peekEntry(probe.argv, { env: envNoAddr, bin: b, scope: probe.scope, ttlMs: tri.FRESH_MS });
        if (hit && hit.status === 0) return { ok: true, stdout: hit.stdout, ageMs: hit.ageMs };
      }
    }
  }
  return { ok: false, why: 'cache_miss' };
}

function readPayload() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return null;
  }
  if (!raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function refillDir(sessionId) {
  const { liveBase } = require('./live-session-lib.js');
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  return path.join(liveBase(), 'subagent-refill', sanitizeSessionId(sessionId));
}

// 01M9KSDJETM: subagent child-ticket record. One file per running agent under `<refillDir>/child-task/`, holding the
// id of the child ticket PreToolUse opened (`fleet task open ... --parent <launch task>`). SubagentStop closes the
// ticket and drops the file; closeSession (SessionEnd / resume) comments the ticket open and drops the file, so an
// interrupted child stays visible on the list. Exported so hooks/lib/child-close.js shares this exact path.
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function childTaskDir(sessionId) {
  return path.join(refillDir(sessionId), 'child-task');
}

function writeChildTaskFile(sessionId, agentId, childTaskId) {
  if (typeof agentId !== 'string' || !SAFE_AGENT_ID_RE.test(agentId)) return;
  const file = path.join(childTaskDir(sessionId), agentId);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, childTaskId, { mode: 0o600 });
  } catch { /* fail soft: without the record there is nothing to close or comment later */ }
}

// SubagentStart/SubagentStop pairing for refill hints: a stop without its own start record gets no hint. The record
// lives under `<refillDir>/agent-start/<agent_id>`; an unsafe id is ignored and a write failure means no record.
function agentStartDir(sessionId) {
  return path.join(refillDir(sessionId), 'agent-start');
}

// Written to a temp name and renamed in, like the other state files here: a stop never sees an empty or
// half-written record, and a failed write cleans up its temp file instead of leaving one behind
// (01MAKJQ1K6MRMN5W46026M4FH0 refilladdr2).
function writeAgentStartRecord(sessionId, agentId) {
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !SAFE_AGENT_ID_RE.test(agentId)) return;
  const dir = agentStartDir(sessionId);
  const file = path.join(dir, agentId);
  let tmp = null;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${Date.now()}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    tmp = null;
  } catch {
    if (tmp) { try { fs.unlinkSync(tmp); } catch { /* best effort */ } }
    /* no record: the stop will skip only the refill hint */
  }
}

// The start record is single-use: only a successful delete counts as a launch record. Absent (already
// consumed by another stop) or undeletable, it is treated as no record: the caller skips only the refill
// hint and runs the rest of its cleanup as usual (01MAKJQ1K6MRMN5W46026M4FH0 refilladdr2).
function consumeAgentStartRecord(sessionId, agentId) {
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !SAFE_AGENT_ID_RE.test(agentId)) return false;
  const file = path.join(agentStartDir(sessionId), agentId);
  try {
    fs.unlinkSync(file);
  } catch {
    return false;
  }
  return true;
}

function audit(sessionId, line) {
  try {
    const sid = typeof sessionId === 'string' && sessionId ? sessionId : 'unknown';
    const file = path.join(refillDir(sid), 'audit.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // A plain-text note is wrapped with its time, so occurrences can be counted per release.
    const row = line.startsWith('{') ? line : JSON.stringify({ ts: new Date().toISOString(), note: line });
    fs.appendFileSync(file, `${row}\n`);
  } catch {
    /* fail open */
  }
}

// One JSON line per SubagentStop that reached a decision: live subagents, candidates, deficit, call and why.
function auditDecision(sessionId, now, fields) {
  audit(sessionId, JSON.stringify({ ts: new Date(now).toISOString(), ...fields }));
}

function readSuggested(dir, now) {
  const file = path.join(dir, 'suggested.json');
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  const ids = raw && raw.ids && typeof raw.ids === 'object' && !Array.isArray(raw.ids) ? raw.ids : {};
  const keep = {};
  const recent = new Set();
  for (const [id, ms] of Object.entries(ids)) {
    if (typeof ms === 'number' && now - ms < TEN_MIN_MS) {
      keep[id] = ms;
      recent.add(id);
    }
  }
  return { keep, recent };
}

function writeSuggested(dir, keep) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'suggested.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ids: keep })}\n`);
  fs.renameSync(tmp, file);
}

function writePending(dir, obj) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'pending.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  fs.renameSync(tmp, file);
}

function deletePending(dir) {
  try {
    fs.unlinkSync(path.join(dir, 'pending.json'));
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

// A SubagentStop that started earlier can finish its console query later. Only the
// newest claim may publish pending.json. Each attempt is its own directory
// stop.lock.N (exclusive mkdir of N+1). A holder releases by writing "done" into
// its own directory and never deletes a lock that might still be current. The
// highest N is free when it holds "done" or its mtime is older than
// STOP_LOCK_STALE_MS. Numbers are never removed, so none can be reused (ABA).
const STOP_LOCK_STALE_MS = 10000;
// Two waits plus floor-event (1.5s) and console (4s) must fit the 8s hook timeout.
const STOP_LOCK_WAIT_MS = 500;

function generationFile(dir) {
  return path.join(dir, 'stop-generation');
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function highestStopLock(dir) {
  let max = 0;
  for (const name of fs.readdirSync(dir)) {
    const match = /^stop\.lock\.(\d+)$/.exec(name);
    if (!match) continue;
    const n = Number(match[1]);
    if (n > max) max = n;
  }
  return max;
}

function stopLockFree(dir, n) {
  if (n === 0) return true;
  const lock = path.join(dir, `stop.lock.${n}`);
  if (fs.existsSync(path.join(lock, 'done'))) return true;
  let mtime = Date.now();
  try {
    mtime = fs.statSync(lock).mtimeMs;
  } catch (err) {
    if (err && err.code === 'ENOENT') return true;
    throw err;
  }
  return Date.now() - mtime > STOP_LOCK_STALE_MS;
}

function withStopLock(dir, fn) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STOP_LOCK_WAIT_MS;
  for (;;) {
    const n = highestStopLock(dir);
    if (stopLockFree(dir, n)) {
      const next = n + 1;
      const mine = path.join(dir, `stop.lock.${next}`);
      try {
        fs.mkdirSync(mine);
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err;
        if (Date.now() > deadline) return false;
        sleepMs(20);
        continue;
      }
      let ran = false;
      try {
        fn();
        ran = true;
      } finally {
        try { fs.writeFileSync(path.join(mine, 'done'), ''); } catch { /* released best-effort */ }
      }
      return ran;
    }
    if (Date.now() > deadline) return false;
    sleepMs(20);
  }
}

// Claim and delete are one critical section. Returns null when the lock cannot be taken (fail open).
function claimStopGeneration(dir) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const claimed = withStopLock(dir, () => {
    fs.writeFileSync(generationFile(dir), token);
    deletePending(dir);
    // This newer stop supersedes a refill an earlier one is still waiting to compute.
    try { fs.unlinkSync(dueFile(dir)); } catch { /* none waiting */ }
  });
  return claimed ? token : null;
}

// Re-read and write stay inside the lock, so a newer claim cannot land between them.
function publishPendingIfCurrent(dir, gen, pending, keep) {
  let published = false;
  withStopLock(dir, () => {
    let cur = '';
    try {
      cur = fs.readFileSync(generationFile(dir), 'utf8');
    } catch {
      return;
    }
    if (cur !== gen) return;
    writePending(dir, { ...pending, gen });
    if (Object.keys(keep).length) writeSuggested(dir, keep);
    published = true;
  });
  return published;
}

function writeDelivered(dir, obj) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'delivered.json');
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  fs.renameSync(tmp, file);
}

function noteFloor(sessionId, floor) {
  const floorRc = floor.error ? null : floor.status;
  if (floor.error || (floorRc !== 0 && floorRc !== 3)) {
    const why = floor.error && floor.error.code === 'ETIMEDOUT' ? 'timeout' : `rc ${floorRc}`;
    audit(sessionId, `floor-event ${why}`);
  }
}

// The floor read stays live (never cached) but honours the hub-down breaker: while it is open the read returns at once
// as a timeout (callers keep their 狀態未知 / fail-open paths), so a hung hub costs one budget per outage, not one per
// turn (R8). Writes (floor-event) keep runFleet and are never short-circuited.
function runFloor(binPath, args, timeoutMs, maxBuffer) {
  const breaker = require('../scripts/lib/fleet-hub-breaker.js');
  const g = breaker.begin(process.env, binPath);
  if (g.open) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } };
  // A probe gets the rest of the budget (runFleet applies it), up to 1.5 s, so a slow but alive hub closes the breaker.
  // Under a Stop / prompt budget the probe is bounded like any other read (R8: a probe that used the rest of the 1 s budget
  // made every Stop after a >=10 s turn cost ~1 s). Outside those events it may use up to 1.5 s.
  const r = runFleet(binPath, args, hookDeadline !== null ? HUB_READ_CAP_MS : (g.probe ? Math.min(timeoutMs, 1500) : timeoutMs), maxBuffer);
  // No spawn happened (the shared hook budget was already spent): that says nothing about the hub, so give a probe lock back.
  if (r.unspawned) breaker.release(process.env, binPath, g);
  else breaker.report(process.env, binPath, g, Boolean((r.error && r.error.code === 'ETIMEDOUT') || r.signal), hookDeadline !== null ? 'soft' : 'hard');
  return r;
}

function runFleet(binPath, args, timeoutMs, maxBuffer) {
  // Live reads (floor) share the Stop / UserPromptSubmit budget too; outside those events callMs is the plain cap.
  timeoutMs = callMs(timeoutMs);
  if (!(timeoutMs > 0)) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' }, unspawned: true };
  return spawnSync(binPath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

// The floor read stays live (review 01M9509FMS: a seat that just claimed or started a task must not see the
// pre-write floor for 20 s). Read-only hub list calls go through the shared short-TTL single-flight cache so every
// Stop / UserPromptSubmit does not re-pull the hub. Returns a spawnSync-shaped result; a failed read
// keeps its status/stdout/error so each caller's own 狀態未知 / fail-open path is unchanged.
function runFleetCached(binPath, args, timeoutMs, maxBuffer, okStatuses, scope) {
  timeoutMs = hubReadMs(timeoutMs);
  if (!(timeoutMs > 0)) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } };
  const r = require('../scripts/lib/fleet-read-cache.js').cachedFleetRead(args, { bin: binPath, timeoutMs, maxBuffer, okStatuses, scope, env: process.env, cut: hookDeadline !== null,
    // Outside Stop / prompt the probe may use up to 1.5 s so a slow but alive hub can close the breaker; under the hook
    // budget it is bounded by the same per-read cap (R8 per-event bar).
    probeCapMs: hookDeadline !== null ? HUB_READ_CAP_MS : callMs(1500) });
  if (r.ok) return { status: r.status, stdout: r.stdout, stderr: r.stderr || '' };
  const res = { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  if (r.why === 'timeout') res.error = { code: 'ETIMEDOUT' };
  else if (r.status === null || r.status === undefined) res.error = { code: r.why || 'error' };
  return res;
}

function seatStateFile(sessionId) {
  const { liveBase } = require('./live-session-lib.js');
  const { stateDirOf, sessionIdOf } = require('./context-budget-lib.js');
  return path.join(stateDirOf(liveBase()), `${sessionIdOf({ session_id: sessionId })}.json`);
}

function readSeatState(sessionId) {
  try {
    const st = JSON.parse(fs.readFileSync(seatStateFile(sessionId), 'utf8'));
    if (st && typeof st === 'object') return st;
  } catch { /* absent */ }
  return {};
}

function writeSeatState(sessionId, st) {
  const file = seatStateFile(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, file);
}

function pressureQueueFile(dir) {
  return path.join(dir, 'pressure-stop-queue.json');
}

function readPressureQueue(dir) {
  try {
    const q = JSON.parse(fs.readFileSync(pressureQueueFile(dir), 'utf8'));
    if (!q || !Array.isArray(q.ids)) return null;
    return q;
  } catch {
    return null;
  }
}

function queuePressureStops(dir, ids, throughMinute, now) {
  const prev = readPressureQueue(dir);
  const have = prev ? prev.ids.filter((id) => typeof id === 'string' && id) : [];
  const add = ids.filter((id) => !have.includes(id));
  if (!add.length) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(pressureQueueFile(dir), JSON.stringify({
    ids: have.concat(add),
    throughMinute,
    at_ms: now,
  }));
}

// Text sink per event (hook-slim C3). PreToolUse: collected and written once as additionalContext by flushContext().
// SubagentStop and Stop: a hint in the session's advisory queue, never stdout and never a block. PostToolUse (not
// registered any more, kept for other harnesses): additionalContext as before.
const contextLines = [];
function sendText(event, sessionId, text, key) {
  if (event === 'PreToolUse') { contextLines.push(text); return true; }
  if (event === 'PostToolUse') {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }));
    return true;
  }
  const r = require('./lib/tri-state.js').hint(process.env, { session: sessionId, gate: 'subagent-refill', text: `[可開工提醒] ${text}`, key });
  return r === 'queued' || r === 'deduped';
}
function flushContext() {
  if (!contextLines.length) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: contextLines.splice(0).join('\n') } }));
}

// appliedMinutes and stopped ids move after the sink accepted the line.
function emitQueuedPressureStop(sessionId, event = 'PostToolUse') {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const dir = refillDir(sessionId);
  const queued = readPressureQueue(dir);
  if (!queued) return;
  const ids = queued.ids.filter((id) => typeof id === 'string' && id);
  if (!ids.length) return;
  const text = ids.map((id) => `請停止 subagent ${id}（最晚開工的非 P0）`).join('\n');
  try {
    if (!sendText(event, sessionId, text, `pressure:${ids.join(',')}:${queued.at_ms}`)) return;
  } catch {
    return;
  }
  let prev = { since: queued.at_ms, appliedMinutes: 0, stopped: [] };
  try {
    const read = JSON.parse(fs.readFileSync(path.join(dir, 'pressure-high.json'), 'utf8'));
    if (read && typeof read === 'object') prev = read;
  } catch { /* stamp appears on the next high-band pass */ }
  const stopped = Array.isArray(prev.stopped) ? prev.stopped.filter((id) => typeof id === 'string' && id) : [];
  const merged = stopped.concat(ids.filter((id) => !stopped.includes(id)));
  const appliedMinutes = Number.isInteger(queued.throughMinute) ? queued.throughMinute : 0;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines = ids.map((id) => JSON.stringify({ at_ms: queued.at_ms, agent_id: id, through_minute: appliedMinutes }));
  fs.appendFileSync(path.join(dir, 'pressure-stops.jsonl'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, 'pressure-high.json'), JSON.stringify({
    since: Number.isInteger(prev.since) ? prev.since : queued.at_ms,
    appliedMinutes,
    stopped: merged,
  }));
  try { fs.unlinkSync(pressureQueueFile(dir)); } catch { /* already taken */ }
}

// Unreadable git status counts as dirty: a handoff needs a clean tree.
function treeDirty(cwd) {
  if (typeof cwd !== 'string' || !cwd) return true;
  try {
    const r = spawnSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8', timeout: 2000 });
    if (!r || r.error || r.status !== 0) return true;
    return String(r.stdout || '').trim() !== '';
  } catch {
    return true;
  }
}

// SubagentStop `background_tasks` is parent-scoped (evidence/2026-10-21-subagent-concurrency-advisory/07): it lists
// siblings and the stopping agent itself. An entry is this agent's own background work only when it is not finished,
// is not the agent, and its id appears in the agent's own transcript (the tool result that started it names the id).
// The id is searched across the whole transcript (up to 64 MB, read from the end in chunks): a long agent's launch line
// can sit far before its last 8 MB (01M96N3SFM: two gate-waiting agents were ended at 22:52Z 2026-12-06).
const BG_DONE = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'error']);
const BG_SCAN_MAX = 64 * 1024 * 1024;
const BG_CHUNK = 4 * 1024 * 1024;
function ownBackgroundCandidates(payload, agentId) {
  const tasks = Array.isArray(payload.background_tasks) ? payload.background_tasks : [];
  return tasks
    .filter((row) => row && typeof row.id === 'string' && row.id && row.id !== agentId && !BG_DONE.has(String(row.status || '')))
    .map((row) => row.id);
}
function ownBackgroundAlive(payload, agentId) {
  const ids = ownBackgroundCandidates(payload, agentId);
  if (!ids.length || typeof payload.agent_transcript_path !== 'string' || !payload.agent_transcript_path) return false;
  const overlap = Math.max(...ids.map((id) => Buffer.byteLength(id))) - 1;
  try {
    const fd = fs.openSync(payload.agent_transcript_path, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const floor = Math.max(0, size - BG_SCAN_MAX);
      let end = size;
      while (end > floor) {
        const start = Math.max(floor, end - BG_CHUNK);
        const stop = Math.min(size, end + overlap);
        const buf = Buffer.alloc(stop - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        const text = buf.toString('latin1');
        if (ids.some((id) => text.includes(id))) return true;
        end = start;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// Stop wake filter (Fleet-Task 01MAXF9Z2NBFTW2A8BVNQBMEDT): a SubagentStop cannot cancel the harness's
// own task-notification for the parent session (hook stdout on SubagentStop is subagent-scoped;
// hooks/_shared/hook-output.js), so this hook only controls the model-facing wake it still drives — the
// advisory queue handed to the parent on its next UserPromptSubmit (advisory-relay). Own background work
// still running silences that wake entirely; a [要處理] first line is the only wake this stop may queue.
const NEEDS_ACTION_PREFIX = '[要處理]';
function firstLineNeedsAction(payload) {
  const msg = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
  const first = msg.split(/\r?\n/, 1)[0] || '';
  return first.trimStart().startsWith(NEEDS_ACTION_PREFIX);
}

function onSubagentStop(payload) {
  const sessionId = payload.session_id;
  const agentId = payload.agent_id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;

  // Background-alive outranks the address cache: a stop with own work still running must wake the parent
  // 0 times, and the address skip below would otherwise fall through to main()'s deliver / pressure-stop.
  if (ownBackgroundAlive(payload, agentId)) {
    const now = Date.now();
    // The start record stays: this agent stops again when its background work ends, and that stop is the real one.
    auditDecision(sessionId, now, { alive: null, candidates: null, deficit: null, decision: 'skip', reason: 'background_alive', agent_id: agentId });
    require('./lib/wake-digest.js').logWake({ session: sessionId, hook: 'subagent-refill', kind: 'subagent_stop_background_alive', why: 'background_alive' });
    // Mark so main() skips the deliver / pressure-stop that follow onSubagentStop.
    payload.__background_alive = true;
    return;
  }
  const started = consumeAgentStartRecord(sessionId, agentId);
  const address = cachedOwnerAddress(sessionId);
  const needsAction = firstLineNeedsAction(payload);
  if (!address && !needsAction) {
    audit(sessionId, 'subagent-stop skipped address not cached');
    // The background refresh can look the address up; the refill is computed there.
    if (started && refillHintEnabled()) {
      const dir = refillDir(sessionId);
      const gen = claimStopGeneration(dir);
      if (gen) deferRefill(payload, gen, Date.now());
    }
    return;
  }

  const now = Date.now();
  // The stop's bookkeeping needs the cached address; a [要處理] stop without one skips it and still wakes
  // the main line below — the wake is independent of the owner-address cache (round-1 review).
  if (address) {
    // One line per child end sent, beside audit.jsonl (which keeps one line per stop): which background entries the
    // payload carried, so a wrong end can be traced to this hook or ruled out (01M96N3SFM).
    try {
      const bg = (Array.isArray(payload.background_tasks) ? payload.background_tasks : []).filter((r) => r && r.id !== agentId).map((r) => [r.id, r.type, r.status]);
      fs.mkdirSync(refillDir(sessionId), { recursive: true, mode: 0o700 });
      fs.appendFileSync(path.join(refillDir(sessionId), 'child-end.jsonl'), `${JSON.stringify({ ts: new Date(now).toISOString(), agent_id: agentId, bg, transcript: typeof payload.agent_transcript_path === 'string' && payload.agent_transcript_path !== '' })}\n`);
    } catch { /* diagnostics only */ }
    // Same outbox as child start, so an end never overtakes its queued start; sync send only for AUTOPILOT_WRITE_OUTBOX=0.
    const endArgs = require('./lib/child-close.js').endArgs({ address, sessionId, agentId, status: 'ok', now });
    if (!queueChildWrite(endArgs)) {
      if (process.env.AUTOPILOT_WRITE_OUTBOX === '0') noteFloor(sessionId, runFleet(fleetBin(), endArgs, 1500, 1024 * 1024));
      else audit(sessionId, 'child-end not queued');
    }
    // 01M9KSDJETM: the child ticket PreToolUse opened for this agent closes on a normal stop, in the same outbox so
    // the close never precedes its child end. The record file is dropped only once the close is queued or sent; a
    // close that could not be queued (outbox on but write failed) keeps the file so a later end path can comment it.
    if (SAFE_AGENT_ID_RE.test(agentId)) {
      const ctf = path.join(childTaskDir(sessionId), agentId);
      let childId = '';
      try { childId = fs.readFileSync(ctf, 'utf8').trim(); } catch { /* no record */ }
      if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(childId)) {
        const closeArgs = ['task', 'close', childId, '--note', `子代理結束 agent=${agentId}`];
        if (queueChildWrite(closeArgs) || process.env.AUTOPILOT_WRITE_OUTBOX === '0') {
          if (process.env.AUTOPILOT_WRITE_OUTBOX === '0') noteFloor(sessionId, runFleet(fleetBin(), closeArgs, 1500, 1024 * 1024));
          try { fs.unlinkSync(ctf); } catch { /* already gone */ }
        } else {
          audit(sessionId, 'child-task close not queued');
        }
      }
    }
  }
  // [要處理] first line: the one SubagentStop wake this hook may queue. Queueing after the child end and
  // child-task close (above) keeps the stop's bookkeeping intact; the hint itself is independent of the
  // refill-hint switch and of the cached owner address.
  if (needsAction) {
    // This stop's wake budget is spent here: main() must not deliver a pending refill or a queued
    // pressure stop for it either — only this action hint may wake the parent (round-1 review).
    payload.__needs_action = true;
    const text = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : '';
    const r = require('./lib/tri-state.js').hint(process.env, {
      session: sessionId,
      gate: 'subagent-refill',
      text: `[子代理 ${agentId}] ${text.slice(0, 2000)}`,
      key: `subagent-stop:${agentId}:${now}`,
    });
    if (r === 'queued' || r === 'deduped') {
      require('./lib/wake-digest.js').logWake({ session: sessionId, hook: 'subagent-refill', kind: 'subagent_stop', why: 'needs_action' });
    }
    return;
  }
  if (!refillHintEnabled()) return;
  if (!started) {
    audit(sessionId, `refill hint skipped no SubagentStart record agent=${agentId}`);
    return;
  }

  // Dropped up front, under the generation claim: a failed or older query must not
  // leave an earlier instruction, and must not republish over a newer conclusion.
  const dir = refillDir(sessionId);
  const gen = claimStopGeneration(dir);
  if (!gen) {
    auditDecision(sessionId, now, { alive: null, candidates: null, deficit: null, decision: 'skip', reason: 'lock_busy' });
    return;
  }

  const consoleRun = readCachedConsole(fleetBin(), address || sessionId);
  if (!consoleRun.ok) {
    audit(sessionId, `console ${consoleRun.why || 'cache_miss'}`);
    deferRefill(payload, gen, now);
    return;
  }
  computeRefill({ payload, sessionId, agentId, dir, gen, address, stdout: consoleRun.stdout, now, extra: {} });
}

// Decide what to suggest from one console read and publish it as pending.json. `extra` is merged into the record.
function computeRefill({ payload, sessionId, agentId, dir, gen, address, stdout, now, extra }) {
  let doc;
  try {
    doc = JSON.parse(stdout || '');
  } catch (err) {
    audit(sessionId, `console unparseable ${err.message}`);
    return;
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lines) || !Array.isArray(doc.seats)) {
    audit(sessionId, 'console missing lines or seats');
    return;
  }

  const member = address.slice(address.lastIndexOf('/') + 1);
  const found = findConsoleLine(doc, address, member);
  if (!found.line) {
    audit(sessionId, found.why || `console line ambiguous ${member}`);
    return;
  }
  const line = found.line;
  const seat = doc.seats.find((row) => row && row.seat === address);
  if (!seat || !Array.isArray(seat.subagents) || !Array.isArray(line.open)) {
    audit(sessionId, 'console missing line, seat, open or subagents');
    return;
  }

  const { keep, recent } = readSuggested(dir, now);
  const running = seat.subagents.filter((row) => row && row.state === 'running' && row.agent_id !== agentId);
  // Subagents carry only a free-text description, so a task counts as covered when a live one names its id.
  const described = running.map((row) => String(row.description || '')).join('\n');
  // 01MAKJQ1K6MRMN5W46026M4FH0 (refilladdr2): a ticket whose owner is written as another seat is never a candidate
  // for this seat, no matter which console line it is listed on: the foreign ids come from every line's open and
  // ready rows (rowOwner + sameSeat). A second row for the same ticket without an owner is excluded the same way,
  // by id — the tasks, ready and transcript-sourced candidates are all filtered against this set.
  const foreignIds = new Set();
  for (const row of doc.lines) {
    if (!row || typeof row !== 'object') continue;
    const listed = [...(Array.isArray(row.open) ? row.open : []), ...(Array.isArray(row.ready) ? row.ready : [])];
    for (const r of listed) {
      if (!r || typeof r !== 'object') continue;
      const owner = rowOwner(r);
      if (!owner || sameSeat(owner, address)) continue;
      const id = typeof r.task_id === 'string' ? r.task_id : (typeof r.id === 'string' ? r.id : '');
      if (id) foreignIds.add(id);
    }
  }
  const tasks = line.open.filter((row) => {
    if (!row || typeof row.task_id !== 'string' || !row.task_id) return false;
    if (row.state !== 'open' && row.state !== 'queued' && row.state !== 'running') return false;
    if (row.waiting_on || row.blocked_on) return false;
    if (foreignOwnedRow(row, address) || foreignIds.has(row.task_id)) return false;
    return true;
  });
  const ready = (Array.isArray(line.ready) ? line.ready : [])
    .filter((row) => row && typeof row.id === 'string' && row.id && !foreignOwnedRow(row, address) && !foreignIds.has(row.id))
    .map((row) => ({ task_id: row.id, title: row.title, kind: 'ready' }));
  const seen = new Set();
  const candidates = [...tasks.filter((row) => !described.includes(row.task_id)), ...ready].filter((row) => {
    if (seen.has(row.task_id)) return false;
    seen.add(row.task_id);
    return true;
  });
  let deficit = tasks.length + ready.length - running.length;
  let pick = candidates.find((row) => !recent.has(row.task_id));
  // Backlog digestion: a fresh [fill] block on the wake brief lists exactly the tasks to open, one worker each.
  let fillIds = null;
  const fill = fillFromTranscript(payload.transcript_path, now);
  if (fill) {
    const uncovered = fill.tasks.filter((row) => !described.includes(row.task_id) && !foreignIds.has(row.task_id));
    const fresh = uncovered.filter((row) => !recent.has(row.task_id));
    candidates.length = 0;
    candidates.push(...uncovered);
    deficit = uncovered.length;
    pick = fresh[0];
    fillIds = fresh.map((row) => ({ task_id: row.task_id, title: row.title }));
  }
  try {
    const seatDispatch = require('../scripts/lib/seat-dispatch');
    if (seatDispatch.enabled(process.env)) {
      const nonP0 = running.filter((row) => row && row.priority !== 'P0').length;
      const measured = seatDispatch.hostBand({ env: process.env, platform: process.platform });
      if (measured.warning) process.stderr.write(`${measured.warning}\n`);
      const band = measured.band;
      const stamp = path.join(dir, 'pressure-high.json');
      let shrinkMinutes = 0;
      let appliedMinutes = 0;
      let stoppedIds = [];
      let highSince = now;
      if (band === 'high') {
        let since = now;
        try {
          const prev = JSON.parse(fs.readFileSync(stamp, 'utf8'));
          if (Number.isInteger(prev.since)) since = prev.since;
          if (Number.isInteger(prev.appliedMinutes)) appliedMinutes = prev.appliedMinutes;
          if (Array.isArray(prev.stopped)) stoppedIds = prev.stopped.filter((id) => typeof id === 'string' && id);
        } catch { /* first minute of this high band */ }
        shrinkMinutes = Math.max(0, Math.floor((now - since) / 60000));
        highSince = since;
      } else {
        try { fs.unlinkSync(stamp); } catch { /* no stamp */ }
      }
      const runningRows = running.map((row) => ({
        id: row && row.agent_id,
        priority: row && row.priority,
        startedMs: row && Number.isInteger(row.started_ms) ? row.started_ms : null,
      }));
      const lim = seatDispatch.loadLimit({ band, runningNonP0: nonP0, shrinkMinutes, running: runningRows });
      const queued = band === 'high' ? readPressureQueue(dir) : null;
      const queuedIds = queued ? queued.ids.filter((id) => typeof id === 'string' && id) : [];
      const dueStops = band === 'high' ? Math.max(0, shrinkMinutes - appliedMinutes - queuedIds.length) : 0;
      if (dueStops > 0 && lim.stopAgentId) {
        const newly = [];
        const pool = runningRows.filter((row) => row && row.priority !== 'P0' && Number.isInteger(row.startedMs) && row.id);
        for (let i = 0; i < dueStops; i += 1) {
          const left = pool.filter((row) => !stoppedIds.includes(row.id) && !queuedIds.includes(row.id) && !newly.includes(row.id));
          // Reverse of the fill order: lowest priority (unset first), then latest-started.
          left.sort((a, b) => (priorityRank(b.priority) - priorityRank(a.priority)) || (b.startedMs - a.startedMs));
          if (!left.length) break;
          newly.push(left[0].id);
        }
        if (!newly.length && !newly.includes(lim.stopAgentId) && !stoppedIds.includes(lim.stopAgentId) && !queuedIds.includes(lim.stopAgentId)) newly.unshift(lim.stopAgentId);
        if (newly.length) queuePressureStops(dir, newly, shrinkMinutes, now);
      }
      if (band === 'high') {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(stamp, JSON.stringify({ since: highSince, appliedMinutes, stopped: stoppedIds }));
      }
      const st = readSeatState(sessionId);
      const tokens = Number.isFinite(Number(st.lastContext)) ? Number(st.lastContext) : 0;
      if (!Number.isInteger(st.seatStartedAt)) st.seatStartedAt = now;
      const ageMs = now - st.seatStartedAt;
      const taskCount = Number.isInteger(st.seatTaskCount) ? st.seatTaskCount : (tasks.length + ready.length);
      st.seatClock = seatDispatch.clockRotation({ enabled: true, ageMs, taskCount });
      writeSeatState(sessionId, st);
      const priorityOf = new Map();
      for (const row of tasks) if (row && row.task_id && row.priority) priorityOf.set(row.task_id, row.priority);
      for (const row of ready) if (row && row.task_id && row.priority && !priorityOf.has(row.task_id)) priorityOf.set(row.task_id, row.priority);
      const tagged = candidates.map((row) => {
        const priority = row.priority || priorityOf.get(row.task_id);
        return priority ? { ...row, priority } : row;
      });
      const inflight = running.map((row) => ({
        task_id: row && row.task_id,
        worktree: row && row.worktree,
        progress: row && row.progress,
      }));
      const dirty = tokens >= seatDispatch.HANDOFF_TOKENS ? treeDirty(payload.cwd) : false;
      const gateOf = (priority) => seatDispatch.contextGate({
        enabled: true, tokens, priority, dirty, inflight,
      });
      const lineGate = gateOf('normal');
      const handingOff = lineGate.action === 'resume';
      const gated = tagged.filter((row) => {
        if (handingOff) return row.priority === 'P0';
        return gateOf(row.priority === 'P0' ? 'P0' : 'normal').admit;
      });
      let used = nonP0;
      const admitted = [];
      for (const row of gated) {
        const priority = row.priority === 'P0' ? 'P0' : 'normal';
        const one = seatDispatch.slotDecision({
          enabled: true, S: null, P: null, L: lim.L, runningNonP0: used, priority,
        });
        if (!one.applied || !one.allow) continue;
        admitted.push(row);
        if (priority !== 'P0') used += 1;
      }
      // A ready P0 has no verified checkpoint and is not on the resume list.
      // This decision only admits it. A later decision rebuilds resume ids after
      // every running agent, including that P0, has a checkpoint.
      if (handingOff && !admitted.some((row) => row.priority === 'P0')) {
        const resumeTaskIds = lineGate.resumeTaskIds.filter((id) => typeof id === 'string' && id);
        const published = publishPendingIfCurrent(dir, gen, {
          task_id: resumeTaskIds[0] || 'handoff',
          title: '交接',
          kind: 'handoff',
          deficit: resumeTaskIds.length,
          resume_task_ids: resumeTaskIds,
          p0_task_ids: [],
          p0_titles: [],
          at_ms: now,
          ...extra,
        }, keep);
        auditDecision(sessionId, now, {
          alive: running.length,
          candidates: 0,
          deficit: resumeTaskIds.length,
          decision: published ? 'refill' : 'skip',
          reason: published ? 'handoff' : 'superseded',
        });
        return;
      }
      candidates.length = 0;
      candidates.push(...admitted);
      if (fillIds) {
        const allow = new Set(admitted.map((row) => row.task_id));
        fillIds = fillIds.filter((row) => allow.has(row.task_id));
      }
      deficit = admitted.length;
      pick = admitted.find((row) => !recent.has(row.task_id));
      if (fillIds) pick = fillIds.find((row) => !recent.has(row.task_id));
    }
  } catch { /* seat cap is fail-open */ }
  let decision = 'skip';
  let reason = 'no_candidates';
  if (candidates.length) reason = deficit > 0 ? 'already_suggested' : 'no_deficit';
  if (deficit > 0 && pick) {
    const published = publishPendingIfCurrent(dir, gen, {
      task_id: pick.task_id,
      title: typeof pick.title === 'string' ? pick.title : '',
      deficit,
      at_ms: now,
      ...(fillIds ? { kind: 'fill', fill_ids: fillIds.map((row) => row.task_id), fill_titles: fillIds.map((row) => row.title) } : {}),
      ...(!fillIds && pick.kind ? { kind: pick.kind } : {}),
      ...extra,
    }, keep);
    decision = published ? 'refill' : 'skip';
    reason = published ? 'picked' : 'superseded';
  }
  auditDecision(sessionId, now, { alive: running.length, candidates: candidates.length, deficit, decision, reason });
}

// A stop that cannot compute (no fresh console cache, or no cached address) leaves refill-due.json and starts one
// detached refresh; the stop itself never waits on fleet. The refresh computes and publishes pending.json marked
// `deferred`, which the next PreToolUse(Agent|Task) or UserPromptSubmit (advisory-relay) hands over once. A marker
// that is still there at such an opportunity (refresh failed) restarts the refresh, until it is ten minutes old.
const REFRESH_RETRY_MS = 10 * 1000;

function dueFile(dir) {
  return path.join(dir, 'refill-due.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Every write and claim of the marker happens under the stop lock, next to the generation it belongs to.
function deferRefill(payload, gen, now) {
  const sessionId = payload.session_id;
  try {
    const dir = refillDir(sessionId);
    let written = false;
    withStopLock(dir, () => {
      // A newer stop already claimed the generation: its marker or result must not be overwritten.
      if (fs.readFileSync(generationFile(dir), 'utf8') !== gen) return;
      const tmp = `${dueFile(dir)}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify({ at_ms: now, gen, agent_id: payload.agent_id, transcript_path: payload.transcript_path, cwd: payload.cwd })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, dueFile(dir));
      written = true;
    });
    if (written) spawnRefresh(sessionId);
  } catch (err) {
    audit(sessionId, `refill defer failed ${err.message}`);
  }
}

// Takes the marker only while it still belongs to `gen`, the one the console read was started for. A newer marker
// stays for the refresh its own stop started.
function claimDue(dir, gen) {
  let due = null;
  withStopLock(dir, () => {
    const cur = readJson(dueFile(dir));
    if (!cur || cur.gen !== gen) return;
    fs.unlinkSync(dueFile(dir));
    due = cur;
  });
  return due;
}

function spawnRefresh(sessionId) {
  fs.writeFileSync(path.join(refillDir(sessionId), 'refresh.mark'), '');
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [__filename, '--refill-refresh', sessionId], { detached: true, stdio: 'ignore' }); // environment inherited
  child.on('error', () => { /* the next delivery opportunity retries */ });
  child.unref();
}

function retryDeferred(sessionId) {
  const dir = refillDir(sessionId);
  const due = readJson(dueFile(dir));
  if (!due) return;
  if (!(Date.now() - due.at_ms < TEN_MIN_MS)) {
    claimDue(dir, due.gen);
    return;
  }
  try { if (Date.now() - fs.statSync(path.join(dir, 'refresh.mark')).mtimeMs < REFRESH_RETRY_MS) return; } catch { /* none yet */ }
  spawnRefresh(sessionId);
}

function refillRefreshMain(sessionId) {
  if (!sessionId || disabled() || !refillHintEnabled()) return;
  const dir = refillDir(sessionId);
  // Read before the console: the result may only be used for the stop that was waiting when the read began.
  const waiting = readJson(dueFile(dir));
  if (!waiting) return;
  let address = cachedOwnerAddress(sessionId);
  if (!address) {
    const r = require('../scripts/lib/fleet-task.js').whoamiSession(sessionId, { binPath: fleetBin(), timeoutMs: 10000 });
    address = r.ok ? r.address : null;
  }
  if (!address) { audit(sessionId, 'refill refresh skipped address unresolved'); return; }
  const res = runConsole(fleetBin(), address, 15000);
  if (res.error || res.status !== 0) { audit(sessionId, `refill refresh console failed ${res.error ? res.error.code : `rc ${res.status}`}`); return; }
  const due = claimDue(dir, waiting.gen);
  const now = Date.now();
  if (!due || !(now - due.at_ms < TEN_MIN_MS)) return;
  const payload = { session_id: sessionId, agent_id: due.agent_id, transcript_path: due.transcript_path, cwd: due.cwd };
  computeRefill({ payload, sessionId, agentId: due.agent_id, dir, gen: due.gen, address, stdout: res.stdout, now, extra: { deferred: true } });
  emitQueuedPressureStop(sessionId, 'SubagentStop');
}

// UserPromptSubmit, called in-process by advisory-relay before it drains the queue. Only a deferred record is
// handled here; a record a SubagentStop computed itself was queued by that stop.
function relayDeferredRefill(payload) {
  const sessionId = payload && payload.session_id;
  if (typeof sessionId !== 'string' || !sessionId || payload.agent_id) return;
  if (disabled() || !refillHintEnabled()) return;
  retryDeferred(sessionId);
  let pending = null;
  try { pending = JSON.parse(fs.readFileSync(path.join(refillDir(sessionId), 'pending.json'), 'utf8')); } catch { return; }
  if (pending && pending.deferred === true) deliver(payload, 'UserPromptSubmit');
}

function fillFromTranscript(transcriptPath, now) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  try {
    const { latestFromTranscript } = require('../scripts/lib/fill-block.js');
    const block = latestFromTranscript(transcriptPath, { now });
    return block && !block.braked && block.tasks.length ? block : null;
  } catch {
    return null;
  }
}

const dispatchRule = '子代理上限 8，只為可開工的工作開，不補滿，沒有每回合補單閘。';

function textFor(pending) {
  if (pending.kind === 'handoff') {
    const ids = Array.isArray(pending.resume_task_ids) ? pending.resume_task_ids.filter((id) => typeof id === 'string' && id) : [];
    const list = ids.length ? ids.join('、') : '（無在飛單）';
    const p0ids = Array.isArray(pending.p0_task_ids) ? pending.p0_task_ids.filter((id) => typeof id === 'string' && id) : [];
    const p0titles = Array.isArray(pending.p0_titles) ? pending.p0_titles : [];
    const p0list = p0ids.map((id, i) => `${id}（${String(p0titles[i] || '').slice(0, 60)}）`).join('、');
    const p0line = p0ids.length ? `優先確認可開工的 P0 單：${p0list}。` : '';
    return `${p0line}上下文已達交接線。請用 scripts/handoff-note.js 交接。交接後依單號接回：${list}。不要中斷仍健康的子代理。`;
  }
  if (pending.kind === 'fill') {
    const ids = Array.isArray(pending.fill_ids) ? pending.fill_ids : [];
    const titles = Array.isArray(pending.fill_titles) ? pending.fill_titles : [];
    const list = ids.map((id, i) => `${id}（${String(titles[i] || '').slice(0, 60)}；brief 開頭 Fleet-Task: ${id}）`).join('、');
    return `${dispatchRule} [fill] 可開工清單：${list}。`;
  }
  const title = String(pending.title || '').slice(0, 80);
  if (pending.kind === 'ready') {
    return `${dispatchRule} backlog READY 候選單 ${pending.task_id}（${title}）。`;
  }
  return `${dispatchRule} 候選單 ${pending.task_id}（${title}）。新子代理的 brief 開頭帶 Fleet-Task: ${pending.task_id}。`;
}

// One file per queued launch: enqueue is a single exclusive create and pop is a single rename, so
// concurrent hooks never read-modify-write the same bytes and two pops can never take the same row.
function pendingStartDir(dir) {
  return path.join(dir, 'pending-start');
}

function enqueuePendingStart(sessionId, taskId, toolUseId, childTaskId) {
  const qdir = pendingStartDir(refillDir(sessionId));
  fs.mkdirSync(qdir, { recursive: true, mode: 0o700 });
  const at = Date.now();
  const name = `${String(at).padStart(15, '0')}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`;
  const tool = typeof toolUseId === 'string' && toolUseId ? toolUseId : null;
  const child = typeof childTaskId === 'string' && childTaskId ? childTaskId : null;
  // Written under a name the queue scan ignores, then renamed in: a pop never sees a half-written row.
  const tmp = path.join(qdir, `.tmp-${name}`);
  fs.writeFileSync(tmp, JSON.stringify({ at_ms: at, task_id: taskId || null, tool_use_id: tool, child_task_id: child }), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, path.join(qdir, name));
}

function pendingStartNames(dir) {
  const qdir = pendingStartDir(dir);
  try {
    return { qdir, names: fs.readdirSync(qdir).filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort() };
  } catch {
    return { qdir, names: [] };
  }
}

function claimQueueFile(file) {
  const claim = `${file}.claim-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(file, claim);
    return claim;
  } catch {
    return null;
  }
}

function readClaimedRow(claim) {
  let row = null;
  try { row = JSON.parse(fs.readFileSync(claim, 'utf8')); } catch { /* torn row */ }
  try { fs.unlinkSync(claim); } catch { /* gone */ }
  return row;
}

function rowFresh(row, now) {
  return !!(row && typeof row.at_ms === 'number' && now - row.at_ms < DELIVERED_TTL_MS);
}

// prefer.tool_use_id, else prefer.task_id, else the single fresh row. A selective pop never
// takes a different launch's row. Several fresh rows and no id are ambiguous: leave them
// until a start names one. Stale rows are dropped as they are visited.
function popPendingStart(dir, now, prefer) {
  const wantTool = prefer && typeof prefer.tool_use_id === 'string' ? prefer.tool_use_id : '';
  const wantTask = prefer && typeof prefer.task_id === 'string' ? prefer.task_id : '';
  const selective = !!(wantTool || wantTask);
  const { qdir, names } = pendingStartNames(dir);
  const fresh = [];
  for (const name of names) {
    const file = path.join(qdir, name);
    let peek = null;
    try { peek = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!rowFresh(peek, now)) {
      const claim = claimQueueFile(file);
      if (claim) readClaimedRow(claim);
      continue;
    }
    if (selective) {
      const tool = typeof peek.tool_use_id === 'string' ? peek.tool_use_id : '';
      const task = typeof peek.task_id === 'string' ? peek.task_id : '';
      if (wantTool) {
        if (tool !== wantTool) continue;
      } else if (task !== wantTask) continue;
    }
    fresh.push(name);
  }
  if (!selective && fresh.length !== 1) return null;
  for (const name of fresh) {
    const claim = claimQueueFile(path.join(qdir, name));
    if (!claim) continue;
    const row = readClaimedRow(claim);
    if (rowFresh(row, now)) return row;
  }
  return null;
}

// One failed Agent/Task launch. tool_use_id wins; otherwise the oldest row with that task id.
function retirePendingStart(sessionId, prefer) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  popPendingStart(refillDir(sessionId), Date.now(), prefer || {});
}



function markerTaskId(sessionId) {
  try {
    const { readSessionRecord } = require('../scripts/session-mode.js');
    const { isValidTaskId } = require('../scripts/lib/fleet-task-ref.js');
    const rec = readSessionRecord(sessionId);
    const id = rec && typeof rec.fleet_task_id === 'string' ? rec.fleet_task_id.trim() : '';
    return isValidTaskId(id) ? id : null;
  } catch {
    return null;
  }
}

// Seat address without a fleet process: FLEET_ADDRESS, else the identity cache that a SessionStart / PreToolUse whoami
// already filled. Null when neither has it (the caller skips; nothing is spawned to find out).
function cachedOwnerAddress(sessionId) {
  const env = (process.env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  if (/^[^/\s]+\/[^/\s]+\/[^/\s]+$/.test(env)) return env;
  try {
    const sid = String(sessionId || process.env.CLAUDE_CODE_SESSION_ID || '').trim();
    if (!sid) return null;
    return require('../scripts/lib/fleet-identity-cache.js').get(process.env, sid, fleetBin()) || null;
  } catch { return null; }
}

// `fleet child start|end` through the write outbox: the hook appends one row and returns; the detached drainer sends
// rows in order. Returns true when queued. With the outbox off (AUTOPILOT_WRITE_OUTBOX=0, the documented rollback
// switch) the caller sends synchronously as before.
function queueChildWrite(args) {
  try {
    return require('../scripts/lib/fleet-write-outbox.js').enqueue({ bin: fleetBin(), argv: args }).ok === true;
  } catch { return false; }
}

function reportChildStart(sessionId, agentId, taskId, now) {
  const address = cachedOwnerAddress(sessionId);
  if (!address) { audit(sessionId, 'child-start skipped address not cached'); return; }
  const args = require('./lib/child-close.js').startArgs({ address, sessionId, agentId, taskId, now });
  if (queueChildWrite(args)) return;
  if (process.env.AUTOPILOT_WRITE_OUTBOX === '0') { noteFloor(sessionId, runFleet(fleetBin(), args, 1500, 1024 * 1024)); return; }
  audit(sessionId, 'child-start not queued');
}

function stopFillFile(sessionId) {
  return path.join(refillDir(sessionId), 'stop-fill.json');
}

function readStopFill(sessionId) {
  try {
    const v = JSON.parse(fs.readFileSync(stopFillFile(sessionId), 'utf8'));
    const blocks = v && Number.isInteger(v.blocks) && v.blocks > 0 ? v.blocks : 0;
    const lastGap = v && Number.isInteger(v.lastGap) ? v.lastGap : null;
    const lastRunning = v && Number.isInteger(v.lastRunning) && v.lastRunning >= 0 ? v.lastRunning : null;
    return {
      launched: !!(v && v.launched === true),
      blocks,
      lastGap,
      lastRunning,
      stalled: !!(v && v.stalled === true),
    };
  } catch {
    return { launched: false, blocks: 0, lastGap: null, lastRunning: null, stalled: false };
  }
}

function writeStopFill(sessionId, obj) {
  const dir = refillDir(sessionId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = stopFillFile(sessionId);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
  fs.renameSync(tmp, file);
}

function resetStopFill(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  try { writeStopFill(sessionId, { launched: false, blocks: 0 }); } catch { /* fail open */ }
}

function setLaunched(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  try {
    const cur = readStopFill(sessionId);
    if (cur.launched) return;
    writeStopFill(sessionId, {
      launched: true, blocks: cur.blocks, lastGap: cur.lastGap, lastRunning: cur.lastRunning, stalled: cur.stalled,
    });
  } catch { /* fail open */ }
}

function floorSeats(doc) {
  const seats = [];
  if (doc && Array.isArray(doc.seats)) seats.push(...doc.seats);
  if (doc && Array.isArray(doc.couriers)) {
    for (const c of doc.couriers) {
      if (c && Array.isArray(c.seats)) seats.push(...c.seats);
    }
  }
  return seats;
}

function ownSeat(doc, address) {
  const seats = floorSeats(doc).filter((row) => row && typeof row.seat === 'string');
  const full = seats.find((row) => row.seat === address);
  if (full) return full;
  const member = address.slice(address.lastIndexOf('/') + 1);
  const shorts = seats.filter((row) => row.seat === member);
  return shorts.length === 1 ? shorts[0] : null;
}

function taskList(doc) {
  if (Array.isArray(doc)) return doc;
  if (doc && Array.isArray(doc.tasks)) return doc.tasks;
  return null;
}

function taskState(row) {
  return String((row && (row.state || row.status)) || '').toLowerCase();
}

function isStartableTask(row, map, me) {
  const st = taskState(row);
  if (st !== 'running' && st !== 'queued') return false;
  if (hubHolds(row, me)) return false;
  if (foreignLiveWait(rowWaitingOn(row), map, me)) return false;
  return true;
}

// Live hub rows carry `ball_holder`: another seat's address (ns/courier/member) means the ball is theirs;
// '', null, or a non-seat holder (timer:..., train:...) is not a hand-off. Legacy `ball` ('self'/other) stays
// as a fallback for old fixtures. result_reported is already handed in.
function hubHolds(row, me) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.ball_holder === 'string' && row.ball_holder.trim() !== '') {
    const holder = row.ball_holder.trim();
    if (holder.indexOf('/') >= 0 && me) return !sameSeat(holder, me);
  } else if (typeof row.ball === 'string' && row.ball.trim() !== '') {
    return row.ball.trim() !== 'self';
  }
  return taskState(row) === 'result_reported';
}

// The seat that owns a hub row: live rows carry `assignee_addr`; `owner` is the legacy name.
function rowOwner(row) {
  if (!row) return '';
  if (typeof row.assignee_addr === 'string' && row.assignee_addr) return row.assignee_addr;
  return typeof row.owner === 'string' ? row.owner : '';
}

function hubById(rows) {
  const map = new Map();
  for (const row of rows) {
    const id = row && (typeof row.task_id === 'string' ? row.task_id : row.id);
    if (typeof id === 'string' && id) map.set(id, row);
  }
  return map;
}

const TASK_WAIT = /^task:([A-Za-z0-9]{20,32})(?:@merged)?$/i;
const ENDED_TASK = new Set(['done', 'accepted', 'cancelled', 'canceled', 'rejected', 'failed', 'declined', 'closed', 'result_reported', 'dropped']);

const FULL_ADDR_RE = /^[^/\s]+\/[^/\s]+\/[^/\s]+$/;
const LINE_ADDR_FIELDS = ['lead', 'line_addr', 'line_address', 'address', 'addr', 'seat_addr', 'seat_address', 'seat'];

// A console line may carry its full seat address (fleet's `lead`). Short `line_id` alone is usable only when both
// the line and the seat are unambiguous; otherwise the stop names nobody and audits why.
function lineFullAddress(row) {
  if (!row || typeof row !== 'object') return '';
  for (const key of ['line_id', ...LINE_ADDR_FIELDS]) {
    const v = row[key];
    if (typeof v !== 'string') continue;
    const addr = v.trim().replace(/@.*$/, '');
    if (FULL_ADDR_RE.test(addr)) return addr;
  }
  return '';
}

function findConsoleLine(doc, address, member) {
  const me = String(address || '').trim().replace(/@.*$/, '');
  const lines = doc.lines.filter((row) => row && typeof row === 'object');
  const full = lines.filter((row) => {
    const addr = lineFullAddress(row);
    return addr !== '' && addr === me;
  });
  if (full.length === 1) return { line: full[0], why: null };
  if (full.length > 1) return { line: null, why: `console line ambiguous duplicate ${me}` };
  const sameName = lines.filter((row) => row.line_id === member);
  const shortOnly = sameName.filter((row) => !lineFullAddress(row));
  const seats = doc.seats.filter((row) => row && typeof row.seat === 'string'
    && row.seat.trim().replace(/@.*$/, '').slice(row.seat.trim().replace(/@.*$/, '').lastIndexOf('/') + 1) === member);
  if (sameName.length === 1 && shortOnly.length === 1 && seats.length === 1) return { line: shortOnly[0], why: null };
  return { line: null, why: `console line ambiguous ${member}` };
}

// A listed row owned by another full seat is never a refill candidate for this seat.
function foreignOwnedRow(row, address) {
  const owner = rowOwner(row);
  return !!owner && !sameSeat(owner, address);
}

function sameSeat(owner, me) {
  if (typeof owner !== 'string' || typeof me !== 'string' || !owner || !me) return false;
  if (owner === me) return true;
  // A hub holder may carry the session generation (ns/courier/member@gen); me never does (review of a9cb6d5314).
  owner = owner.replace(/@[^/]*$/, ''); me = me.replace(/@[^/]*$/, '');
  if (owner === me) return true;
  const om = owner.slice(owner.lastIndexOf('/') + 1);
  const mm = me.slice(me.lastIndexOf('/') + 1);
  return om === mm && (owner.indexOf('/') < 0 || me.indexOf('/') < 0);
}

// The only waiting_on that drops a startable row: task:<id> or task:<id>@merged, and that
// id is in the same hub batch, owned by another seat, and not waiting or ended.
function foreignLiveWait(waitingOn, map, me) {
  if (typeof waitingOn !== 'string' || !map) return false;
  const m = TASK_WAIT.exec(waitingOn.trim());
  if (!m) return false;
  const target = map.get(m[1]);
  if (!target) return false;
  const st = taskState(target);
  if (!st || st === 'waiting' || ENDED_TASK.has(st)) return false;
  const owner = rowOwner(target);
  if (!owner || sameSeat(owner, me)) return false;
  return true;
}

function rowWaitingOn(row) {
  return row && typeof row.waiting_on === 'string' ? row.waiting_on : '';
}

// Fill order for the non-P0 tasks a refill line names: P0 first, then P1 > P2 > P3 > unset; same priority:
// higher fan_in first, then older created_at first. Priority, fan_in and created_at come from the hub row
// (`fleet tasks --all --json`); the floor startable_tasks row carries none of them. A missing field sorts last.
const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };
function priorityRank(priority) {
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, priority) ? PRIORITY_RANK[priority] : 4;
}

// Live hub rows have no fan_in key (census of 1006 rows, 2026-12-06): derive it as the number of open hub rows
// whose waiting_on is task:<id>. An explicit numeric fan_in (legacy fixtures) still wins.
function derivedFanIn(hubRows) {
  const counts = new Map();
  for (const row of hubRows) {
    if (!row || ENDED_TASK.has(taskState(row))) continue;
    const m = TASK_WAIT.exec(rowWaitingOn(row).trim());
    if (m) counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  return counts;
}

function orderByPriority(rows, hubRows) {
  const map = Array.isArray(hubRows) ? hubById(hubRows) : null;
  const derived = Array.isArray(hubRows) ? derivedFanIn(hubRows) : null;
  const keyed = rows.map((row, i) => {
    const hub = map ? map.get(row.task_id) : null;
    const priority = (hub && hub.priority) || row.priority || '';
    const fanIn = hub && Number.isFinite(hub.fan_in) ? hub.fan_in : (Number.isFinite(row.fan_in) ? row.fan_in : ((derived && derived.get(row.task_id)) || 0));
    const created = Date.parse((hub && hub.created_at) || row.created_at || '');
    return { row: { ...row, priority }, i, fanIn, created: Number.isFinite(created) ? created : Infinity };
  });
  keyed.sort((a, b) => (priorityRank(a.row.priority) - priorityRank(b.row.priority))
    || (b.fanIn - a.fanIn)
    || (a.created === b.created ? 0 : (a.created < b.created ? -1 : 1))
    || (a.i - b.i));
  return keyed.map((k) => k.row);
}

function priorityLabel(row) {
  return `(${Object.prototype.hasOwnProperty.call(PRIORITY_RANK, row.priority) ? row.priority : '未設'})`;
}

function dropHubHeld(listed, hubRows, me) {
  const map = Array.isArray(hubRows) ? hubById(hubRows) : null;
  return listed.filter((row) => {
    const hub = map ? map.get(row.task_id) : null;
    if (hubHolds(hub, me)) return false;
    if (foreignLiveWait(rowWaitingOn(hub) || rowWaitingOn(row), map, me)) return false;
    return true;
  });
}

function noteIncompleteHub(sessionId) {
  audit(sessionId, JSON.stringify({ ts: new Date().toISOString(), decision: 'incomplete', reason: 'hub rc 3, counts readable' }));
  try { process.stderr.write('subagent-refill: 清單不完整，以 counts 為準\n'); } catch { /* diagnostic only */ }
}

// Live hub table. A truncated or failed read is degraded and must not reuse an older startable judgment.
const HUB_TASKS_ARGV = ['tasks', '--all', '--json'];
const HUB_MAX_BUFFER = 64 * 1024 * 1024;

// Exit 3 means the list is incomplete (hub cap), not unreadable; exit 4 means the source could not be read.
// An incomplete list is judged from `fleet task count --json` when that reads: the rows that did arrive still
// drop hub-held tasks, the rest follow the floor's own startable list. Anything else stays degraded.
const HUB_COUNT_ARGV = ['task', 'count', '--json'];

function readHubCounts(timeoutMs) {
  if (!(timeoutMs > 0)) return false;
  const res = runFleetCached(fleetBin(), HUB_COUNT_ARGV, timeoutMs, 1024 * 1024);
  if (!res || res.error || res.signal || res.status !== 0) return false;
  const parsed = parseFleet(res);
  return Boolean(parsed.ok && parsed.doc && typeof parsed.doc === 'object' && Number.isFinite(parsed.doc.total));
}

function readHubRows(timeoutMs) {
  if (!(timeoutMs > 0)) return { ok: false, degraded: 'timeout', rows: null };
  const res = runFleetCached(fleetBin(), HUB_TASKS_ARGV, timeoutMs, HUB_MAX_BUFFER, [0, 3]);
  if (classifyFleetRead(res).kind !== 'ok') {
    if (res && !res.error && !res.signal && res.status === 3 && readHubCounts(timeoutMs)) {
      const partial = parseFleet(res);
      const rows = partial.ok ? taskList(partial.doc) : null;
      return { ok: true, degraded: null, incomplete: true, rows: Array.isArray(rows) ? rows : [] };
    }
    const why = res && res.error ? (res.error.code || 'error') : `rc ${res && res.status}`;
    return { ok: false, degraded: why, rows: null };
  }
  const parsed = parseFleet(res);
  if (!parsed.ok) return { ok: false, degraded: parsed.why, rows: null };
  const rows = taskList(parsed.doc);
  if (!Array.isArray(rows)) return { ok: false, degraded: 'parse', rows: null };
  return { ok: true, degraded: null, rows };
}

// One legacy fallback for a floor seat that has no startable_tasks array.
// Prompt (taskRows omitted): startable integer, else queued, else 0.
// Stop (taskRows from one `fleet tasks --all` batch): startable integer wins; otherwise queued
// minus running/queued rows released by hubHolds or a foreign live task: wait.
function legacyStartable(seat, taskRows, me) {
  if (!seat) return { count: 0, rows: [] };
  if (!Array.isArray(taskRows)) {
    const n = typeof seat.startable === 'number' ? seat.startable : (typeof seat.queued === 'number' ? seat.queued : 0);
    return { count: n, rows: [] };
  }
  return { count: startableCount(seat, taskRows, me), rows: taskRows.filter((row) => isStartableTask(row, hubById(taskRows), me)) };
}

function noteLegacyFallback() {
  try { process.stderr.write('subagent-refill: 無 startable_tasks，沿用舊的可開工判斷\n'); } catch { /* ignore */ }
}

const FLOOR_ARGV = ['patrol', 'floor', '--all', '--json'];

// startable on the seat wins. Otherwise queued minus running/queued rows that a foreign live
// task: wait or hubHolds actually releases.
function startableCount(seat, rows, me) {
  if (!seat) return 0;
  if (typeof seat.startable === 'number') return seat.startable;
  const map = Array.isArray(rows) ? hubById(rows) : null;
  if (typeof seat.queued === 'number' && Array.isArray(rows)) {
    const released = rows.filter((row) => {
      const st = taskState(row);
      const rowOwnerAddr = rowOwner(row);
      if (rowOwnerAddr && !sameSeat(rowOwnerAddr, me)) return false;
      return (st === 'running' || st === 'queued') && !isStartableTask(row, map, me);
    }).length;
    return seat.queued - released;
  }
  if (Array.isArray(rows)) return rows.filter((row) => isStartableTask(row, map, me)).length;
  return null;
}

// Floor-sourced (hub unreadable) rows can still be terminal: drop what local records already show as finished.
function dropLocalTerminal(rows) {
  let terminal;
  try { terminal = require('../scripts/lib/local-terminal-tasks.js').localTerminalTasks(process.env); } catch { return rows; }
  return terminal.size ? rows.filter((row) => !terminal.has(row.task_id)) : rows;
}

function advisory(why) {
  try { process.stderr.write(`subagent-refill: stop-fill 放行（${why}）\n`); } catch { /* ignore */ }
}

// The control host is the courier of the PM seat from this host's settings:
// AUTOPILOT_PM_SEAT, else `pm_seat` in ~/.autopilot/config.json, else
// `decision_pm_seat` in the fleet decisions.toml (scripts/lib/pm-address.js).
// No setting: not the control host, and the exclusion is not applied.
function onCtlHost(address) {
  const courier = (a) => String(a || '').split('/').slice(-2, -1)[0] || '';
  const own = courier(address);
  let pm = null;
  if (own) {
    // Only the keys pmAddress actually reads (never the whole process.env: it holds the account token):
    // pm-address.js reads AUTOPILOT_PM_SEAT; its config-path.js configPath reads AUTOPILOT_CONFIG_FILE;
    // its pm-seat.js pmCurrentSeat/configPath reads AUTOPILOT_PM_SEAT_CONFIG and HOME.
    try { pm = require('../scripts/lib/pm-address.js').pmAddress({
      AUTOPILOT_PM_SEAT: process.env.AUTOPILOT_PM_SEAT,
      AUTOPILOT_CONFIG_FILE: process.env.AUTOPILOT_CONFIG_FILE,
      AUTOPILOT_PM_SEAT_CONFIG: process.env.AUTOPILOT_PM_SEAT_CONFIG,
      HOME: process.env.HOME,
    }); } catch { pm = null; }
  }
  if (own && !pm) advisory('讀不到 PM 席位設定（AUTOPILOT_PM_SEAT、config.json 的 pm_seat、decisions.toml 的 decision_pm_seat），不套用控制主機的 build/test 排除');
  return Boolean(pm && courier(pm) === own);
}

function isBuildTestRow(row) {
  const k = String((row && (row.kind || row.class || row.work_class)) || '').toLowerCase();
  return k === 'build' || k === 'test' || k === 'build/test';
}

function parseFleet(res) {
  if (!res || res.error || res.status !== 0 || typeof res.stdout !== 'string' || !res.stdout.trim()) {
    const why = res && res.error && res.error.code === 'ETIMEDOUT' ? 'timeout' : `rc ${res && res.status}`;
    return { ok: false, why };
  }
  try {
    return { ok: true, doc: JSON.parse(res.stdout) };
  } catch {
    return { ok: false, why: 'parse' };
  }
}

function agentToolFailed(payload) {
  if (payload.hook_event_name === 'PostToolUseFailure') return true;
  if (payload.is_error === true) return true;
  const res = payload.tool_response;
  return !!(res && typeof res === 'object' && (res.is_error === true || res.isError === true));
}

// A successful Bash line counts as a launch only when a dispatcher simple-command
// definitely ran. `&&` / `||` arms, and if/elif/else, while/until/for, and case
// bodies, are not definite. The lexer in hooks/lib/bash-lexer.js splits segments;
// anything uncertain is not a launch.
function bashRanDispatcher(cmd) {
  const { lex, normalize, shellScriptBody, commandText } = require('./lib/bash-lexer.js');
  return dispatcherReached(commandText(String(cmd)), { lex, normalize, shellScriptBody });
}

// Leading assignments are not the command. A control keyword counts only as that command word,
// so `echo for` and `dispatch-author.sh do` stay ordinary words.
function commandIndex(words) {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].text)) i += 1;
  return i;
}

function bodyKeyword(words) {
  const i = commandIndex(words);
  if (i >= words.length) return false;
  const t = words[i].text;
  return t === 'then' || t === 'else' || t === 'elif' || t === 'do';
}

function inConditionalBody(stack) {
  return stack.some((s) => s === 'if-body' || s === 'loop-body' || s === 'for' || s === 'for-body' || s === 'case');
}

function updateStruct(stack, words) {
  const at = commandIndex(words);
  if (at >= words.length) return;
  const t = words[at].text;
  if (t === 'if') stack.push('if-cond');
  else if (t === 'elif') {
    const i = stack.lastIndexOf('if-body');
    if (i >= 0) stack[i] = 'if-cond';
    else stack.push('if-cond');
  } else if (t === 'then') {
    const i = stack.lastIndexOf('if-cond');
    if (i >= 0) stack[i] = 'if-body';
    else stack.push('if-body');
  } else if (t === 'else') {
    const i = Math.max(stack.lastIndexOf('if-cond'), stack.lastIndexOf('if-body'));
    if (i >= 0) stack[i] = 'if-body';
    else stack.push('if-body');
  } else if (t === 'while' || t === 'until') stack.push('loop-cond');
  else if (t === 'for') stack.push('for');
  else if (t === 'do') {
    const loop = Math.max(stack.lastIndexOf('loop-cond'), stack.lastIndexOf('for'));
    if (loop >= 0 && stack[loop] === 'for') stack[loop] = 'for-body';
    else if (loop >= 0) stack[loop] = 'loop-body';
    else stack.push('loop-body');
  } else if (t === 'done') {
    const i = Math.max(stack.lastIndexOf('loop-body'), stack.lastIndexOf('loop-cond'), stack.lastIndexOf('for'), stack.lastIndexOf('for-body'));
    if (i >= 0) stack.splice(i, 1);
  } else if (t === 'case') stack.push('case');
  else if (t === 'esac') {
    const i = stack.lastIndexOf('case');
    if (i >= 0) stack.splice(i, 1);
  } else if (t === 'fi') {
    const i = Math.max(stack.lastIndexOf('if-body'), stack.lastIndexOf('if-cond'));
    if (i >= 0) stack.splice(i, 1);
  }
}

function dispatchScript(text) {
  const base = String(text).replace(/[)}]+$/g, '').split('/').pop();
  return /^dispatch-(?:hetero|author)\.(?:sh|js)$/.test(base);
}

function wordsDispatch(words, normalize, shellScriptBody, ctx) {
  const w = normalize(words);
  if (!w.length) return false;
  if (dispatchScript(w[0].text)) return true;
  const head = w[0].text.split('/').pop();
  if ((head === 'bash' || head === 'sh') && w[1] && dispatchScript(w[1].text)) return true;
  const body = shellScriptBody(w);
  if (body && body !== words.map((x) => x.text).join(' ')) return dispatcherReached(body, ctx);
  return false;
}

function dispatcherReached(src, ctx) {
  const { segs } = ctx.lex(src);
  const stack = [];
  let chained = false;
  for (const seg of segs) {
    const definite = !chained && !inConditionalBody(stack) && !bodyKeyword(seg.words);
    if (definite) {
      if (wordsDispatch(seg.words, ctx.normalize, ctx.shellScriptBody, ctx)) return true;
      const blob = seg.words.map((w) => w.text).join(' ');
      for (const inner of ctx.lex(blob).subs) {
        if (dispatcherReached(inner, ctx)) return true;
      }
    }
    updateStruct(stack, seg.words);
    if (seg.after === '&&' || seg.after === '||') chained = true;
    else if (seg.after !== '|') chained = false;
  }
  return false;
}

function pendingTaskIds(pending) {
  if (pending && pending.kind === 'fill') {
    return Array.isArray(pending.fill_ids) ? pending.fill_ids.filter((id) => typeof id === 'string' && id) : [];
  }
  return pending && typeof pending.task_id === 'string' && pending.task_id ? [pending.task_id] : [];
}

// Positive floor evidence that this pending instruction must not be emitted.
// Unreadable floor is fail-open: 'fail-open' (advisory already written), not a silent block.
// A fill list is narrowed to ids that are not budget_capped. All of them capped is a veto.
function stopFloorVeto(address, pending) {
  const floor = runFloor(fleetBin(), FLOOR_ARGV, 1500, 1024 * 1024);
  const parsed = parseFleet(floor);
  // rc 0 with an empty body is not a failed read: the pending text still delivers.
  // A non-zero rc, a timeout, or illegal JSON is fail-open (advisory, no block).
  if (!parsed.ok && parsed.why !== 'rc 0') {
    advisory(parsed.why);
    return 'fail-open';
  }
  if (!parsed.ok) return false;
  const seat = ownSeat(parsed.doc, address);
  if (!seat) return false;
  if (seat.stale === true) return true;
  if (seat.capped === 'budget') return true;
  if (!Array.isArray(seat.startable_tasks)) return false;
  const listed = seat.startable_tasks.filter((row) => row && typeof row.task_id === 'string' && row.task_id);
  const uncapped = listed.filter((row) => row.budget_capped !== true);
  if (listed.length > 0 && uncapped.length === 0) return true;
  const ids = pendingTaskIds(pending);
  if (pending && pending.kind === 'fill' && ids.length) {
    const capped = new Set(listed.filter((row) => row.budget_capped === true).map((row) => row.task_id));
    const keep = ids.filter((id) => !capped.has(id));
    if (!keep.length) return true;
    if (keep.length !== ids.length) {
      const titles = Array.isArray(pending.fill_titles) ? pending.fill_titles : [];
      pending.fill_titles = titles.filter((_, i) => keep.includes(ids[i]));
      pending.fill_ids = keep;
      pending.deficit = keep.length;
    }
  }
  return ids.length > 0 && ids.every((id) => listed.some((row) => row.task_id === id && row.budget_capped === true));
}

function noteToolLaunch(payload, phase) {
  const sessionId = payload.session_id;
  const name = payload.tool_name;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  if (name === 'Agent' || name === 'Task') {
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (phase === 'fail' || (phase === 'post' && agentToolFailed(payload))) {
      let taskId = null;
      try {
        taskId = require('../scripts/lib/fleet-task-ref.js').findTaskId(prompt);
      } catch { /* no id */ }
      retirePendingStart(sessionId, {
        tool_use_id: typeof payload.tool_use_id === 'string' ? payload.tool_use_id : '',
        task_id: taskId || '',
      });
      return;
    }
    if (phase === 'pre') {
      // A Fleet-Task launch counts once the child really started (SubagentStart); the pending-start queue is off
      // only with the child-report knob, and then the brief alone is the evidence.
      if (reportOff() && /^Fleet-Task:/m.test(prompt)) setLaunched(sessionId);
    }
    return;
  }
  if (name === 'Bash' && phase === 'post') {
    if (agentToolFailed(payload)) return;
    const cmd = typeof input.command === 'string' ? input.command : '';
    // Only a command that runs the dispatcher counts; reading or grepping its file does not.
    if (bashRanDispatcher(cmd)) setLaunched(sessionId);
  }
}

// 01M914XN50: the fill paths named every startable task (16 for one seat). Same formula as slotDecision:
// non-P0 target = min(startable, 8, pool, load); P0 rows are counted on top, never capped. Pool is not on the
// floor read, so it is not applied. Load applies only with AUTOPILOT_SEAT_DISPATCH=on (reads /proc/pressure).
function fillTarget(startable, p0, running) {
  const sd = require('../scripts/lib/seat-dispatch');
  const nonP0 = Math.max(0, startable - p0);
  let L = null;
  try {
    if (sd.enabled(process.env)) {
      const band = sd.hostBand({ env: process.env, platform: process.platform }).band;
      L = sd.loadLimit({ band, runningNonP0: running, shrinkMinutes: 0, running: [] }).L;
    }
  } catch { /* load unknown: not capped by it */ }
  const cap = sd.slotDecision({ enabled: true, S: nonP0, P: null, L, runningNonP0: 0, priority: 'normal' }).cap;
  let by = '';
  if (cap < nonP0) by = (L != null && L === cap && L < sd.HARD_CAP) ? '負載' : `上限 ${sd.HARD_CAP}`;
  return { target: p0 + cap, by, startable, p0 };
}

function shrinkAdvice(ft, running) {
  const over = running - ft.target;
  const why = ft.by ? `可開工 ${ft.startable}、${ft.by}` : `可開工 ${ft.startable}、上限 8`;
  return `本席在跑 ${running} 條、目標 ${ft.target} 條（${why}），超出 ${over} 條：先收掉沒綁單的或最低優先的（P0 不收）。`;
}

// 01M9KSDJETM: an Agent/Task launch that names a parent ticket (the brief's Fleet-Task line, else this session's
// marker) opens a fleet child ticket for the subagent: `task open "[子代理] <description>" --parent <p> --kind probe`.
// Returns the child id (first 26-char Crockford id on stdout that is not the parent) to ride the pending-start row
// to SubagentStart. Every failure — switch not set to 1 (the default), no parent, empty description, timeout, non-zero exit, no id —
// returns null: the launch is never blocked and nothing is printed.
function openChildTask(prompt, description, sessionId) {
  // Default off (PM ruling 01M9KW7NJV): auto-opened child tickets are a new ticket source; tracking goes by run
  // records until the fleet reconcile script can count them. Opt in with AUTOPILOT_SUBAGENT_CHILD_TASK=1.
  if (process.env.AUTOPILOT_SUBAGENT_CHILD_TASK !== '1') return null;
  const desc = typeof description === 'string' ? description.trim() : '';
  if (!desc) return null;
  const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');
  const parent = findTaskId(prompt) || markerTaskId(sessionId);
  if (!parent) return null;
  const title = `[子代理] ${desc.replace(/\s+/g, ' ')}`.slice(0, 80);
  let r;
  try {
    r = spawnSync(fleetBin(), ['task', 'open', title, '--parent', parent, '--kind', 'probe'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
  if (r.error || r.status !== 0) return null;
  const ids = String(r.stdout || '').match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g) || [];
  return ids.find((id) => id !== parent) || null;
}

function onPreToolUse(payload) {
  const sessionId = payload.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return;
  const name = payload.tool_name;
  if (name !== 'Agent' && name !== 'Task') return;
  const input = payload.tool_input;
  const prompt = input && typeof input.prompt === 'string' ? input.prompt : '';
  const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');
  const childTaskId = openChildTask(prompt, input && input.description, sessionId);
  enqueuePendingStart(sessionId, findTaskId(prompt), payload.tool_use_id, childTaskId);
}

const LIVE_CHILD_DEFAULT_IDLE_MIN = 20; // a child with no tool call for this long is idle, not running
function liveChildMaxAgeMs() {
  const m = Number(process.env.AUTOPILOT_LIVE_CHILD_IDLE_MIN);
  return (Number.isFinite(m) && m > 0 ? m : LIVE_CHILD_DEFAULT_IDLE_MIN) * 60 * 1000;
}

function liveChildCount(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return 0;
  try {
    const { liveBase } = require('./live-session-lib.js');
    const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
    const adir = path.join(liveBase(), 'agents', sanitizeSessionId(sessionId));
    let n = 0;
    const maxAge = liveChildMaxAgeMs();
    for (const name of fs.readdirSync(adir)) {
      if (!name.endsWith('.json')) continue;
      let v;
      try { v = JSON.parse(fs.readFileSync(path.join(adir, name), 'utf8')); } catch { continue; }
      if (!v || v.ended_at) continue;
      const at = Date.parse(v.last_tool_at);
      if (Number.isFinite(at) && Date.now() - at < maxAge) n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

// Own-seat startable_tasks, oldest first, budget-capped rows removed. Max 20.
function nameableStartable(seat, sessionId) {
  const out = [];
  for (const row of seat.startable_tasks) {
    if (!row || typeof row.task_id !== 'string' || !row.task_id) continue;
    if (row.budget_capped === true) continue;
    out.push({
      task_id: row.task_id,
      title: String(row.title || '').slice(0, 80),
      kind: row.kind || row.class || row.work_class || '',
    });
    if (out.length >= 20) break;
  }
  return out;
}

// Digest: the same nudge (same task ids) is injected once per window; P0 and changed lists pass at once.
// `text` may be a function, evaluated only when the digest decides to emit.
function digestNudge(sessionId, text, ids, urgent) {
  const wd = require('./lib/wake-digest.js');
  const d = wd.decide({ dir: refillDir(sessionId), kind: 'notice', ids, urgent });
  if (!d.emit) { wd.logWake({ session: sessionId, hook: 'subagent-refill', kind: 'digested_notice', why: d.why }); return; }
  wd.logWake({ session: sessionId, hook: 'subagent-refill', kind: 'notice', why: d.why });
  writePromptNudge(typeof text === 'function' ? text() : text);
}

const UNKNOWN_ESCALATE_AT = 3;

function unknownRunFile(sessionId) { return path.join(refillDir(sessionId), 'hub-unknown.json'); }

// Consecutive emitted 狀態未知 windows (Stop and UserPromptSubmit share one count); a hub read resets it.
function resetUnknownRun(sessionId) {
  try { fs.unlinkSync(unknownRunFile(sessionId)); } catch { /* none */ }
}

// Called once per emitted window. The 3rd consecutive window escalates, once per run of failures.
function unknownWindowText(sessionId, plain, lastError) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(unknownRunFile(sessionId), 'utf8')) || {}; } catch { /* first */ }
  // Stop and UserPromptSubmit digest separately (kinds 'stop' and 'notice'), so one turn can emit twice in the
  // same window: count a new window only when the last counted one is a full digest window old.
  const now = Date.now();
  const prevAt = Number(st.lastAt);
  const newWindow = !(prevAt > 0) || now - prevAt >= require('./lib/wake-digest.js').windowMs();
  const count = (Number(st.count) || 0) + (newWindow ? 1 : 0);
  const escalateText = `hub 連續 ${UNKNOWN_ESCALATE_AT} 個窗口讀不到，可開工狀態一直未知：請回報 PM（附席位與最後錯誤）`;
  // Stop and UserPromptSubmit can both emit inside one window. The second call is not a new
  // window, so it must not print the plain line after this window already said the escalation.
  if (!newWindow && st.said === escalateText) return null;
  const escalate = newWindow && count >= UNKNOWN_ESCALATE_AT && st.escalated !== true;
  const out = escalate ? escalateText : plain;
  const repeat = st.said === out;
  if (escalate && !repeat) require('./lib/wake-digest.js').logWake({ session: sessionId, hook: 'subagent-refill', kind: 'unknown_escalate', why: String(lastError || '') });
  try {
    fs.mkdirSync(refillDir(sessionId), { recursive: true, mode: 0o700 });
    fs.writeFileSync(unknownRunFile(sessionId), JSON.stringify({
      count, lastAt: newWindow ? now : prevAt, escalated: st.escalated === true || escalate, said: out,
    }));
  } catch { /* fail open */ }
  return repeat ? null : out;
}

function retryNote(scheduled) {
  return scheduled ? '已排一次背景重試' : '上次背景重試未滿 60 秒，這次不再排';
}

// Hub unreadable: the state stays unknown (no floor list is presented as fact); one detached read retries and
// warms the shared read cache for the next turn. At most one retry per 60 s. Returns whether one was scheduled.
function scheduleHubRetry(sessionId) {
  try {
    const dir = refillDir(sessionId);
    const mark = path.join(dir, 'hub-retry.mark');
    try { if (Date.now() - fs.statSync(mark).mtimeMs < 60000) return false; } catch { /* none yet */ }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(mark, '');
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [__filename, '--hub-retry'], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    audit(sessionId, JSON.stringify({ ts: new Date().toISOString(), decision: 'hub-retry', reason: 'scheduled' }));
    return true;
  } catch { return false; /* fail open */ }
}

function hubRetryMain() {
  const timeoutMs = Number(process.env.AUTOPILOT_HUB_RETRY_MS) > 0 ? Number(process.env.AUTOPILOT_HUB_RETRY_MS) : 15000;
  require('../scripts/lib/fleet-read-cache.js').cachedFleetRead(HUB_TASKS_ARGV, {
    bin: fleetBin(), timeoutMs, maxBuffer: HUB_MAX_BUFFER, okStatuses: [0, 3], env: process.env,
  });
}

function writePromptNudge(text) {
  if (!text) return;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
  })}\n`);
}

function onUserPrompt(payload) {
  const address = ownerAddressBudgeted();
  if (!address) return;
  const floor = runFloor(fleetBin(), FLOOR_ARGV, 1500, 1024 * 1024);
  if (floor.error || floor.status !== 0 || !floor.stdout) return;
  let doc;
  try {
    doc = JSON.parse(floor.stdout);
  } catch {
    return;
  }
  // { couriers: [ { seats } ] } is still accepted. The nudge fires while running children
  // are still short of this seat's startable count.
  const seat = ownSeat(doc, address);
  if (!seat || seat.capped === 'budget') return;
  const running = liveChildCount(payload.session_id);
  if (!Array.isArray(seat.startable_tasks)) {
    noteLegacyFallback();
    const n = legacyStartable(seat, null).count;
    const ftL = fillTarget(n, 0, running);
    if (running > ftL.target) { digestNudge(payload.session_id, shrinkAdvice(ftL, running), ['shrink', String(ftL.target)], false); return; }
    const gap = ftL.target - running;
    if (!(gap > 0)) return;
    digestNudge(payload.session_id, `本席有 ${n} 張可開工${ftL.by ? `（目標 ${ftL.target} 條，${ftL.by}）` : ''}、在跑 ${running} 條，${dispatchRule}`, ['legacy', String(n), String(ftL.target)], false);
    return;
  }
  const hub = readHubRows(1500);
  // 01M914XN50: a slow hub names the floor list, marked unverified, instead of a bare 狀態未知.
  if (!hub.ok) {
    audit(payload.session_id, JSON.stringify({ ts: new Date().toISOString(), decision: 'degraded', reason: `hub ${hub.degraded}` }));
  } else {
    resetUnknownRun(payload.session_id);
    if (hub.incomplete) noteIncompleteHub(payload.session_id);
  }
  const startable = nameableStartable(seat, payload.session_id);
  let named = hub.ok ? dropHubHeld(startable, hub.rows, address) : dropLocalTerminal(startable);
  if (named.some(isBuildTestRow) && onCtlHost(address)) named = named.filter((row) => !isBuildTestRow(row));
  named = orderByPriority(named, hub.ok ? hub.rows : null);
  const ft = fillTarget(named.length, named.filter((row) => row.priority === 'P0').length, running);
  if (running > ft.target) { digestNudge(payload.session_id, shrinkAdvice(ft, running), ['shrink', String(ft.target)], false); return; }
  const gap = ft.target - running;
  if (!(gap > 0)) return;
  if (!hub.ok) {
    const scheduled = scheduleHubRetry(payload.session_id);
    digestNudge(payload.session_id, () => unknownWindowText(payload.session_id, `狀態未知（hub ${hub.degraded}）：可開工清單未核對，不沿用 floor 清單；${retryNote(scheduled)}，下一輪再判斷。`, hub.degraded), ['unknown'], false);
    return;
  }
  const list = named.slice(0, ft.target).map((row) => `${row.task_id}${priorityLabel(row)}（${row.title}）`).join('、');
  const urgentRows = named.some((row) => row.priority === 'P0');
  digestNudge(payload.session_id, `本席有 ${named.length} 張可開工${ft.by ? `（目標 ${ft.target} 條，${ft.by}）` : ''}、在跑 ${running} 條，${dispatchRule}：${list}`, named.slice(0, ft.target).map((row) => row.task_id), urgentRows);
}

function pauseMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Claim, then read, then rewrite. A start that still holds the pre-claim snapshot must not
// rename the replacement another start just wrote.
function takeDeliveredTask(dir, file, now, rowTask) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const claim = `${file}.claim-${process.pid}-${attempt}`;
    try {
      fs.renameSync(file, claim);
    } catch {
      let waiting = false;
      let present = false;
      try {
        const names = fs.readdirSync(dir);
        waiting = names.some((n) => n.startsWith('delivered.json.claim-'));
        present = names.includes('delivered.json');
      } catch { return null; }
      if (!waiting && !present) return null;
      if (waiting) pauseMs(2);
      continue;
    }
    let raw = '';
    try { raw = fs.readFileSync(claim, 'utf8'); } catch { return null; }
    let rec = null;
    try { rec = JSON.parse(raw); } catch { rec = null; }
    const fresh = rec && typeof rec.at_ms === 'number' && now - rec.at_ms < DELIVERED_TTL_MS
      && typeof rec.task_id === 'string' && rec.task_id;
    if (!fresh) {
      try { fs.renameSync(claim, file); } catch { /* peer took the name */ }
      return null;
    }
    const more = Array.isArray(rec.task_ids) ? rec.task_ids.filter((id) => typeof id === 'string' && id) : [];
    const ids = more.length ? more : [rec.task_id];
    const startTask = rowTask ? (ids.includes(rowTask) ? rowTask : null) : ids[0];
    if (!startTask) {
      try { fs.renameSync(claim, file); } catch {
        try { fs.writeFileSync(file, raw); } catch { /* leave the claim */ }
      }
      return null;
    }
    const rest = ids.filter((id, i) => i !== ids.indexOf(startTask));
    if (rest.length) writeDelivered(dir, { task_id: rest[0], task_ids: rest, at_ms: rec.at_ms });
    try { fs.unlinkSync(claim); } catch { /* gone */ }
    return startTask;
  }
  return null;
}

function onSubagentStart(payload) {
  const sessionId = payload.session_id;
  const agentId = payload.agent_id;
  if (typeof sessionId !== 'string' || !sessionId || typeof agentId !== 'string' || !agentId) return;
  writeAgentStartRecord(sessionId, agentId);
  const dir = refillDir(sessionId);
  const file = path.join(dir, 'delivered.json');
  const now = Date.now();
  let seenTask = null;
  try {
    seenTask = require('./subagent-fleet-task.js').readTaskIdFromSubagent(payload, agentId);
  } catch { /* brief not on disk */ }
  const toolUseId = typeof payload.tool_use_id === 'string' ? payload.tool_use_id : '';
  // Both inputs are taken by one atomic rename each, before any fleet call, so concurrent starts never share a row.
  // The transcript task still selects the delivered id when the pending-start queue is off.
  const entry = reportOff() ? null : popPendingStart(dir, now, { tool_use_id: toolUseId, task_id: seenTask || '' });
  // 01M9KSDJETM: persist the child-ticket id for this agent before the no-task return below, so a stop or an
  // interrupted session can find it even when this launch carries no resolvable task of its own.
  if (entry && typeof entry.child_task_id === 'string' && entry.child_task_id) writeChildTaskFile(sessionId, agentId, entry.child_task_id);
  const rowTask = entry && typeof entry.task_id === 'string' && entry.task_id ? entry.task_id : null;
  const namedTask = rowTask || seenTask || '';
  const deliveredTask = takeDeliveredTask(dir, file, now, namedTask);
  let taskId = rowTask || deliveredTask || seenTask || null;
  if (!taskId && entry) taskId = markerTaskId(sessionId);
  if (taskId) setLaunched(sessionId);
  if (!taskId) {
    if (entry) audit(sessionId, 'child-start skipped no task');
    return;
  }
  reportChildStart(sessionId, agentId, taskId, now);
}

// Exclusive create is the one step two concurrent hooks cannot both pass.
function reserveFile(dir, taskId) {
  return path.join(dir, `sent-${taskId.replace(/[^A-Za-z0-9_-]/g, '_')}`);
}

function reserve(dir, taskId, now) {
  const file = reserveFile(dir, taskId);
  try {
    if (now - fs.statSync(file).mtimeMs >= TEN_MIN_MS) fs.unlinkSync(file);
  } catch { /* not reserved yet */ }
  try {
    fs.writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

function unreserve(dir, taskId) {
  try { fs.unlinkSync(reserveFile(dir, taskId)); } catch { /* gone */ }
}

function stopBudgetOpen(sessionId) {
  if (stopFillOff()) return false;
  return readStopFill(sessionId).blocks < 2;
}

// A pending.json left on disk while subagent-refill-hint was off must not ship
// after the switch turns on. Age is the earlier of mtime and at_ms. Drop it when
// that instant is before the last off→on, or when it is at least an hour old.
// With no recorded off→on time, only the one-hour cap applies (the 10-minute
// at_ms bound below still applies).
const PENDING_STALE_MS = 60 * 60 * 1000;

function hintSwitchFile() {
  const { liveBase } = require('./live-session-lib.js');
  return path.join(liveBase(), 'subagent-refill', 'hint-switch.json');
}

function noteHintSwitch(now) {
  const on = refillHintEnabled();
  const file = hintSwitchFile();
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { prev = null; }
  let opened = prev && typeof prev.opened_at_ms === 'number' ? prev.opened_at_ms : null;
  if (!on) opened = null;
  else if (prev && prev.enabled === false) opened = now;
  else if (!prev || prev.enabled !== true) opened = null;
  const next = { enabled: on, opened_at_ms: on ? opened : null };
  try {
    if (!prev || prev.enabled !== next.enabled || prev.opened_at_ms !== next.opened_at_ms) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`);
      fs.renameSync(tmp, file);
    }
  } catch { /* no record; delivery uses the one-hour cap only */ }
  return on && typeof next.opened_at_ms === 'number' ? next.opened_at_ms : null;
}

function pendingOriginMs(pending, mtimeMs) {
  const stamps = [];
  if (pending && typeof pending.at_ms === 'number' && Number.isFinite(pending.at_ms)) stamps.push(pending.at_ms);
  if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) stamps.push(mtimeMs);
  if (!stamps.length) return null;
  return Math.min(...stamps);
}

function deliver(payload, event) {
  if (event === 'PostToolUse' && payload.agent_id) return false;
  const sessionId = payload.session_id;
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const dir = refillDir(sessionId);
  const pendingFile = path.join(dir, 'pending.json');
  try {
    if (!fs.statSync(pendingFile).isFile()) return false;
  } catch {
    return false;
  }
  const claim = `${pendingFile}.claim-${process.pid}`;
  try {
    fs.renameSync(pendingFile, claim);
  } catch {
    return false;
  }
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(claim, 'utf8'));
  } catch (err) {
    try { fs.unlinkSync(claim); } catch { /* gone */ }
    audit(sessionId, `pending unreadable ${err.message}`);
    return false;
  }
  let mtimeMs = null;
  try { mtimeMs = fs.statSync(claim).mtimeMs; } catch { mtimeMs = null; }
  try { fs.unlinkSync(claim); } catch { /* gone */ }
  const now = Date.now();
  const origin = pendingOriginMs(pending, mtimeMs);
  let openedAt = null;
  try { openedAt = noteHintSwitch(now); } catch { openedAt = null; }
  const beforeOpen = typeof openedAt === 'number' && typeof origin === 'number' && origin < openedAt;
  const olderThanHour = typeof origin !== 'number' || now - origin >= PENDING_STALE_MS;
  if (!pending || typeof pending.at_ms !== 'number' || now - pending.at_ms >= TEN_MIN_MS || beforeOpen || olderThanHour) return false;
  if (typeof pending.task_id !== 'string' || !pending.task_id) return false;
  // Fence: a publisher whose lock was taken over while it was paused can still write.
  if (pending.gen) {
    let current = '';
    try { current = fs.readFileSync(generationFile(dir), 'utf8'); } catch { return false; }
    if (pending.gen !== current) return false;
  }
  const published = pending;
  const { keep, recent } = readSuggested(dir, now);
  if (event === 'Stop') {
    const address = ownerAddressBudgeted();
    if (address) {
      const gate = stopFloorVeto(address, pending);
      if (gate === 'fail-open') return 'fail-open';
      if (gate) return false;
    }
  }
  let taken = [pending.task_id];
  if (pending.kind === 'fill') {
    const ids = Array.isArray(pending.fill_ids) ? pending.fill_ids.filter((id) => typeof id === 'string' && id) : [];
    taken = ids.filter((id) => !recent.has(id) && reserve(dir, id, now));
    if (!taken.length) return false;
    pending = { ...pending, fill_titles: (pending.fill_titles || []).filter((_, i) => taken.includes(ids[i])), fill_ids: taken, deficit: taken.length };
  } else if (recent.has(pending.task_id) || !reserve(dir, pending.task_id, now)) {
    return false;
  }
  const text = textFor(pending);
  // Never a Stop block: PreToolUse / PostToolUse get additionalContext, SubagentStop and Stop get a queued hint.
  // Record as suggested / delivered only after the sink accepted the hint.
  let sent = false;
  try {
    sent = sendText(event, sessionId, text, `pending:${taken.join(',')}:${pending.at_ms}`);
  } catch {
    sent = false;
  }
  // One line per delivery beside audit.jsonl: which pending record went out, on which event, and whether the sink took it.
  try { fs.appendFileSync(path.join(dir, 'delivered.jsonl'), `${JSON.stringify({ ts: new Date(now).toISOString(), event, sent, taken, pending: published })}\n`); } catch { /* diagnostics only */ }
  if (!sent) {
    for (const id of taken) unreserve(dir, id);
    return false;
  }
  for (const id of taken) keep[id] = now;
  writeSuggested(dir, keep);
  if (pending.kind === 'fill') writeDelivered(dir, { task_id: taken[0], task_ids: taken, at_ms: now });
  else if (pending.kind !== 'ready') writeDelivered(dir, { task_id: pending.task_id, at_ms: now });
  return true;
}

function main(payloadArg) {
  const payload = payloadArg || readPayload();
  if (!payload) return;
  try { noteHintSwitch(Date.now()); } catch { /* switch record is optional; the one-hour cap still applies */ }
  try {
    const seatDispatch = require('../scripts/lib/seat-dispatch');
    if (seatDispatch.enabled(process.env)) {
      const { fleetStateDir, subagentId } = require('./lib/lease-lib.js');
      const agentId = subagentId(payload);
      const ev = payload.hook_event_name;
      if (agentId && (ev === 'PreToolUse' || ev === 'PostToolUse')) {
        seatDispatch.catchUpHeartbeats(fleetStateDir(process.env), Date.now(), { agentId, kind: ev });
      }
    }
  } catch { /* heartbeat catch-up is fail-open */ }
  const event = payload.hook_event_name;
  // Hook-slim C3 (PM ruling 01M99DS50K): this hook is off PostToolUse, UserPromptSubmit and Stop. A settings file that
  // still registers it there gets a no-op: no fleet read, no output, never a Stop block. The handlers below for these
  // events are unreachable and are removed with the spawn allowlist in C6.
  if (event === 'PostToolUse' || event === 'UserPromptSubmit' || event === 'Stop') return;
  if (!disabled() && payload.agent_kind === 'dispatch') {
    try { setLaunched(payload.session_id); } catch (err) { audit(payload.session_id, `launch ${err.message}`); }
  }
  if (event === 'PreToolUse' || event === 'UserPromptSubmit') {
    if (disabled()) return;
    try {
      if (event === 'PreToolUse') {
        noteToolLaunch(payload, 'pre');
        if (!reportOff()) onPreToolUse(payload);
        // Moved here from PostToolUse (C3): a pending refill left by SubagentStop and a queued pressure stop reach
        // the parent when it is about to launch the next subagent (sub-stem `subagent-refill-hint`, default-on).
        if (refillHintEnabled() && !payload.agent_id && (payload.tool_name === 'Agent' || payload.tool_name === 'Task')) {
          try { retryDeferred(payload.session_id); } catch (err) { audit(payload.session_id, `refill retry ${err.message}`); }
          try { deliver(payload, 'PreToolUse'); } catch (err) { audit(payload.session_id, `deliver ${err.message}`); }
          try { emitQueuedPressureStop(payload.session_id, 'PreToolUse'); } catch (err) { audit(payload.session_id, `pressure-stop ${err.message}`); }
          flushContext();
        }
      } else {
        startBudget(PROMPT_BUDGET_MS);
        resetStopFill(payload.session_id);
        if (payload.agent_kind === 'dispatch') setLaunched(payload.session_id);
        if (!reportOff()) onUserPrompt(payload);
      }
    } catch (err) {
      audit(payload.session_id, `${event} ${err.message}`);
    }
    return;
  }
  if (disabled()) return;
  if (event === 'SubagentStop') {
    try {
      onSubagentStop(payload);
    } catch (err) {
      audit(payload.session_id, `subagent-stop ${err.message}`);
    }
    // A stop whose wake onSubagentStop already decided must not be woken again here: a background-alive
    // stop wakes the parent 0 times, and a [要處理] stop's one wake is its action hint — delivering a
    // pending refill or a queued pressure stop for either would queue a wake this stop may not have.
    if (payload.__background_alive || payload.__needs_action) return;
    // Moved here from PostToolUse / Stop (C3): the pending refill this stop just published, and any queued pressure
    // stop, go to the parent session's advisory queue when sub-stem `subagent-refill-hint` is on (default-on). Local files only.
    if (refillHintEnabled()) {
      try { deliver(payload, 'SubagentStop'); } catch (err) { audit(payload.session_id, `deliver ${err.message}`); }
      try { emitQueuedPressureStop(payload.session_id, 'SubagentStop'); } catch (err) { audit(payload.session_id, `pressure-stop ${err.message}`); }
    }
    return;
  }
  if (event === 'SubagentStart') {
    try {
      onSubagentStart(payload);
    } catch (err) {
      audit(payload.session_id, `subagent-start ${err.message}`);
    }
    return;
  }
  if (event === 'PostToolUseFailure') {
    try { noteToolLaunch(payload, 'fail'); } catch (err) { audit(payload.session_id, `launch ${err.message}`); }
    return;
  }
}

function runHook(stdin) {
  try {
    if (typeof stdin === 'string' && stdin.trim()) {
      const payload = JSON.parse(stdin);
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) main(payload);
    }
  } catch { /* fail open: main() handles its own errors per event */ }
  return 0;
}

module.exports = { runFloor, startBudget, unknownWindowText, childTaskDir, onCtlHost, runHook, relayDeferredRefill, deferRefill }; // tests, advisory-relay

if (require.main === module) {
  try {
    if (process.argv[2] === '--hub-retry') hubRetryMain();
    else if (process.argv[2] === '--refill-refresh') refillRefreshMain(process.argv[3]);
    else main();
  } catch {
    /* fail open */
  }
  process.exit(0);
}
