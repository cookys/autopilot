#!/usr/bin/env node
/**
 * subagent-budget — PreToolUse Task|Agent (default-on). A per-lane relay and turn ceiling on subagent dispatch.
 *
 * WHY: a game project (2026-10-16/17) ran 104 sonnet subagents in a session with no session-mode level: 8758 turns,
 * about $715 at API prices, with lanes re-dispatched ~10 times. The only budget that survived a relay was the managed
 * campaign's, and the parallel-units recipe bypasses it. This hook makes the relay chain of one LANE share one account,
 * re-derived at dispatch time from the subagent transcripts themselves (plan project/plans/2026-10-18-subagent-budget-gate.md).
 *
 * COUNTS come from the session's subagents dir (<dirname(transcript_path)>/<session_id>/subagents, or the dir of
 * transcript_path itself when a subagent is the dispatcher), agent-*.jsonl, on every call (never costs.jsonl, which
 * misses in-flight background agents). The hook only READS transcripts. Persisted state: a parse cache keyed by
 * (path, inode, size, mtimeMs, ctimeMs) and the card pointers, both under the live-state dir.
 *
 * PARSE CACHE: an unchanged transcript is not opened. One that GREW is read from the last complete line only: its entry
 * carries `cur` (inode, byte offset, prefix anchor, one 6-byte key hash per turn, the token counts of the last few
 * turns), never conversation text. A different inode, a file that did not grow, a changed prefix, an entry
 * that does not match its own checksum `sum` (checked before any reuse), another schema, or a repeated response older
 * than those last few turns all read the whole file again. The result is the one a whole read gives. An unfinished last line is read again next time. The meta.json sidecar is read
 * whenever its transcript changed.
 *
 * LANE KEY: first of the brief's first 5 lines matching `Lane: <slug>`; else the Agent `description`, first line, trimmed,
 * lower-cased; else no lane (counts only toward the root total). A single-line `Engine: x | Role: y | Lane: z` header
 * is read per `|` segment. A transcript's lane uses the same rule on its first user
 * message, then the nearest ancestor's (meta.json parentAgentId chain, at most 8 hops) brief Lane:, then `description` in
 * agent-<id>.meta.json. A brief with no Lane: from a subagent dispatcher joins that dispatcher's lane. Nested transcripts
 * (spawnDepth >= 2) add turns to their lane but take no dispatch slot (COUNT_NESTED_DISPATCHES=false, decided by owner card d-53cf611a). `Role: reviewer` in the first 5 lines excludes a brief
 * from the lane RELAY count (its turns still count).
 *
 * LANE REQUIRED (owner card d-0bb18035): a brief whose line 1 starts with `Engine:` (same test as foreman-guard's
 * isAutopilotDispatched) must carry a lane: a valid `Lane:` in its first 5 lines, or one inherited from the dispatching
 * subagent / its ancestors. Otherwise remind mode (non-default) denies (marker-independent, no panel card: a format
 * problem the dispatcher fixes itself). The default warn mode does not warn and does not block on a missing lane
 * (the lane_missing warning was removed; the runaway ceiling is unchanged). Off ignores it. `Budget-Ack:` passes
 * the remind-mode deny. A brief not starting with `Engine:` (Explore etc.) still falls back to `description`
 * and only counts toward the root total.
 *
 * CEILINGS (default warn mode: note only, no deny; remind mode: deny): lane dispatches >= the lane's effective dispatch
 * ceiling — the nearest-rank p90 of this lane's own per-day dispatch counts over the 14 COMPLETED days preceding today
 * (today excluded, so the ceiling never rises during the day's own spike) times 1.25, or lane_dispatch_max (default 40)
 * when the lane has too little history or the operator set it explicitly — so a busy lane's
 * warning stops crying wolf — LANE DISPATCH CALIBRATION below; lane turns >= lane_turns_max (1500); root subagent turns
 * in the last 60 min >= root_turns_per_hour_max (2000).
 * RUNAWAY CEILING: runaway_multiple (default 3, 0 = off) no longer denies lane_dispatch_max, lane_turns_max or
 * root_turns_per_hour_max. Those three only add additionalContext in warn mode (a `runaway_block` row is not written for them).
 * Remind mode is opt-in and unchanged: any of those ceilings denies and opens one owner card. Foundation seats in
 * INFRA_SEAT_MEMBERS never take a remind deny: they get additionalContext plus a hook-log warn. The ticket-reopen guard
 * below still denies every seat. Lane totals count a subagent only when its start
 * timestamp (earliest timestamp in the transcript) is inside lane_window_minutes (default 360; 0 counts every
 * transcript, the old behaviour). A subagent with no timestamp is omitted while the window is on. The hour total
 * still filters on its own, by turn timestamp (now-3600000 < ts; a later ts counts; a missing ts is not an hour turn).
 *
 * ACK: `Budget-Ack: <reason>` (>= 8 chars) in the first 10 lines passes a would-be deny and appends a decision-ledger row.
 * The first deny per (session, lane-or-root) opens one owner panel card (pointer file dedup); later denies open none.
 * An allowed dispatch adds the last-hour line (turns, estimated USD, heaviest lane) only when
 * hour turns are at or over root_turns_per_hour_max. Under that cap the line is omitted.
 *
 * HOOK-LOG OUTCOMES (scripts/hook-log-tally.js, 14-day window): every hook-log row this hook writes
 * carries an outcome — warn-mode / infra-seat notes log 'warn'; every deny logs 'block' (rule = the
 * hit id, or 'ticket-reopen' / 'ticket-budget-10x'); a Budget-Ack pass logs 'override' for the hits
 * it passed. The 14-day tally reads warn/block/override per rule, which is what a warn→block ruling
 * needs; 'appeal' stays a vocabulary slot no runtime emits yet.
 *
 * LANE DISPATCH CALIBRATION (Fleet-Task 01M9E7214EB4450HE5XH3CGBDT): lane_dispatch_max is a fixed 40, but the fleet
 * line dispatched 96 times a day, so the lane warning fired daily and stopped warning anything. The hook reads TWO
 * sources for a lane's per-day dispatch counts. (1) Every non-reviewer dispatch attempt of a lane appends one line to
 * <liveBase>/subagent-budget/dispatch-history.jsonl: {lane, id: <identity of THIS tool invocation — payload
 * tool_use_id, else `inv:<random>` from a per-invocation random, else a random uuid; it is NOT the transcript name,
 * so two concurrent invocations of one session (same transcript snapshot) and repeated denied attempts (no new
 * transcript) each leave their own distinct event and the day never collapses>, day: <UTC YYYY-MM-DD>, at, corr:
 * <the correlation identity of the same dispatch in the dispatch-usage ledger — the rail run id
 * (AUTOPILOT_PARENT_RUN_ID) when the hook runs inside a rail, else the tool invocation id — used to dedupe a
 * dispatch counted by BOTH sources, independent of which session requests the lane>} — one line per EVENT, the
 * daily count is the number of DISTINCT ids, so the day never undercounts. A denied attempt records too: the
 * ceiling saw it. (2) The persistent dispatch-usage ledger (<state dir>/dispatch-usage-YYYYMM.jsonl,
 * scripts/lib/dispatch-usage.js schema dispatch_usage/1): rows with a requester.lane (else the last segment of
 * seat, else of requester.member — live rows shipped with requester.lane always null), deduplicated by run_id — a
 * lane with days of recorded dispatch activity is calibrated on day one instead of starting at the default. Rows
 * whose run_id equals a completed day's history corr is the same dispatch and counts once; the requesting session
 * is never the dedupe key (another session replaying the same dispatch must not count it twice). Before the
 * lane_dispatch_max check
 * the hook keeps, for the lane and the 14 COMPLETED days PRECEDING today (today's own growing count never moves the
 * ceiling during the spike it should catch), days with n >= 1:
 *   - config or env explicitly sets lane_dispatch_max => config/env wins, source 'config' (operator override first);
 *   - fewer than 7 such days => fall back to lane_dispatch_max, source 'default';
 *   - otherwise ceiling = floor(p90(daily n) * 1.25), where p90 is the nearest-rank ceiling method
 *     (scripts/lib/capacity-metrics.js p90: index = ceil(0.9*n) - 1), with NO floor: a quiet lane's ceiling is quiet
 *     (that is the point of calibration; an operator who wants 40 sets lane_dispatch_max explicitly); source 'p90'.
 *     The warning names the effective ceiling and its source. A source file that EXISTS but cannot be read or
 *     parsed is a FAILURE that goes to the default branch (source 'default'): a partial count that looks calm must
 *     never calibrate a restrictive ceiling out of unreadable busy history (an absent optional file is not a
 *     failure). A lane name neither source knows also fails open to lane_dispatch_max.
 *
 * TICKET CEILING (warn only, per Fleet-Task): the brief's `Fleet-Task: <26-char ULID>` line (scripts/lib/fleet-task-ref.js
 * findTaskId) names the ticket. Spend = the sum over this session's EARLIER subagent dispatches (the subagents dir this
 * hook reads) whose own first user message carries the same Fleet-Task, estimated exactly like the lane USD (costOf per
 * assistant turn, all turns, no hour window and no lane window). Budget: a `Claude-Budget: <usd>` line in THIS
 * brief, else subagent_budget.per_ticket_usd (default 25). spend >= budget does not deny: it appends additionalContext
 * (Traditional Chinese: the ticket's Claude budget is used up, spent/budget, warn only) and the ledger row is kept.
 * spend >= 10 * budget denies. That figure is this session's subagent sum (a reopen starts at zero); it is not an
 * account cap. `Claude-Budget:` still overrides the number, and the hard line is 10x that override. `Budget-Ack:` does
 * not pass the 10x deny. 0.8*budget <= spend < budget appends one advisory line to the allow;
 * under 0.8*budget is silent. Kill switches: the hook's own enable/disable (subagent_budget.mode=off /
 * AUTOPILOT_SUBAGENT_BUDGET_MODE=off turns off the whole hook) and AUTOPILOT_TICKET_BUDGET=0 (turns off ONLY this
 * part; the lane ceilings keep working).
 * TICKET REOPEN (the only deny in warn mode): the same Fleet-Task id AND the same brief (trimmed text hash) whose earlier
 * subagent runs left no output (no Write/Edit, no git commit or push, no fleet result or progress call) and started
 * 3 or more times inside the last 10 minutes (earliest timestamp in each agent-*.jsonl this hook already scans; no
 * extra state file) is denied. That dispatch would be the 3rd reopen. A different brief (another account or scope) is
 * a parallel dispatch and is never counted, with no cap on how many. A start with no timestamp is not counted. `Budget-Ack:` does not pass it. Infra seats are not exempt.
 * FAIL-OPEN: any error in the ticket part (unparsable budget line, unreadable
 * data) is treated as "no ticket ceiling" and the dispatch falls back to the lane logic alone; the hook itself stays
 * fail-open (main entry catches, exit 0, no stdout).
 *
 * MODES (default warn): ~/.autopilot/config.json {"subagent_budget": {"mode": "remind"|"warn"|"off", "lane_dispatch_max", "lane_turns_max",
 * "root_turns_per_hour_max", "runaway_multiple", "lane_window_minutes", "concurrent_advise_max"}} or the matching environment variables registered in scripts/lib/config-keys.json.
 * lane_window_minutes (default 360, env AUTOPILOT_SUBAGENT_BUDGET_LANE_WINDOW_MINUTES, 0 = count every transcript) is how far back a subagent start counts toward lane dispatches and lane turns.
 * concurrent_advise_max (default 1 = on, env AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX, 0 off) is only a switch.
 * The advisory fires when running subagents are more than this seat's floor startable count (a fresh [fill] list
 * supplies that count). No gap, no line. The line is 「目前 N 條 / 可開工 M 張」 and never says 上限. It never denies.
 * AUTOPILOT_AGENT_ACTIVITY=off skips it. A missing floor or a thrown reader fails open (no line).
 * Clock: AUTOPILOT_SUBAGENT_BUDGET_NOW_MS, honoured only with AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK=1 (tests). FAIL-OPEN: no transcript_path, an unreadable or corrupt transcript, or any
 * internal error => exit 0 with no stdout. This hook is its own process, separate from dispatch-model-guard.
 */
'use strict';
require('./_shared/hook-log.js').armStats('subagent-budget', module);

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HOUR_MS = 3600000;
const READONLY_AGENT_TYPES = new Set(['probe', 'hands', 'test-runner', 'transcript-digest']);
const DEFAULTS = { mode: 'warn', lane_dispatch_max: 40, lane_turns_max: 1500, root_turns_per_hour_max: 2000, runaway_multiple: 3, lane_window_minutes: 360, concurrent_advise_max: 1, per_ticket_usd: 25 };
// These ceilings only warn. runaway_multiple must not deny them (PM 01M9157ZDD).
const RUNAWAY_WARN_ONLY = new Set(['lane_dispatch_max', 'lane_turns_max', 'root_turns_per_hour_max']);
// LANE DISPATCH CALIBRATION: nearest-rank p90 of the lane's per-day dispatch counts over the 14 COMPLETED days
// preceding today, times this multiple, with NO floor (a quiet lane's ceiling is quiet). A lane needs at least this
// many of those days with at least one dispatch in the window.
const DISPATCH_CALIBRATION = { windowDays: 14, minDays: 7, multiple: 1.25 };
const TICKET_REOPEN_WINDOW_MS = 10 * 60 * 1000;
// Prior starts in the window. 3 means this call is the 3rd reopen.
const TICKET_REOPEN_BLOCK_AT = 3;
// 操作員 12-01：基礎席位不被上限卡住
const INFRA_SEAT_MEMBERS = new Set([
  'pm--claude',
  'hangar--claude',
]);
const { LANE_RE, headerDenialSuffix } = require('./lib/brief-header-template.js');
const { dedupe } = require('./_shared/hook-output.js');
const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');
const { gateHint } = require('./lib/gate-hint.js');
const REVIEWER_RE = /^Role:[ \t]*reviewer[ \t]*$/;
const ACK_RE = /^Budget-Ack:[ \t]*(.*)$/;
const CLAUDE_BUDGET_RE = /^Claude-Budget:[ \t]*(.+)$/;
const ACK_MIN_REASON = 8;
// v6: entries carry the resume cursor `cur` (v5 read Lane:/Role: from a pipe-joined header line); older caches cold-parse.
const CACHE_SCHEMA = 'autopilot.subagent-budget-cache/6';
// Turns whose token counts stay in the cursor: one response spans several transcript lines, and a later line can raise
// the counts of the turn it belongs to.
const CURSOR_RECENT_TURNS = 8;
const TURN_KEY_LEN = 8;
const NO_TURN_KEY = '.'.repeat(TURN_KEY_LEN); // a response with no message id is always its own turn
const READ_CHUNK = 1024 * 1024;
const MAX_ANCESTOR_DEPTH = 8;
// BL-0209 / panel card d-53cf611a (decided): a nested (spawnDepth >= 2) transcript occupies no lane DISPATCH slot
// (its turns always count). tally()'s fourth parameter overrides this for tests.
const COUNT_NESTED_DISPATCHES = false;
const LANE_FORMAT_HELP = 'Add a line "Lane: <name>" within the first 5 lines of the brief (convention: line 3, after "Engine:" and "Role:"); '
  + 'name rule [A-Za-z0-9][A-Za-z0-9._-]{0,63}, e.g. "Lane: revival-3d".';

function posInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v > 0 ? v : null;
  if (typeof v !== 'string' || !/^\d+$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

// 0 is valid and means the concurrency advisory is off. Negative and non-integers are ignored.
function nonNegInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? v : null;
  if (typeof v !== 'string' || !/^\d+$/.test(v.trim())) return null;
  const n = Number(v.trim());
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function normMode(v) {
  const m = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return m === 'remind' || m === 'warn' || m === 'off' ? m : null;
}

// USD amount (a budget): positive finite number (number or plain digit string). null = absent or invalid.
function usdValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return n > 0 ? n : null;
  }
  return null;
}

function loadConfig() {
  const cfg = { ...DEFAULTS };
  let file = {};
  try {
    const { configPath } = require('../scripts/lib/config-path.js');
    const c = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (c && typeof c.subagent_budget === 'object' && c.subagent_budget && !Array.isArray(c.subagent_budget)) file = c.subagent_budget;
  } catch { /* absent or unreadable config => defaults */ }
  const pick = (key, envName) => {
    const e = posInt(process.env[envName]);
    if (e !== null) return e;
    const f = posInt(file[key]);
    return f !== null ? f : DEFAULTS[key];
  };
  cfg.mode = normMode(process.env.AUTOPILOT_SUBAGENT_BUDGET_MODE) || normMode(file.mode) || DEFAULTS.mode;
  // Explicit = env or config file set lane_dispatch_max (operator override wins over p90 calibration, LANE DISPATCH
  // CALIBRATION). The DEFAULTS fallback does not count as explicit.
  cfg.lane_dispatch_max = pick('lane_dispatch_max', 'AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX');
  const laneDispatchMaxExplicit = posInt(process.env.AUTOPILOT_SUBAGENT_BUDGET_LANE_DISPATCH_MAX) !== null || posInt(file.lane_dispatch_max) !== null;
  cfg.lane_turns_max = pick('lane_turns_max', 'AUTOPILOT_SUBAGENT_BUDGET_LANE_TURNS_MAX');
  cfg.root_turns_per_hour_max = pick('root_turns_per_hour_max', 'AUTOPILOT_SUBAGENT_BUDGET_ROOT_TURNS_PER_HOUR_MAX');
  const runEnv = nonNegInt(process.env.AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE);
  const runFile = nonNegInt(file.runaway_multiple);
  cfg.runaway_multiple = runEnv !== null ? runEnv : (runFile !== null ? runFile : DEFAULTS.runaway_multiple);
  const winEnv = nonNegInt(process.env.AUTOPILOT_SUBAGENT_BUDGET_LANE_WINDOW_MINUTES);
  const winFile = nonNegInt(file.lane_window_minutes);
  cfg.lane_window_minutes = winEnv !== null ? winEnv : (winFile !== null ? winFile : DEFAULTS.lane_window_minutes);
  const adviseEnv = nonNegInt(process.env.AUTOPILOT_SUBAGENT_BUDGET_CONCURRENT_ADVISE_MAX);
  const adviseFile = nonNegInt(file.concurrent_advise_max);
  cfg.concurrent_advise_max = adviseEnv !== null ? adviseEnv : (adviseFile !== null ? adviseFile : DEFAULTS.concurrent_advise_max);
  const ticketEnv = usdValue(process.env.AUTOPILOT_SUBAGENT_BUDGET_PER_TICKET_USD);
  const ticketFile = usdValue(file.per_ticket_usd);
  cfg.per_ticket_usd = ticketEnv !== null ? ticketEnv : (ticketFile !== null ? ticketFile : DEFAULTS.per_ticket_usd);
  return { cfg, laneDispatchMaxExplicit };
}

// Test-only. Ignored unless AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_MUTANT is exactly 1.
// Not a user knob. AUTOPILOT_TEST_SUBAGENT_BUDGET_MUTANT names the oracle row.
function testMutant() {
  if (process.env.AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_MUTANT !== '1') return '';
  const raw = process.env.AUTOPILOT_TEST_SUBAGENT_BUDGET_MUTANT;
  return typeof raw === 'string' ? raw.trim() : '';
}

// Backlog digestion: the courier's [fill] block on the wake brief (scripts/lib/fill-block.js). While a fresh block
// with fill: lines is in the session transcript the ceiling is the number of listed startable tasks; braked,
// stale, absent or line-less blocks return null and the configured limits stay. Fails open to null.
function fillCeiling(payload) {
  try {
    if (!payload || typeof payload.transcript_path !== 'string' || !payload.transcript_path) return null;
    const { latestFromTranscript, ceilingOf } = require('../scripts/lib/fill-block.js');
    return ceilingOf(latestFromTranscript(payload.transcript_path, { now: nowMs() }));
  } catch {
    return null;
  }
}

// One extra sentence, or '' when the advisory is off, under threshold, or the reader fails open.
function floorStartableCount() {
  let doc = null;
  const inline = process.env.AUTOPILOT_SUBAGENT_BUDGET_FLOOR_JSON;
  if (typeof inline === 'string' && inline.trim()) {
    try { doc = JSON.parse(fs.readFileSync(inline, 'utf8')); } catch { return null; }
  } else if (process.env.AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK === '1') {
    return null;
  } else {
    try {
      const bin = process.env.AUTOPILOT_FLEET_BIN || require('../scripts/lib/fleet-task.js').bin();
      const res = require('../scripts/lib/fleet-read-cache.js').cachedFleetRead(['patrol', 'floor', '--all', '--json'], { bin, timeoutMs: 800, maxBuffer: 1024 * 1024 });
      if (!res.ok || !res.stdout) return null;
      doc = JSON.parse(res.stdout);
    } catch { return null; }
  }
  const seats = [];
  if (doc && Array.isArray(doc.seats)) seats.push(...doc.seats);
  if (doc && Array.isArray(doc.couriers)) {
    for (const c of doc.couriers) if (c && Array.isArray(c.seats)) seats.push(...c.seats);
  }
  let address = '';
  try { address = require('../scripts/lib/fleet-task.js').ownerAddress() || ''; } catch { address = ''; }
  let seat = null;
  if (address) {
    seat = seats.find((row) => row && row.seat === address) || null;
    if (!seat) {
      const member = address.slice(address.lastIndexOf('/') + 1);
      const shorts = seats.filter((row) => row && row.seat === member);
      if (shorts.length === 1) seat = shorts[0];
    }
  }
  if (!seat && !address && seats.length === 1) seat = seats[0];
  if (!seat || typeof seat.startable !== 'number' || !Number.isFinite(seat.startable)) return null;
  return seat.startable;
}

function advisorySuffix(payload) {
  const mutant = testMutant();
  const { knobOff, liveBase } = require('./live-session-lib.js');
  if (knobOff('AUTOPILOT_AGENT_ACTIVITY') && mutant !== 'activity_off_silent') return '';
  if (loadConfig().cfg.concurrent_advise_max === 0 && mutant !== 'knob_zero_silent') return '';
  const fillMax = fillCeiling(payload);
  const startable = fillMax !== null ? fillMax : floorStartableCount();
  if (startable == null) return '';
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  const { scanRunningAdvisory } = require('../scripts/lib/workflow-snapshot.js');
  const sid = payload && typeof payload.session_id === 'string' ? payload.session_id : '';
  if (!sid) return '';
  const dir = path.join(liveBase(), 'agents', sanitizeSessionId(sid));
  const scan = scanRunningAdvisory(dir, { now: nowMs(), mutant: mutant || undefined });
  if (!scan || !(scan.count > startable)) return '';
  const phrase = `目前 ${scan.count} 條 / 可開工 ${startable} 張`;
  if (scan.partial) return `掃描被截斷，至少 ${scan.count} 條。${phrase}`;
  return phrase;
}

function withAdvisory(payload, base) {
  try {
    const extra = advisorySuffix(payload);
    return extra ? `${base} ${extra}` : base;
  } catch {
    return base;
  }
}

function nowMs() {
  // The clock override is a test seam: it only applies together with the explicit test flag, never in production.
  if (process.env.AUTOPILOT_TEST_ALLOW_SUBAGENT_BUDGET_CLOCK === '1') {
    const raw = process.env.AUTOPILOT_SUBAGENT_BUDGET_NOW_MS;
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  }
  return Date.now();
}

// ---- brief parsing -------------------------------------------------------------------------------------------------

const { headLines } = require('./lib/brief-head.js');

// A line in the first 5 that starts with Engine:, Role: or Lane: and contains "|" splits on "|"
// into trimmed segments; every other line is kept unchanged.
function expandHeaderLines(text) {
  const out = [];
  for (const line of headLines(text, 5)) {
    if ((line.startsWith('Engine:') || line.startsWith('Role:') || line.startsWith('Lane:')) && line.includes('|')) {
      for (const seg of line.split('|')) out.push(seg.trim());
    } else {
      out.push(line);
    }
  }
  return out;
}

function laneFromBrief(text) {
  for (const line of expandHeaderLines(text)) {
    const m = LANE_RE.exec(line);
    if (m) return m[1];
  }
  return null;
}

function laneFromDescription(desc) {
  if (typeof desc !== 'string') return null;
  const first = desc.replace(/\r\n/g, '\n').split('\n')[0].trim().toLowerCase();
  return first || null;
}

// Same test as hooks/foreman-guard.js isAutopilotDispatched: the brief's first line starts with `Engine:`.
function isEngineBrief(text) {
  if (typeof text !== 'string') return false;
  const nl = text.indexOf('\n');
  return (nl < 0 ? text : text.slice(0, nl)).startsWith('Engine:');
}

function isReviewer(text) {
  return expandHeaderLines(text).some((l) => REVIEWER_RE.test(l));
}

// Returns { reason } for the first valid ack line within the first 10 lines, { reason: null } for an ack line whose
// reason is too short, or null when there is no ack line at all.
function ackFromBrief(text) {
  let weak = null;
  for (const line of headLines(text, 10)) {
    const m = ACK_RE.exec(line);
    if (!m) continue;
    const reason = m[1].trim();
    if (reason.length >= ACK_MIN_REASON) return { reason };
    weak = { reason: null };
  }
  return weak;
}

function claudeBudgetFromBrief(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const m = CLAUDE_BUDGET_RE.exec(line);
    if (m) return usdValue(m[1].trim());
  }
  return null;
}

function isUnderDir(filePath, dir) {
  if (!dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(filePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function claudeBudgetFromPromptOrFile(brief, cwd) {
  const direct = claudeBudgetFromBrief(brief);
  if (direct !== null) return direct;
  if (typeof brief !== 'string' || !brief) return null;
  const os = require('os');
  const tmpDir = os.tmpdir();
  const matches = brief.match(/[^\s"'`<>|;]+\.(?:md|txt)/g) || [];
  for (const rawPath of matches) {
    try {
      const resolved = path.isAbsolute(rawPath) ? path.resolve(rawPath) : (cwd ? path.resolve(cwd, rawPath) : null);
      if (!resolved) continue;
      if (!isUnderDir(resolved, cwd) && !isUnderDir(resolved, tmpDir) && !isUnderDir(resolved, '/tmp')) continue;
      const content = fs.readFileSync(resolved, 'utf8');
      const fromFile = claudeBudgetFromBrief(content);
      if (fromFile !== null) return fromFile;
    } catch { /* fail-open on unreadable or missing prompt file */ }
  }
  return null;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

// ---- transcript parsing --------------------------------------------------------------------------------------------

function firstUserFromLines(lines) {
  let valid = 0;
  let firstUser = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    valid += 1;
    if (firstUser === null && rec.type === 'user' && rec.message) firstUser = contentText(rec.message.content);
  }
  return { valid, firstUser };
}

// Join held fragments with the new slice once. A trailing CR belongs to the CRLF
// that ended the line, including when that CR was the last byte of the previous read.
function takeLine(parts, tail, tailFrom, tailTo) {
  let end = tailTo;
  let trimHeld = false;
  if (end > tailFrom && tail[end - 1] === 0x0d) end--;
  else if (end === tailFrom && parts.length && parts[parts.length - 1][parts[parts.length - 1].length - 1] === 0x0d) trimHeld = true;
  const slices = [];
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (trimHeld && i === parts.length - 1) {
      if (part.length <= 1) continue;
      part = part.subarray(0, part.length - 1);
    }
    slices.push(part);
    total += part.length;
  }
  if (end > tailFrom) {
    slices.push(tail.subarray(tailFrom, end));
    total += end - tailFrom;
  }
  parts.length = 0;
  if (slices.length === 0) return '';
  if (slices.length === 1) return slices[0].toString('utf8');
  return Buffer.concat(slices, total).toString('utf8');
}

function firstUserMessage(file) {
  const CHUNK = 64 * 1024;
  const fd = fs.openSync(file, 'r');
  try {
    const parts = [];
    const buf = Buffer.alloc(CHUNK);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n === 0) break;
      let start = 0;
      for (let i = 0; i < n; i++) {
        if (buf[i] !== 0x0a) continue;
        const got = firstUserFromLines([takeLine(parts, buf, start, i)]);
        start = i + 1;
        if (got.firstUser !== null) return got.firstUser;
      }
      if (start < n) parts.push(Buffer.from(buf.subarray(start, n)));
    }
    if (parts.length) return firstUserFromLines([takeLine(parts, buf, 0, 0)]).firstUser || '';
    return '';
  } finally {
    fs.closeSync(fd);
  }
}

// Same brief = same text after trimming. A reopen means the same brief again, not a parallel dispatch with another scope.
function briefHashOf(text) {
  return crypto.createHash('sha256').update(String(text || '').trim()).digest('hex').slice(0, 16);
}

// Quote-aware scan: true when some command segment is `git [global options] commit|push`.
function bashRunsGitOutput(cmd) {
  const segs = [];
  let cur = [], tok = '', has = false, q = null;
  const endTok = () => { if (has) cur.push(tok); tok = ''; has = false; };
  const endSeg = () => { endTok(); if (cur.length) segs.push(cur); cur = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) { if (c === q) q = null; else if (c === '\\' && q === '"' && cmd[i + 1] === '\n') { i++; } else if (c === '\\' && q === '"' && i + 1 < cmd.length) { tok += cmd[++i]; } else tok += c; continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === '\\' && cmd[i + 1] === '\n') { i++; continue; }
    if (c === '\\' && i + 1 < cmd.length) { tok += cmd[++i]; has = true; continue; }
    if (c === '#' && !has) { while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++; continue; }
    if (c === ';' || c === '&' || c === '|' || c === '\n') { endSeg(); continue; }
    if (/\s/.test(c)) { endTok(); continue; }
    tok += c; has = true;
  }
  endSeg();
  const withArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env']);
  for (const t of segs) {
    let gi = 0;
    while (gi < t.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[gi]) || /^(if|then|else|elif|do|while|until|time|!|\{|\(|\(\()$/.test(t[gi]))) gi++;
    if (!(t[gi] === 'git' || /\/git$/.test(t[gi] || ''))) continue;
    let i = gi + 1;
    while (i < t.length && t[i].startsWith('-')) {
      if (/^--(version|help|html-path|man-path|info-path|exec-path)$/.test(t[i]) || t[i] === '-h' || t[i] === '-v') { i = t.length; break; }
      i += withArg.has(t[i]) ? 2 : 1;
    }
    if (t[i] === 'commit' || t[i] === 'push') return true;
  }
  return false;
}

// Output evidence in one transcript line: a file write or edit, a git commit or push, or a fleet result/progress.
function lineProduced(line, rec) {
  if (!line.includes('tool_use')) return false;
  const content = rec && rec.type === 'assistant' && rec.message ? rec.message.content : null;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!part || part.type !== 'tool_use') continue;
    const name = String(part.name || '');
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(name) || /^mcp__fleet__(task_result|task_progress|send|reply)$/.test(name)) return true;
    if (name === 'Bash' && part.input && bashRunsGitOutput(String(part.input.command || ''))) return true;
  }
  return false;
}

// Calls visit(line) for every complete line in [start, end) and returns { offset, tail, tailBytes }: the byte after
// the last newline and the unfinished text behind it. visit returning false stops the read and returns null.
function readNewLines(fd, start, end, visit) {
  const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, Math.max(1, end - start)));
  const parts = [];
  let offset = start;
  let pos = start;
  while (pos < end) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
    if (n === 0) break;
    const chunk = buf.subarray(0, n);
    let from = 0;
    for (let nl = chunk.indexOf(0x0a); nl >= 0; nl = chunk.indexOf(0x0a, from)) {
      let line = chunk.subarray(from, nl);
      if (parts.length) { parts.push(line); line = Buffer.concat(parts); parts.length = 0; }
      from = nl + 1;
      offset = pos + from;
      if (visit(line.toString('utf8')) === false) return null;
    }
    if (from < n) parts.push(Buffer.from(chunk.subarray(from)));
    pos += n;
  }
  const rest = Buffer.concat(parts);
  return { offset, tail: rest.toString('utf8'), tailBytes: rest.length };
}

// Checksum of a cache entry over every other field. An entry that lost its cursor or was altered does not match, and
// its transcript is read whole. It catches damage, not a forger.
function entrySum(entry) {
  const { sum, ...rest } = entry;
  return crypto.createHash('sha1').update(JSON.stringify(rest)).digest('hex');
}

function intact(entry) {
  return Boolean(entry) && typeof entry === 'object' && typeof entry.sum === 'string' && entry.sum === entrySum(entry);
}

// An intact entry can be continued when it has a cursor and its counts survived JSON (NaN and Infinity become null).
function resumable(e) {
  return Boolean(e.cur) && e.t.every((v, i) => Number.isFinite(v) || (v === null && i % 2 === 0)) // a timestamp may be null
    && e.cur.recent.every((u) => [u.input, u.output, u.cacheRead, u.cacheWrite].every(Number.isFinite));
}

// Running totals of one transcript, empty or continued from a cached entry.
function transcriptScan(prev) {
  const { parseAssistantTurns, costOf } = require('./cost-tracker-lib.js');
  const s = {
    sawText: false,
    valid: Boolean(prev),
    firstUser: null,
    headKnown: Boolean(prev && prev.cur.head),
    t: prev ? prev.t.slice() : [],
    keys: [],
    usage: [], // by turn index; continued scans only have the last CURSOR_RECENT_TURNS of the old ones
    startMs: prev ? prev.startMs : null,
    produced: Boolean(prev && prev.produced),
    lost: false, // a repeated response whose token counts are no longer in the cursor
  };
  const byKey = new Map();
  if (prev) {
    for (let i = 0; i < prev.n; i++) {
      const key = prev.cur.keys.slice(i * TURN_KEY_LEN, (i + 1) * TURN_KEY_LEN);
      s.keys.push(key);
      if (key !== NO_TURN_KEY) byKey.set(key, i);
    }
    prev.cur.recent.forEach((u, i) => { s.usage[prev.n - prev.cur.recent.length + i] = { ...u }; });
  }

  // Same dedupe as parseAssistantTurns over the whole file: first line of a response places the turn, each count
  // keeps its maximum.
  function addTurn(text, rec) {
    const [turn] = parseAssistantTurns(text);
    if (!turn) return;
    const mid = rec.message.id;
    let key = NO_TURN_KEY;
    if (typeof mid === 'string' && mid) {
      key = crypto.createHash('sha1').update(`${mid}|${typeof rec.requestId === 'string' ? rec.requestId : ''}`)
        .digest('base64').slice(0, TURN_KEY_LEN);
      const at = byKey.get(key);
      if (at !== undefined) {
        const u = s.usage[at];
        if (!u) { s.lost = true; return; }
        for (const f of ['input', 'output', 'cacheRead', 'cacheWrite']) u[f] = Math.max(u[f], turn[f]);
        s.t[2 * at + 1] = costOf(u);
        return;
      }
      byKey.set(key, s.keys.length);
    }
    s.keys.push(key);
    s.usage.push({ model: turn.model, input: turn.input, output: turn.output, cacheRead: turn.cacheRead, cacheWrite: turn.cacheWrite });
    s.t.push(Number.isFinite(turn.ts) ? turn.ts : null, costOf(turn));
  }

  // Returns true when the line is one complete JSON value.
  s.add = (line) => {
    if (!line.trim()) return false;
    s.sawText = true;
    let rec;
    let complete = true;
    try { rec = JSON.parse(line); } catch { complete = false; }
    if (rec && typeof rec === 'object') {
      s.valid = true;
      if (!s.headKnown && rec.type === 'user' && rec.message) {
        s.firstUser = contentText(rec.message.content);
        s.headKnown = true;
      }
      if (rec.timestamp !== undefined && rec.timestamp !== null) {
        const ts = typeof rec.timestamp === 'number' ? rec.timestamp : Date.parse(rec.timestamp);
        if (Number.isFinite(ts) && (s.startMs === null || ts < s.startMs)) s.startMs = ts;
      }
      if (!s.produced) s.produced = lineProduced(line, rec);
    }
    if (!line.includes('\r')) {
      if (rec && rec.type === 'assistant' && rec.message) addTurn(line, rec);
      return complete;
    }
    // parseAssistantTurns also ends a line at a bare CR.
    for (const piece of line.split('\r')) {
      let part;
      try { part = JSON.parse(piece); } catch { continue; }
      if (part && part.type === 'assistant' && part.message) addTurn(piece, part);
    }
    return complete;
  };
  return s;
}

// Reads `fd` from the cursor of `prev`, or from the start when prev is null. Returns null when the cursor does not fit
// this file, so the caller reads it whole.
function scanTranscriptFrom(fd, prev, file) {
  const { prefixAnchor } = require('./cost-tracker-lib.js');
  const st = fs.fstatSync(fd);
  if (prev) {
    if (prev.cur.ino !== st.ino || st.size < prev.cur.offset) return null;
    try {
      if (prefixAnchor(fd, prev.cur.offset) !== prev.cur.anchor) return null;
    } catch { return null; }
  }
  const s = transcriptScan(prev);
  // The last line had no newline but was complete, so it was counted. Text added to that same line changes it.
  let open = Boolean(prev && prev.cur.open);
  const got = readNewLines(fd, prev ? prev.cur.offset : 0, st.size, (line) => {
    if (open) {
      open = false;
      return /^[ \t\r]*$/.test(line);
    }
    s.add(line);
    return !(prev && s.lost);
  });
  if (!got) return null;
  let { offset } = got;
  let keep = true;
  if (open) {
    if (!/^[ \t\r]*$/.test(got.tail)) return null;
  } else if (got.tail) {
    // An unfinished last line counts for this answer exactly as in a whole read; the next read starts at it again.
    if (s.add(got.tail)) { offset += got.tailBytes; open = true; }
    else if (got.tail.trim() && got.tail.includes('\r')) keep = false; // a piece before the CR may have been counted
  }
  if (prev && s.lost) return null;
  if (s.sawText && !s.valid) throw new Error(`corrupt transcript: ${path.basename(file)}`);

  const known = prev && prev.cur.head;
  const head = s.firstUser || '';
  let ticket = null;
  if (known) ticket = prev.ticket;
  else { try { ticket = findTaskId(head); } catch { ticket = null; } }
  const n = s.keys.length;
  const out = {
    briefLane: known ? prev.briefLane : laneFromBrief(head),
    reviewer: known ? prev.reviewer : isReviewer(head),
    ticket,
    n,
    t: s.t,
    startMs: s.startMs,
    briefHash: known ? prev.briefHash : briefHashOf(head),
    produced: s.produced,
  };
  if (keep && s.valid && offset > 0) {
    try {
      out.cur = {
        ino: st.ino,
        offset,
        anchor: prefixAnchor(fd, offset),
        open,
        head: s.headKnown,
        keys: s.keys.join(''),
        recent: s.usage.slice(Math.max(0, n - CURSOR_RECENT_TURNS)),
      };
    } catch { /* shortened meanwhile => no cursor, the next call reads it whole */ }
  }
  return out;
}

function parseTranscript(file, metaFile, prev) {
  const fd = fs.openSync(file, 'r'); // EACCES etc. throw => fail-open
  let scanned;
  try {
    scanned = (prev && resumable(prev) && scanTranscriptFrom(fd, prev, file)) || scanTranscriptFrom(fd, null, file);
  } finally {
    fs.closeSync(fd);
  }
  let descLane = null;
  let parent = null;
  let depth = null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta && typeof meta === 'object') {
      descLane = laneFromDescription(meta.description);
      if (typeof meta.parentAgentId === 'string' && meta.parentAgentId) parent = meta.parentAgentId;
      if (Number.isInteger(meta.spawnDepth)) depth = meta.spawnDepth;
    }
  } catch { /* no or unreadable meta => no description lane, no parent */ }
  return { descLane, parent, depth, ...scanned };
}

function cacheFile(sessionId) {
  const L = require('./live-session-lib.js');
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  return path.join(L.liveBase(), 'subagent-budget', 'cache', `${sanitizeSessionId(sessionId)}.json`);
}

function ticketLedgerFile(env = process.env) {
  const { stateDir } = require('../scripts/lib/state-dir.js');
  return path.join(stateDir(env), 'subagent-budget', 'ticket-usage.jsonl');
}

function legacyTicketLedgerFile() {
  const L = require('./live-session-lib.js');
  return path.join(L.liveBase(), 'subagent-budget', 'ticket-usage.jsonl');
}

// Lane dispatch history (LANE DISPATCH CALIBRATION): one JSONL line per counted dispatch EVENT of a lane,
// {lane, id: <identity of this tool invocation>, day: <UTC YYYY-MM-DD>, at, corr: <ledger run_id of the same
// dispatch, or null>}. The daily count is the number of DISTINCT ids recorded for the lane-day, so every line is an
// independent event: concurrent hook invocations append their own line and the count cannot collapse (a cumulative
// `n` field would, and a transcript-derived id would — two invocations of one session see the same transcript, and
// a repeated denied attempt creates no new transcript). An append happens on both sides of the decision (allowed and
// denied) — the attempt was an eligible dispatch the ceiling saw — and reviewers / nested transcripts are excluded
// exactly as the tally excludes them. `corr` is the run_id the dispatch rails stamp on the dispatch-usage ledger
// row of the same dispatch, so a dispatch recorded in BOTH sources counts once (correlation, never session). Lives
// with the hook's other live-state files so tests point AUTOPILOT_LIVE_DIR at a sandbox dir.
function laneDispatchHistoryFile() {
  const L = require('./live-session-lib.js');
  return path.join(L.liveBase(), 'subagent-budget', 'dispatch-history.jsonl');
}

// The persistent dispatch-usage ledger (scripts/lib/dispatch-usage.js, schema dispatch_usage/1): every dispatch the
// rails start appends one row with started_at, run_id and requester.lane. This hook reads it so a lane with days of
// recorded dispatch activity is calibrated on day one instead of starting at the default. Old rows have
// requester.lane null; usageRowLane then takes the last `/` segment of seat, else of requester.member.
// Same dir resolution as the writer: an explicit AUTOPILOT_STATE_DIR wins; an AUTOPILOT_LIVE_DIR without it is the
// test-isolation request the writer honours (lib/dispatch-usage.js ledgerDir).
function dispatchUsageLedgerFiles(now) {
  const env = process.env;
  let dir;
  if (env.AUTOPILOT_STATE_DIR) dir = env.AUTOPILOT_STATE_DIR;
  else if (env.AUTOPILOT_LIVE_DIR) dir = env.AUTOPILOT_LIVE_DIR;
  else dir = require('../scripts/lib/state-dir.js').stateDir(env);
  const months = new Set();
  for (let i = 0; i <= DISPATCH_CALIBRATION.windowDays; i++) {
    const d = new Date(now - i * 86400000);
    months.add(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return [...months].sort().map((ym) => path.join(dir, `dispatch-usage-${ym}.jsonl`));
}

// UTC calendar day of an epoch ms.
function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// Nearest-rank p90 with the ceiling method (scripts/lib/capacity-metrics.js p90: index = ceil(0.9*n) - 1).
// Null on an empty list.
function p90NearestRank(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.ceil(0.9 * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

// Every parsable row of the dispatch history. Torn or malformed lines are skipped silently (a truncated tail of one
// append must not sink the calibration), but the file is an all-or-nothing source: a FILE that exists yet cannot be
// read, or whose EVERY nonempty line is malformed (no valid records at all), is a FAILURE, not "no history" —
// readHistoryRows() returns { rows, failed } and the caller propagates `failed` to the default-ceiling branch. A
// file with even one valid row counts as parsed (its bad lines stay skipped). Only ENOENT (an absent optional
// file) is not a failure.
function readHistoryRows() {
  const rows = [];
  let sawLine = false;
  let badLine = false;
  let raw;
  try {
    raw = fs.readFileSync(laneDispatchHistoryFile(), 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { rows, failed: false }; // absent: no history yet, not a failure
    return { rows, failed: true }; // exists but unreadable (EACCES, EISDIR, ...): the count below is partial
  }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    sawLine = true;
    try {
      const row = JSON.parse(s);
      if (row && typeof row === 'object') rows.push(row);
      else badLine = true;
    } catch { badLine = true; /* skip malformed line */ }
  }
  // A file with content but not one parsable object carries no history at all: it failed, whatever it is.
  return { rows, failed: sawLine && badLine && rows.length === 0 };
}

// Every parsable row of the dispatch-usage ledgers covering the calibration window, with the same failure
// discipline as readHistoryRows(): a ledger file the window needs that exists yet cannot be read, or whose content
// is not JSONL at all, is a FAILURE (returned via `failed`), never a silent "no rows". Absent files are skipped and
// a torn individual line is skipped (the ledger grows without bound; only the window matters, and one bad line must
// not change a dispatch decision). Files older than the window are not opened at all.
function readUsageRows(files, now) {
  const rows = [];
  let failed = false;
  for (const file of files) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      if (e && e.code === 'ENOENT') continue; // absent: outside the lane's recorded history, not a failure
      return { rows, failed: true }; // exists but uninspectable: the count below is partial
    }
    if (!st.isFile()) { failed = true; continue; }
    if (st.mtimeMs < now - (DISPATCH_CALIBRATION.windowDays + 2) * 86400000) continue; // too old to hold window rows
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      failed = true; // exists but unreadable: the count below is partial
      continue;
    }
    let sawLine = false;
    let fileRows = 0;
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      sawLine = true;
      try {
        const row = JSON.parse(s);
        if (row && typeof row === 'object') { rows.push(row); fileRows += 1; }
      } catch { /* one torn line: skipped, the rest of the file still counts */ }
    }
    // Parse success is tracked PER FILE: a file that exists with content but not one parsable object is not a
    // ledger, whatever the files before it yielded (a corrupt monthly file must not be masked by an earlier
    // file's valid rows — that is a partial count of the window, and a partial count calibrates a restrictive
    // ceiling out of unreadable busy history).
    if (sawLine && fileRows === 0) failed = true;
  }
  return { rows, failed };
}

// 已知限制（PM 01MA8S6R5N 裁定：不可達邊角，只記註解、不修）：歷史檔整檔損壞但仍可寫入時，每次派工的事件先
// 寫入（recordLaneDispatch）後才由本函數解析，新寫入的有效行會掩蓋先前的壞行，整檔損壞不會被偵測——只要檔內
// 還有一行有效，readHistoryRows 就不報 failed，近 7 天安靜時校準上限可能低到 1（floor(p90*1.25)）而不是預設 40。
// 此檔只由本 hook 寫入，整檔損壞需磁碟故障或外部竄改，正常操作達不到。
// Per-day dispatch counts of one lane over the DISPATCH_CALIBRATION COMPLETED days preceding `now` (today excluded:
// the day's own growing count must not move the ceiling during the spike it is meant to catch). Two sources merge:
//   1. the dispatch-history events of this hook: {lane, id, day, corr}. The daily count is the number of DISTINCT ids
//      recorded for that lane-day. No global "already known today" filter: the window below excludes today, so this
//      call's own event can never count twice, and an id that recurs on a completed day (an old transcript-named
//      row) stays countable — a session spanning midnight keeps all seven of its historical days (HISTORY-DAY
//      ISOLATION). A completed day's `corr` values (the ledger identity of the same dispatch) are collected per
//      day, so source 2 can drop the rows that overlap it WITHOUT ever looking at which session requests the lane.
//      A corr is registered ONLY after the event's id validates: an event without a valid id is discarded, and its
//      corr must never suppress a matching valid ledger row (premature correlation registration undercounts the day).
//   2. the persistent dispatch-usage ledger: a row with a lane slug (requester.lane, else seat / requester.member
//      last segment) and a usable started_at is one lane dispatch,
//      deduplicated by run_id (a start row and its finishing row are the same dispatch). A row whose run_id equals
//      the corr of a history event on the SAME day is the SAME dispatch recorded in both sources and counts once —
//      correlation, never the requesting session: another session replaying the same dispatch must not count it
//      twice (HISTORY-SOURCE OVERLAP). Rows of a dispatch the hook never saw as an invocation (rail rows with their
//      own run_id namespace) are counted: they are real dispatch activity the history does not own.
// Days with n < 1 are skipped (a day the lane did not dispatch says nothing about its busy day). Returns
// [{ day, n }] newest-first. Throws when a source that EXISTS could not be read or parsed (PARTIAL-HISTORY
// FALLBACK): a partial count that looks calm must not calibrate a restrictive ceiling — the caller propagates the
// failure to the default-ceiling branch. An absent optional file is not a failure.
// Lane slug of a dispatch-usage row. Prefer requester.lane. Live ledgers shipped with that field always null and
// carry no lane_id / ticket / tag; runner is the engine, not the lane. seat and requester.member are fleet
// addresses whose last segment is the dispatching lane slug (fleet--claude, autopilot--claude).
const USAGE_LANE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function usageLaneSlug(v) {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  return USAGE_LANE_SLUG_RE.test(t) ? t : '';
}
function usageMemberSlug(addr) {
  if (typeof addr !== 'string' || !addr.trim()) return '';
  return usageLaneSlug(addr.trim().split('/').pop());
}
function usageRowLane(row) {
  if (!row || typeof row !== 'object') return '';
  const req = row.requester && typeof row.requester === 'object' ? row.requester : null;
  const primary = req ? usageLaneSlug(req.lane) : '';
  if (primary) return primary;
  const fromSeat = usageMemberSlug(row.seat);
  if (fromSeat) return fromSeat;
  return req ? usageMemberSlug(req.member) : '';
}

function laneDayCounts(lane, now, windowDays = DISPATCH_CALIBRATION.windowDays) {
  if (!lane) return [];
  // day -> Set of distinct event ids (source 1) + set of counted run ids (source 2) + set of corr values of the
  // day's history events (the ledger identities the same day's rows may repeat).
  const byDay = new Map();
  const events = (day) => {
    let e = byDay.get(day);
    if (!e) { e = { ids: new Set(), runs: new Set(), corrs: new Set() }; byDay.set(day, e); }
    return e;
  };
  const hist = readHistoryRows();
  const histDayOk = /^\d{4}-\d{2}-\d{2}$/;
  for (const row of hist.rows) {
    if (!row || row.lane !== lane) continue;
    const day = typeof row.day === 'string' ? row.day.trim() : '';
    if (!histDayOk.test(day)) continue;
    const id = typeof row.id === 'string' ? row.id : null;
    // An event the calibration can never use — no valid event id, or a non-string corr it could never dedupe on —
    // is DISCARDED, and its corr is NEVER registered: registering it first would suppress the matching valid
    // ledger row of the same day and undercount that day (premature correlation registration). Validate the id
    // BEFORE the corr; only then does the corr count as this day's ledger identity.
    if (!id) continue;
    if (typeof row.corr === 'string' && row.corr.trim()) events(day).corrs.add(row.corr.trim());
    events(day).ids.add(id);
  }
  if (hist.failed) throw new Error(`dispatch history exists but is unreadable: ${laneDispatchHistoryFile()}`);
  const usage = readUsageRows(dispatchUsageLedgerFiles(now), now);
  for (const row of usage.rows) {
    const lane2 = usageRowLane(row);
    if (lane2 !== lane) continue;
    const ms = Number.isInteger(row.started_at) ? row.started_at * 1000
      : (Number.isInteger(row.ended_at) ? row.ended_at * 1000 : null);
    if (ms === null || ms <= 0) continue;
    const day = utcDay(ms);
    const runId = typeof row.run_id === 'string' && row.run_id.trim() ? row.run_id.trim() : null;
    if (runId) {
      const e = events(day);
      if (e.corrs.has(runId)) continue; // the same dispatch a history event of this day already owns: correlation, any session
      if (e.runs.has(runId)) continue; // a start row and its finishing row are one dispatch
      e.runs.add(runId);
    } else {
      events(day).ids.add(`usage:${ms}:${row.provider_session_id || ''}`); // no run_id: count the row once by its provider session
    }
  }
  if (usage.failed) throw new Error('dispatch-usage ledger files exist but are unreadable');
  const out = [];
  // The window is the `windowDays` COMPLETED days preceding today: i runs from 1, so `now`'s own day is excluded.
  for (let i = 1; i <= windowDays; i++) {
    const day = utcDay(now - i * 86400000);
    const e = byDay.get(day);
    const n = e ? e.ids.size + e.runs.size : 0;
    if (n >= 1) out.push({ day, n });
  }
  return out;
}

// The effective lane dispatch ceiling: { limit, source: 'config'|'p90'|'default' }. An explicit lane_dispatch_max
// (env or config file) always wins (operator override first). With fewer than DISPATCH_CALIBRATION.minDays days of
// history in the window the configured ceiling stands. Otherwise ceiling = floor(p90 * multiple) over the COMPLETED
// days only, with NO floor: a quiet lane's ceiling is quiet (that is the point of calibration). laneDayCounts
// THROWS when a source that exists could not be read or parsed (PARTIAL-HISTORY FALLBACK): a partial count that
// looks calm must never calibrate a restrictive ceiling out of unreadable busy history, so the failure goes to the
// configured ceiling with source 'default'. Every other error fails open the same way.
function laneDispatchCeiling(lane, cfg, explicit, now) {
  const base = cfg.lane_dispatch_max;
  if (explicit) return { limit: base, source: 'config' };
  try {
    const days = laneDayCounts(lane, now, DISPATCH_CALIBRATION.windowDays);
    if (days.length < DISPATCH_CALIBRATION.minDays) return { limit: base, source: 'default' };
    const counts = days.map((d) => d.n);
    const p90 = p90NearestRank(counts);
    if (p90 === null) return { limit: base, source: 'default' };
    return { limit: Math.max(1, Math.floor(p90 * DISPATCH_CALIBRATION.multiple)), source: 'p90' };
  } catch {
    return { limit: base, source: 'default' };
  }
}

function roleFromBrief(brief) {
  if (typeof brief !== 'string' || !brief) return '';
  const firstLine = brief.split(/\r?\n/, 1)[0];
  const m = firstLine.match(/(?:^|\|)\s*Role:\s*([^|\r\n]+)/i);
  return m ? m[1].trim() : '';
}

function entryUsd(e) {
  let usd = 0;
  if (e && Array.isArray(e.t)) {
    for (let i = 0; i + 1 < e.t.length; i += 2) usd += e.t[i + 1];
  }
  return usd;
}

function readTicketLedgerRows() {
  const rows = [];
  // A ticket's spend can sit in both ledgers: read the legacy one first, then the new one, so a
  // session+subagent present in both is counted once with the new ledger's figure.
  let raw = '';
  for (const file of [legacyTicketLedgerFile(), ticketLedgerFile()]) {
    try {
      raw += fs.readFileSync(file, 'utf8') + '\n';
    } catch { /* absent or unreadable ledger */ }
  }
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const row = JSON.parse(s);
      if (row && typeof row === 'object') rows.push(row);
    } catch { /* skip malformed line */ }
  }
  return rows;
}

function recordTicketLedger(sessionId, entries, now, toolInput = {}) {
  if (!sessionId || !entries) return;
  try {
    const sid = String(sessionId);
    const model = toolInput && typeof toolInput.model === 'string' ? toolInput.model.trim() : '';
    const subagentType = toolInput && typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type.trim() : '';
    const role = roleFromBrief(toolInput && typeof toolInput.prompt === 'string' ? toolInput.prompt : '');
    const existing = new Map();
    for (const row of readTicketLedgerRows()) {
      if (row.session === sid && row.subagent) {
        existing.set(`${row.ticket}\0${row.subagent}`, row.usd);
      }
    }
    const toAppend = [];
    for (const [name, e] of Object.entries(entries)) {
      if (!e || !e.ticket) continue;
      const usd = entryUsd(e);
      if (!(usd > 0)) continue;
      const key = `${e.ticket}\0${name}`;
      const prev = existing.get(key);
      if (prev !== undefined && Math.abs(prev - usd) <= 1e-9) continue;
      toAppend.push(JSON.stringify({
        ts: now,
        ticket: e.ticket,
        session: sid,
        subagent: name,
        usd,
        model,
        subagent_type: subagentType,
        role,
      }));
    }
    if (toAppend.length > 0) {
      const { ensurePrivateDir } = require('../scripts/lib/runtime-paths.js');
      const file = ticketLedgerFile();
      const ensured = ensurePrivateDir(path.dirname(file));
      if (ensured.ok) {
        fs.appendFileSync(path.join(ensured.path, path.basename(file)), toAppend.join('\n') + '\n', { mode: 0o600 });
      }
    }
  } catch { /* fail-open if ledger cannot be written */ }
}

// The correlation identity of THIS dispatch in the dispatch-usage ledger, or null. A dispatch the rails start
// (dispatch-hetero / author / review) is keyed by the rail run id, which the rail exports to the child as
// AUTOPILOT_PARENT_RUN_ID; a depth-0 session's Agent/Task row is keyed by the tool invocation itself
// (dispatch-model-guard run_id = tool_use_id). The hook stamps the same value on its history event's `corr`, so a
// dispatch recorded in BOTH sources counts once no matter which session requests the lane (HISTORY-SOURCE OVERLAP).
// Fails open to null.
function dispatchCorrelationId(payload) {
  try {
    const rail = typeof process.env.AUTOPILOT_PARENT_RUN_ID === 'string' ? process.env.AUTOPILOT_PARENT_RUN_ID.trim() : '';
    if (rail) return rail;
    const tui = typeof payload.tool_use_id === 'string' ? payload.tool_use_id.trim() : '';
    return tui || null;
  } catch {
    return null;
  }
}

// Record this call's lane dispatch event (LANE DISPATCH CALIBRATION): one append of
// {lane, id: <eventId>, day, at, corr}, where `id` is the identity of THIS tool invocation and `day` is the UTC
// calendar day of `now`. The daily count is the number of DISTINCT ids recorded for the lane-day, never a
// cumulative total: every invocation appends its own event and the count cannot collapse — not two concurrent
// invocations of one session (they see the same transcript snapshot), not repeated denied attempts (a denied
// attempt creates no new transcript). The caller records on BOTH sides of the decision — an allowed dispatch and a
// denied one are each eligible dispatches the ceiling saw. `corr` (dispatchCorrelationId) lets the ledger side of
// the calibration drop the row of this same dispatch. Fails open: the history only informs a ceiling, so a failed
// write never changes a dispatch decision.
function recordLaneDispatch(lane, eventId, now, corr) {
  if (!lane || !eventId) return;
  try {
    const file = laneDispatchHistoryFile();
    const day = utcDay(now);
    const line = `${JSON.stringify({ lane, id: eventId, day, at: new Date(now).toISOString(), corr: corr || null })}\n`;
    const { ensurePrivateDir } = require('../scripts/lib/runtime-paths.js');
    const ensured = ensurePrivateDir(path.dirname(file));
    if (!ensured.ok) return; // fail-open: never write outside a private dir
    fs.appendFileSync(path.join(ensured.path, path.basename(file)), line, { mode: 0o600 });
  } catch { /* fail-open: the history only informs a ceiling */ }
}

function ticketLedgerSpend(ticket) {
  if (!ticket) return 0;
  const bySubagent = new Map();
  for (const row of readTicketLedgerRows()) {
    if (row.ticket !== ticket) continue;
    if (typeof row.usd !== 'number' || !Number.isFinite(row.usd) || row.usd < 0) continue;
    const key = `${row.session || ''}\0${row.subagent || ''}`;
    bySubagent.set(key, row.usd);
  }
  let total = 0;
  for (const v of bySubagent.values()) total += v;
  return total;
}

function loadCache(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (v && v.schema === CACHE_SCHEMA && v.files && typeof v.files === 'object') return v.files;
  } catch { /* cold */ }
  return {};
}

function saveCache(file, files) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ schema: CACHE_SCHEMA, files }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* a cache that cannot be written is only slower */ }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

const OWN_TRANSCRIPT_RE = /(?:^|[\\/])subagents[\\/]agent-([^\\/]+)\.jsonl$/;

// The subagents dir of the session, whether the dispatcher is depth-0 (transcript_path = main transcript) or a subagent
// (transcript_path = its own agent-*.jsonl inside that dir). Unknown which one the harness sends, so try both.
function resolveDir(payload) {
  const tp = payload.transcript_path;
  const cands = [];
  if (OWN_TRANSCRIPT_RE.test(tp)) cands.push(path.dirname(tp));
  cands.push(path.join(path.dirname(tp), String(payload.session_id), 'subagents'));
  for (const c of cands) if (isDir(c)) return c;
  return null;
}

// Lane of a transcript: its own brief Lane:, else the first ancestor (meta parentAgentId chain, a cycle is cut by the
// MAX_ANCESTOR_DEPTH hop cap) with a brief Lane:, else (withDesc) its own description. Entries are keyed by file name.
function laneOf(entries, name, withDesc) {
  const e = entries[name];
  if (!e) return null;
  if (e.briefLane) return e.briefLane;
  let cur = e;
  for (let i = 0; i < MAX_ANCESTOR_DEPTH && cur && cur.parent; i++) {
    const pn = `agent-${cur.parent}.jsonl`;
    cur = Object.prototype.hasOwnProperty.call(entries, pn) ? entries[pn] : null;
    if (cur && cur.briefLane) return cur.briefLane;
  }
  return withDesc ? e.descLane : null;
}

// Entries for every agent-*.jsonl of the session. null => no subagents dir yet (nothing to count).
function collect(payload) {
  const dir = resolveDir(payload);
  if (dir === null) return null;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
  const cpath = cacheFile(payload.session_id);
  const cached = loadCache(cpath);
  const next = {};
  let dirty = false;
  for (const name of names) {
    if (!/^agent-.+\.jsonl$/.test(name)) continue;
    const file = path.join(dir, name);
    let st;
    try { st = fs.statSync(file); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }
    const hit = intact(cached[name]) ? cached[name] : null;
    // ctime: a same-size rewrite that puts the old mtime back is still a change. The meta.json sidecar is on purpose not
    // re-read while its transcript is unchanged: the decisions must stay the ones made before the cursor existed.
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino && hit.ctimeMs === st.ctimeMs) {
      next[name] = hit;
      continue;
    }
    const meta = path.join(dir, name.replace(/\.jsonl$/, '.meta.json'));
    // Same or smaller size with a new mtime or ctime is a rewrite, not an append: no cursor.
    const prev = hit && st.size > hit.size ? hit : null;
    next[name] = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, ...parseTranscript(file, meta, prev) };
    next[name].sum = entrySum(next[name]);
    dirty = true;
  }
  if (Object.keys(cached).some((k) => !next[k])) dirty = true;
  if (dirty) saveCache(cpath, next);
  return next;
}

// Cached entries plus the resolved lane (ancestry applied) for counting.
function withLanes(entries) {
  const out = {};
  for (const name of Object.keys(entries)) out[name] = { ...entries[name], lane: laneOf(entries, name, true) };
  return out;
}

// ---- counting ------------------------------------------------------------------------------------------------------

function tally(entries, lane, now, countNested = COUNT_NESTED_DISPATCHES, ticket = null, windowMinutes = DEFAULTS.lane_window_minutes, briefHash = null) {
  const floor = now - HOUR_MS;
  const windowOn = windowMinutes > 0;
  const laneFloor = windowOn ? now - windowMinutes * 60 * 1000 : null;
  const lanes = new Map();
  let hourTurns = 0;
  let hourUsd = 0;
  let ticketUsd = 0;
  let ticketStartsInWindow = 0;
  const reopenFloor = now - TICKET_REOPEN_WINDOW_MS;
  for (const e of Object.values(entries)) {
    const inLaneWindow = !windowOn || (typeof e.startMs === 'number' && e.startMs > laneFloor);
    if (e.lane && inLaneWindow) {
      const l = lanes.get(e.lane) || { dispatches: 0, turns: 0 };
      if (!e.reviewer && (countNested || !(e.depth >= 2))) l.dispatches += 1;
      l.turns += e.n;
      lanes.set(e.lane, l);
    }
    if (ticket && e.ticket === ticket) {
      for (let i = 0; i + 1 < e.t.length; i += 2) ticketUsd += e.t[i + 1];
      // Idle rerun: same ticket, same brief, earlier run left no output. A different brief runs in parallel without a cap.
      if (briefHash && e.briefHash === briefHash && e.produced === false
        && typeof e.startMs === 'number' && e.startMs > reopenFloor && e.startMs <= now) ticketStartsInWindow += 1;
    }
    if (!(e.mtimeMs > floor)) continue; // only the hour total may skip old files
    for (let i = 0; i + 1 < e.t.length; i += 2) {
      const ts = e.t[i];
      if (ts !== null && ts > floor) { hourTurns += 1; hourUsd += e.t[i + 1]; }
    }
  }
  let heaviest = null;
  for (const [name, l] of lanes) {
    if (!heaviest || l.turns > heaviest.turns) heaviest = { lane: name, ...l };
  }
  const own = lane && lanes.get(lane) ? lanes.get(lane) : { dispatches: 0, turns: 0 };
  return { laneDispatches: own.dispatches, laneTurns: own.turns, hourTurns, hourUsd, ticketUsd, ticketStartsInWindow, heaviest, files: Object.keys(entries).length };
}

function contextLine(c) {
  const hv = c.heaviest ? `${c.heaviest.lane} (${c.heaviest.turns} turns, ${c.heaviest.dispatches} dispatches)` : 'none';
  return `subagent-budget: last 60 min ${c.hourTurns} subagent turns, ~$${c.hourUsd.toFixed(2)} est.; heaviest lane: ${hv}.`;
}

// ---- side effects --------------------------------------------------------------------------------------------------

function slug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'x';
}

function appendAckRow(payload, laneLabel, n, reason, hits) {
  const { spawnSync } = require('child_process');
  const row = {
    decision_id: `budget-ack-${slug(laneLabel)}-${n}`,
    round: 0,
    class: 'tactical',
    rationale: `Budget-Ack: ${reason} (passed: ${hits.map((h) => h.id).join(', ')})`,
    reversibility: 'reversible',
    refs: [],
  };
  const script = path.join(__dirname, '..', 'scripts', 'decision-ledger.js');
  const r = spawnSync(process.execPath, [script, 'append', '--kind', 'decision', '--json', JSON.stringify(row)], {
    cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd(),
    encoding: 'utf8',
    timeout: 8000,
  });
  if (r.status !== 0) process.stderr.write(`subagent-budget: decision-ledger append failed (${String(r.stderr || '').trim().slice(0, 200)})\n`);
}

// Audit row for a runaway deny: one `runaway_block` decision per blocked dispatch. The id carries the counts and a time
// stamp so repeated blocks of one lane each leave a row (the ledger skips a repeated decision_id).
function appendRunawayRow(payload, laneLabel, hits, multiple) {
  try {
    const { spawnSync } = require('child_process');
    const row = {
      decision_id: `runaway_block-${slug(laneLabel)}-${hits.map((h) => `${h.id}${h.actual}`).join('-')}-${nowMs()}`,
      round: 0,
      class: 'tactical',
      rationale: `runaway_block: ${hits.map((h) => `${h.id} ${h.actual}/${h.limit}`).join(', ')} (runaway_multiple ${multiple}; lane ${laneLabel}; no owner card)`,
      reversibility: 'reversible',
      refs: [],
    };
    const script = path.join(__dirname, '..', 'scripts', 'decision-ledger.js');
    const r = spawnSync(process.execPath, [script, 'append', '--kind', 'decision', '--json', JSON.stringify(row)], {
      cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd(),
      encoding: 'utf8',
      timeout: 8000,
    });
    if (r.status !== 0) process.stderr.write(`subagent-budget: runaway audit append failed (${String(r.stderr || '').trim().slice(0, 200)})\n`);
  } catch (e) {
    process.stderr.write(`subagent-budget: runaway audit append failed (${e.message})\n`);
  }
}

// Opens the owner card once per (session, key). Returns { id, fresh } or null when no card could be made.
function ensureCard(payload, key, hit, c) {
  try {
    const L = require('./live-session-lib.js');
    const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
    const sid = sanitizeSessionId(payload.session_id);
    const keyName = key === 'root' ? 'root' : `${slug(key)}-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
    const ptr = path.join(L.liveBase(), 'subagent-budget', 'cards', `${sid}-${keyName}.json`);
    fs.mkdirSync(path.dirname(ptr), { recursive: true, mode: 0o700 });
    return L.withLock(ptr, () => {
      const prev = L.readJsonFile(ptr);
      if (prev && typeof prev.decision_id === 'string') return { id: prev.decision_id, fresh: false };
      if (typeof payload.cwd !== 'string' || !payload.cwd) return null;
      const { openDecision } = require('../scripts/open-decision.js');
      const { markerRoot } = require('./ask-decision.js');
      const where = key === 'root' ? '整個 session' : `lane「${key}」`;
      const r = openDecision({
        cwd: payload.cwd,
        root: markerRoot(payload.session_id),
        session: sid,
        question: `子代理預算閘擋下一次派工（${where}）：${hit.text}。要放行、調高上限，還是收掉這條 lane？`,
        background: `${contextLine(c)} 派工時在 brief 前 10 行加 \`Budget-Ack: <理由>\` 可放行（會記入 decision ledger）；`
          + '上限在 ~/.autopilot/config.json 的 subagent_budget，或設 AUTOPILOT_SUBAGENT_BUDGET_MODE=remind|warn|off。',
        source: 'subagent-budget hook',
        origin: 'subagent_budget',
      });
      if (r.status !== 'ok') { process.stderr.write(`subagent-budget: card not opened (${r.message})\n`); return null; }
      L.atomicWriteJson(ptr, { schema: 'autopilot.subagent-budget-card/1', decision_id: r.id, decision_file: r.file, key });
      return { id: r.id, fresh: true };
    });
  } catch (e) {
    process.stderr.write(`subagent-budget: card not opened (${e.message})\n`);
    return null;
  }
}

// Every hook-log row this hook writes carries a tally outcome (hooks/_shared/hook-log.js OUTCOMES,
// counted by scripts/hook-log-tally.js over 14 days): warn rows -> 'warn', deny rows -> 'block',
// a Budget-Ack pass -> 'override' (the ack is the recorded exception that let the dispatch through).
function logRows(hits, payload, outcome) {
  try {
    const { record, callFields } = require('./_shared/hook-log');
    for (const h of hits) record({ hook: 'subagent-budget', rule: h.id, decision: outcome === 'block' ? 'block' : 'warn', intercepted: outcome === 'block', outcome, ...callFields(payload) });
  } catch { /* fail-open: the log must never change a dispatch decision */ }
}

// Seat member from the session fleet address (FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS, else fleet whoami).
function isInfraSeat(env = process.env) {
  const { seatAddressOf, memberOf } = require('./lib/ask-guard.js');
  try {
    return INFRA_SEAT_MEMBERS.has(memberOf(seatAddressOf(env)));
  } catch {
    return false;
  }
}

function warnInfra(payload, hits, text) {
  process.stderr.write(`subagent-budget: infra seat, not blocking: ${text}\n`);
  logRows(hits, payload, 'warn');
  emit({ additionalContext: withAdvisory(payload, `subagent-budget (infra seat, not blocking): ${text}`) });
}

function emit(obj) {
  try { fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...obj } })}\n`); } catch { /* fail-open */ }
}

// Numbers in the allow-line (turns, USD, heaviest lane) do not count as a new advisory.
function shapeAdvisory(text) {
  return String(text).replace(/\d+(\.\d+)?/g, '#');
}

function emitAllowContext(payload, key, text) {
  const shown = dedupe(payload, key, text, shapeAdvisory);
  if (!shown) return;
  emit({ additionalContext: shown });
}

// ---- main ----------------------------------------------------------------------------------------------------------

function run(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.hook_event_name === 'SubagentStop') {
    const { cfg } = loadConfig();
    if (cfg.mode === 'off') return;
    if (process.env.AUTOPILOT_TICKET_BUDGET === '0') return;
    if (typeof payload.session_id !== 'string' || !payload.session_id
      || typeof payload.transcript_path !== 'string' || !payload.transcript_path) return;
    const raw = collect(payload);
    if (raw) recordTicketLedger(payload.session_id, raw, nowMs());
    return;
  }
  if (payload.tool_name !== 'Agent' && payload.tool_name !== 'Task') return;
  const { cfg, laneDispatchMaxExplicit } = loadConfig();
  if (cfg.mode === 'off') return;
  const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const brief = typeof input.prompt === 'string' ? input.prompt : '';
  // Read-only agent types (agents/probe|hands|test-runner|transcript-digest) need no Lane: line.
  const needLane = isEngineBrief(brief) && !READONLY_AGENT_TYPES.has(String(input.subagent_type || '').replace(/^autopilot:/, ''));
  const noTranscript = typeof payload.session_id !== 'string' || !payload.session_id
    || typeof payload.transcript_path !== 'string' || !payload.transcript_path;
  if (noTranscript) {
    // Nothing to count. The lane format rule needs no transcript though: a depth-0 Engine: brief without a Lane: is
    // still checked; every other payload fails open.
    const sub = typeof payload.agent_id === 'string' && payload.agent_id;
    if (!(needLane && !sub && !laneFromBrief(brief))) {
      process.stderr.write('subagent-budget: no session_id/transcript_path on the payload, allowing (fail-open)\n');
      return;
    }
    payload = { ...payload, transcript_path: '' };
  }
  const now = nowMs();
  const ticketBudgetEnabled = process.env.AUTOPILOT_TICKET_BUDGET !== '0';
  let ticket = null;
  if (ticketBudgetEnabled) {
    try { ticket = findTaskId(brief); } catch { ticket = null; }
  }
  const raw = noTranscript ? null : collect(payload);
  if (raw === null) {
    // No subagents dir: nothing to count and no ancestry to inherit from. A depth-0 Engine: brief with no Lane: is
    // still a format error (the first dispatch of a session is where the lane must start); anything else fails open
    // unless a Fleet-Task ticket has prior spend in the cross-session ledger.
    const sub = (typeof payload.agent_id === 'string' && payload.agent_id) || OWN_TRANSCRIPT_RE.test(payload.transcript_path);
    if (!(needLane && !sub && !laneFromBrief(brief)) && !ticket) return;
  }
  if (raw && ticketBudgetEnabled) recordTicketLedger(payload.session_id, raw, now, input);
  const entries = withLanes(raw || {});

  let lane = laneFromBrief(brief);
  if (!lane) {
    // A subagent dispatching without a Lane: line joins its own lane (the one its transcript is attributed to).
    const own = typeof payload.agent_id === 'string' && payload.agent_id ? payload.agent_id : (OWN_TRANSCRIPT_RE.exec(payload.transcript_path) || [])[1];
    if (own && raw) lane = laneOf(raw, `agent-${own}.jsonl`, false);
  }
  const laneMissing = needLane && !lane;
  // Only a brief that is not an Engine: brief falls back to the description; an Engine: brief with no lane stays
  // lane-less (root total only), so a missing Lane: is never billed to, or carded under, a description lane.
  let laneFromDesc = false;
  if (!lane && !needLane) {
    lane = laneFromDescription(input.description);
    laneFromDesc = Boolean(lane);
  }
  const reviewer = isReviewer(brief);
  const c = tally(entries, lane, now, COUNT_NESTED_DISPATCHES, ticket, cfg.lane_window_minutes, briefHashOf(brief));

  // Lane dispatch history (LANE DISPATCH CALIBRATION): this call IS one dispatch attempt of the lane — the first of
  // an empty window included — so every non-reviewer attempt with a lane records ONE event before the ceiling check
  // (a denied attempt is an eligible dispatch the ceiling saw, and recording it keeps the history honest). The event
  // id is the identity of THIS tool invocation, never a transcript name: two concurrent invocations of one session
  // see the same transcript snapshot and a repeated denied attempt creates no new transcript, so a transcript-derived
  // id would collapse both into one event and undercount the day. tool_use_id scopes the id to the invocation; when
  // the payload carries none, a per-invocation random keeps every attempt distinct. The correlation id (the ledger
  // run_id of the same dispatch) is stamped on the event so the calibration can dedupe a dispatch counted by BOTH
  // sources no matter which session requests the lane. Calibration itself reads only the COMPLETED days, so today's
  // rows never move the ceiling during the day's own spike — and no global "already known today" filter is needed
  // (it would delete completed-day events whose ids recur today).
  // Calibration and dispatch-history accounting key on a real Lane: (brief or inherited).
  // An Agent description is not a lane identity and must not inherit that lane's calibrated ceiling.
  const calibLane = laneFromDesc ? null : lane;
  const dispatchEventId = (function () {
    if (!calibLane) return null;
    const tui = typeof payload.tool_use_id === 'string' ? payload.tool_use_id.trim() : '';
    if (tui) return `inv:${tui}`;
    try {
      return `inv:${crypto.randomBytes(8).toString('hex')}`;
    } catch {
      return `inv:${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    }
  })();
  const countedDispatch = Boolean(calibLane) && !reviewer;
  const corr = countedDispatch ? dispatchCorrelationId(payload) : null;
  if (countedDispatch) recordLaneDispatch(calibLane, dispatchEventId, now, corr);
  const ceiling = laneDispatchCeiling(calibLane, cfg, laneDispatchMaxExplicit, now);

  // Same Fleet-Task reopened 3 or more times inside 10 minutes: the only deny in warn mode.
  if (ticket && c.ticketStartsInWindow >= TICKET_REOPEN_BLOCK_AT) {
    logRows([{ id: 'ticket-reopen' }], payload, 'block');
    emit({
      permissionDecision: 'deny',
      permissionDecisionReason: `票務 ${ticket} 在 10 分鐘內已重開 ${c.ticketStartsInWindow} 次（第 ${TICKET_REOPEN_BLOCK_AT} 次重開起擋下）。`
        + '這是同一張單同一份 brief 的空轉（前面的子代理沒有 commit、result 或檔案寫入），不是預算上限。換帳號或範圍的 brief 不受影響。請先回報這張單的進度。'
        + gateHint('同一張 Fleet-Task 同一份 brief、前面沒有產出，在 10 分鐘內第 3 次重開會被擋下', 'hooks/README.md'),
    });
    return;
  }

  // Per-ticket Claude budget (warn only, regardless of mode; Claude-Budget still overrides the number; fail-open on error).
  let ticketAdvisory = '';
  if (ticket && ticketBudgetEnabled) {
    try {
      const briefBudget = claudeBudgetFromPromptOrFile(brief, typeof payload.cwd === 'string' ? payload.cwd : '');
      const ticketBudget = briefBudget !== null ? briefBudget : cfg.per_ticket_usd;
      const spentUsd = Math.max(c.ticketUsd, ticketLedgerSpend(ticket));
      const hardUsd = ticketBudget * 10;
      if (spentUsd > 0 && ticketBudget > 0 && spentUsd >= hardUsd) {
        logRows([{ id: 'ticket-budget-10x' }], payload, 'block');
        emit({
          permissionDecision: 'deny',
          permissionDecisionReason: `票務 ${ticket} 的 Claude 花費已到提示額的 10 倍（已花費 $${spentUsd.toFixed(2)} / 提示額 $${ticketBudget.toFixed(2)}，硬擋 $${hardUsd.toFixed(2)}）。`
            + '這是本次 session 子代理花費加總，重開後歸零，不是帳戶金額上限。'
            + gateHint('單張票務的 session 花費到提示額 10 倍會被擋下', 'hooks/README.md'),
        });
        return;
      }
      if (spentUsd >= ticketBudget) {
        const msg = `票務 ${ticket} 的 Claude 預算已用盡（已花費 $${spentUsd.toFixed(2)} / 提示額 $${ticketBudget.toFixed(2)}）。只警告，不擋派工。`
          + '若已核准加碼，請在 Agent 提示詞內加一行「Claude-Budget: <美元數>」（整行、行首，無縮排），或在 ~/.autopilot/config.json 的 subagent_budget.per_ticket_usd 調整預設。';
        process.stderr.write(`subagent-budget: ${msg}\n`);
        ticketAdvisory = ` ${msg}`;
      } else if (spentUsd >= 0.8 * ticketBudget) {
        ticketAdvisory = ` 票務 ${ticket} 的 Claude 預算已使用 ${Math.round((spentUsd / ticketBudget) * 100)}%（$${spentUsd.toFixed(2)} / $${ticketBudget.toFixed(2)}）。`;
      }
    } catch { /* fail-open on ticket budget error */ }
  }

  const hits = [];
  if (lane && !reviewer && c.laneDispatches >= ceiling.limit && fillCeiling(payload) === null) {
    const src = ceiling.source === 'p90' ? 'p90-calibrated' : ceiling.source === 'config' ? 'config' : 'default';
    hits.push({ id: 'lane_dispatch_max', scope: lane, actual: c.laneDispatches, limit: ceiling.limit, text: `lane '${lane}' already has ${c.laneDispatches} dispatches (lane_dispatch_max ${ceiling.limit}, ${src})` });
  }
  if (lane && c.laneTurns >= cfg.lane_turns_max) {
    hits.push({ id: 'lane_turns_max', scope: lane, actual: c.laneTurns, limit: cfg.lane_turns_max, text: `lane '${lane}' already used ${c.laneTurns} subagent turns (lane_turns_max ${cfg.lane_turns_max})` });
  }
  if (c.hourTurns >= cfg.root_turns_per_hour_max) {
    hits.push({ id: 'root_turns_per_hour_max', scope: 'root', actual: c.hourTurns, limit: cfg.root_turns_per_hour_max, text: `this session's subagents used ${c.hourTurns} turns in the last 60 minutes (root_turns_per_hour_max ${cfg.root_turns_per_hour_max})` });
  }

  // Warn mode used to print lane_missing and keep going. That warning is gone. Remind mode still denies.
  if (laneMissing && cfg.mode !== 'warn') {
    hits.push({
      id: 'lane_missing',
      scope: 'format',
      noCard: true,
      text: 'the brief starts with "Engine:" but carries no valid "Lane:" line (and none is inherited from the dispatcher), so the lane ceilings cannot apply',
    });
  }

  // hourTurns >= root_turns_per_hour_max always pushes a hit above, so a status line on the
  // empty-hits path can never be reached. The hour line is printed only from a hit path.
  const statusLine = hits.some((h) => h.id === 'root_turns_per_hour_max') ? contextLine(c) : '';
  const line = statusLine + ticketAdvisory;
  if (hits.length === 0) {
    // Ticket warnings and the concurrency advisory still surface. The hour line does not.
    const text = withAdvisory(payload, ticketAdvisory.trim());
    if (text.trim()) emitAllowContext(payload, 'subagent-budget:allow', text);
    return;
  }

  const summary = hits.map((h) => h.text).join('; ');
  const ack = ackFromBrief(brief);
  if (cfg.mode === 'warn') {
    const runaway = cfg.runaway_multiple > 0
      ? hits.filter((h) => h.limit > 0 && !RUNAWAY_WARN_ONLY.has(h.id) && h.actual >= cfg.runaway_multiple * h.limit)
      : [];
    if (runaway.length === 0) {
      process.stderr.write(`subagent-budget: ${summary}\n`);
      // Warn mode blocks nothing here: it is log-only, and the shared hook log says so (per 01M88SBJ98).
      logRows(hits, payload, 'warn');
      emitAllowContext(payload, 'subagent-budget:warn', withAdvisory(payload, `subagent-budget (warn mode, not blocking): ${summary}. ${line}`));
      return;
    }
    const rtext = runaway.map((h) => `${h.id} ${h.actual} is ${(h.actual / h.limit).toFixed(1)}x its limit ${h.limit}`).join('; ');
    if (isInfraSeat()) {
      warnInfra(payload, runaway, `${rtext}. ${summary}. ${line}`);
      return;
    }
    if (ack && ack.reason) {
      appendAckRow(payload, lane || 'root', (lane ? c.laneDispatches : c.files) + 1, ack.reason, runaway);
      logRows(runaway, payload, 'override');
      emitAllowContext(payload, 'subagent-budget:ack', withAdvisory(payload, `subagent-budget: runaway ceiling passed on Budget-Ack (${rtext}). ${line}`));
      return;
    }
    appendRunawayRow(payload, lane || 'root', runaway, cfg.runaway_multiple);
    // No ensureCard here, on purpose: the operator answers budget cards with "you decide", so this path only blocks and logs.
    logRows(runaway, payload, 'block');
    emit({
      permissionDecision: 'deny',
      permissionDecisionReason: `subagent-budget: runaway ceiling, dispatch denied (warn mode, no owner card opened). ${rtext}; `
        + `runaway_multiple ${cfg.runaway_multiple}. ${summary}. `
        + 'To proceed anyway, re-dispatch with a line "Budget-Ack: <reason, at least 8 characters>" in the first 10 lines of the brief '
        + '(it is logged to the decision ledger); otherwise stop re-dispatching this lane and report to the owner. '
        + 'Tuning: raise the ceilings (lane_dispatch_max, lane_turns_max, root_turns_per_hour_max) or runaway_multiple (0 turns this guard off) in subagent_budget in ~/.autopilot/config.json, '
        + 'or AUTOPILOT_SUBAGENT_BUDGET_RUNAWAY_MULTIPLE; AUTOPILOT_SUBAGENT_BUDGET_MODE=remind|warn|off.'
        + gateHint('要繼續就加 "Budget-Ack: <理由>" 行（≥8 字）再派；否則停止重派並回報操作員', 'hooks/README.md')
        + headerDenialSuffix(brief, input.model, { engineBy: 'other', laneBy: 'self', includeLane: false }),
    });
    return;
  }
  if (ack && ack.reason) {
    appendAckRow(payload, lane || 'root', (lane ? c.laneDispatches : c.files) + 1, ack.reason, hits);
    logRows(hits, payload, 'override');
    emitAllowContext(payload, 'subagent-budget:ack', withAdvisory(payload, `subagent-budget: passed on Budget-Ack (${summary}). ${line}`));
    return;
  }
  if (isInfraSeat()) {
    warnInfra(payload, hits, `${summary}. ${line}`);
    return;
  }
  const budgetHit = hits.find((h) => !h.noCard);
  const card = budgetHit ? ensureCard(payload, budgetHit.scope, budgetHit, c) : null;
  const laneNote = laneMissing ? `${LANE_FORMAT_HELP} ` : '';
  const cardNote = !budgetHit
    ? 'No owner panel card is opened for this (format problem only).'
    : card
    ? `Owner panel card ${card.id} ${card.fresh ? 'has been opened' : 'is already open'} for this ${budgetHit.scope === 'root' ? 'session' : 'lane'}.`
    : 'No owner panel card could be opened.';
  const ackNote = ack
    ? 'Your Budget-Ack line was ignored: the reason needs at least 8 characters. '
    : '';
  logRows(hits, payload, 'block');
  emit({
    permissionDecision: 'deny',
    permissionDecisionReason: `subagent-budget: dispatch denied. ${summary}. `
      + (statusLine ? `${statusLine} ` : '')
      + `Counts: lane dispatches ${c.laneDispatches}, lane turns ${c.laneTurns}, root turns in last 60 min ${c.hourTurns}. `
      + `${laneNote}${ackNote}To proceed anyway, re-dispatch with a line "Budget-Ack: <reason, at least 8 characters>" in the first 10 lines of the brief `
      + '(it is logged to the decision ledger); otherwise stop re-dispatching this lane and report to the owner. '
      + `${cardNote} Tuning: subagent_budget in ~/.autopilot/config.json, or AUTOPILOT_SUBAGENT_BUDGET_MODE=remind|warn|off.`
      + gateHint('要繼續就加 "Budget-Ack: <理由>" 行（≥8 字）再派；否則停下來回報操作員', 'hooks/README.md')
      + headerDenialSuffix(brief, input.model, { engineBy: 'other', laneBy: 'self', includeLane: laneMissing }),
  });
}

module.exports = { ticketLedgerSpend, run, collect, withLanes, tally, resolveDir, contentText, firstUserMessage, laneOf, laneFromBrief, laneFromDescription, ackFromBrief, claudeBudgetFromBrief, isReviewer, isEngineBrief, INFRA_SEAT_MEMBERS, isInfraSeat };

if (require.main === module) {
  try {
    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch { /* no stdin */ }
    run(JSON.parse(raw || '{}'));
  } catch (e) {
    try { process.stderr.write(`subagent-budget: ${e && e.message ? e.message : e} (fail-open)\n`); } catch { /* ignore */ }
  }
  process.exit(0);
}
