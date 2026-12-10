#!/usr/bin/env node
'use strict';

// scripts/lib/event-attribution.js - the five attribution fields that let a consumer (capacity: tokens per accepted
// merge, split by lane x model x pool) join a dispatch event or a cost.turn row to a run, a Fleet task, a pool and a commit.
//   run_id      the dispatch run id (cost rows: AUTOPILOT_PARENT_RUN_ID, which the rails export to the child; top-level session: null)
//   fleet_task  a Fleet task id, ULID shape only, else null
//   pool        subscription/account ALIAS (claude: acct-<sha8> or AUTOPILOT_ACCOUNT; other engines: noncq pool key, endpoint
//               name or runner name). Never a token, email or credential path (lib/account-alias.js returns hashes only).
//   commit      head sha the run produced, set only by an event emitted after the run ends; else null
//   lane        slug ^[a-z0-9][a-z0-9._-]{0,63}$ else null
//   member      (cost.turn only, additive) the fleet seat address ns/courier/member of the session that spent it; null when unknown
//               (never guessed): env FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS / FLEET_MEMBER / FLEET_SEAT when address-shaped, else a cached
//               `fleet whoami --session` answer.
//   fleet_task  for a top-level seat session with no rail env: the seat's own open task with the latest progress (seatTaskFor).
// API: fleetTask(v) laneSlug(v) runIdOf(v) poolFor({runner,endpoint,env}) fromEnv(env) memberAddress(v) memberFor({env,sessionId,whoami,cacheFile})
// CLI: node event-attribution.js pool --runner R [--endpoint E]   -> prints a JSON string or null (always exit 0)
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { claudeAccount, codexAccount } = require('./account-alias');

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const LANE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const POOL_RE = /^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.@-]+)?$/;
const CLAUDE_FAMILY = ['claude', 'claude-native', 'cc-shim', 'claude-code'];

const MEMBER_RE = /^[^/\s@]+\/[^/\s@]+\/[^/\s@]+$/;
const ok = (re, v) => (typeof v === 'string' && re.test(v) ? v : null);
const fleetTask = (v) => ok(ULID_RE, v);
const laneSlug = (v) => ok(LANE_RE, v);
const runIdOf = (v) => ok(RUN_RE, v);
// A fleet seat address; an @<session> suffix is dropped. Anything else (a bare seat name, a path) is null.
const memberAddress = (v) => (typeof v === 'string' ? ok(MEMBER_RE, v.trim().replace(/@.*$/, '')) : null);

// The session's seat address, or null. Env first (no subprocess); else the cached whoami answer for this session; else one
// `whoami` call, cached only when it answered. `whoami(sessionId) -> address|null` and `cacheFile` are injectable for tests.
function memberFor({ env, sessionId, whoami, cacheFile } = {}) {
  const e = env || process.env;
  const fromEnv = memberAddress(e.FLEET_ADDRESS) || memberAddress(e.AUTOPILOT_FLEET_ADDRESS) || memberAddress(e.FLEET_MEMBER) || memberAddress(e.FLEET_SEAT);
  if (fromEnv) return fromEnv;
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  let cache = {};
  try {
    if (cacheFile && fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cache = parsed;
    }
  } catch (_) { cache = {}; }
  if (Object.prototype.hasOwnProperty.call(cache, sid)) return memberAddress(cache[sid]);
  let addr = null;
  try { addr = memberAddress(whoami ? whoami(sid) : null); } catch (_) { addr = null; }
  if (addr && cacheFile) {
    try { cache[sid] = addr; fs.writeFileSync(cacheFile, JSON.stringify(cache)); } catch (_) { /* cache is an optimisation */ }
  }
  return addr;
}

// A top-level seat session has no dispatch-rail env, so its fleet_task is the seat's own open task (state running / waiting,
// assignee == member) with the latest last_progress_at. `list() -> task rows | null` is `fleet tasks --mine --json`; the answer
// is cached per session for 120 s (a Stop hook fires every turn). Anything unreadable gives null.
const OPEN_STATES = new Set(['running', 'waiting', 'queued']);
const SEAT_TASK_CLOSED_GRACE_MS = 30 * 60 * 1000;

function seatTaskFor({ member, sessionId, list, cacheFile, now = Date.now() } = {}) {
  const sid = String(sessionId || '').trim();
  if (!member || !sid) return null;
  let cache = {};
  try {
    if (cacheFile && fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cache = parsed;
    }
  } catch (_) { cache = {}; }
  const hit = cache[sid];
  if (hit && now - hit.at < 120000) return fleetTask(hit.task);
  let task = null;
  let answered = false;
  try {
    const rows = list ? list() : null;
    if (Array.isArray(rows)) {
      answered = true;
      const mine = rows.filter((t) => t && OPEN_STATES.has(t.state) && memberAddress(t.assignee_addr) === member && fleetTask(t.task_id));
      mine.sort((a, b) => String(b.last_progress_at || '').localeCompare(String(a.last_progress_at || '')));
      task = mine.length ? mine[0].task_id : null;
    }
  } catch (_) { task = null; }
  if (!answered) return hit ? fleetTask(hit.task) : null; // fleet down: the stale answer beats nothing
  // A task closed inside this turn is gone from the open list by the time Stop runs: the turn's spend still belongs to
  // the task seen open last, if that sighting is recent (PM 01M9FATVER, ledger gap 01M94GAGT4). Never across 30 min.
  const prev = hit && hit.last && fleetTask(hit.last.task) && now - hit.last.at < SEAT_TASK_CLOSED_GRACE_MS ? hit.last : null;
  const last = task ? { task, at: now } : prev;
  if (!task && prev) task = prev.task;
  if (cacheFile) {
    try { cache[sid] = { at: now, task, last }; fs.writeFileSync(cacheFile, JSON.stringify(cache)); } catch (_) { /* optimisation only */ }
  }
  return task;
}

function noncqKey(runner, endpoint) {
  try {
    const pools = JSON.parse(fs.readFileSync(path.join(__dirname, 'noncq-pools.json'), 'utf8'));
    const hits = Object.values(pools).filter((p) => p && p.runner === runner && (!p.endpoint || p.endpoint === endpoint));
    // an entry naming this endpoint is more specific than a runner-only entry
    const best = hits.find((p) => p.endpoint && p.endpoint === endpoint) || hits[0];
    return best ? ok(POOL_RE, best.key) : null;
  } catch (_) { return null; }
}

function poolFor({ runner, endpoint, env } = {}) {
  const e = env || process.env;
  const r = typeof runner === 'string' && runner ? runner : null;
  const ep = typeof endpoint === 'string' && endpoint ? endpoint : null;
  if (r && CLAUDE_FAMILY.includes(r) && !ep) return ok(POOL_RE, claudeAccount(e));
  if (r) {
    const key = noncqKey(r, ep);
    if (key) return key;
    if (ep) return ok(POOL_RE, ep);
    if (r === 'codex') return ok(POOL_RE, codexAccount(e));
    return ok(POOL_RE, r);
  }
  // no runner: a Claude session (cost-tracker)
  return ok(POOL_RE, claudeAccount(e));
}

// fleet_task: first non-empty of AUTOPILOT_FLEET_TASK / AUTOPILOT_UPSTREAM_TASK_ID, then validated, exactly as
// dispatch_fleet_task_json in lib/dispatch-lane.sh (keep the two in agreement; the rails export `none` for "no task").
// cost.turn side: what the rails exported to a dispatched child (or nothing, for a top-level session).
function fromEnv(env) {
  const e = env || process.env;
  return {
    run_id: runIdOf(e.AUTOPILOT_PARENT_RUN_ID),
    fleet_task: fleetTask(e.AUTOPILOT_FLEET_TASK || e.AUTOPILOT_UPSTREAM_TASK_ID),
    pool: poolFor({ env: e }),
    commit: null,
    lane: laneSlug(e.AUTOPILOT_LANE),
  };
}

if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  let out = 'null';
  try {
    if (a[0] === 'pool') out = JSON.stringify(poolFor({ runner: get('--runner'), endpoint: get('--endpoint') }));
  } catch (_) { out = 'null'; }
  process.stdout.write(out);
}

module.exports = { fleetTask, laneSlug, runIdOf, poolFor, fromEnv, memberAddress, memberFor, seatTaskFor, ULID_RE };
