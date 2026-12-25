#!/usr/bin/env node
'use strict';

// worktree-artifacts.js — remove the re-creatable build outputs of a dispatch worktree
// (target, .target-local, node_modules, __pycache__, .pytest_cache, .next) so a KEPT
// worktree does not carry 9–19 GB of dead build products. The list is closed and hard-coded:
// a directory outside it is never touched. .venv is deliberately absent (a venv may hold
// state the run's record cannot prove re-creatable, and a tree whose only artifact is a
// .venv has nothing to clean). dist / build / coverage are deliberately absent too
// (they may be deliverables). Found at any depth, but the walk never enters .git, never
// follows a symlink, and stops descending once it reaches a listed directory.
//
//   cleanArtifacts(worktree, opts) -> { removed:[{path,bytes}], kept:[{path,reason}], freed_bytes, ms }
//   node scripts/lib/worktree-artifacts.js clean <worktree> [--dry-run] [--run-id <id>] [--record <file>]
//
// Two run-level gates run before any candidate is judged; when one fails, every candidate
// directory is kept with the gate's reason and nothing else is judged:
//   - the switch (opt-in, OFF by default: a host that never explicitly enabled it never
//     cleans). Read on the spot at every call — env AUTOPILOT_WORKTREE_ARTIFACTS_CLEAN then
//     config worktree_artifacts.clean, never cached: an explicit off (env 0/off/false/no or
//     config false/0/"off") keeps everything as `disabled`; unset everywhere is the same
//     no-clean `disabled` state; only an explicit on (env 1/on/true/yes or config
//     true/1/"on") enables the clean.
//   - the run record (ALWAYS on): the dispatch record for THIS run — the manifest
//     or result JSON the caller points --record at — must carry this run's run_id AND a
//     worktree path that, resolved to a real path, is exactly the target worktree. The
//     gate always runs: BOTH the run id and the record file must be present. A missing
//     run id, a missing record file, an unreadable or unparsable record, a missing
//     run_id/worktree field, or a mismatch keeps everything as `not_this_run`: only the
//     worktree this dispatch itself created is ever cleaned. There is no
//     outside-a-dispatch backdoor — without both, nothing is ever cleaned.
//
// A candidate directory is removed only when EVERY leg holds; if any leg fails (or cannot
// be read) the directory is kept and the failing leg becomes its reason. Legs, in order:
//   - a real directory, not a symlink (a node_modules symlink to a shared dir is kept; the
//     link itself and its target are both left untouched);
//   - owned by this account;
//   - no mount point (this process's own mount table, re-read on every call — never cached)
//     sits at or inside the directory: a bind mount from another tree, or a mount inside the
//     directory, is invisible to a device-number comparison, and removing the directory would
//     take the mounted-over content with it; an unreadable or unparsable mount table keeps
//     the directory too (fs_unknown);
//   - git reports the whole directory ignored, and it holds no tracked file (pathspecs are
//     always passed with --literal-pathspecs: a name like pkg/foo[bar]/target must not be
//     globbed, or the tracked files of the literal directory are missed);
//   - for target / .target-local only: a build-tool marker is present (CACHEDIR.TAG or
//     .rustc_info.json);
//   - no process uses the directory — judged on safe-delete's established per-process
//     classification (reuse, not re-implementation), with this policy on its unknowns:
//     a definite user keeps it (in_use) — including a configured root query answering
//     "in use"; an own-account process whose open-file list cannot be read passes only if
//     its working directory is readable AND outside the WHOLE worktree (the tree root
//     counts as inside — a process sitting anywhere in this tree keeps the directory as
//     in_use); an unreadable cwd keeps it (proc_cwd_unreadable) EXCEPT the three PM-ruled
//     system processes — a --user systemd, its (sd-pam) child and an ssh-agent, each with
//     an exact comm, both uids this account and a start at least 2 s before the tree's
//     birth (PM 01MAPWPZ5): an unexcluded one is kept with its name and pid listed in the
//     kept entry; a process that exited mid-check (a gone cwd read) is not "unreadable"
//     and is tolerated; an unreadable root-process unknown is tolerated too (the list is
//     proven re-creatable, so a wrong deletion costs one rebuild); any other unknown — an
//     unreadable uid, an unexcludable other-account process, a failed snapshot — keeps it
//     (use_unknown).
// Deletion is fs.rmSync on the resolved absolute path, re-verified right before removal to
// still sit under the worktree and still not be a symlink, and STILL passing the same
// process-in-use leg on a FRESH scan (never the initial snapshot): a process that entered
// the tree after the judgment, or whose cwd became unreadable in the window, keeps the
// directory. The LAST step of that re-verification — after the fresh scan, in both the
// judgment and the guard — is the real-path check: both ends resolved with fs.realpathSync,
// the target's real path must equal the worktree's real path plus the target's ORIGINAL
// relative path; a middle directory swapped for a link pointing outside the tree in the
// window (or an unreadable real path) keeps the directory as path_escaped. Synchronous and
// exception-free: cleanArtifacts never throws; an unexpected error keeps what it has not
// yet removed.
//
// The caller (dispatch-hetero.sh) keeps its own "not a reused worktree" stand-downs — a
// --reuse-worktree tree and a lane-pipe tree are never handed to this module — so the
// record gate here and those stand-downs BOTH have to pass before a clean ever runs.
//
// dry-run: every gate is evaluated and the would-be deletions are reported under `removed`
// (with their sizes and freed_bytes), but nothing is actually unlinked. The caller can read
// freed_bytes to size the win before committing to a real clean.
//
// Test seam: under AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 the CLI honours AUTOPILOT_TEST_PROC_ROOT
// and points the process-in-use scan there instead of /proc, so tests never depend on the host
// /proc being quiet (only an unreadable root process is a tolerated unknown; other unreadable
// legs fail closed to "keep"). Production always scans /proc — without the allow flag the
// override is ignored.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Reuse the established process-in-use judgment; never re-implement it.
const SAFE_DELETE = require('./safe-delete.js');
// The ONE place that decides which operator config file to read.
const { configPath } = require('./config-path.js');

// The closed list of re-creatable build-output directory names. Order is irrelevant.
// .venv is NOT on the list: a venv is the one build output whose re-creatability the
// record cannot prove (dependency state, auth state), and a tree whose only artifact is a
// .venv therefore has nothing to clean.
const ARTIFACT_DIRS = Object.freeze([
  'target',
  '.target-local',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.next',
]);
const ARTIFACT_SET = new Set(ARTIFACT_DIRS);
// Names that additionally need a build-tool marker before they count as a re-creatable cache
// (a plain directory named "target" with no rustc/CACHEDIR evidence is not proven to be one).
const MARKER_NEEDED = new Set(['target', '.target-local']);
const MARKERS = ['CACHEDIR.TAG', '.rustc_info.json'];

function myUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function exists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

// Recursive byte size of a tree, for the freed_bytes figure. Files are counted; a symlink
// contributes its own (tiny) length and is never followed. Any read error contributes 0 —
// this is a best-effort estimate and a failure must never block the deletion decision.
function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(cur, e.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) { total += st.size; continue; }
      if (st.isDirectory()) stack.push(p);
      else if (st.isFile()) total += st.size;
    }
  }
  return total;
}

// Walk the worktree and collect the listed directories that exist at any depth. A listed
// directory is recorded and NOT descended into; .git is never entered; a symlink is never
// followed (a listed name that IS a symlink is still recorded so it can be reported kept).
// Returns [{ path, symlink }].
function findArtifactDirs(worktree) {
  const found = [];
  const stack = [worktree];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const name = e.name;
      if (name === '.git') continue;
      const p = path.join(cur, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) {
        if (ARTIFACT_SET.has(name)) found.push({ path: p, symlink: true });
        continue; // never follow a symlink
      }
      if (!st.isDirectory()) continue;
      if (ARTIFACT_SET.has(name)) found.push({ path: p, symlink: false });
      else stack.push(p);
    }
  }
  return found;
}

// Run a git command inside the worktree. Pathspecs are always taken literally: a
// candidate's relative path may carry glob metacharacters (`*`, `?`, `[` — e.g.
// pkg/foo[bar]/target), and globbed, the pathspec would match other paths and miss the
// tracked files of the literal directory. `--literal-pathspecs` is a top-level git option
// (it is not defined by the subcommands), so it goes BEFORE the subcommand. `check-ignore`
// is the one subcommand that rejects pathspec magic outright ("pathspec magic not supported
// by this command: 'literal'"), so it cannot carry the flag; its argument is the same
// existing directory path that git resolves literally, and the tracked-file gate above it
// — the direction that could delete tracked content — is fully literal. Never throws;
// `ok` is false on any spawn error.
function runGit(worktree, args) {
  const [subcmd, ...rest] = args;
  const prefix = subcmd === 'check-ignore' ? [] : ['--literal-pathspecs'];
  const r = spawnSync('git', ['-C', worktree, ...prefix, subcmd, ...rest], {
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 16 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (r.error) return { ok: false, status: -1, stdout: '', stderr: String(r.error.message) };
  return { ok: true, status: r.status == null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// The clean switch, read on the spot at every call — never cached, never prefetched.
// The cleaner is OPT-IN: a host that never explicitly enabled it never cleans.
// Precedence: the environment variable, then the config key, then the default (off).
//   env AUTOPILOT_WORKTREE_ARTIFACTS_CLEAN: 1/on/true/yes -> on, 0/off/false/no -> off,
//     anything else (or unset) falls through to the config key.
//   config worktree_artifacts.clean: true/1/"true"/"on"/"1" -> on, false/0/"false"/
//     "off"/"0" -> off; an absent, wrong-typed or unreadable value is the default (off).
// An explicit off always wins over a lower-precedence on: the moment the operator says
// "off", the closeout does not clean.
const SWITCH_ENV = 'AUTOPILOT_WORKTREE_ARTIFACTS_CLEAN';
const TRUTHY = new Set(['1', 'on', 'true', 'yes']);
const FALSY = new Set(['0', 'off', 'false', 'no']);
function readCleanSwitch() {
  const raw = process.env[SWITCH_ENV];
  if (typeof raw === 'string') {
    const v = raw.trim().toLowerCase();
    if (TRUTHY.has(v)) return true;
    if (FALSY.has(v)) return false;
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    const block = cfg && typeof cfg === 'object' && !Array.isArray(cfg)
      ? cfg.worktree_artifacts
      : null;
    const v = block && typeof block === 'object' && !Array.isArray(block) ? block.clean : undefined;
    if (v === true || v === 1) return true;
    if (v === false || v === 0) return false;
    if (typeof v === 'string') {
      const s = v.trim().toLowerCase();
      if (TRUTHY.has(s)) return true;
      if (FALSY.has(s)) return false;
    }
  } catch { /* missing or corrupt config = the default (off), never an error */ }
  return false;
}

// The dispatch record at recordFile, parsed once. null when the file is missing,
// unreadable, unparsable, or not a plain object — a refusal, never a guess.
function readRecord(recordFile) {
  if (!recordFile) return null;
  let rec;
  try { rec = JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { return null; }
  return rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : null;
}

// The run-record gate: the record must carry exactly this run's run_id and a worktree
// path that, resolved to a real path, is exactly the target worktree. Only the worktree
// this dispatch itself created is ever cleaned. Any missing piece — no run id, no record
// file, unreadable file, bad JSON, missing run_id/worktree field, a path that does not
// resolve, a mismatch — is a refusal, never a guess. The gate ALWAYS runs: there is no
// no-runId backdoor that skips it.
function recordMatches(worktree, runId, recordFile) {
  if (!runId || !recordFile) return false;
  const rec = readRecord(recordFile);
  if (!rec) return false;
  if (typeof rec.run_id !== 'string' || rec.run_id !== runId) return false;
  if (typeof rec.worktree !== 'string' || rec.worktree.trim() === '') return false;
  let a;
  let b;
  try { a = fs.realpathSync(worktree); } catch { return false; }
  try { b = fs.realpathSync(rec.worktree); } catch { return false; }
  return a === b;
}

// The dispatch record's start time (epoch seconds — the manifest's started_epoch): the
// moment this dispatch began, i.e. when the worktree it created came into being. The
// system-process exclusion compares a process's start time against it. null when the
// record carries no usable positive integer — the exclusion's birth proof then fails
// closed and the exclusion cannot apply.
function recordStartEpoch(recordFile) {
  const rec = readRecord(recordFile);
  if (!rec) return null;
  const v = rec.started_epoch;
  const n = typeof v === 'string' ? Number(v) : v;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// The process's working directory, via safe-delete's established reader (same
// gone/unreadable split the scan uses — a process that exited mid-check, a gone cwd
// read, is NOT "unreadable").
function procCwd(procRoot, pid) {
  if (!procRoot || typeof pid !== 'number') return { state: 'unreadable' };
  return SAFE_DELETE.procCwdState(procRoot, pid);
}

// ---- the PM-ruled system-process exclusion (PM 01MAPWPZ5 ruling) ----
// An own-account process whose working directory cannot be read keeps the tree
// (proc_cwd_unreadable) — EXCEPT three kinds of system processes, treated as NOT using
// the tree when EVERY one of these holds; any single condition unmet or unreadable
// keeps the directory as proc_cwd_unreadable, with the process's name and pid listed in
// the kept entry:
//   - the program name (/proc/<pid>/comm) is EXACTLY `systemd`, `(sd-pam)` or
//     `ssh-agent`;
//   - the real AND the effective uid are both this account;
//   - it started at least 2 seconds before this worktree came into being: its start time
//     is /proc/<pid>/stat field 22 turned into seconds with /proc/stat's btime (the name
//     field 2 may hold spaces and parentheses, so the fields are taken from after the
//     LAST ')'); the tree's birth is this dispatch record's start time — an unreadable
//     time, or a gap under 2 seconds, fails the condition;
//   - a `systemd` is a USER session manager: `--user` is among its cmdline args;
//   - a `(sd-pam)`'s parent process is such an approved `--user` systemd.
// No process pid is ever hard-coded here. Once the ap-dir-users process-probe root shim
// is installed, ask it first and delete this whole exclusion.

// /proc/<pid>/comm trimmed (the kernel's comm may carry a trailing newline), or null
// when unreadable.
function procComm(procRoot, pid) {
  try {
    return fs.readFileSync(path.join(procRoot, String(pid), 'comm'), 'utf8').trim();
  } catch { return null; }
}

// The cmdline args (NUL-separated, empties dropped), or null when unreadable.
function procCmdlineArgs(procRoot, pid) {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), 'cmdline'), 'utf8');
    return raw.split('\0').filter((a) => a !== '');
  } catch { return null; }
}

// The system boot time (epoch seconds) from <procRoot>/stat's btime line, or null.
function procBtime(procRoot) {
  try {
    const m = /^btime\s+(\d+)\s*$/m.exec(fs.readFileSync(path.join(procRoot, 'stat'), 'utf8'));
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  } catch { return null; }
}

// USER_HZ: /proc/<pid>/stat field 22 counts 100 Hz clock ticks on the mainstream Linux
// architectures (x86_64, arm64, ...). A process's start epoch is btime + ticks / USER_HZ.
const USER_HZ = 100;

// Is `pid` an approved `--user` systemd session manager — exact comm, BOTH uids this
// account, started at least 2 seconds before the tree's birth? Read straight from the
// proc root (a (sd-pam)'s parent is not necessarily in the process snapshot). Any
// unreadable or failing leg is "no".
function approvedUserSystemd(procRoot, pid, wtBorn) {
  const myUidVal = myUid();
  if (typeof pid !== 'number' || pid <= 0 || myUidVal == null) return false;
  if (procComm(procRoot, pid) !== 'systemd') return false;
  let uids;
  try {
    const m = /^Uid:\s+(\d+)\s+(\d+)/m.exec(fs.readFileSync(path.join(procRoot, String(pid), 'status'), 'utf8'));
    if (!m) return false;
    uids = { real: Number(m[1]), eff: Number(m[2]) };
  } catch { return false; }
  if (uids.real !== myUidVal || uids.eff !== myUidVal) return false;
  let startTime;
  try {
    const text = fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8');
    // Field 2 (the name) may hold spaces and parentheses: take the fields from after the
    // LAST closing paren. Field 22 (start time) is index 19 of that slice.
    const close = text.lastIndexOf(')');
    if (close < 0) return false;
    startTime = Number(text.slice(close + 2).trim().split(/\s+/)[19]);
  } catch { return false; }
  if (!Number.isSafeInteger(startTime) || startTime < 0) return false;
  const btime = procBtime(procRoot);
  if (btime == null) return false;
  if (wtBorn == null || wtBorn - (btime + startTime / USER_HZ) < 2) return false;
  const args = procCmdlineArgs(procRoot, pid);
  return Array.isArray(args) && args.includes('--user');
}

// The exclusion itself, for one snapshot process whose cwd just proved unreadable. Every
// condition must hold and be readable; any miss is "not excluded".
function systemProcessExcluded(procRoot, proc, wtBorn) {
  const myUidVal = myUid();
  if (myUidVal == null) return false;
  const comm = procComm(procRoot, proc.pid);
  if (comm !== 'systemd' && comm !== '(sd-pam)' && comm !== 'ssh-agent') return false;
  // Real AND effective uid are both this account (an unreadable uid fails).
  if (!proc.uids || proc.uids.real !== myUidVal || proc.uids.eff !== myUidVal) return false;
  // Started at least 2 seconds before the worktree came into being (the record's start
  // time). An unreadable start time, an unreadable btime, a missing tree birth, or a gap
  // under 2 seconds fails.
  if (proc.startTime == null) return false;
  const btime = procBtime(procRoot);
  if (btime == null || wtBorn == null) return false;
  if (wtBorn - (btime + proc.startTime / USER_HZ) < 2) return false;
  if (comm === 'systemd') {
    const args = procCmdlineArgs(procRoot, proc.pid);
    return Array.isArray(args) && args.includes('--user');
  }
  if (comm === '(sd-pam)') {
    const ppid = proc.stat && Number.isSafeInteger(proc.stat.ppid) ? proc.stat.ppid : null;
    if (ppid == null) return false;
    return approvedUserSystemd(procRoot, ppid, wtBorn);
  }
  return true; // ssh-agent
}

// The process-in-use leg. The per-process classification is safe-delete's established
// check (reused, not re-implemented); this adds ONLY the policy for its unknowns:
//   - a definite user (a readable process holding a path in the directory, a namespace
//     mount, or a configured root query answering "in use") keeps it: in_use;
//   - an own-account process whose open-file list cannot be read passes only when its
//     working directory is readable AND outside the WHOLE worktree (the tree root counts
//     as inside: a process sitting anywhere in this tree keeps the directory as in_use);
//     an unreadable cwd keeps the directory (proc_cwd_unreadable) except the PM-ruled
//     system processes — an unexcluded one is listed in the kept entry by name and pid —
//     a process that exited mid-check is tolerated;
//   - an unreadable root process is tolerated, as before: the list is proven re-creatable
//     (git-ignored, no tracked file, owned by this account, build-marker carry), so a
//     wrong deletion costs one rebuild;
//   - every other unknown — an unreadable uid, an unexcludable other-account process, a
//     failed or empty snapshot — keeps the directory (use_unknown).
// `tree` is the resolved worktree root (the scope of the unreadable-cwd rule); `wtBorn`
// the dispatch record's start time (epoch seconds) for the system-process exclusion
// (null = the exclusion cannot apply).
function processInUse(dir, tree, ctx, snapshot, wtBorn) {
  const procRoot = ctx && ctx.procRoot;
  if (!snapshot || !Array.isArray(snapshot.processes)) return { inUse: true, reason: 'use_unknown' };
  if (snapshot.unknown === true) return { inUse: true, reason: 'use_unknown' };
  // The definite-user judgment is scoped at the candidate directory (a path a readable
  // process really holds: the deletion must not break it); the unreadable-cwd rule is
  // scoped at the WHOLE worktree — a process that may sit anywhere in this tree (the
  // tree root included) keeps every candidate.
  const prefixes = SAFE_DELETE.targetPrefixes(dir);
  const treePrefixes = SAFE_DELETE.targetPrefixes(tree);
  const underTree = (p) => treePrefixes.some((fx) => (fx === '/' ? p.startsWith('/') : p === fx || p.startsWith(`${fx}/`)));
  const myUidVal = myUid();
  let definite = false;
  let cwdUnreadable = false;
  const keepers = [];
  let otherUnknown = false;
  for (const proc of snapshot.processes) {
    let verdict;
    try {
      verdict = SAFE_DELETE.classifyProcess(proc, ctx, prefixes, procRoot, dir);
    } catch {
      return { inUse: true, reason: 'use_unknown' };
    }
    if (verdict.state === 'blocks') { definite = true; continue; }
    if (verdict.state !== 'unknown') continue;
    const uids = proc.uids;
    const own = myUidVal != null && uids && (uids.real === myUidVal || uids.eff === myUidVal);
    if (own) {
      const cwd = procCwd(procRoot, proc.pid);
      if (cwd.state === 'unreadable') {
        // PM 01MAPWPZ5: the three system processes may pass only when EVERY exclusion
        // condition holds; anything unmet or unreadable keeps the directory and the
        // result names the process (comm and pid).
        if (systemProcessExcluded(procRoot, proc, wtBorn)) continue;
        keepers.push({ pid: proc.pid, comm: procComm(procRoot, proc.pid) });
        cwdUnreadable = true;
        continue;
      }
      if (cwd.state === 'ok' && underTree(cwd.path)) return { inUse: true, reason: 'in_use' };
      continue; // readable cwd outside the tree, or a process that exited mid-check (gone)
    }
    const root = uids && (uids.real === 0 || uids.eff === 0);
    if (root) continue; // an unreadable root process: cleanable, as before
    otherUnknown = true; // unreadable uid or another account: fail closed, as before
  }
  if (definite) return { inUse: true, reason: 'in_use' };
  if (cwdUnreadable) return { inUse: true, reason: 'proc_cwd_unreadable', procs: keepers };
  if (otherUnknown) return { inUse: true, reason: 'use_unknown' };
  return { inUse: false };
}

// The real-path escape check — the LAST step of both judgeDir and preRemoveCheck, after the
// process scan and immediately before any deletion. A path-STRING comparison cannot stop the
// race it guards: between the judgment and the removal a middle directory (e.g. `pkg`) may be
// swapped for a symlink pointing OUTSIDE the worktree, and rmSync would then walk the link
// and delete the outside target. Both ends are resolved to real paths; the target's real
// path must equal the worktree's real path plus the target's ORIGINAL relative path. A
// mismatch — or an unreadable real path on either end — keeps the directory (path_escaped):
// never delete what cannot be placed.
function realPathStillUnder(worktree, d) {
  const rel = path.relative(worktree, d);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let wtReal;
  let dReal;
  try { wtReal = fs.realpathSync(worktree); } catch { return false; }
  try { dReal = fs.realpathSync(d); } catch { return false; }
  return dReal === path.join(wtReal, rel);
}

// Judge one candidate directory. Returns { delete: true, bytes } or { delete: false,
// reason } (plus the keeping process list on proc_cwd_unreadable). `worktree` is the
// resolved worktree root; `d` the absolute candidate path; `wtBorn` the dispatch record's
// start time (epoch seconds, or null).
function judgeDir(worktree, d, ctx, snapshot, wtBorn) {
  const myUidVal = myUid();
  let st;
  try { st = fs.lstatSync(d); } catch { return { delete: false, reason: 'absent' }; }
  if (st.isSymbolicLink()) return { delete: false, reason: 'symlink' };
  if (!st.isDirectory()) return { delete: false, reason: 'not_a_dir' };
  if (myUidVal != null && st.uid !== myUidVal) return { delete: false, reason: 'foreign_owner' };

  // Own mount table: a mount point equal to the directory or inside it keeps it — a bind
  // mount from another tree, or a mount inside the directory, is invisible to a device-
  // number comparison, and removing the directory would take the mounted-over content
  // with it. safe-delete's own check is reused, not copied, and re-read on every call
  // (never cached): an unreadable or unparsable mount table keeps the directory
  // (fs_unknown) instead of deleting blind.
  const mount = SAFE_DELETE.ownMountInsideTarget(ctx && ctx.procRoot, d);
  if (mount === true) return { delete: false, reason: 'mountpoint' };
  if (mount === null) return { delete: false, reason: 'fs_unknown' };

  // git: the whole directory must be ignored and hold no tracked file. A failure to judge
  // (git missing / not a repo / unexpected error) keeps the directory.
  const rel = path.relative(worktree, d) || '.';
  // Tracked-file gate first: a tracked file makes `git check-ignore` report its containing
  // directory as "not ignored", so the ignore check must come second.
  const lf = runGit(worktree, ['ls-files', '--', rel]);
  if (!lf.ok || lf.status !== 0) return { delete: false, reason: 'git_unknown' };
  if (lf.stdout.trim() !== '') return { delete: false, reason: 'has_tracked_files' };
  const ci = runGit(worktree, ['check-ignore', '-q', '--', rel]);
  if (!ci.ok || ci.status === -1) return { delete: false, reason: 'git_unknown' };
  if (ci.status !== 0) return { delete: false, reason: 'not_ignored' }; // 1 = not ignored

  // Build-tool marker for target / .target-local, checked after the git gates so a
  // non-ignored or tracked directory reports that reason, not the marker's.
  const base = path.basename(d);
  if (MARKER_NEEDED.has(base)) {
    if (!MARKERS.some((m) => exists(path.join(d, m)))) return { delete: false, reason: 'no_marker' };
  }

  const proc = processInUse(d, worktree, ctx, snapshot, wtBorn);
  if (proc.inUse) return proc.procs ? { delete: false, reason: proc.reason, procs: proc.procs } : { delete: false, reason: proc.reason };

  // Last step: the real path must still sit where the original relative path says — a middle
  // directory swapped for a link outside the tree in the window keeps the directory.
  if (!realPathStillUnder(worktree, d)) return { delete: false, reason: 'path_escaped' };

  return { delete: true, bytes: dirSize(d) };
}

// Right before rmSync: the path must still resolve strictly under the worktree, and it is
// re-verified on the live tree — still a real directory, still owned by this account, still
// not mount-covered (the mount table is re-read now, never cached: a mount point that
// appeared at or inside the directory in the judgment window keeps it), still holding no
// tracked file — and still passing the process-in-use leg on a FRESH scan of the live
// process table (never the initial judgment's snapshot: a process that moved in during
// the window, or whose fd list became unreadable, keeps the directory) — and, as the last
// step after that scan, still sitting at the real path the original relative path says
// (realPathStillUnder: a middle directory swapped for a link outside the tree escapes as
// path_escaped). Anything that changed between the judgment and the removal keeps the
// directory.
function preRemoveCheck(worktree, d, ctx, wtBorn) {
  const rel = path.relative(worktree, d);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, reason: 'path_escaped' };
  let st;
  try { st = fs.lstatSync(d); } catch { return { ok: false, reason: 'absent' }; }
  if (st.isSymbolicLink()) return { ok: false, reason: 'became_symlink' };
  if (!st.isDirectory()) return { ok: false, reason: 'not_a_dir' };
  const myUidVal = myUid();
  if (myUidVal != null && st.uid !== myUidVal) return { ok: false, reason: 'foreign_owner' };
  const procRoot = ctx && ctx.procRoot ? ctx.procRoot : '/proc';
  const mount = SAFE_DELETE.ownMountInsideTarget(procRoot, d);
  if (mount === true) return { ok: false, reason: 'mountpoint' };
  if (mount === null) return { ok: false, reason: 'fs_unknown' };
  const lf = runGit(worktree, ['ls-files', '--', rel]);
  if (!lf.ok || lf.status !== 0) return { ok: false, reason: 'git_unknown' };
  if (lf.stdout.trim() !== '') return { ok: false, reason: 'has_tracked_files' };
  let snapshot;
  try {
    snapshot = SAFE_DELETE.scanProcesses(procRoot);
  } catch {
    return { ok: false, reason: 'use_unknown' };
  }
  const proc = processInUse(d, worktree, ctx, snapshot, wtBorn);
  if (proc.inUse) return proc.procs ? { ok: false, reason: proc.reason, procs: proc.procs } : { ok: false, reason: proc.reason };
  // Last step, right before rmSync: the real path must still sit where the original relative
  // path says (a middle directory swapped for a link outside the tree in the window escapes).
  if (!realPathStillUnder(worktree, d)) return { ok: false, reason: 'path_escaped' };
  return { ok: true };
}

function cleanArtifacts(worktree, opts = {}) {
  const t0 = Date.now();
  const dryRun = !!(opts && opts.dryRun);
  const result = { removed: [], kept: [], freed_bytes: 0, ms: 0 };
  const done = () => { result.ms = Date.now() - t0; return result; };

  let wt;
  try { wt = path.resolve(worktree); } catch { return done(); }
  let wtSt;
  try { wtSt = fs.lstatSync(wt); } catch { return done(); }
  if (!wtSt.isDirectory()) return done();

  // Gate 1 — the switch (opt-in, off by default), read on the spot at this closeout,
  // never cached: an explicit off (or the default) does not clean at all.
  if (!readCleanSwitch()) {
    for (const cand of findArtifactDirs(wt)) result.kept.push({ path: cand.path, reason: 'disabled' });
    return done();
  }
  // Gate 2 — the run record (ALWAYS on, no backdoor): only the worktree this dispatch
  // itself created is cleaned. BOTH the run id and the record file must be present and
  // agree; a missing run id, a missing record file, or a mismatch keeps everything as
  // `not_this_run` — a clean call outside a dispatch (or with a lost record) never
  // deletes anything.
  if (!recordMatches(wt, opts.runId, opts.recordFile)) {
    for (const cand of findArtifactDirs(wt)) result.kept.push({ path: cand.path, reason: 'not_this_run' });
    return done();
  }
  const wtBorn = recordStartEpoch(opts.recordFile);

  // One process scan shared by every candidate (safe-delete's check, reused verbatim).
  let ctx = null;
  let snapshot = null;
  try {
    ctx = SAFE_DELETE.createContext({ procRoot: (opts && opts.procRoot) || '/proc' });
    ctx.privateAncestorCache = new Map(); // per-call cache for the other-account exclusion
    snapshot = SAFE_DELETE.ensureProcSnapshot(ctx);
  } catch { /* process leg becomes "unknown" -> every dir kept */ }

  const candidates = findArtifactDirs(wt);
  for (const cand of candidates) {
    let verdict;
    try {
      verdict = judgeDir(wt, cand.path, ctx, snapshot, wtBorn);
    } catch {
      verdict = { delete: false, reason: 'unknown' };
    }
    if (!verdict.delete) {
      result.kept.push(verdict.procs ? { path: cand.path, reason: verdict.reason, procs: verdict.procs } : { path: cand.path, reason: verdict.reason });
      continue;
    }
    if (dryRun) {
      // Nothing is unlinked; the would-be deletion is reported with its size.
      const bytes = dirSize(cand.path);
      result.removed.push({ path: cand.path, bytes });
      result.freed_bytes += bytes;
      continue;
    }
    const guard = preRemoveCheck(wt, cand.path, ctx, wtBorn);
    if (!guard.ok) {
      result.kept.push(guard.procs ? { path: cand.path, reason: guard.reason, procs: guard.procs } : { path: cand.path, reason: guard.reason });
      continue;
    }
    try {
      fs.rmSync(cand.path, { recursive: true, force: true });
    } catch {
      result.kept.push({ path: cand.path, reason: 'remove_failed' });
      continue;
    }
    result.removed.push({ path: cand.path, bytes: verdict.bytes });
    result.freed_bytes += verdict.bytes;
  }
  return done();
}

function usage() {
  process.stderr.write('Usage: node scripts/lib/worktree-artifacts.js clean <worktree> [--dry-run] [--run-id <id>] [--record <file>]\n');
}

function main(argv) {
  if (argv.length < 1 || argv[0] !== 'clean') { usage(); return 2; }
  const rest = argv.slice(1);
  let dryRun = false;
  let runId = '';
  let recordFile = '';
  const paths = [];
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--help' || a === '-h') { usage(); return 0; }
    else if (a === '--run-id') { runId = rest[++i] || ''; }
    else if (a === '--record') { recordFile = rest[++i] || ''; }
    else paths.push(a);
  }
  if (paths.length !== 1) { usage(); return 2; }
  const opts = { dryRun, runId, recordFile };
  // Test-only seam (same convention as the other hetero test seams in dispatch-hetero.sh):
  // redirect the process-in-use scan off the live host /proc so a transient unreadable
  // process cannot flip a test's expectation. Inert unless the allow flag is set;
  // production always scans /proc.
  if (process.env.AUTOPILOT_TEST_ALLOW_HETERO_SEAMS === '1' && process.env.AUTOPILOT_TEST_PROC_ROOT) {
    opts.procRoot = process.env.AUTOPILOT_TEST_PROC_ROOT;
  }
  const r = cleanArtifacts(paths[0], opts);
  process.stdout.write(`${JSON.stringify(r)}\n`);
  return 0;
}

module.exports = { cleanArtifacts, preRemoveCheck, readCleanSwitch, recordMatches, ARTIFACT_DIRS, MARKERS };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
