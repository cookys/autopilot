'use strict';
// src/status/runs-watch.js — the per-project runs watcher (mods plan P1a R4a).
//
//   autopilot status runs --watch --project <key> [--interval 10] [--idle-exit 3600] [--render [<out-root>] | --no-render]   (render is the default)
//   autopilot status runs --stop  --project <key>
//
// One watcher process per project is the ONLY writer of the live projection:
//   <live>/runs/<project_key>.json                    every run of the project
//   <live>/runs/<project_key>--<root_run_id>.json     one per observed execution root
//   <autopilot_home>/review/<project_key>/live/runs.<scope_key>.json   SSD fallback copies
//   <live>/runs/paths/<project_key>.json              worktree realpath -> project (own project only)
// Root scopes are retained, not forever (mods P1W PLAINROOT): every unexpired session marker's root (plain sessions
// included) and every run root is a scope; a root with no unexpired marker, no live run, no open decision file and no
// tasks/attention update for ROOT_RETENTION_S (the idle-exit window) is dropped from state.roots and its live files
// (envelope, .decisions.json, .foreman.json, sources/<scope>.json, the review/<key>/live fallback copy) are removed.
// Review pages under <autopilot_home>/review/ are durable and never touched here.
// Lifetime: the watcher idle-exits after the idle window with nothing live. A session counts as live while a project marker is
// unexpired, a tasks/attention file of the project was updated in the window, or an owner card of the project is still open
// (<git-common-dir>/autopilot/decisions/); the owner reading a card fires no prompt and no tool call, so only the card says so.
// Cards have no expiry, so an open card holds the watcher only while it is not an orphan (makeOrphanCheck: parent gone, or no
// terminal and unread output); an orphaned watcher logs it once and idle-exits as if the card were not there.
// A watcher does not outlive a plugin update (mods P1W WATCHVER): code-fingerprint.js fingerprints the modules at start and every tick
// re-checks; on a content change the tick returns { exit: 'code_changed' } (log `code changed, exiting`) so the next autostart starts a current one.
// --render (mods plan P1b B3): the same process also republishes the owner review page of every execution root
// (job id = root_run_id; runs with no root go to the per-project `unbound` job) through render-review-page's publish(),
// debounced 5 s, when one of exactly four sources changes: the manifest set, an .exit file landing, a
// receipt-<phase>.json appearing or changing mtime, or the task_status_receipt digest.
// Every file is written tmp + rename. A reader MUST check envelope.scope against the scope it
// wants (readEnvelope does) — a mismatch is treated as a missing file.
//
// Lock form (plan P1a option ii): the writer is started as
//   sh -c 'exec 9>"$LOCK"; flock -n 9 || exit 75; exec node <autopilot bin> status runs --watch …'
// so the node process itself holds the locked open file description (fd 9) and its pid is the
// envelope's writer.pid. Node has no flock; flock(1) is mandatory and there is NO lockfile
// fallback (a plain lockfile survives a crash and would break recovery). Probe children are
// spawned by Node, which only hands stdio 0-2 to them, so they never inherit fd 9.

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { resolveLiveDir } = require('../../scripts/lib/live-state-dir');
const runtimePaths = require('../../scripts/lib/runtime-paths');
const launchProto = require('./watcher-launch');
const { projectKey, scopeFromCwd } = require('./project-key');
const { pointerPath, writeLivePointer } = require('./live-pointer');
const { applySelectors } = require('./runs-fields');
const { latestProgress } = require('./work-order-progress');
const { commonDirOf, listScopeFiles, readScopeFile, isOpenEntry, scopeFileHasLive } = require('./scope-key');
const { publishTurnEffective } = require('./turn-effective');
const { readWatchInputs } = require('./watch-inputs');
const { ensureReviewServer } = require('./review-server');
const { createDecisionsPublisher } = require('./decisions-sidecar');
const { createForemanPublisher } = require('./foreman-activity');
const { createQcPublisher } = require('./qc-fact');
const { createLoadSourcePublisher, isolatedEnv } = require('./load-source');
const { createReviewPublisher } = require('./review-input');
const { createResiduePublisher } = require('./residue');
const { loadResidueConfig } = require('../../scripts/lib/residue-config.js');
const { cleanGitEnv } = require('./git-env');
const { taskArtifactPath } = require('./task-runtime');
const { createStageWalkPublisher } = require('./stage-walk');
const { createSpendHistoryPublisher } = require('./spend-history');
const { createCodeFingerprint, pluginIdentity } = require('./code-fingerprint');
const { loadCostFuseConfig, costsFileOf, costsFilesOf, createTierSpendReader } = require('../../scripts/lib/brain-spend');

const SCHEMA = 'autopilot.runs-live/1';
const VALID_FOR_S = 180;
const HEARTBEAT_S = 60;
const DEFAULT_INTERVAL_S = 10;
const DEFAULT_IDLE_EXIT_S = 3600;
const ROOT_RETENTION_S = DEFAULT_IDLE_EXIT_S; // idle window after which a root scope with no live signal is dropped
const RECENT_SESSION_MS = 24 * 3600 * 1000;
const LOCK_BUSY_RC = 75;
const LOCKED_ENV = 'AUTOPILOT_RUNS_WATCH_LOCKED';
const RENDER_DEBOUNCE_MS = 5000;
const RENDER_RETRY_MS = 60000;
const TASK_SETTLED_POLL_MS = 15000; // strictly between one and two default ticks: the 2nd tick after a poll always re-polls (poll <= 20 s + 5 s debounce < 30 s)
const TASK_SLOW_POLL_MS = 2000; // a status-task poll at least this slow is reused, instead of run again, while its input is unchanged
const TASK_SLOW_REUSE_MS = 60000; // reuse window measured from when that slow poll finished (not from the tick's start)
const UNBOUND = '\u0000unbound';
// Fields that change on every observation even when nothing happened; they do not make a payload "changed".
const VOLATILE_ROW_FIELDS = ['observed_at', 'probe_age_s', 'elapsed_s', 'last_event_age_s'];

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (_cleanup) { /* best effort */ }
    throw error;
  }
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 96) || '_';
}

function autopilotHomeOf(env) {
  return path.dirname(pointerPath(env));
}

function liveBaseOf(env) {
  return resolveLiveDir({ env, warn: () => {} }).base;
}

function lockPathOf(env, key) {
  return path.join(liveBaseOf(env), 'runs', `${key}.lock`);
}

// Path only (no filesystem access): the hot per-tick reads use it. The directory is made once, by runWriter, through
// runtimePaths.ensureRunsDir before the first tick.
function manifestDirOf(env) {
  return runtimePaths.runsDir(env);
}

// --- reader (the contract every consumer follows) --------------------------------------
// -> { status: 'fresh'|'stale'|'missing', envelope|null }. A scope mismatch is 'missing'.
function readEnvelope({ file, scope, nowMs = Date.now() }) {
  let envelope;
  try {
    envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_error) {
    return { status: 'missing', envelope: null };
  }
  if (!envelope || envelope.schema !== SCHEMA || !envelope.scope) return { status: 'missing', envelope: null };
  if (scope) {
    const same = envelope.scope.project_key === scope.project_key
      && (envelope.scope.root_run_id || null) === (scope.root_run_id || null);
    if (!same) return { status: 'missing', envelope: null };
  }
  const publishedMs = Date.parse(envelope.published_at);
  const validFor = Number.isFinite(envelope.valid_for_s) ? envelope.valid_for_s : VALID_FOR_S;
  if (!Number.isFinite(publishedMs) || nowMs - publishedMs > validFor * 1000) return { status: 'stale', envelope };
  return { status: 'fresh', envelope };
}


// --- counts (plan P1a: computed ONCE here; band, --idle-exit and idle.state only read them) -----------
// exited        = phase 'exited', or ended_at / final_status non-null
// confirmed_live = of the rest, alive === true AND probe_age_s <= fresh_bound_s
// unknown       = everything else (an unprobed row is unknown, never confirmed)
// fresh_bound_s = 2 x interval x ceil(live_candidates / enrich_cap); live candidates = rows with no
//                 manifest end state (the rows the bounded rotation has to cover).
function freshBoundOf(rows, interval, enrichCap) {
  const candidates = rows.filter((r) => !(r.ended_at || r.final_status)).length;
  return 2 * interval * Math.ceil(candidates / Math.max(1, enrichCap));
}
// bound: the rotation covers the WHOLE project's candidate set, so every scope file shares the
// project-wide bound (computed once per tick); it defaults to this row set's own bound.
function computeCounts(rows, interval, enrichCap, bound = null) {
  const freshBound = bound === null ? freshBoundOf(rows, interval, enrichCap) : bound;
  const counts = { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: freshBound };
  for (const r of rows) {
    if (r.phase === 'exited' || r.ended_at || r.final_status) counts.exited += 1;
    else if (r.alive === true && Number.isFinite(r.probe_age_s) && r.probe_age_s <= freshBound) counts.confirmed_live += 1;
    else counts.unknown += 1;
  }
  return counts;
}

// A row computeCounts would call unknown (not exited, not confirmed_live).
function isUnknownRow(r, freshBound) {
  if (r.phase === 'exited' || r.ended_at || r.final_status) return false;
  if (r.alive === true && Number.isFinite(r.probe_age_s) && r.probe_age_s <= freshBound) return false;
  return true;
}

// Last activity of an unknown row: updated_at, else fact_at, else started_at, else the probe instant of a run probed alive
// (a dead or inconclusive probe is re-run every tick, so its instant is not activity — neon g1).
// observed_at is excluded — an unprobed collect stamps it to "now" every tick, which would pin idle forever.
// null when none of those fields is readable.
function unknownActivityMs(r, nowMs) {
  let latest = null;
  for (const field of ['updated_at', 'fact_at', 'started_at']) {
    const ms = Date.parse(r && r[field]);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) latest = ms;
  }
  if (r && r.alive === true && Number.isFinite(r.probe_age_s)) {
    const ms = nowMs - r.probe_age_s * 1000;
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

// Unknown holds idle only while its last activity is inside the idle window. Older than that, it does not.
function unknownHoldsIdle(r, nowMs, windowS) {
  const at = unknownActivityMs(r, nowMs);
  if (at === null) return false;
  return nowMs - at < windowS * 1000;
}

// --- session-mode markers (dir resolution identical to scripts/session-mode.js markerDir) -----------
function markerDirOf(env) {
  return env.AUTOPILOT_SESSION_MODE_DIR || path.join(os.homedir(), '.autopilot', 'session-mode');
}

// Read each marker once per tick; expired records are rechecked under the writer lock.
function readLiveMarkers(dir, key, nowMs) {
  const { unlinkIfStillExpired } = require('../../scripts/session-mode');
  const result = { records: [], paths: [] };
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_error) { return result; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      const exp = Date.parse(m && m.expires_at);
      if (Number.isFinite(exp) && exp <= nowMs) {
        try { unlinkIfStillExpired(file, nowMs, 0); } catch (_error) { /* best effort */ }
        continue;
      }
      if (!m || m.project_key !== key) continue;
      if (Number.isFinite(exp)) result.records.push(m);
      else if (nowMs - fs.statSync(file).mtimeMs > 24 * 3600 * 1000) continue;
      result.paths.push(file);
    } catch (_error) { /* unreadable marker */ }
  }
  return result;
}

// The Mission roots a session marker links to the campaigns it launched (additive `campaign_roots`, written by
// `session-mode.js bind-campaign-root`; mods P1W SCOPE). The marker's own root_run_id is a job root and can never equal the
// engine's sealed Mission root, so without this the watcher would stop publishing a campaign once its runs end.
function campaignRootsOf(marker) {
  if (!marker || !Array.isArray(marker.campaign_roots)) return [];
  return marker.campaign_roots.filter((r) => typeof r === 'string' && r.length > 0 && r.length <= 128 && /^[A-Za-z0-9._-]+$/.test(r));
}

// An orchestrator marker (l3-l6) as opposed to a plain-session record (explicit level null, mods P1W MARKER).
// Plain records feed project_key / phase / root (watch inputs get ALL unexpired markers); they are NOT orchestrator
// sessions, so they never count toward watcher liveness, the cost session list or foreman activity — exactly as if
// the file were absent. Only an explicit null is excluded: a marker without a level keeps its old treatment.
function isOrchestratorMarker(m) {
  return !(m && m.level === null);
}

// Session liveness beyond markers (mods P1W W1c / G1 R9): dev-flow and plain sessions hold no session-mode
// marker, so the per-session files `<live>/tasks/<sid>.json` (autopilot.session-tasks/1) and
// `<live>/attention/<sid>.json` (autopilot.attention/1) are the signal. Read defensively by two fields only:
// `project_key` equal to this watcher's key and `updated_at` within `windowS` seconds. Anything else is ignored.
function recentSessionFiles(env, key, nowMs, windowS) {
  const base = liveBaseOf(env);
  let n = 0;
  for (const sub of ['tasks', 'attention']) {
    let names = [];
    try { names = fs.readdirSync(path.join(base, sub)); } catch (_error) { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const v = JSON.parse(fs.readFileSync(path.join(base, sub, name), 'utf8'));
        const at = Date.parse(v && v.updated_at);
        if (v && v.project_key === key && Number.isFinite(at) && nowMs - at < windowS * 1000) n += 1;
      } catch (_error) { /* unreadable / foreign shape: not a live session */ }
    }
  }
  return n;
}

// Owner cards still open for this project: entries across every scope file of <git-common-dir>/autopilot/decisions/ that
// belongs to this project_key + repo_identity (the same reader the job page uses, src/status/decision-input.js). A card has
// no expiry field: it is open until `open-decision.js close` answers it (the entry stays in the file, and an answered card - closed, awaiting_operator_action,
// pending_dispatch - is not counted here: only a pending QUESTION means the owner is deciding).
// An owner deciding is a live session even though it fires no prompt and no tool call.
function openDecisionCount(identity, key) {
  const common = commonDirOf(identity);
  if (!common) return 0;
  let n = 0;
  for (const file of listScopeFiles(path.join(common, 'autopilot', 'decisions'), key)) {
    const sf = readScopeFile(file, { schema: 'autopilot.decision/2', projectKey: key, identity });
    if (sf) n += sf.value.decisions.filter((e) => e && typeof e.id === 'string' && e.id && typeof e.question === 'string' && e.question && isOpenEntry(e)).length;
  }
  return n;
}

// Remember live session-to-root associations while the root remains retained, even after expiry cleanup.
function recentSessionRoots(env, key, nowMs, windowS, rootOf) {
  const base = liveBaseOf(env);
  const out = new Set();
  for (const sub of ['tasks', 'attention']) {
    let names = [];
    try { names = fs.readdirSync(path.join(base, sub)); } catch (_error) { continue; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const root = rootOf.get(name.replace(/\.json$/, '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64));
      if (!root) continue;
      try {
        const v = JSON.parse(fs.readFileSync(path.join(base, sub, name), 'utf8'));
        const at = Date.parse(v && v.updated_at);
        if (v && v.project_key === key && Number.isFinite(at) && nowMs - at < windowS * 1000) out.add(root);
      } catch (_error) { /* unreadable / foreign shape */ }
    }
  }
  return out;
}

// --- cost aggregation from costs.jsonl (same path resolution as hooks/cost-tracker.js, which writes it, and hooks/cost-fuse.js) -------------------
// Incremental: costs.jsonl is append-only, so only bytes past the last complete line are parsed.
function createFileCostState(file) {
  const st = { offset: 0, sessions: new Map(), byDay: new Map() };
  function refresh() {
    let size;
    try { size = fs.statSync(file).size; } catch (_error) { return false; }
    if (size < st.offset) { st.offset = 0; st.sessions.clear(); st.byDay.clear(); }
    if (size === st.offset) return true;
    let text;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(size - st.offset);
        fs.readSync(fd, buf, 0, buf.length, st.offset);
        text = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch (_error) { return false; }
    const end = text.lastIndexOf('\n');
    if (end === -1) return true; // no complete line yet
    st.offset += Buffer.byteLength(text.slice(0, end + 1));
    for (const line of text.slice(0, end).split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch (_error) { continue; }
      if (!row || typeof row.session !== 'string') continue;
      const usd = Number.isFinite(Number(row.cost_usd)) ? Number(row.cost_usd) : 0;
      const tsMs = Date.parse(row.ts);
      const cur = st.sessions.get(row.session) || { usd: 0, lastMs: null };
      cur.usd += usd;
      if (Number.isFinite(tsMs) && (cur.lastMs === null || tsMs > cur.lastMs)) cur.lastMs = tsMs;
      st.sessions.set(row.session, cur);
      if (Number.isFinite(tsMs)) {
        const day = new Date(tsMs).toISOString().slice(0, 10);
        st.byDay.set(day, (st.byDay.get(day) || 0) + usd);
      }
    }
    return true;
  }
  return { refresh, st };
}

// One incremental state per ledger (costsFilesOf: the current one plus a registered legacy one); summary merges them.
function createCostReader(env) {
  const files = costsFilesOf({ env, home: env.HOME || os.homedir() });
  const file = files[0];
  const states = files.map((f) => createFileCostState(f));
  const round = (n) => Math.round(n * 1e6) / 1e6;
  // -> { sessions, host_today_usd, host_today_as_of }; host_today_* null when no ledger is readable.
  // sessions lists the ones active in the last 24 h plus those holding an unexpired marker of this project.
  function summary(nowMs, markerSessionIds) {
    const live = states.filter((x) => x.refresh());
    if (live.length === 0) return { sessions: {}, host_today_usd: null, host_today_as_of: null };
    const asOf = new Date(nowMs).toISOString();
    const merged = new Map();
    let today = 0;
    for (const x of live) {
      for (const [sid, v] of x.st.sessions) {
        const cur = merged.get(sid) || { usd: 0, lastMs: null };
        cur.usd += v.usd;
        if (v.lastMs !== null && (cur.lastMs === null || v.lastMs > cur.lastMs)) cur.lastMs = v.lastMs;
        merged.set(sid, cur);
      }
      today += x.st.byDay.get(asOf.slice(0, 10)) || 0;
    }
    const sessions = {};
    for (const [sid, v] of merged) {
      const recent = v.lastMs !== null && nowMs - v.lastMs <= RECENT_SESSION_MS;
      if (recent || markerSessionIds.includes(sid)) sessions[sid] = { session_usd: round(v.usd), as_of: asOf };
    }
    return { sessions, host_today_usd: round(today), host_today_as_of: asOf };
  }
  return { summary, file };
}

// --- D1 (stage-graph P7): host-today brain-tier spend vs the cost-fuse cap ---------------------------------------------
// The SAME rules hooks/cost-fuse.js runs (scripts/lib/brain-spend.js: config resolution incl. env override, tier
// classification, UTC-day sum), but incremental: createTierSpendReader parses only the bytes appended since the last tick.
// -> { host_today_brain_usd: cents-rounded number | null (costs file missing or unreadable), brain_cap_usd: number }
function createBrainSpendReader(env) {
  const home = env.HOME || os.homedir();
  let reader = null;
  let readerFile = null;
  function read() {
    const cfg = loadCostFuseConfig({ env, home });
    const files = costsFilesOf({ env, home });
    const file = files.join('\n');
    if (!reader || readerFile !== file) { reader = createTierSpendReader(files); readerFile = file; }
    const r = reader.read();
    const usd = r.ok ? r.todaySpend(new Set(cfg.tiers)) : null;
    return { host_today_brain_usd: usd === null ? null : Math.round(usd * 100) / 100, brain_cap_usd: cfg.daily_usd_brain };
  }
  return { read };
}

// `git-common-dir:<main>/.git` -> `<main>`; null when the identity is absent or the repository is bare / non-standard (callers fall back to cwd).
function stableRepoRoot(identity) {
  const m = typeof identity === 'string' ? /^git-common-dir:(.+)$/.exec(identity) : null;
  return m && path.basename(m[1]) === '.git' ? path.dirname(m[1]) : null;
}

// --- worktree -> project map -------------------------------------------------------------
// `onFail(why)` (optional) receives how a failed listing failed: a timeout, a spawn error (e.g. ENOENT when the cwd is gone) or an exit code with stderr.
function worktreePaths({ cwd, scope, onFail }) {
  const out = {};
  if (!scope.repo_identity) return out;
  const r = spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', timeout: 10000, env: cleanGitEnv(process.env) });
  if (r.status !== 0) { // unknown: the caller keeps the previous map
    if (typeof onFail === 'function') {
      const tail = r.stderr ? `: ${String(r.stderr).trim().split('\n')[0].slice(0, 200)}` : '';
      onFail(r.error ? (r.error.code === 'ETIMEDOUT' ? 'timeout' : `error ${r.error.code || r.error.message}`) + tail : `rc=${r.status}${tail}`);
    }
    return null;
  }
  for (const line of String(r.stdout).split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    try {
      const real = fs.realpathSync(line.slice('worktree '.length));
      out[real] = { project_key: scope.project_key, repo_identity: scope.repo_identity };
    } catch (_error) { /* a pruned worktree has no realpath: skip it */ }
  }
  return out;
}

// watcher.log is append-only and fed by a long-lived process: past WATCHER_LOG_MAX_BYTES it moves to watcher.log.1 (one generation, the old
// .1 is replaced). 5 MB holds well over 50 000 timestamped lines, far beyond what a healthy watcher writes in a week, and bounds the disk cost of a
// runaway line to two files. A detached watcher keeps its stdio fd on the renamed file until it exits, so startWatcherDetached rotates before
// it opens the fd and log() rotates before each append. Fail-open: any error leaves the log as it is.
const WATCHER_LOG_MAX_BYTES = 5 * 1024 * 1024;
function rotateWatcherLog(file, maxBytes = WATCHER_LOG_MAX_BYTES) {
  try {
    if (fs.statSync(file).size <= maxBytes) return false;
    fs.renameSync(file, `${file}.1`);
    return true;
  } catch (_error) { return false; }
}

// Task-receipt re-poll decision: a root with a live run polls every tick; a settled root once its cache is TASK_SETTLED_POLL_MS old.
function taskPollDue(cacheAtMs, nowMs, live) {
  return live || nowMs - cacheAtMs >= TASK_SETTLED_POLL_MS;
}

function signatureOf(runs) {
  return JSON.stringify(runs.map((row) => {
    const copy = { ...row };
    for (const f of VOLATILE_ROW_FIELDS) delete copy[f];
    return copy;
  }));
}

/**
 * The watcher core. Pure of timers and process signals so tests drive it with a fake clock.
 *   collect({enrichCap, project}) -> enriched run rows (injected; cli.js passes collectRuns)
 *   now() -> epoch ms
 */
// What a published snapshot was built from, FOR THIS PROJECT ONLY, so a reader can tell "has anything of mine changed since" without trusting published_at's
// age (a watcher that left on purpose leaves a snapshot that stays true until one of these moves). Two directory groups, each
//   { role, dir, dir_mtime_ms, suffix, match_field, match_value, files: [{ path, mtime_ms }] }
//   manifest  the dispatch manifest dir; files = the manifests of this project's rows; match repo_identity === this project's identity
//   marker    the session-mode dir; files = the LIVE markers whose project_key is this project's (expires_at in the future, or no parsable
//             expires_at and an mtime within one marker TTL): an expired marker cannot change anything the snapshot shows, and every listed
//             file is re-stat'ed by the mod (mods/live judgeByChange) on every poll — a host's dir had accumulated 2,615 never-cleaned
//             files; match project_key === this key
// A reader says "moved" when a listed file is newer or gone, or, once the directory's own mtime moved (a create / rename / delete in it, by anyone),
// when a file it has not seen yet carries this project's match value. Other projects' manifests and markers therefore never make this one outdated.
// A file's mtime is recorded as min(mtime, tick start): one modified while the tick was collecting reads as newer later (conservative, never lost).
// Not covered, by design: the costs file (rows carry a session and a cwd, not a project key; filtering needs a tail read per check, so the spend block
// keeps its own as_of times instead), the decision ledger, work-order progress, review receipts, and the per-session tasks / attention files the pane reads live.
function dirMtime(dir) {
  try { return fs.statSync(dir).mtimeMs; } catch (_error) { return null; }
}
function fileEntries(paths, startMs) {
  return paths.map((p) => {
    let m = null;
    try { m = Math.min(fs.statSync(p).mtimeMs, startMs); } catch (_error) { /* gone */ }
    return { path: p, mtime_ms: m };
  });
}
// dirs: the two directory mtimes taken BEFORE the tick's collect; null when the identity is unknown (nothing can be said about change then)
function sourceFingerprint({ env, key, identity, rows, dirs, startMs, liveMarkers }) {
  if (!identity) return null;
  const manifestDir = manifestDirOf(env);
  const markerDir = markerDirOf(env);
  const manifests = [...new Set(rows.map((r) => r && r.manifest).filter((p) => typeof p === 'string' && p))];
  return [
    { role: 'manifest', dir: manifestDir, dir_mtime_ms: dirs.manifest, suffix: '.manifest.json', match_field: 'repo_identity', match_value: identity, files: fileEntries(manifests, startMs) },
    { role: 'marker', dir: markerDir, dir_mtime_ms: dirs.marker, suffix: '.json', match_field: 'project_key', match_value: key, files: fileEntries((liveMarkers || readLiveMarkers(markerDir, key, startMs)).paths, startMs) },
  ];
}

// Orphan check for the open-card clause. Returns a function: a reason string when the watcher is an orphan, '' when not.
// Signals (Node built-ins + /proc): (1) the parent changed since start (process.ppid !== the start value; reparented to 1 or a
// subreaper); (2) no controlling terminal (tty_nr in /proc/self/stat is 0) AND stdout is neither a tty nor a pipe/socket, i.e. nobody
// reads its output (a detached hook watcher writes to the log file). Blind spots: a pipe whose reader is already dead still counts as
// a consumer (EPIPE is not probed); a tty-less watcher under a live parent that pipes stdout is held; a start already
// reparented (ppid 1 at start) never sees signal 1 and relies on signal 2. Probes are injectable for tests.
function makeOrphanCheck({
  startPpid = process.ppid, ppid = () => process.ppid, ctty = hasControllingTty, stdoutKind = stdoutKindOf,
} = {}) {
  return () => {
    if (ppid() !== startPpid) return 'parent gone';
    if (!ctty()) {
      const kind = stdoutKind();
      if (kind !== 'tty' && kind !== 'pipe') return 'no terminal, output unread';
    }
    return '';
  };
}
function hasControllingTty() {
  try {
    const stat = fs.readFileSync('/proc/self/stat', 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[4]) !== 0;
  } catch (_error) { return true; } // no /proc: cannot tell, do not call it an orphan
}
function stdoutKindOf() {
  try {
    if (process.stdout.isTTY) return 'tty';
    const st = fs.fstatSync(1);
    return st.isFIFO() || st.isSocket() ? 'pipe' : 'file';
  } catch (_error) { return 'pipe'; }
}

function createWatcher({
  key, env = process.env, cwd = process.cwd(), collect, now = Date.now,
  interval = DEFAULT_INTERVAL_S, enrichCap = 8, pid = process.pid, idleExitS = null, render = null,
  codeFingerprint = createCodeFingerprint(), isOrphaned = makeOrphanCheck(),
  elapsed = () => Number(process.hrtime.bigint() / 1000000n),
}) {
  const live = liveBaseOf(env);
  const runsDir = path.join(live, 'runs');
  const autopilotHome = autopilotHomeOf(env);
  const sessionId = env.CLAUDE_CODE_SESSION_ID || env.AUTOPILOT_SESSION_ID || null;
  const startedAt = new Date(now()).toISOString();
  const logFile = path.join(autopilotHome, 'review', key, 'live', 'watcher.log');

  let scope = scopeFromCwd(cwd);
  const cwdIdentity = scope.repo_identity; // the repo the cwd is actually in, even when --project names another key
  if (scope.project_key !== key) scope = { repo_identity: null, project_key: key };
  let identity = scope.repo_identity;
  // The directory the watcher's git calls run in: the MAIN checkout derived from the repo identity, not the cwd it was started in. A watcher
  // started from a linked worktree (hooks/runs-watch-autostart.js used to pass that worktree) outlives it when the worktree is removed, and
  // every `git worktree list` / residue scan from a vanished cwd then failed forever (BL-0329). The stable root going away is a real failure.
  const repoDir = () => stableRepoRoot(identity) || cwd;

  const costs = createCostReader(env);
  const brainSpend = createBrainSpendReader(env);
  const sidecarArgs = { runsDir, key, getIdentity: () => identity, getFallbackIdentity: () => cwdIdentity, writeAtomic, safeSegment, log: (m) => log(m) };
  const decisionsSidecar = createDecisionsPublisher(sidecarArgs); // WATCH-B: <scope>.decisions.json
  const foremanSidecar = createForemanPublisher({ ...sidecarArgs, live, dispatchRunsDir: manifestDirOf(env) }); // WATCH-B: <scope>.foreman.json
  const qcFact = createQcPublisher({ ...sidecarArgs, repo: cwd }); // stage-graph P7c: <project_key>.qc.json
  const loadSourceSidecar = createLoadSourcePublisher({ live, env, sessionId, repoDir: path.resolve(__dirname, '..', '..'), writeAtomic, log: (m) => log(m) }); // P7b: <live>/load-source.json; sessionId = declared-seat-profile trust (01M8V347W)
  const reviewSidecar = createReviewPublisher({ runsDir, key, live, env, getIdentity: () => identity, writeAtomic, log: (m) => log(m) }); // P7d: <project_key>.review.json
  const residueSidecar = createResiduePublisher({ runsDir, key, repo: () => repoDir(), writeAtomic, log: (m) => log(m), now, throttleS: loadResidueConfig({ env }).scan_interval_s }); // P7 D3: <project_key>.residue.json (async scan, residue.scan_interval_s)
  const spendHistory = createSpendHistoryPublisher({ live, writeAtomic, log: (m) => log(m) }); // follow-up C: <live>/runs/spend-history.json (host-wide, one sample per 15 min, 48 h)
  const stageWalkSidecar = createStageWalkPublisher({ live, writeAtomic, log: (m) => log(m) }); // P7 D4: <live>/stage/<sid>.json
  const state = {
    lastSources: null, lastSignature: null, lastPublishMs: null, lastRuns: null, lastObservedAt: null, lastPaths: null,
    roots: new Set(), lastCounts: new Map(), lastCost: { sessions: {}, host_today_usd: null, host_today_as_of: null, host_today_brain_usd: null, brain_cap_usd: brainSpend.read().brain_cap_usd },
    idleSince: null, idleHoldLog: {}, lastPathsWhy: null, // lastPathsWhy: the last logged reason `git worktree list` failed (log again only when it changes)
    rootActiveAt: new Map(), droppedRoots: new Set(), sessionRoots: new Map(), // root retention (ROOT_RETENTION_S)
    // --render: last-seen signature per root, roots awaiting a publish, the debounce deadline, cached task receipts
    render: { seen: new Map(), dirty: new Set(), dueAt: null, task: new Map(), dates: new Map() },
  };

  function log(message) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      rotateWatcherLog(logFile);
      fs.appendFileSync(logFile, `${new Date(now()).toISOString()} ${message}\n`);
    } catch (_error) { /* logging must never stop the watcher */ }
  }

  function envelopeFor(rootRunId, runs, publishedAtMs, extra) {
    return {
      schema: SCHEMA,
      scope: { project_key: key, repo_identity: identity, root_run_id: rootRunId },
      published_at: new Date(publishedAtMs).toISOString(),
      observed_at: state.lastObservedAt,
      valid_for_s: VALID_FOR_S,
      writer: extra.writer,
      ...(extra.exit_reason ? { exit_reason: extra.exit_reason } : {}),
      ...(state.lastSources ? { sources: state.lastSources } : {}),
      runs,
      counts: state.lastCounts.get(rootRunId) || computeCounts(runs, interval, enrichCap, freshBoundOf(state.lastRuns || runs, interval, enrichCap)),
      sessions: state.lastCost.sessions,
      host_today_usd: state.lastCost.host_today_usd,
      host_today_as_of: state.lastCost.host_today_as_of,
      host_today_brain_usd: state.lastCost.host_today_brain_usd,
      brain_cap_usd: state.lastCost.brain_cap_usd,
    };
  }

  function writeScopeFiles(runs, publishedAtMs, extra) {
    const scopes = [{ root: null, rows: runs }];
    for (const root of state.roots) scopes.push({ root, rows: runs.filter((r) => r.root_run_id === root) });
    for (const { root, rows } of scopes) {
      const scopeKey = root === null ? key : `${key}--${safeSegment(root)}`;
      const text = `${JSON.stringify(envelopeFor(root, rows, publishedAtMs, extra), null, 2)}\n`;
      writeAtomic(path.join(runsDir, `${scopeKey}.json`), text);
      try {
        writeAtomic(path.join(autopilotHome, 'review', key, 'live', `runs.${scopeKey}.json`), text);
      } catch (error) { log(`ssd fallback write failed: ${error.message}`); }
    }
  }

  function writePaths(force) {
    let why = null;
    const map = worktreePaths({ cwd: repoDir(), scope, onFail: (w) => { why = w; } });
    if (map === null) {
      if (why !== state.lastPathsWhy) log(`git worktree list failed in ${repoDir()} (${why}); keeping the previous paths file for ${key}`);
      state.lastPathsWhy = why;
      return;
    }
    state.lastPathsWhy = null;
    const text = `${JSON.stringify(map, null, 2)}\n`;
    if (!force && text === state.lastPaths) return;
    writeAtomic(path.join(runsDir, 'paths', `${key}.json`), text);
    state.lastPaths = text;
  }


  // --- --render: the four-event republish (plan P1b B3) ----------------------------------------------
  const isExitedRow = (r) => r.phase === 'exited' || Boolean(r.ended_at) || Boolean(r.final_status);
  const mtimeOf = (file) => { try { return String(fs.statSync(file).mtimeMs); } catch (_error) { return '-'; } };

  function groupByRoot(rows) {
    const groups = new Map();
    for (const r of rows) {
      const k = r.root_run_id ? r.root_run_id : UNBOUND;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    return groups;
  }

  // The same injectable `status task` call the renderer uses; one call per poll, cached for the publish.
  // A failed poll refreshes the cache clock too, so a failing root obeys the same re-poll interval as a good one (before, `at` stayed at the
  // first failure and a settled root re-polled, and re-logged, on every tick). The failure is logged here, once per transition into failing.
  // A poll that took >= TASK_SLOW_POLL_MS is not run again for TASK_SLOW_REUSE_MS after it finished, while the task input file is unchanged.
  // `nowMs` is the tick start and does not include the poll; cost and doneAt come from `elapsed`.
  function taskInputStamp(root, gitEnv) {
    try {
      const st = fs.statSync(taskArtifactPath(root, gitEnv));
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch (_error) { return '-'; }
  }
  function pollTask(root, nowMs) {
    const cache = state.render.task.get(root);
    const gitEnv = cleanGitEnv(env);
    const input = taskInputStamp(root, gitEnv);
    if (cache && cache.costMs >= TASK_SLOW_POLL_MS && cache.input === input && elapsed() - cache.doneAt < TASK_SLOW_REUSE_MS) return cache.digest;
    const { callTaskStatus } = require('../../scripts/render-review-page');
    let reason = null;
    const t0 = elapsed();
    const res = callTaskStatus(root, repoDir(), gitEnv, { onFail: (r) => { reason = r; } });
    const doneAt = elapsed();
    const costMs = doneAt - t0;
    if (!res) {
      if (!cache || !cache.failed) log(`render: ${reason || `status task unavailable for ${root}`}`);
      if (cache) { state.render.task.set(root, { ...cache, at: nowMs, failed: true, costMs, doneAt, input }); return cache.digest; } // a transient failure must not flip the signature twice
      state.render.task.set(root, { at: nowMs, digest: 'unavailable', value: null, failed: true, costMs, doneAt, input });
      return 'unavailable';
    }
    const v = res.value;
    const digest = v && typeof v.receipt_digest === 'string' && v.receipt_digest ? v.receipt_digest : res.sha256;
    state.render.task.set(root, { at: nowMs, digest, value: res, failed: false, costMs, doneAt, input });
    return digest;
  }

  function taskDigest(root, rows, nowMs) {
    const cache = state.render.task.get(root);
    if (cache && !taskPollDue(cache.at, nowMs, rows.some((r) => !isExitedRow(r)))) return cache.digest;
    return pollTask(root, nowMs);
  }

  // The campaign's newest progress receipt (live phase + frozen-denominator %), from <git-common-dir>/autopilot/work-orders/<root>/.
  function readProgress(root) {
    const m = root && typeof identity === 'string' ? /^git-common-dir:(.+)$/.exec(identity) : null;
    return m ? latestProgress({ commonDir: m[1], root }) : null;
  }

  // WATCH-A inputs of one scope (planned / decision / compare / marker stage / sources manifest): src/status/watch-inputs.js
  function watchInputs(root, nowMs, wo) {
    return readWatchInputs({ env, key, identity, root, nowMs, liveBase: live, autopilotHome, markers: tickMarkers(nowMs).records, progressReceipt: wo ? wo.value : null });
  }

  function renderSignature(k, rows, nowMs) {
    const root = k === UNBOUND ? null : k;
    const { discoverReviewReceipts } = require('../../scripts/render-review-page');
    const manifests = rows.map((r) => `${r.run_id}@${(r.source && r.source.manifest) || r.manifest || ''}`).sort();
    const exits = rows.map((r) => (r.source && r.source.exit_file ? `${r.source.exit_file}:${mtimeOf(r.source.exit_file)}` : '')).sort();
    const receipts = discoverReviewReceipts(rows, root).map((e) => `${e.file}:${mtimeOf(e.file)}`);
    const task = root ? taskDigest(root, rows, nowMs) : null;
    const wo = readProgress(root);
    const progress = wo ? crypto.createHash('sha256').update(JSON.stringify(wo.value)).digest('hex') : null;
    return JSON.stringify({ manifests, exits, receipts, task, progress, watch: watchInputs(root, nowMs, wo).signature });
  }

  function publishRoot(k, rows, nowMs) {
    const root = k === UNBOUND ? null : k;
    const mod = require('../../scripts/render-review-page');
    const job = root ? safeSegment(root) : 'unbound';
    // The job's date directory is pinned at its first observation: a reaped oldest manifest must not move it.
    let date = state.render.dates.get(k);
    if (!date) {
      // A restarted watcher has no pin: an existing <outRoot>/<date>/<job>/ wins over the oldest started_at.
      let existing = [];
      try {
        existing = fs.readdirSync(render.outRoot).filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && fs.existsSync(path.join(render.outRoot, n, job))).sort();
      } catch (_error) { /* no root yet */ }
      if (existing.length) {
        date = existing[0];
        if (existing.length > 1) log(`render ${job}: job exists under ${existing.length} date dirs (${existing.join(', ')}); pinned the earliest ${date}`);
      } else {
        const started = rows.map((r) => Date.parse(r.started_at)).filter(Number.isFinite).sort((a, b) => a - b);
        date = new Date(started.length ? started[0] : nowMs).toISOString().slice(0, 10);
      }
      state.render.dates.set(k, date);
    }
    if (root) pollTask(root, nowMs); // the page carries the task verdict as of the publish, not as of the last poll
    const envelope = {
      schema: SCHEMA, scope: { project_key: key, repo_identity: identity, root_run_id: root },
      published_at: new Date(nowMs).toISOString(), observed_at: state.lastObservedAt, valid_for_s: VALID_FOR_S,
      runs: rows, counts: computeCounts(rows, interval, enrichCap, freshBoundOf(state.lastRuns || rows, interval, enrichCap)),
    };
    const envText = JSON.stringify(envelope);
    const sources = [{ role: 'runs', path: `runs-live:${key}${root ? `--${safeSegment(root)}` : ' (unbound runs)'} (watcher snapshot)`, sha256: require('crypto').createHash('sha256').update(envText).digest('hex') }];
    const cached = root ? state.render.task.get(root) : null;
    const task = cached && cached.value ? cached.value : null;
    if (task) sources.push({ role: 'task_status_receipt', path: `status task --root-run-id ${root} --json`, sha256: task.sha256 });
    const wo = readProgress(root);
    const progress = wo ? { value: wo.value, sha256: crypto.createHash('sha256').update(JSON.stringify(wo.value)).digest('hex') } : null;
    if (progress) sources.push({ role: 'controller_progress_receipt', path: wo.file, sha256: progress.sha256 });
    const wi = watchInputs(root, nowMs, wo);
    sources.push(...wi.sources);
    wi.writeSidecar(runsDir, root ? `${key}--${safeSegment(root)}` : key);
    const { model } = mod.assemble({
      runsValue: envelope, rows, root, job, date, project: key, now: nowMs, commit: null, repo: cwd,
      task, progress, ...wi.assemble, sources,
    });
    const r = mod.publish({
      model, html: mod.renderJobHtml(model), compare: wi.assemble.compare, outRoot: render.outRoot, home: autopilotHome,
      liveReview: path.join(live, 'review'), project: key, displayName: mod.displayNameOf(cwd, key), env,
    });
    if (r.rc !== 0) {
      // publish() leaves its candidate dir for the next publish; this process is alive, so nothing would ever
      // reap it as stale: drop our own leftovers here so a retry loop cannot pile them up.
      const jobDir = path.join(render.outRoot, date, job);
      try {
        for (const n of fs.readdirSync(jobDir)) if (n.endsWith(`.cand-${process.pid}`)) fs.rmSync(path.join(jobDir, n), { recursive: true, force: true });
      } catch (_error) { /* best effort */ }
      throw new Error(r.message);
    }
    for (const w of (r.result && r.result.warnings) || []) log(`render ${job}: published; warning: ${w}`);
    return job;
  }

  // Called once per tick with the freshly collected rows. Debounce = a fixed window from the first change.
  // `roots` = the root scopes the watcher tracks this tick (runs' roots AND unexpired markers' roots, plain sessions included):
  // each gets its job page + sources sidecar even with no runs at all (GATEFIX2); a root dropped by retention gets none.
  function renderPass(rows, nowMs, roots = new Set()) {
    const rs = state.render;
    const groups = groupByRoot(rows);
    for (const k of [...groups.keys()]) if (k !== UNBOUND && state.droppedRoots.has(k)) groups.delete(k);
    for (const root of roots) if (!groups.has(root) && !state.droppedRoots.has(root)) groups.set(root, []);
    // The unbound job page (what the pane reads when the session has no marker root) exists whenever the project holds an open card, with
    // or without runs; once rendered it stays in the set so closing the last card re-renders it empty instead of leaving the card on the page.
    if (!groups.has(UNBOUND)) {
      let cards = false;
      try { cards = require('./decision-input').hasOpenDecision({ identity, key, nowMs }); } catch (_error) { /* no cards known */ }
      if (cards || rs.seen.has(UNBOUND)) groups.set(UNBOUND, []);
    }
    for (const [k, g] of groups) {
      let sig;
      try { sig = renderSignature(k, g, nowMs); } catch (error) { log(`render signature failed for ${k === UNBOUND ? 'unbound' : k}: ${error.message}`); continue; }
      if (rs.seen.get(k) !== sig) { rs.seen.set(k, sig); rs.dirty.add(k); }
    }
    for (const k of [...rs.dirty]) if (!groups.has(k)) rs.dirty.delete(k);
    if (rs.dirty.size === 0) { rs.dueAt = null; return; }
    if (rs.dueAt === null) rs.dueAt = nowMs + RENDER_DEBOUNCE_MS;
    if (nowMs < rs.dueAt) return;
    let failed = false;
    for (const k of [...rs.dirty]) {
      try {
        publishRoot(k, groups.get(k), nowMs);
        rs.dirty.delete(k);
        // The publish polled the task receipt afresh: fold only that part into the seen signature (the other three
        // parts must stay as observed at the tick, or an event that landed during the publish would be swallowed).
        if (k !== UNBOUND && state.render.task.has(k)) {
          try {
            const seenSig = JSON.parse(rs.seen.get(k));
            seenSig.task = state.render.task.get(k).digest;
            rs.seen.set(k, JSON.stringify(seenSig));
          } catch (_error) { /* the next tick recomputes it */ }
        }
      } catch (error) {
        failed = true;
        log(`render failed for ${k === UNBOUND ? 'unbound' : k}: ${error.message}`);
      }
    }
    rs.dueAt = failed ? nowMs + RENDER_RETRY_MS : null;
  }

  // Root retention: which roots have a live signal right now (unexpired marker, run not exited, open decision file,
  // recent tasks/attention update of one of its sessions).
  function activeRootsOf(candidates, allMarkers, rows, nowMs, windowS) {
    const active = new Set();
    for (const m of allMarkers) {
      if (typeof m.root_run_id === 'string' && m.root_run_id) active.add(m.root_run_id);
      for (const r of campaignRootsOf(m)) active.add(r);
    }
    for (const r of rows) if (r.root_run_id && !isExitedRow(r)) active.add(r.root_run_id);
    const common = commonDirOf(identity);
    if (common) {
      for (const root of candidates) {
        if (scopeFileHasLive(path.join(common, 'autopilot', 'decisions', `${key}--${safeSegment(root)}.json`))) active.add(root); // a kept closed card does not make its root active
      }
    }
    for (const m of allMarkers) {
      if (typeof m.session_id === 'string' && typeof m.root_run_id === 'string' && m.root_run_id) state.sessionRoots.set(m.session_id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64), m.root_run_id);
    }
    for (const root of recentSessionRoots(env, key, nowMs, windowS, state.sessionRoots)) active.add(root);
    return active;
  }

  // Latest activity of an exited-only root as the rows tell it (fact_at = the terminal time of an exited run); `nowMs` when
  // the root has no rows or any row without a usable time.
  function lastEvidenceMs(rows, root, nowMs) {
    let latest = -Infinity;
    for (const r of rows) {
      if (r.root_run_id !== root) continue;
      const at = Date.parse(r.fact_at || r.ended_at || r.started_at);
      if (!Number.isFinite(at)) return nowMs;
      latest = Math.max(latest, at);
    }
    return Number.isFinite(latest) ? Math.min(latest, nowMs) : nowMs;
  }

  function rootSegmentsOnDisk() {
    const out = [];
    const prefix = `${key}--`;
    let names = [];
    try { names = fs.readdirSync(runsDir); } catch (_error) { return out; }
    for (const n of names) {
      if (!n.startsWith(prefix) || !n.endsWith('.json') || n.endsWith('.decisions.json') || n.endsWith('.foreman.json')) continue;
      const seg = n.slice(prefix.length, -'.json'.length);
      if (seg && safeSegment(seg) === seg) out.push(seg);
    }
    return out;
  }

  function removeRootFiles(root) {
    const scopeKey = `${key}--${safeSegment(root)}`;
    const files = [
      path.join(runsDir, `${scopeKey}.json`), path.join(runsDir, `${scopeKey}.decisions.json`),
      path.join(runsDir, `${scopeKey}.foreman.json`), path.join(runsDir, 'sources', `${scopeKey}.json`),
      path.join(autopilotHome, 'review', key, 'live', `runs.${scopeKey}.json`),
    ];
    for (const f of files) {
      try { fs.unlinkSync(f); } catch (error) { if (!error || error.code !== 'ENOENT') log(`root drop: cannot remove ${f}: ${error.message}`); }
    }
    log(`dropped idle root scope ${root}`);
  }

  // ms until the watcher should observe again: sooner than the interval when a debounce is about to expire.
  function nextDelayMs() {
    const due = state.render.dueAt;
    if (due === null) return interval * 1000;
    return Math.max(250, Math.min(interval * 1000, due - now()));
  }

  const identityOfCode = pluginIdentity(); // WATCHVER: read at start, like the fingerprint
  const writerInfo = () => ({ pid, session_id: sessionId, started_at: startedAt, ...identityOfCode });

  function scopeRows(runs, root) {
    return root === null ? runs : runs.filter((r) => r.root_run_id === root);
  }

  // One observation. Publishes on change; otherwise a 60 s heartbeat that moves only published_at.
  // Returns { exit: 'idle_exit' } when the idle-exit condition holds (the caller does the final publish).
  let markerCache = new Map();
  function tickMarkers(nowMs) {
    const dir = markerDirOf(env);
    const cacheKey = JSON.stringify([dir, key, nowMs]);
    if (!markerCache.has(cacheKey)) markerCache.set(cacheKey, readLiveMarkers(dir, key, nowMs));
    return markerCache.get(cacheKey);
  }
  // The session-liveness signals both idle exits share: an unexpired orchestrator marker, a recent session file,
  // or an open owner card while this watcher is not orphaned. The normal path uses the counts for its hold notes;
  // the collect-failure path (BL-0512) needs the boolean — a live session holds the watcher open there too.
  function sessionLiveSignals(nowMs) {
    const idleWindowS = idleExitS || ROOT_RETENTION_S;
    const holdMarkers = tickMarkers(nowMs).records.filter(isOrchestratorMarker).filter((m) => {
      const exp = Date.parse(m && m.expires_at);
      return Number.isFinite(exp) && exp > nowMs;
    });
    const sessionN = recentSessionFiles(env, key, nowMs, idleWindowS);
    const otherLive = holdMarkers.length > 0 || sessionN > 0;
    // An open owner card (the owner is deciding, no prompt or tool call needed) holds the watcher only while it is not an orphan:
    // cards have no expiry, so a card left open after the terminal and session are gone must not pin the process forever.
    let cardN = 0;
    let cardHolds = false;
    if (!otherLive) {
      cardN = openDecisionCount(identity, key);
      if (cardN > 0) {
        const orphan = isOrphaned();
        if (orphan && !state.orphanLogged) { state.orphanLogged = true; log(`orphaned (${orphan}): an open owner card no longer holds the watcher`); }
        cardHolds = !orphan;
      }
    }
    return { holdMarkers, sessionN, cardN, cardHolds, sessionLive: otherLive || cardHolds };
  }
  function tick() {
    const nowMs = now();
    markerCache = new Map();
    let rows;
    const dirsBefore = { manifest: dirMtime(manifestDirOf(env)), marker: dirMtime(markerDirOf(env)) }; // BEFORE collect: a change during the read is seen as newer, never lost
    try {
      const all = collect({ enrichCap, project: key });
      const selected = applySelectors(all, { project: key });
      rows = Array.isArray(selected) ? selected : selected.runs;
    } catch (error) {
      log(`collect failed: ${error.message}`);
      // BL-0512: a collect that fails on every tick must not orphan the watcher. Run the same idle clock as the
      // normal path, under the same `!sessionLive` guard: a live session (unexpired marker, recent session file,
      // open owner card) holds the watcher open and resets the clock; only a fully idle window exits.
      if (idleExitS) {
        if (sessionLiveSignals(nowMs).sessionLive) state.idleSince = null;
        else if (state.idleSince === null) state.idleSince = nowMs;
        if (state.idleSince !== null && nowMs - state.idleSince >= idleExitS * 1000) return { published: false, error: error.message, exit: 'idle_exit' };
      }
      return { published: false, error: error.message };
    }
    if (!identity) {
      const known = rows.find((r) => typeof r.project === 'string' && r.project && projectKey(r.project) === key);
      if (known) identity = known.project;
    }
    // WATCHVER: a plugin update leaves this process on old code; exit so the next autostart starts a current one.
    if (codeFingerprint.changed()) {
      log('code changed, exiting');
      return { published: false, exit: 'code_changed' };
    }
    const allMarkers = tickMarkers(nowMs).records;
    state.lastSources = sourceFingerprint({ env, key, identity, rows, dirs: dirsBefore, startMs: nowMs, liveMarkers: tickMarkers(nowMs) }); // this tick's view (published on change or heartbeat, and by the final publish)
    const markers = allMarkers.filter(isOrchestratorMarker);
    const cost = { ...costs.summary(nowMs, markers.map((m) => m.session_id).filter(Boolean)), ...brainSpend.read() };
    const candidates = new Set(state.roots);
    for (const r of rows) if (r.root_run_id) candidates.add(r.root_run_id);
    for (const m of allMarkers) {
      if (typeof m.root_run_id === 'string' && m.root_run_id) candidates.add(m.root_run_id); // plain sessions too
      for (const r of campaignRootsOf(m)) candidates.add(r); // the campaigns a session launched (P1W SCOPE)
    }
    // Orphans of an earlier watcher: THIS project's envelopes on disk (`<key>--<segment>.json`, not the sidecars) enter the
    // retention clock too, so a restart cannot leave a root's files behind forever. Another project's key never matches.
    for (const seg of rootSegmentsOnDisk()) {
      if (![...candidates].some((c) => safeSegment(c) === seg)) candidates.add(seg);
    }
    for (const r of [...state.droppedRoots]) if (!candidates.has(r)) state.droppedRoots.delete(r); // gone everywhere: forget it
    const retentionS = idleExitS || ROOT_RETENTION_S;
    const activeRoots = activeRootsOf(candidates, allMarkers, rows, nowMs, retentionS);
    const roots = new Set();
    const dropped = [];
    for (const root of candidates) {
      if (activeRoots.has(root)) { state.rootActiveAt.set(root, nowMs); state.droppedRoots.delete(root); roots.add(root); continue; }
      if (state.droppedRoots.has(root)) continue; // stays dropped until a live signal returns (exited rows do not resurrect it)
      // The idle clock of a root first seen now starts at its last evidence of activity, not at "now": a root whose runs all
      // ended long ago (rows re-adopted after droppedRoots forgot it while `collect` was transiently empty) must not get a
      // fresh retention window every time it reappears. Orphan files / markers without rows still start at "now".
      if (!state.rootActiveAt.has(root)) state.rootActiveAt.set(root, lastEvidenceMs(rows, root, nowMs));
      if (nowMs - state.rootActiveAt.get(root) >= retentionS * 1000) {
        state.droppedRoots.add(root); state.rootActiveAt.delete(root); dropped.push(root);
      } else roots.add(root);
    }
    if (dropped.length) {
      for (const [sid, root] of state.sessionRoots) if (dropped.includes(root)) state.sessionRoots.delete(sid);
      state.roots = new Set([...state.roots].filter((r) => !dropped.includes(r)));
      for (const root of dropped) { removeRootFiles(root); state.render.seen.delete(root); state.render.dirty.delete(root); state.render.task.delete(root); }
    }
    const bound = freshBoundOf(rows, interval, enrichCap);
    const counts = new Map([[null, computeCounts(rows, interval, enrichCap, bound)]]);
    for (const root of roots) counts.set(root, computeCounts(scopeRows(rows, root), interval, enrichCap, bound));
    const costSignature = JSON.stringify({ s: Object.entries(cost.sessions).map(([k, v]) => [k, v.session_usd]), t: cost.host_today_usd, b: cost.host_today_brain_usd, c: cost.brain_cap_usd });
    const signature = `${signatureOf(rows)}|${JSON.stringify([...counts])}|${costSignature}`;
    const changed = signature !== state.lastSignature;
    const due = state.lastPublishMs === null || nowMs - state.lastPublishMs >= HEARTBEAT_S * 1000;
    let published = false;
    if (changed || due) {
      if (changed) {
        state.lastRuns = rows;
        state.lastSignature = signature;
        state.lastObservedAt = new Date(nowMs).toISOString();
        state.roots = roots;
        state.lastCounts = counts;
        state.lastCost = cost;
      }
      // Heartbeat path: lastRuns/lastCounts/lastCost/lastObservedAt are untouched, so only published_at moves.
      writeScopeFiles(state.lastRuns, nowMs, { writer: writerInfo() });
      writePaths(true);
      state.lastPublishMs = nowMs;
      published = true;
    }
    try { decisionsSidecar.publish({ runs: rows, roots: state.roots }); foremanSidecar.publish({ roots: state.roots, markers, nowMs }); qcFact.publish({ nowMs }); reviewSidecar.publish({ nowMs }); } catch (error) { log(`sidecar publish failed: ${error.message}`); }
    try { loadSourceSidecar.publish({ nowMs }); } catch (error) { log(`load-source failed: ${error.message}`); }
    try { residueSidecar.publish({ nowMs }); } catch (error) { log(`residue publish failed: ${error.message}`); }
    try { spendHistory.publish({ nowMs, usd: cost.host_today_brain_usd }); } catch (error) { log(`spend history failed: ${error.message}`); }
    try { stageWalkSidecar.publish({ markers: allMarkers, nowMs }); } catch (error) { log(`stage walk failed: ${error.message}`); }
    try { publishTurnEffective({ liveBase: live, key, nowMs, log }); } catch (error) { log(`turn-effective failed: ${error.message}`); }
    // Dated cards (open-decision.js --due): the same once-only sweep as `open-decision.js due-sweep`, one `DUE <id> <title>` log line per card that
    // became due. The page float-up itself comes from the decision signature (watch-inputs.js folds in due_state). No timer: it rides this tick.
    const dueCommon = commonDirOf(identity);
    if (dueCommon) {
      try {
        for (const d of require('../../scripts/open-decision.js').dueSweep({ dir: path.join(dueCommon, 'autopilot', 'decisions'), projectKey: key, identity, nowMs })) log(`DUE ${d.id} ${d.title}`);
      } catch (error) { log(`due sweep failed: ${error.message}`); }
    }
    if (render) {
      try { renderPass(rows, nowMs, roots); } catch (error) { log(`render pass failed: ${error.message}`); }
    }
    // Idle exit: N consecutive seconds with nothing confirmed live and no *recent* unknown, and no
    // unexpired session-mode marker of this project and no open owner card of it (a live session keeps the watcher up).
    // (a) markers already drop once expires_at passes (readLiveMarkers); a marker with no expires_at does not hold.
    // (b) recent session files are already limited to the idle window.
    // (c) an open owner card holds only while this watcher is not orphaned.
    // (d) confirmed_live holds; unknown holds only while its last update is inside the same window
    //     (idleExitS, else ROOT_RETENTION_S). A stuck unknown must not pin the process for hours.
    const total = counts.get(null);
    const idleWindowS = idleExitS || ROOT_RETENTION_S;
    const { holdMarkers, sessionN, cardN, cardHolds, sessionLive } = sessionLiveSignals(nowMs);
    const freshUnknown = rows.reduce((n, r) => n + (isUnknownRow(r, bound) && unknownHoldsIdle(r, nowMs, idleWindowS) ? 1 : 0), 0);
    const runHold = total.confirmed_live + freshUnknown;
    if (sessionLive || runHold > 0) {
      state.idleSince = null; // a live session or a still-fresh run holds the watcher open; the clock restarts when it ends
    } else if (state.idleSince === null) {
      state.idleSince = nowMs;
    }
    // First time a reason holds, then again every 10 minutes, so a long pin is visible in watcher.log.
    const holdNote = (kind, count) => {
      if (!(count > 0)) { delete state.idleHoldLog[kind]; return; }
      const prev = state.idleHoldLog[kind];
      if (prev === undefined || nowMs - prev >= 10 * 60 * 1000) {
        log(`idle held by ${kind} (${count})`);
        state.idleHoldLog[kind] = nowMs;
      }
    };
    holdNote('a', holdMarkers.length);
    holdNote('b', sessionN);
    holdNote('c', cardHolds ? cardN : 0);
    holdNote('d', runHold);
    if (idleExitS && state.idleSince !== null && nowMs - state.idleSince >= idleExitS * 1000 && !sessionLive) {
      return { published, changed, exit: 'idle_exit' };
    }
    // Nothing to watch: no confirmed-live and no fresh-unknown run of this project. A session marker or an
    // open owner card alone does NOT hold the watcher open here -- "nothing to watch" is about dispatches,
    // not about a session still being open (sessionLive still gates the slower idle_exit window above).
    return { published, changed, idle: runHold === 0, heartbeat: published && !changed };
  }

  function finalPublish(reason) {
    const nowMs = now();
    const runs = state.lastRuns || [];
    try {
      writeScopeFiles(runs, nowMs, { writer: null, exit_reason: reason });
    } catch (error) { log(`final publish failed: ${error.message}`); }
    log(`exit ${reason}`);
  }

  function start() {
    writeLivePointer({ env, now: now() });
    log(`start pid=${pid} project=${key} interval=${interval}s`);
  }

  return { tick, start, finalPublish, log, state, nextDelayMs, get scope() { return { ...scope, repo_identity: identity }; } };
}

// --- start wrapper (lock form ii) ----------------------------------------------------------
const WRAPPER = 'exec 9>"$1" || exit 1; flock -n 9 || exit 75; shift; export '
  + `${LOCKED_ENV}=1; exec "$@"`;

// Probe by actually taking a lock: a flock(1) that answers --version but cannot lock is unusable.
// -> { ok, reason }. reason separates a missing/unusable flock(1) from a probe-lock directory that cannot be
// written (an unwritable TMPDIR), which is not a flock problem and must not be reported as one (BL-0109).
// BL-0336: the temp directory is made first (a TMPDIR the user chose but that does not exist yet), and a temp
// directory that cannot be used is its own state, 'tmpdir_unavailable', not a flock problem.
const FLOCK_MISSING_REASON = 'flock(1) (util-linux) is required on PATH; no lockfile fallback';
function flockProbe(env) {
  let dir = null;
  const tmp = runtimePaths.ensureTmpdir(env);
  if (!tmp.ok) return { ok: false, status: 'tmpdir_unavailable', reason: `the temp directory cannot be used: ${tmp.reason}; set TMPDIR to a writable directory` };
  try {
    dir = fs.mkdtempSync(path.join(tmp.path, 'runs-watch-flock-'));
    const probe = path.join(dir, 'probe.lock');
    try {
      fs.writeFileSync(probe, '');
    } catch (error) {
      return { ok: false, status: 'tmpdir_unavailable', reason: `cannot write the flock probe lock in the temp directory (${error.code || error.message}); set TMPDIR to a writable directory` };
    }
    const r = spawnSync('flock', ['-n', probe, 'true'], { encoding: 'utf8', timeout: 5000, env });
    return !r.error && r.status === 0 ? { ok: true, status: 'ok', reason: null } : { ok: false, status: 'flock_unavailable', reason: FLOCK_MISSING_REASON };
  } catch (error) {
    return { ok: false, status: 'tmpdir_unavailable', reason: `cannot write the flock probe lock in the temp directory (${error.code || error.message}); set TMPDIR to a writable directory` };
  } finally {
    if (dir) {
      try { fs.unlinkSync(path.join(dir, 'probe.lock')); } catch (_cleanup) { /* best effort */ }
      try { fs.rmdirSync(dir); } catch (_cleanup) { /* best effort */ }
    }
  }
}

function flockAvailable(env) {
  return flockProbe(env).ok;
}

function holderFromEnvelope(env, key) {
  const { envelope } = readEnvelope({
    file: path.join(liveBaseOf(env), 'runs', `${key}.json`),
    scope: { project_key: key, root_run_id: null },
  });
  return envelope && envelope.writer && envelope.writer.pid ? envelope.writer.pid : null;
}

function cmdlineOf(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch (_error) { return null; }
}

function isWatcherFor(pid, key) {
  const argv = cmdlineOf(pid);
  if (!argv) return false;
  const joined = ` ${argv.join(' ')} `;
  const at = argv.indexOf('--project');
  return joined.includes(' status runs --watch ') && at !== -1 && argv[at + 1] === key;
}

function resolveKey(projectArg, cwd) {
  if (projectArg) {
    if (/^[0-9a-f]{16}$/.test(projectArg)) return projectArg;
    if (projectArg.startsWith('git-common-dir:') && projectArg.length > 'git-common-dir:'.length) return projectKey(projectArg);
    return null;
  }
  return scopeFromCwd(cwd).project_key;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * CLI entry for `status runs --watch|--stop`. Returns an exit code (the watch path may instead
 * keep the process alive and exit from its own signal handler).
 *   opts: { watch, stop, project, interval, enrichCap, extraArgs, binPath, collect, cwd, env, stdout, stderr }
 */
function runWatchCli(opts) {
  const {
    watch, stop, project, interval = DEFAULT_INTERVAL_S, idleExit = DEFAULT_IDLE_EXIT_S, enrichCap = null, binPath, collect, render = null,
    cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr,
  } = opts;
  const key = resolveKey(project, cwd);
  if (!key) {
    stderr.write(project ? '--project must be a 16-hex project key\n' : 'status runs --watch|--stop requires --project <key> (or run inside a git repo)\n');
    return 2;
  }
  // Same guard as startWatcherDetached, for a watcher started by hand: an isolated test environment (own HOME /
  // CLAUDE_CONFIG_DIR) on the shared live dir must not write its fake project there (BL-0195).
  const iso = isolatedEnv(env, { homeOnly: true });
  if (!stop && iso.reason) {
    stderr.write(`watcher not started: isolated environment on a shared live dir (${iso.reason}); set AUTOPILOT_LIVE_DIR to a private dir\n`);
    return 1;
  }

  // An explicit AUTOPILOT_LIVE_DIR that fails a safety check is refused (never replaced): report it, do nothing.
  try { liveBaseOf(env); } catch (error) { stderr.write(`${error.message}\n`); reportLaunch(env, false, error.message); return 1; }

  if (stop) {
    const pid = holderFromEnvelope(env, key);
    if (!pid) { stdout.write(`no watcher running for project ${key}\n`); return 0; }
    if (!cmdlineOf(pid)) { stdout.write(`watcher pid ${pid} for project ${key} is not running\n`); return 0; }
    // Structural, like every signal to a pid read from a file (watcher-identity.js): entry point + project + an fd on this project's lock.
    const lockFile = lockPathOf(env, key);
    const holder = () => require('./watcher-identity').classifyWatcher(pid, key, lockFile);
    if (!holder()) {
      stderr.write(`refusing to stop pid ${pid}: it is not confirmed as the 'status runs --watch --project ${key}' process holding ${lockFile}\n`);
      return 1;
    }
    try { process.kill(pid, 'SIGTERM'); } catch (error) {
      stderr.write(`could not signal pid ${pid}: ${error.message}\n`);
      return 1;
    }
    for (let i = 0; i < 50 && cmdlineOf(pid); i += 1) sleepMs(100);
    if (holder()) {
      stderr.write(`still running pid ${pid} after SIGTERM (watcher for project ${key})\n`);
      return 1;
    }
    stdout.write(`stopped watcher pid ${pid} for project ${key}\n`);
    return 0;
  }

  const flock = flockProbe(env);
  if (!flock.ok) {
    stderr.write(`${flock.status || 'flock_unavailable'}: ${flock.reason}\n`);
    reportLaunch(env, false, `${flock.status || 'flock_unavailable'}: ${flock.reason}`);
    return 2;
  }

  if (env[LOCKED_ENV] !== '1') return launchUnderLock({ key, interval, idleExit, enrichCap, binPath, render, cwd, env, stdout, stderr });
  return runWriter({ key, interval, idleExit, enrichCap, collect, render, cwd, env, stderr });
}

// THE launch definition (lock form ii): `sh -c <WRAPPER> sh <lock> node <bin> status runs --watch ...`.
// launchUnderLock (foreground `--watch`) and startWatcherDetached (session-mode `set`) both use it;
// there is no second copy of this command line.
// render: null/false = off; true = default out-root; a string = that out-root.
function watchLaunchArgv({ lock, key, interval, idleExit, enrichCap, binPath, render = null }) {
  const inner = [process.execPath, binPath, 'status', 'runs', '--watch', '--project', key, '--interval', String(interval), '--idle-exit', String(idleExit)];
  if (enrichCap !== null && enrichCap !== undefined) inner.push('--enrich-cap', String(enrichCap));
  if (render !== null && render !== undefined && render !== false) inner.push('--render', ...(typeof render === 'string' && render !== '' ? [render] : []));
  return ['-c', WRAPPER, 'sh', lock, ...inner];
}

// Is `name` an executable file somewhere on env.PATH? (no shell, no spawn)
function onPath(name, env) {
  for (const dir of String((env && env.PATH) || '').split(path.delimiter)) {
    if (!dir) continue;
    try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch (_e) { /* next */ }
  }
  return false;
}

const DEFAULT_BIN_PATH = path.join(__dirname, '..', '..', 'bin', 'autopilot.js');

/**
 * Start the project watcher detached (used by `session-mode.js set`). Never throws.
 *   -> { status: 'started'|'busy'|'flock_unavailable'|'live_dir_unusable'|'error', holder?, message?, launch_id? }
 * BL-0336: a launch id is minted and recorded (src/status/watcher-launch.js) before the spawn; the child reports its own
 * start (ok or why not) under that id, and a spawn that fails in this process is reported by this process.
 * Foreground probe first: `flock -n <lock> true` (a detached `flock -n` that loses is silent, so it
 * could not name the holder). Held -> 'busy' with the holder pid from the envelope. Free -> spawn
 * `nohup sh -c <WRAPPER> ...` in its own session (detached), stdio to the watcher log, unref'd.
 */
function startWatcherDetached({
  key, cwd = process.cwd(), env = process.env, binPath = DEFAULT_BIN_PATH,
  interval = DEFAULT_INTERVAL_S, idleExit = DEFAULT_IDLE_EXIT_S, enrichCap = null, render = null,
}) {
  let release = null;
  try {
    // An isolated test environment (own HOME / CLAUDE_CONFIG_DIR) on the shared live dir must not start a watcher there:
    // it would write its fake projects and a bogus load-source.json into the real live dir (see src/status/load-source.js).
    const iso = isolatedEnv(env, { homeOnly: true });
    if (iso.reason) return { status: 'isolated', message: iso.reason };
    // The launch record's directory comes first: from here on EVERY failure of this process is written to the launch result,
    // where the next hook and the band read it. A directory that cannot even hold the record is the one failure left to the
    // hook's own report (status 'live_dir_unusable' with no launch_id).
    const logFile = path.join(autopilotHomeOf(env), 'review', key, 'live', 'watcher.log');
    const launchDirPath = path.dirname(logFile);
    const launchDir = runtimePaths.ensurePrivateDir(launchDirPath);
    if (!launchDir.ok) return { status: 'live_dir_unusable', message: launchDir.reason };
    // One start at a time per project: a second session starting now must not overwrite the first one's record.
    release = launchProto.lockLaunch(launchDirPath);
    if (!release) return { status: 'busy', holder: holderFromEnvelope(env, key), launching: true };
    // A failure of this process: record it as its own launch, result included, and say why.
    const failed = (status, message) => {
      const l = launchProto.beginLaunch(launchDirPath);
      if (!l) return { status: 'busy', holder: holderFromEnvelope(env, key), launching: true }; // the record is being written by another process
      launchProto.writeResult(l.result_path, l.launch_id, false, message, new Date(), status === 'live_dir_unusable' ? 'live_dir' : null);
      launchProto.recordPid(launchDirPath, l.record, null);
      return { status, message, launch_id: l.launch_id };
    };
    let lock;
    try {
      lock = lockPathOf(env, key);
    } catch (error) {
      // An explicit AUTOPILOT_LIVE_DIR that fails a safety check is refused (never replaced): say why, start nothing.
      return failed('live_dir_unusable', error.message);
    }
    // BL-0344: a regular file at <live>/runs makes mkdirSync throw EEXIST before a launch result is written.
    const runsDir = path.dirname(lock);
    try {
      fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      return failed('live_dir_unusable', `${runsDir}: ${error.message}`);
    }
    const probe = spawnSync('flock', ['-n', lock, 'true'], { encoding: 'utf8', timeout: 5000, env });
    if (probe.error) return failed('flock_unavailable', `flock(1) cannot be run: ${probe.error.message}`);
    if (probe.status === 1) return { status: 'busy', holder: holderFromEnvelope(env, key) };
    if (probe.status !== 0) return failed('error', `flock probe exited ${probe.status}`);
    // A launch that is still starting (its launcher alive, nothing reported yet) is somebody else's: not ours to replace.
    if (launchProto.readLaunchReport(launchDirPath).state === 'pending') return { status: 'busy', holder: holderFromEnvelope(env, key), launching: true };
    // The spawn below is async: a missing nohup/sh would only surface on the child's 'error' event, after 'started' was returned (BL-0109).
    for (const bin of ['nohup', 'sh']) {
      if (!onPath(bin, env)) return failed('error', `${bin} is not on PATH`);
    }
    const launch = launchProto.beginLaunch(launchDirPath);
    if (!launch) return { status: 'busy', holder: holderFromEnvelope(env, key), launching: true }; // not ours to overwrite
    let fd;
    try {
      rotateWatcherLog(logFile);
      fd = fs.openSync(logFile, 'a');
    } catch (error) {
      const reason = `cannot open ${logFile}: ${error.message}`;
      launchProto.writeResult(launch.result_path, launch.launch_id, false, reason);
      launchProto.recordPid(launchDirPath, launch.record, null);
      return { status: 'error', message: reason, launch_id: launch.launch_id };
    }
    try {
      const childEnv = { ...env, AUTOPILOT_WATCHER_LAUNCH_ID: launch.launch_id, AUTOPILOT_WATCHER_RESULT_PATH: launch.result_path };
      let child = null;
      let spawnError = null;
      try {
        child = spawn('nohup', ['sh', ...watchLaunchArgv({ lock, key, interval, idleExit, enrichCap, binPath, render })], {
          cwd, env: childEnv, detached: true, stdio: ['ignore', fd, fd],
        });
        child.on('error', () => { /* reported below when the pid is missing; a later error shows as an unreported exit */ });
      } catch (error) {
        spawnError = error;
      }
      if (spawnError || !child || !Number.isInteger(child.pid)) {
        const reason = `the watcher process could not be spawned: ${spawnError ? spawnError.message : 'no pid'}`;
        launchProto.writeResult(launch.result_path, launch.launch_id, false, reason);
        launchProto.recordPid(launchDirPath, launch.record, null);
        return { status: 'error', message: reason, launch_id: launch.launch_id };
      }
      launchProto.recordPid(launchDirPath, launch.record, child.pid);
      child.unref();
    } finally {
      fs.closeSync(fd);
    }
    return { status: 'started', launch_id: launch.launch_id };
  } catch (error) {
    return { status: 'error', message: error.message };
  } finally {
    if (release) release();
  }
}

// The launch this process belongs to (set by startWatcherDetached): report how it went under that id. Best effort:
// a result that cannot be written must not change the watcher's own exit.
function reportLaunch(env, ok, reason) {
  const id = env.AUTOPILOT_WATCHER_LAUNCH_ID;
  const file = env.AUTOPILOT_WATCHER_RESULT_PATH;
  if (!id || !file) return;
  try { launchProto.writeResult(file, id, ok, reason); } catch (_error) { /* best effort */ }
}
function launchReported(env) {
  const file = env.AUTOPILOT_WATCHER_RESULT_PATH;
  return Boolean(file) && fs.existsSync(file);
}

// Exit only after stdout/stderr have flushed queued writes: process.exit() discards anything still
// buffered in a pipe (e.g. the idle line written just before stopping). Sets exitCode and exits at
// once when nothing is pending; otherwise waits until each pending stream reports its queued writes
// are flushed. A write under the high-water mark completes without a `drain` event, so the flush is
// confirmed by a write-completion callback (an empty probe write behind the queued data); `close`,
// `error` (and `finish` for a stream already ended) count as done too. A stream already closed or
// destroyed is not pending; an ended stream with queued data still is. There is no fallback timer:
// a still-pending stream must be given until it reports, not cut off on a guess.
function exitWhenFlushed(code) {
  process.exitCode = code;
  const pending = [process.stdout, process.stderr].filter((s) => s && !s.destroyed && !s.closed && (s.writable || s.writableEnded) && s.writableLength > 0);
  if (!pending.length) { process.exit(code); return; }
  let remaining = pending.length;
  let exited = false;
  const finish = () => { if (!exited) { exited = true; process.exit(code); } };
  for (const stream of pending) {
    let done = false;
    const onDone = () => { if (done) return; done = true; if (--remaining === 0) finish(); };
    stream.once('error', onDone);
    stream.once('close', onDone);
    if (stream.writableEnded) {
      stream.once('finish', onDone); // already ended: only finish/close/error can report the flush
    } else if (typeof stream.write === 'function') {
      stream.once('drain', onDone);
      stream.once('finish', onDone);
      try {
        stream.write('', onDone); // empty probe: its callback fires only after queued data flushes
      } catch (_error) { /* a failed probe leaves the drain/close/error listeners above */ }
    } else {
      stream.once('drain', onDone); // no write() to probe with: drain/close/error are all there is
    }
  }
}

function launchUnderLock({ key, interval, idleExit, enrichCap, binPath, render, cwd, env, stdout, stderr }) {
  let lock;
  try {
    lock = lockPathOf(env, key);
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  } catch (error) {
    stderr.write(`watcher startup failed: live dir not writable: ${error.message}\n`);
    reportLaunch(env, false, `live directory not writable: ${error.message}`);
    return 1;
  }
  // Async spawn, not spawnSync: a blocked parent cannot forward SIGTERM, and the inner writer (which holds
  // the lock) would outlive a killed launcher (BL-0109). The child is the wrapper `sh`, which execs the writer.
  // Handlers go in BEFORE the spawn so no signal falls in the gap; one that lands first is replayed once the child exists.
  let child = null;
  let early = null;
  const forward = (sig) => () => {
    if (!child) { early = early || sig; return; }
    try { child.kill(sig); } catch (_e) { /* already gone */ }
  };
  const handlers = ['SIGTERM', 'SIGINT', 'SIGHUP'].map((sig) => [sig, forward(sig)]);
  for (const [sig, fn] of handlers) process.on(sig, fn);
  const finish = (code) => {
    for (const [sig, fn] of handlers) process.removeListener(sig, fn);
    exitWhenFlushed(code);
  };
  child = spawn('sh', watchLaunchArgv({ lock, key, interval, idleExit, enrichCap, binPath, render }), { cwd, env, stdio: 'inherit' });
  if (early) { try { child.kill(early); } catch (_e) { /* already gone */ } }
  child.on('error', (error) => {
    stderr.write(`watcher startup failed: ${error.message}\n`);
    reportLaunch(env, false, error.message);
    finish(1);
  });
  child.on('exit', (status, signal) => {
    if (status === LOCK_BUSY_RC) {
      const holder = holderFromEnvelope(env, key);
      stdout.write(`writer_busy: project ${key} already has a watcher (pid ${holder === null ? 'unknown' : holder})\n`);
      reportLaunch(env, true, null); // losing the lock means a watcher is running: not a failed start
      finish(0);
      return;
    }
    // The writer reports its own start; one that died without doing so is reported here, with how it ended.
    if (status !== 0 && !launchReported(env)) reportLaunch(env, false, `the watcher exited ${signal ? `on ${signal}` : `with status ${status}`} before reporting (see watcher.log)`);
    finish(signal || status === null ? 1 : status);
  });
  return null; // the process stays alive until the child exits
}

function runWriter({ key, interval, idleExit, enrichCap, collect, render, cwd, env, stderr }) {
  const fail = (message) => {
    stderr.write(`watcher startup failed: ${message}\n`);
    reportLaunch(env, false, message);
    return 1;
  };
  // BL-0336: the manifest directory is made here, by the one who needs it, BEFORE the first tick (it used to be a hard
  // existsSync stop on a fresh boot). A directory that cannot be used ends the start with the reason, which the launch
  // result hands to the hook and the band.
  const ensuredRuns = runtimePaths.ensureRunsDir(env);
  if (!ensuredRuns.ok) return fail(`dispatch runs directory unusable: ${ensuredRuns.reason}`);
  let watcher;
  let firstExit = null;
  let firstIdle = false;
  // Register the stop handlers BEFORE the first tick: the first tick publishes the envelope
  // mid-tick (writeScopeFiles runs before the sidecars), so a --stop that sees it can signal
  // us while the tick is still running. Handlers installed after the tick would let the
  // default SIGTERM action kill the process with no final publish (writer/exit_reason stale).
  // A signal before the first tick completes is remembered and honoured once it does.
  let stopping = false;
  let watcherReady = false;
  let pendingStop = null;
  const stopWith = (reason) => {
    if (stopping) return;
    if (!watcherReady) { pendingStop = pendingStop || reason; return; }
    stopping = true;
    watcher.finalPublish(reason);
    exitWhenFlushed(0);
  };
  process.on('SIGTERM', () => stopWith('stopped'));
  process.on('SIGINT', () => stopWith('stopped'));
  try {
    const runsDir = path.join(liveBaseOf(env), 'runs');
    fs.mkdirSync(path.join(runsDir, 'paths'), { recursive: true, mode: 0o700 });
    fs.accessSync(runsDir, fs.constants.W_OK);
    const renderOpt = render !== null && render !== undefined && render !== false ? {
      outRoot: path.resolve(typeof render === 'string' && render !== '' ? render : path.join(autopilotHomeOf(env), 'review', key)),
    } : null;
    watcher = createWatcher({ key, env, cwd, collect, interval, enrichCap: enrichCap || 8, idleExitS: idleExit, render: renderOpt });
    watcher.start();
    const first = watcher.tick();
    if (first.error) return fail(first.error);
    firstExit = first.exit || null;
    firstIdle = !first.exit && first.idle === true;
    watcherReady = true;
    reportLaunch(env, true, null);
    // One review server per host (plan R4.1): ensure it fail-open; it is detached, not our child.
    if (env.AUTOPILOT_REVIEW_SERVER_AUTOSTART !== '0') {
      try {
        const rs = ensureReviewServer({ env, stderr: { write: () => {} } });
        if (!['started', 'running'].includes(rs.status)) {
          watcher.log(`review server: ${rs.status === 'port_busy' ? 'port busy' : rs.status}${rs.message ? ` (${rs.message})` : ''}`);
        }
      } catch (error) { watcher.log(`review server ensure failed: ${error.message}`); }
    }
  } catch (error) {
    return fail(error.message);
  }

  // One line before the process ends when there is nothing to watch. stdout is the terminal when the watcher is
  // run by hand and the watcher log when it is detached (startWatcherDetached hands it the same fd), so either
  // way the exit is explained instead of the process vanishing.
  const stopIdle = () => {
    try { process.stdout.write(`nothing to watch: no dispatch running for ${key}\n`); } catch (_error) { /* stdout closed */ }
    stopWith('idle_exit');
  };
  const loop = () => {
    setTimeout(() => {
      if (stopping) return; // a stop signal arrived while the previous tick ran: do not republish over the final publish
      try {
        const r = watcher.tick();
        if (stopping) return;
        if (r && r.exit) { stopWith(r.exit); return; }
        if (r && r.idle) { stopIdle(); return; } // the last dispatch ended: results are already published, say so and go
      } catch (error) { watcher.log(`tick failed: ${error.message}`); }
      if (stopping) return;
      loop();
    }, watcher.nextDelayMs());
  };
  // The first tick above is synchronous, so a stop signal delivered during it is only queued:
  // its handler has not run yet when the tick returns. Yield once before deciding idle / firstExit
  // so the handler runs first and leaves `stopped` (via stopWith), instead of idle_exit winning
  // on the stale firstIdle flag.
  setImmediate(() => {
    if (stopping) return; // the queued stop handler already final-published and is exiting
    if (pendingStop) stopWith(pendingStop);
    else if (firstIdle) stopIdle();
    else if (firstExit) stopWith(firstExit);
    if (stopping) return;
    loop();
  });
  return null; // the process stays alive; it exits from stopWith
}

module.exports = {
  taskPollDue, TASK_SETTLED_POLL_MS, rotateWatcherLog, WATCHER_LOG_MAX_BYTES, SCHEMA, VALID_FOR_S, HEARTBEAT_S, LOCK_BUSY_RC, DEFAULT_IDLE_EXIT_S, createWatcher, readEnvelope, runWatchCli,
  runWriter, exitWhenFlushed, makeOrphanCheck, lockPathOf, onPath, recentSessionFiles, openDecisionCount, isWatcherFor, flockAvailable, flockProbe, startWatcherDetached, watchLaunchArgv, worktreePaths, stableRepoRoot, computeCounts, readLiveMarkers, isOrchestratorMarker, createCostReader, sourceFingerprint,
};
