#!/usr/bin/env node
/**
 * runs-watch-autostart — SessionStart + UserPromptSubmit + PostToolUse ensure (default-on, Tier A). Mods plan P1W W1c.
 *
 * Gives a session in an OPTED-IN git repo the live band: write the live pointer and ensure the ONE project
 * watcher, through the same launch path `session-mode.js set` uses (`startWatcherDetached` →
 * `watchLaunchArgv`, lock form ii in src/status/runs-watch.js). Without this only `/l3../l6` `set` started a
 * watcher, so dev-flow and plain sessions showed `no pointer` / `no project`.
 *
 *   - Scope (never every git repo on the host): start only when the repo opted in — it has autopilot project
 *     config (`.claude/*-config.md`, what `onboard` writes, e.g. dispatch-config.md; looked up in the work tree
 *     and in the main checkout) OR an unexpired orchestrator (l3-l6) session-mode marker exists for its
 *     project_key OR this session's own unexpired marker (any level) exists OR the project holds an open owner card (decision-input.js
 *     hasOpenDecision: a card nobody can see is a defect) OR AUTOPILOT_RUNS_WATCH_AUTOSTART=1
 *     forces it. =0 disables. Non-git cwd: silent no-op.
 *   - Cost of "not opted in" (mods P1W MARKER): on UserPromptSubmit the opt-in signals are first read WITHOUT
 *     spawning git (walk up from cwd to the nearest `.git`; a linked worktree's `.git` file leads to the main
 *     checkout) and git is only spawned when one is found, so a not-opted-in repo adds no process per prompt.
 *     That cheap check sees the knob, the config files and this session's own marker; an opt-in carried only by
 *     ANOTHER session's marker is honoured on SessionStart (full path), not on later prompts (behaviour change
 *     from before MARKER, when any unexpired marker of the project counted on every prompt).
 *   - SessionStart with the watcher already alive (zero-spawn fast path) still ensures the plain marker; the
 *     per-cwd cache carries project_key, repo_identity and repo_root for that.
 *   - Plain-session marker (mods P1W MARKER, plan R5.6): on SessionStart in an opted-in repo this hook ENSURES
 *     `<session-mode dir>/<session_id>.json` exists (`level: null`, a minted job root_run_id; see
 *     scripts/session-mode.js ensurePlainMarker). Rule: create only when no unexpired marker exists for the
 *     session id; NEVER overwrite (compact / resume / startup with a live l3-l6 or plain marker leave the bytes
 *     alone); an expired marker is replaced; an unreadable one is left untouched. UserPromptSubmit and payloads
 *     without a session id never create one. Same opt-out knob (=0 disables the marker too).
 *   - Lifetime: the watcher idle-exits on its own. It counts a session as live while an orchestrator (l3-l6)
 *     session-mode marker is unexpired (a plain-session marker, level null, does not count) or
 *     `<live>/tasks|attention/<sid>.json` of this project was updated within the idle window, or an owner card of this project is still
 *     open (`<git-common-dir>/autopilot/decisions/`, written by scripts/open-decision.js): an owner deciding fires no prompt and no tool
 *     call, so the open card holds the watcher; the idle clock restarts when the last card is closed.
 *     A plain or dev-flow session holds no orchestrator marker, so this hook ALSO runs on UserPromptSubmit and re-ensures cheaply
 *     (foreground `flock -n` probe; spawn only when free; one spawn attempt per prompt).
 *     PostToolUse ensure (BL-0327): audit-log.js, which already runs on every tool call, also calls `run(payload)` with the PostToolUse
 *     payload, so a watcher that idle-exited during a long tool-only stretch (no prompt, no orchestrator marker) comes back on the next
 *     tool call. Same fast path (zero spawn when alive); the full path is throttled to once per 60 s per session
 *     (`<live>/autostart/<sid>.ensure` mtime). Accepted gap: one tool call longer than the idle window leaves no PostToolUse.
 *   - A live watcher that runs WITHOUT --render (hand-run `status runs --watch` before it rendered by default) is not accepted: it is stopped
 *     (SIGTERM, bounded wait, the same guards as WATCHVER's reap) and a rendering one is started in its place; one writer at a time stays
 *     guaranteed by the project lock (the new watcher cannot take it until the old process is gone).
 *   - SessionEnd does NOT stop the watcher (other sessions may share it); idle-exit handles it. Because a plain session holds no
 *     liveness signal during a long tool-only stretch, the watcher may idle-exit there; the next tool call (PostToolUse ensure) restarts it.
 *   - Isolated environment (HOME is not the real home, or CLAUDE_CONFIG_DIR is not the real ~/.claude — see
 *     src/status/load-source.js isolatedEnv) with AUTOPILOT_LIVE_DIR unset: no cache and no watcher on the shared live
 *     dir; override with AUTOPILOT_LOAD_SOURCE_TRUST_ENV=1. startWatcherDetached enforces the same for session-mode `set`.
 *   - Never blocks: one 5 s-bounded probe, the watcher itself is detached (nohup, own session).
 *   - Failure is visible (BL-0336): every launch is recorded (src/status/watcher-launch.js) and the watcher child reports ok / why
 *     not under that launch id. This hook never waits for it: the NEXT SessionStart / UserPromptSubmit that takes the full path reads
 *     the previous launch's result and, when it failed, returns `watcher 無法啟動：<reason>` (a live dir that cannot be used:
 *     `live 目錄無法使用：<reason>`) from run(); the standalone SessionStart entry prints it as additionalContext and the
 *     UserPromptSubmit host (advisory-relay.js) as systemMessage. Once per session and reason. PostToolUse never reads or reports it
 *     and never makes a directory on its alive path (the band shows the same sentence from the same file).
 *   - Temp directory (BL-0336): SessionStart / UserPromptSubmit make a TMPDIR that does not exist yet (scripts/lib/runtime-paths.js
 *     ensureTmpdir) before anything uses it; PostToolUse does it only on the throttled full path that is about to spawn.
 *   - Fail-open: any problem is at most ONE stderr line, exit 0, no stdout.
 *   - Optional tuning: AUTOPILOT_RUNS_WATCH_IDLE_EXIT_S / AUTOPILOT_RUNS_WATCH_INTERVAL_S (positive integers).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
// child_process is loaded lazily: the per-tool-call PostToolUse fast path (hosted by audit-log.js) must not pay for it.
function execFileSync(...args) { return require('child_process').execFileSync(...args); }

const TAG = 'runs-watch-autostart';

// BL-0336: lazy, so the PostToolUse alive path loads neither module.
let tmpEnsured = false;
function ensureTmp() {
  if (tmpEnsured) return;
  tmpEnsured = true;
  try {
    const r = require('../scripts/lib/runtime-paths').ensureTmpdir(process.env);
    if (!r.ok) process.stderr.write(`${TAG}: temp directory unusable: ${r.reason}\n`);
  } catch (error) {
    process.stderr.write(`${TAG}: temp directory not checked: ${error.message}\n`);
  }
}

function launchDirOf(root, key) {
  const { pointerPath } = require(path.join(root, 'src/status/live-pointer'));
  return path.join(path.dirname(pointerPath()), 'review', key, 'live');
}

// Per-session memo for a report that has no launch record to live in (the directory for the record itself cannot be used). Per reason,
// updated atomically (watcher-launch.js claimInFile).
function claimOnceFile(root, sid, reason) {
  try {
    const { pointerPath } = require(path.join(root, 'src/status/live-pointer'));
    return require(path.join(root, 'src/status/watcher-launch')).claimInFile(path.join(path.dirname(pointerPath()), 'autostart-reported.json'), sid, reason);
  } catch (_error) { return true; /* cannot remember: report again next time */ }
}

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    const value = raw.trim() ? JSON.parse(raw) : {};
    return value && typeof value === 'object' ? value : {};
  } catch (_error) {
    return {};
  }
}

let topLevelMemo = null; // one `git rev-parse --show-toplevel` per invocation
function topLevel(cwd) {
  if (topLevelMemo !== null) return topLevelMemo;
  try {
    topLevelMemo = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim() || cwd;
  } catch (_error) {
    topLevelMemo = cwd;
  }
  return topLevelMemo;
}

// Opt-in rule (see header). `.claude/*-config.md` in the work tree or in the main checkout (a linked worktree
// whose config is untracked still belongs to an onboarded project).
function hasProjectConfig(cwd) {
  const dirs = new Set([topLevel(cwd)]);
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    }).trim();
    if (common) dirs.add(path.dirname(common));
  } catch (_error) { /* top level only */ }
  for (const dir of dirs) {
    try {
      if (fs.readdirSync(path.join(dir, '.claude')).some((n) => /-config\.md$/.test(n))) return true;
    } catch (_error) { /* no .claude dir */ }
  }
  return false;
}

function normalizeSid(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

// This session's own unexpired marker (any level, plain included). One file read, no git.
function ownMarkerLive(sid) {
  const id = normalizeSid(sid);
  if (!id) return false;
  try {
    const dir = process.env.AUTOPILOT_SESSION_MODE_DIR || path.join(os.homedir(), '.autopilot', 'session-mode');
    const m = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    return Boolean(m) && typeof m === 'object' && Date.parse(m.expires_at) > Date.now();
  } catch (_error) {
    return false;
  }
}

function optedIn(cwd, scope, root, sid) {
  const key = scope.project_key;
  if (process.env.AUTOPILOT_RUNS_WATCH_AUTOSTART === '1') return true;
  if (hasProjectConfig(cwd)) return true;
  if (ownMarkerLive(sid)) return true;
  // An open owner card is an opt-in on its own: a card nobody can see is the failure this guards (BL cardvis). Same read as the pane's.
  try { if (require(path.join(root, 'src/status/decision-input')).hasOpenDecision({ identity: scope.repo_identity, key })) return true; } catch (_error) { /* unreadable: not a card */ }
  try {
    const rw = require(path.join(root, 'src/status/runs-watch'));
    return rw.readLiveMarkers(process.env.AUTOPILOT_SESSION_MODE_DIR || path.join(os.homedir(), '.autopilot', 'session-mode'), key, Date.now()).records.filter(rw.isOrchestratorMarker).length > 0;
  } catch (_error) {
    return false;
  }
}

function hasConfigFile(dir) {
  try {
    return fs.readdirSync(path.join(dir, '.claude')).some((n) => /-config\.md$/.test(n));
  } catch (_error) {
    return false;
  }
}

// A cheap "might hold an open card": any `*.json` in <git-common-dir>/autopilot/decisions. A pre-filter only (no parse, no git): the full path
// below judges the files with decision-input.js before anything starts.
function hasDecisionFiles(commonDir) {
  try {
    return fs.readdirSync(path.join(commonDir, 'autopilot', 'decisions')).some((n) => n.endsWith('.json'));
  } catch (_error) {
    return false;
  }
}

// The same opt-in signals as optedIn, read without spawning git (see header "Cost of not opted in"): knob =1,
// `.claude/*-config.md` at the repo's top level or in the main checkout (reached through a linked worktree's
// `.git` file -> gitdir -> commondir), this session's own unexpired marker. false = not opted in.
function quickOptIn(cwd, sid) {
  if (process.env.AUTOPILOT_RUNS_WATCH_AUTOSTART === '1') return true;
  if (ownMarkerLive(sid)) return true;
  let dir = cwd;
  for (let i = 0; i < 64; i += 1) {
    let st = null;
    try { st = fs.statSync(path.join(dir, '.git')); } catch (_error) { /* not here */ }
    if (st) {
      if (hasConfigFile(dir)) return true;
      if (st.isDirectory() && hasDecisionFiles(path.join(dir, '.git'))) return true;
      if (st.isFile()) {
        try {
          const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(dir, '.git'), 'utf8'));
          const gitdir = m ? path.resolve(dir, m[1].trim()) : null;
          if (gitdir) {
            const common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim());
            if (path.basename(common) === '.git' && hasConfigFile(path.dirname(common))) return true;
            if (hasDecisionFiles(common)) return true;
          }
        } catch (_error) { /* submodule / unreadable: top level only */ }
      }
      return false;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

// Zero-spawn fast path (UserPromptSubmit runs this inside advisory-relay.js's process (via awaiting-owner.js onUserPromptSubmit); mods P1W PERF): a
// per-cwd cache `<live>/autostart/<sha1(cwd)>.json` {cwd, project_key} written after the opt-in check
// passed once. With it, "is the watcher alive" is: envelope writer.pid + /proc/<pid>/cmdline naming
// `status runs --watch --project <key>` — no git, no flock, no runs-watch require. Anything doubtful
// (no cache, no envelope, dead pid, other cmdline) falls through to the full path below.
function cacheFile(base, cwd) {
  return path.join(base, 'autostart', `${require('crypto').createHash('sha1').update(cwd).digest('hex').slice(0, 16)}.json`);
}

// WATCHVER (mods P1W): the identity of the code THIS hook runs from (realpath of the plugin root + version). A watcher whose
// envelope writer block (`plugin_root`, `plugin_version`, written by runs-watch.js) names another root or version was started by an
// older plugin install (a marketplace update lands in a NEW version directory, so the old watcher's files never change and its
// own code fingerprint cannot see the update): autostart replaces it.
let ownIdMemo = null;
function ownIdentity(root) {
  if (!ownIdMemo) {
    let real = root;
    try { real = fs.realpathSync(root); } catch (_error) { /* as given */ }
    let version = null;
    try { const v = JSON.parse(fs.readFileSync(path.join(real, '.claude-plugin', 'plugin.json'), 'utf8')).version; version = typeof v === 'string' && v ? v : null; } catch (_error) { /* unknown */ }
    ownIdMemo = { root: real, version };
  }
  return { ...ownIdMemo, codeVersion: require('../src/status/watcher-identity').readCodeVersion(ownIdMemo.root) };
}

// A legacy record is replaced once when HEAD is known. An explicitly unknown version on either side keeps the old behaviour.
function codeVersionStale(record, current) {
  return current !== null && (!Object.hasOwn(record, 'plugin_code_version') ||
    (typeof record.plugin_code_version === 'string' && record.plugin_code_version !== '' && record.plugin_code_version !== current));
}

// The plugin root a watcher process runs from, read off its argv: `<root>/bin/autopilot.js status runs --watch ...`.
function argvRootOf(argv) {
  const bin = argv.find((a) => /(^|\/)bin\/autopilot\.js$/.test(a));
  if (!bin) return null;
  try { return fs.realpathSync(path.resolve(bin, '..', '..')); } catch (_error) { return path.resolve(bin, '..', '..'); }
}

// One look at the project's watcher: the envelope writer pid, its /proc/<pid>/cmdline (must be `status runs --watch --project <key>`).
//   null                       no live watcher of this project
//   { state:'current', pid }   its recorded root + version are ours, with no known code mismatch (unknown HEAD: legacy argv-root fallback)
//   { state:'stale', pid, argvRoot, recordedRoot }
function lockPathIn(base, key) { return path.join(base, 'runs', `${key}.lock`); }

function inspectWatcher(base, key, root) {
  try {
    const env = JSON.parse(fs.readFileSync(path.join(base, 'runs', `${key}.json`), 'utf8'));
    const w = env && env.writer;
    // The pid in the envelope is a CLAIM. Only a structural confirmation (entry point, project, an fd on the project lock:
    // watcher-identity.js) makes it a watcher; anything else is "no live watcher" and is never touched.
    const id = require('../src/status/watcher-identity').classifyWatcher(w && w.pid, key, lockPathIn(base, key));
    if (!id) return null;
    const pid = id.pid;
    const own = ownIdentity(root);
    const recordedRoot = typeof w.plugin_root === 'string' && w.plugin_root ? w.plugin_root : null;
    const argvRoot = id.argvRoot;
    // A watcher started without --render (a hand-run `status runs --watch` of an older install) holds the project lock but writes no job
    // page, so no owner card ever shows. Never accepted as 'current': it is replaced like an old install's (reapStale, then a start with
    // the render argv).
    if (id.state === 'no_render') return { state: 'stale', pid, argvRoot, recordedRoot, reason: 'no_render' };
    if (codeVersionStale(w, own.codeVersion)) return { state: 'stale', pid, argvRoot, recordedRoot, reason: 'code_version' };
    if (recordedRoot !== null) {
      if (recordedRoot === own.root && (w.plugin_version || null) === own.version) return { state: 'current', pid };
    } else if (argvRoot === null || argvRoot === own.root) return { state: 'current', pid }; // legacy writer block: only the argv root can be compared (none named = cannot tell)
    return { state: 'stale', pid, argvRoot, recordedRoot };
  } catch (_error) {
    return null;
  }
}

const REAP_WAIT_MS = 2000;

// SIGTERM a stale watcher, then wait (bounded) for it to go. Never signals a pid that is not, RIGHT NOW, a `runs --watch` of this
// project whose own argv points at the recorded root (a recycled pid, or a record that disagrees with the process, is left alone).
// Fail-open: any problem returns false and the caller carries on exactly as before.
function reapStale(stale, key, lockPath) {
  try {
    // Re-confirmed structurally RIGHT NOW (a recycled pid, a decoy, or a process that gave up the lock is never signalled).
    const id = require('../src/status/watcher-identity').classifyWatcher(stale.pid, key, lockPath);
    if (!id) return false;
    const root = id.argvRoot;
    if (root === null || (stale.recordedRoot !== null && root !== stale.recordedRoot)) return false;
    process.kill(stale.pid, 'SIGTERM');
    const end = Date.now() + REAP_WAIT_MS;
    const gone = () => { try { return fs.readFileSync(`/proc/${stale.pid}/cmdline`, 'utf8') === ''; } catch (_error) { return true; } }; // a zombie has an empty cmdline
    while (Date.now() < end && !gone()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    return gone();
  } catch (_error) {
    return false;
  }
}

function watcherAliveFast(base, cwd, root) {
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile(base, cwd), 'utf8'));
    if (!cached || cached.cwd !== cwd || !/^[0-9a-f]{16}$/.test(cached.project_key)) return null;
    const w = inspectWatcher(base, cached.project_key, root);
    if (!w) return null;
    if (w.state === 'stale') return { stale: w, key: cached.project_key };
    return cached;
  } catch (_error) {
    return null;
  }
}

function writeCache(base, cwd, key, scope, repoRoot) {
  try {
    const file = cacheFile(base, cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ cwd, project_key: key, repo_identity: scope.repo_identity || null, repo_root: repoRoot }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (_error) { /* cache is an optimisation only */ }
}

const ENSURE_THROTTLE_S = 60; // a tool-only stretch re-ensures about once a minute: restarts within a minute of an exit, costs one stat otherwise

// PostToolUse stamp `<live>/autostart/<sid>.ensure`: JSON {cwd, project_key} (content = zero-crypto, zero-git "is the watcher alive" lookup for
// the per-tool-call fast path; mtime = the throttle clock for the full path). Read-only helpers fail open (null / false).
function ensureStampFile(base, sid) { return path.join(base, 'autostart', `${sid}.ensure`); }
function readEnsureStamp(base, sid) {
  try {
    const file = ensureStampFile(base, sid);
    const st = fs.statSync(file);
    let data = null;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_error) { /* claimed but not yet filled */ }
    return { mtimeMs: st.mtimeMs, data };
  } catch (_error) { return null; }
}
// true when this session may take the full path now (stamps the file so the next call inside the window is refused). Fail-open: allowed.
function claimEnsure(base, sid) {
  const prev = readEnsureStamp(base, sid);
  if (prev && Date.now() - prev.mtimeMs < ENSURE_THROTTLE_S * 1000) return false;
  try {
    const file = ensureStampFile(base, sid);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const now = new Date();
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.utimesSync(file, now, now);
  } catch (_error) { /* unwritable: allow, the full path is merely not throttled */ }
  return true;
}
function pidIsWatcher(pid, key) {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const at = argv.indexOf('--project');
    return ` ${argv.join(' ')} `.includes(' status runs --watch ') && at !== -1 && argv[at + 1] === key;
  } catch (_error) { return false; }
}
// Only a COMPLETE stamp is ever written: the pid of a watcher confirmed `current` (so its plugin_root / plugin_version equal ours) plus that
// identity. An incomplete stamp (the empty claim) just sends the next call after the throttle window down the full path; the fast path never
// parses the envelope. Keeps the claim's mtime.
function fillEnsureStamp(base, sid, cwd, key, pid, root) {
  try {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const own = ownIdentity(root);
    const file = ensureStampFile(base, sid);
    const prev = readEnsureStamp(base, sid);
    const d = prev && prev.data;
    if (d && d.cwd === cwd && d.project_key === key && d.pid === pid && d.plugin_root === own.root && d.plugin_version === own.version && d.plugin_code_version === own.codeVersion) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ cwd, project_key: key, pid, plugin_root: own.root, plugin_version: own.version, plugin_code_version: own.codeVersion }), { mode: 0o600 });
    if (prev) fs.utimesSync(tmp, new Date(prev.mtimeMs), new Date(prev.mtimeMs));
    fs.renameSync(tmp, file);
  } catch (_error) { /* optimisation only */ }
}

function run(payload) {
  try { if (require(path.join(__dirname, '..', 'src/status/autostart-gate')).autostartDisabled(process.env)) return; } catch (_error) { if (process.env.AUTOPILOT_RUNS_WATCH_AUTOSTART === '0') return; }
  const cwd = path.resolve(typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd());
  const root = path.resolve(__dirname, '..');
  // PostToolUse (hosted by audit-log.js, BL-0327) runs on EVERY tool call: answer from the session's own stamp first (stat + one small read +
  // /proc, no crypto, no git, no load-source). A stamp exists only where an earlier non-isolated run wrote it. Alive => done; a dead watcher
  // takes the full path at most once per ENSURE_THROTTLE_S per session; SessionStart / UserPromptSubmit are never throttled.
  const postToolUse = payload.hook_event_name === 'PostToolUse';
  if (!postToolUse) ensureTmp();
  let livePostBase = null; // the base the PostToolUse stamp is read from; the full path below writes the stamp under the SAME path
  if (postToolUse) {
    const psid = typeof payload.session_id === 'string' ? payload.session_id : '';
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(psid)) return;
    let pbase = null;
    try { pbase = require('./live-session-lib.js').liveBase(); } catch (_error) { /* no live dir */ }
    if (!pbase) return;
    livePostBase = pbase;
    const st = readEnsureStamp(pbase, psid);
    if (st && st.data && st.data.cwd === cwd && /^[0-9a-f]{16}$/.test(st.data.project_key) && Number.isInteger(st.data.pid) && st.data.pid > 0) {
      // A complete stamp names the watcher pid and the plugin identity it was confirmed against: one /proc read, no envelope parse (it can be
      // large). A stamp from another plugin root / version (an upgrade landed) is not trusted: the full path runs WATCHVER's replacement.
      const own = ownIdentity(root);
      if (st.data.plugin_root === own.root && st.data.plugin_version === own.version && !codeVersionStale(st.data, own.codeVersion) && pidIsWatcher(st.data.pid, st.data.project_key)) return;
    }
    if (st && Date.now() - st.mtimeMs < ENSURE_THROTTLE_S * 1000) return;
  }
  let base = null;
  // Isolated environment (own HOME / CLAUDE_CONFIG_DIR) on the shared live dir: no per-cwd cache and no watcher there
  // (it would write fake projects and a bogus load-source.json into the real live dir). The marker and live pointer
  // (under the isolated HOME) still work. Chosen over redirecting the watcher to a private live dir: that would need
  // every reader (band, statusline) to find it too, and a test terminal wants the real dir left alone, not a second one.
  let isolated = null;
  try { isolated = require(path.join(root, 'src/status/load-source')).isolatedEnv(process.env, { homeOnly: true }).reason; } catch (_error) { /* not isolated */ }
  if (!isolated) {
    base = livePostBase || null;
    if (base === null && !postToolUse) { try { base = require('./live-session-lib.js').liveBase(); } catch (_error) { /* no fast path */ } }
  }
  const event = payload.hook_event_name;
  const sid = typeof payload.session_id === 'string' ? payload.session_id : '';
  // The pointer must still exist too (a deleted pointer is restored by the full path).
  let fast = base ? watcherAliveFast(base, cwd, root) : null;
  if (fast && fast.stale) { reapStale(fast.stale, fast.key, lockPathIn(base, fast.key)); fast = null; } // WATCHVER: an old install's watcher goes; the full path starts a current one
  if (fast && fs.existsSync(require(path.join(root, 'src/status/live-pointer')).pointerPath())) {
    if (event === 'PostToolUse' && sid && /^[A-Za-z0-9._-]{1,128}$/.test(sid)) { const w = inspectWatcher(base, fast.project_key, root); if (w && w.state === 'current') fillEnsureStamp(base, sid, cwd, fast.project_key, w.pid, root); }
    if (event !== 'SessionStart' || !sid) return;
    // SessionStart still ensures this session's plain marker, still without a spawn: the cache carries the scope.
    // A cache written before MARKER lacks repo_root: take the full path once (it rewrites the cache).
    if (typeof fast.repo_root === 'string' && fast.repo_root) {
      try {
        require(path.join(root, 'scripts/session-mode')).ensurePlainMarker({
          sessionId: sid, repoRoot: fast.repo_root, scope: { project_key: fast.project_key, repo_identity: fast.repo_identity || null },
        });
      } catch (error) {
        process.stderr.write(`${TAG}: session marker not ensured: ${error.message}\n`);
      }
      return;
    }
  }
  // Not opted in costs no process: everything but SessionStart reads the opt-in signals without git first.
  if (event !== 'SessionStart' && !quickOptIn(cwd, sid)) return;
  // PostToolUse: the full path is claimed (stamped) before any git runs. An isolated environment never starts a watcher: nothing to ensure.
  if (event === 'PostToolUse' && (isolated || !base || !claimEnsure(base, sid))) return;
  if (event === 'PostToolUse') ensureTmp(); // the throttled full path is about to spawn: the only PostToolUse path that may make a directory
  const { scopeFromCwd } = require(path.join(root, 'src/status/project-key'));
  const scope = scopeFromCwd(cwd);
  if (!scope.project_key) return; // not a git repo: nothing to watch
  if (!optedIn(cwd, scope, root, sid)) return; // not an autopilot project: never start a watcher for it
  if (base) writeCache(base, cwd, scope.project_key, scope, topLevel(cwd));
  if (event === 'SessionStart' && sid) {
    try {
      require(path.join(root, 'scripts/session-mode')).ensurePlainMarker({ sessionId: sid, repoRoot: topLevel(cwd), scope });
    } catch (error) {
      process.stderr.write(`${TAG}: session marker not ensured: ${error.message}\n`);
    }
  }
  try {
    require(path.join(root, 'src/status/live-pointer')).writeLivePointer();
  } catch (error) {
    process.stderr.write(`${TAG}: live pointer not written: ${error.message}\n`);
  }
  if (base) { // WATCHVER: no cache yet (first SessionStart) or the cache path was skipped: the same check against the lock holder
    const w = inspectWatcher(base, scope.project_key, root);
    if (w && w.state === 'stale') reapStale(w, scope.project_key, lockPathIn(base, scope.project_key));
    if (w && w.state === 'current' && event === 'PostToolUse') fillEnsureStamp(base, sid, cwd, scope.project_key, w.pid, root);
  }
  if (isolated) return; // see above: never start a watcher on the shared live dir from an isolated environment
  const { startWatcherDetached } = require(path.join(root, 'src/status/runs-watch'));
  // The previous launch's result (never this run's: the watcher is not waited for). SessionStart / UserPromptSubmit only.
  let report = null;
  if (event !== 'PostToolUse') {
    try {
      const launchProto = require(path.join(root, 'src/status/watcher-launch'));
      const dir = launchDirOf(root, scope.project_key);
      const prev = launchProto.readLaunchReport(dir);
      if (prev.state === 'failed' && launchProto.claimReport(dir, sid, prev.reason)) report = `${prev.kind === 'live_dir' ? 'live 目錄無法使用' : 'watcher 無法啟動'}：${prev.reason}`;
    } catch (error) {
      process.stderr.write(`${TAG}: launch result not read: ${error.message}\n`);
    }
  }
  // The watcher outlives the session: start it in the MAIN checkout, not in the linked worktree the session happens to be in (a removed
  // worktree left it with a dead cwd and failing git calls, BL-0329). Not a standard layout (bare repo): the session's own top level.
  const opts = require(path.join(root, 'src/status/card-visibility')).watcherLaunchOpts({ key: scope.project_key, scope, topLevel: topLevel(cwd), env: process.env });
  const r = startWatcherDetached(opts);
  if (r.status === 'flock_unavailable') {
    process.stderr.write(`${TAG}: watcher not started: flock(1) (util-linux) is not available on PATH\n`);
  } else if (r.status === 'live_dir_unusable') {
    process.stderr.write(`${TAG}: watcher not started: live directory unusable: ${r.message}\n`);
    // With a launch id the failure is in the launch result too (band, next hook): the same per-reason memo as the next run's read.
    if (event !== 'PostToolUse') {
      let first;
      try { first = r.launch_id ? require(path.join(root, 'src/status/watcher-launch')).claimReport(launchDirOf(root, scope.project_key), sid || '-', r.message) : claimOnceFile(root, sid || '-', r.message); } catch (_e) { first = true; }
      if (first) report = `live 目錄無法使用：${r.message}`;
    }
  } else if (r.status === 'error') {
    process.stderr.write(`${TAG}: watcher not started: ${r.message}\n`);
  }
  // 'busy' (a watcher already holds the lock) and 'started' are both silent: the normal outcomes.
  return report;
}

module.exports = { run, inspectWatcher, reapStale, optedIn };

if (require.main === module) {
  try {
    const payload = readPayload();
    const report = run(payload);
    // The one stdout this hook ever writes: a failure sentence (see header). SessionStart reads additionalContext; UserPromptSubmit
    // is normally hosted by advisory-relay.js, which turns the returned sentence into a systemMessage; run on its own it prints it itself.
    if (typeof report === 'string' && report) {
      const out = payload.hook_event_name === 'UserPromptSubmit'
        ? { systemMessage: report }
        : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: report } };
      fs.writeSync(1, JSON.stringify(out));
    }
  } catch (error) {
    process.stderr.write(`${TAG}: ${error.message}\n`);
  }
  process.exit(0);
}
