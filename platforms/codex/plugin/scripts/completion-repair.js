#!/usr/bin/env node
// completion-repair.js — the repair side of the durable completion protocol (plan
// 2026-12-19-refill-own-completion.md §設計契約 §autopilot 內實作, unit 3; Fleet-Task
// 01MA2Y7WBDEQ6G8JGTHKF5FKVP). Builds on unit 2's lib/completion-queue.js rows.
//
// Two repair kinds, both executed in an ISOLATED worktree (never at repo-root):
//   --kind class     a rejected-tip class repair: the worktree is added detached at the
//                    rejected tip, the class command runs there, the result is committed
//                    on top of the rejected tip.
//   --kind conflict  a conflict repair (land-branch.js conflictPaths shape): the rejected
//                    tip's worktree runs `git merge --no-ff --no-commit <merge-base>`;
//                    the class command resolves what the merge flags as unmerged
//                    (conflictPaths); the merge is committed.
//
// Merged report (class kind): when the class command's LAST stdout line is
// {"result":"merged","merge_sha":"<40 hex>"}, the tip is already merged into the
// destination — the repair writes repair={status:'merged',merge_sha,at} + the row's
// merge receipt (existing sha/destination/receipt names), finishes the reservation and
// exits 0 with NO worktree repair and NO new row (the default class command
// scripts/repair-class-ancestry.js answers exactly this; {"result":"not_merged"} and
// every other output takes the existing worktree-dirty path).
//
// Reservation: (task, rejected_sha, class_key) is claimed atomically — at most ONE
// repair per group, ever. The reservation file is created with O_EXCL (fs.openSync
// 'wx') under the store lock: EEXIST is the refusal, and no rename ever replaces an
// existing reservation (the existsSync-then-rename race is gone). When the outcome is
// unknown the owner/operator queries the reservation's operation_id FIRST and never
// re-dispatches: a second repair for the same group is refused with exit 6
// (already_reserved) no matter what. The store lock fails closed: a busy or unusable
// lock refuses with exit 4 after a bounded retry — it is never skipped.
//
// New SHA discipline: the repaired tip gets a NEW (task, new_sha) row (stage
// committed); the old row keeps its stage and gains superseded_by=<new_sha> plus a
// repair record (the rejected tip's own review/gate evidence stays on the old row —
// the merge-time loop never re-transitions a superseded row). The new row must be
// re-reviewed and every gate re-run from scratch — nothing about the old row's
// review/gate evidence transfers.
//
// Residual conflict markers REFUSE the repair: after the repair commits,
// gate-verify.js's builtinNoConflictMarkers (same standard forms: <<<<<<<, >>>>>>>,
// diff3 |||||||, lone ======= outside prose files) runs over the repaired worktree.
// Any residual marker: no new row, no supersede, the reservation stays reserved
// (status refused), exit 5.
//
// Merge-ancestry check (--check-merge): when a push/merge succeeded but its receipt
// never landed, the destination ref's ancestry decides — review_sha is an ancestor
// of the dest sha => already_merged (never merge again); the dest ref is
// unreadable => indeterminate => the caller persists blocked (fail closed).
//
// CLI (stdout: one JSON line; exit codes below):
//   node scripts/completion-repair.js reserve --store D --task T --version V --token X
//        --rejected-sha S --class-key K [--kind class|conflict]
//   node scripts/completion-repair.js repair  --store D --task T --version V --token X
//        --repo R --rejected-sha S --class-key K --class-cmd <argv...>
//        [--kind class|conflict] [--merge-base SHA] [--wt-parent DIR]
//   node scripts/completion-repair.js check-merge --repo R --review-sha S
//        --dest-ref <ref> [--dest-sha SHA]
//
// Exit: 0 ok (repair landed a new sha / ancestry decided); 2 usage; 3 fenced;
//       4 store/row/repo unreadable or ancestry undecidable;
//       5 residual conflict markers (refused);
//       6 already reserved (query the operation_id, never re-dispatch);
//       7 repair failed (class command / merge / commit error).
//
// TEST-ONLY seams (negative controls; the shipped default never sets them):
//   COMPLETION_REPAIR_NO_RESERVE=1 skips the atomic reservation — concurrent repairs
//   of one (task, rejected_sha, class_key) then all proceed (the corrupted reading).
//   COMPLETION_REPAIR_NO_SHA_CHECK=1 skips the check-merge ancestry check — a stale
//   review merges over a moved tip (the corrupted reading).
//
// Node >= 20.10, built-ins only. No fleet, no network, no Claude config dir.
// Mirrored to platforms/codex/plugin/scripts/completion-repair.js.

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const SCHEMA_VERSION = 1;

function die(code, msg) {
  process.stderr.write(`completion-repair: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = {};
  // --class-argv <argv...>: every remaining argument after the flag is one argv unit
  // verbatim (fixture-safe; the caller owns the quoting). Captured before the loop.
  const caIdx = argv.indexOf('--class-argv');
  if (caIdx !== -1) {
    out.__class_argv = argv.slice(caIdx + 1).filter((a) => !a.startsWith('--'));
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (key === 'class-argv') { i = caIdx + 1 + out.__class_argv.length; continue; }
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}

const safePart = (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v) && v !== '.' && v !== '..';
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/i.test(v);

function storeRoot(opts) {
  const root = opts.store || process.env.REFILL_CLAIM_STORE;
  if (root) return root;
  const state = process.env.AUTOPILOT_STATE_DIR
    || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || os.homedir(), '.autopilot'), 'state');
  return path.join(state, 'refill-claims');
}

const completionRoot = (store) => path.join(store, 'completion');
const rowPath = (store, task, sha) => path.join(completionRoot(store), task, `${sha}.json`);
const journalPath = (store, task, sha) => path.join(completionRoot(store), task, `${sha}.journal.jsonl`);
const reservationDir = (store) => path.join(completionRoot(store), 'repairs');
const reservationFile = (store, task, rejectedSha, classKey) =>
  path.join(reservationDir(store), task,
    `${rejectedSha}--${crypto.createHash('sha256').update(classKey).digest('hex').slice(0, 32)}.json`);
const claimPath = (store, task, version) => path.join(store, 'active', task, version, 'claim.json');

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* some platforms refuse a dir fsync; the rename is durable enough */ }
}

// Atomic create (wx semantics): same-dir temp + fsync + rename, under the store lock.
// rename() OVERWRITES an existing target, so this is only safe for terminal in-place
// replacements (reservationFinish's record write, row/attempt terminal writes) — NEVER
// for the reservation itself, which must be created with O_EXCL (openExclusiveCreate)
// so two overlapping repairs of one group can never both land.
function atomicCreateWrite(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  fsyncDir(dir);
}

// O_EXCL create: the ONLY way the reservation is ever written. fs.openSync(file, 'wx')
// fails with EEXIST when the file already exists, so two concurrent creators can never
// both succeed — the race the existsSync-then-rename shape had (rename replaces an
// existing file, so both overlapping repairs would return reserved). Returns true on
// create, null on EEXIST; any other error is thrown (the verb's reservationOpen catch
// turns it into exit 4 — fail closed).
function openExclusiveCreate(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fsyncDir(path.dirname(file));
  return true;
}

function appendJournal(file, obj) {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(obj) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Same reader shape as lib/completion-queue.js: base row + append-only journal,
// last write per key wins. A torn journal line is skipped.
function readRow(store, task, sha) {
  const base = readJsonFile(rowPath(store, task, sha));
  if (!base) return null;
  let jtext;
  try { jtext = fs.readFileSync(journalPath(store, task, sha), 'utf8'); } catch { return base; }
  let row = base;
  for (const line of jtext.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j && j.u === true && j.state && typeof j.state === 'object') {
      row = Object.assign({}, row, j.state);
    }
  }
  return row;
}

function writeRowUpdate(store, task, sha, state) {
  appendJournal(journalPath(store, task, sha), { u: true, task, commit_sha: sha, state: Object.assign({ updated_at: Date.now() }, state) });
}

// The claim store's own lock — FAIL CLOSED, never skipped. The lock dir is created
// with mkdir (atomic O_EXCL semantics on every platform, including the ones whose
// node lacks fs.flockSync); when flock IS available it is taken on the same fd as an
// additional cross-process exclusion hint. The dir name (.repair-lock) is distinct
// from the store's .lock FILE (lib/completion-queue.js keeps that one open for its
// own best-effort flock) — a mkdir over an existing FILE fails EEXIST forever, which
// would read as "lock busy" even when nothing holds it. A stuck lock (dir already
// there, holder never released) is retried a bounded number of times
// (COMPLETION_REPAIR_LOCK_RETRIES, default 50; COMPLETION_REPAIR_LOCK_RETRY_MS apart,
// default 10) and then refused with exit 4 — proceeding unlocked is never an option:
// two overlapping repairs could then double-write the rows around their reservations.
const LOCK_RETRY_MS = Math.max(0, Number(process.env.COMPLETION_REPAIR_LOCK_RETRY_MS) || 10);
const LOCK_RETRIES = process.env.COMPLETION_REPAIR_LOCK_RETRIES !== undefined
  ? Math.max(0, Number(process.env.COMPLETION_REPAIR_LOCK_RETRIES))
  : 50;
function sleepBusy(ms) {
  // Bounded spin with no async in this sync path: burn the interval through a busy
  // loop. ms is small (default 10) and the retry count is capped, so the total wait
  // is bounded by LOCK_RETRIES * ms.
  const until = Date.now() + ms;
  let x = 0;
  while (Date.now() < until) x = (x + 1) % 1000003;
}
function withStoreLock(store, fn) {
  fs.mkdirSync(store, { recursive: true });
  const lockDir = path.join(store, '.repair-lock');
  const lockPath = path.join(store, '.repair-lockfd');
  let fd;
  try { fd = fs.openSync(lockPath, 'a'); } catch { die(4, `store lock file unusable: ${lockPath}`); }
  const C = require('constants');
  const canFlock = typeof fs.flockSync === 'function';
  let acquired = false;
  for (let attempt = 0; ; attempt++) {
    let dirOk = false;
    try { fs.mkdirSync(lockDir); dirOk = true; }
    catch (e) { if (!e || e.code !== 'EEXIST') die(4, `store lock error: ${e && e.message ? e.message : e} (${lockDir})`); }
    if (dirOk) {
      // Lock dir is ours. Take flock on it as an extra exclusion hint when available.
      acquired = true;
      if (canFlock) { try { fs.flockSync(fd, C.LOCK_EX | C.LOCK_NB); } catch { /* the mkdir IS the lock; flock is a hint */ } }
      break;
    }
    // Dir exists: another holder owns it (or a dead holder left it). Retry bounded.
    if (attempt >= LOCK_RETRIES) {
      try { fs.closeSync(fd); } catch {}
      die(4, `store lock busy after ${LOCK_RETRIES} retries (fail closed, ${lockDir})`);
    }
    sleepBusy(LOCK_RETRY_MS);
  }
  try { return fn(); } finally {
    if (acquired) {
      if (canFlock) { try { fs.flockSync(fd, C.LOCK_UN); } catch {} }
      try { fs.rmdirSync(lockDir); } catch { /* a stale lock dir is retried, never forced */ }
    }
    try { fs.closeSync(fd); } catch {}
  }
}

// Same rule as completion-queue.js checkFence: the claim's current fencing token
// must equal --token (TEST-ONLY seam REFILL_COMPLETION_FENCING=0 skips the check).
function checkFence(store, opts, task, version) {
  if (opts.fencing !== undefined && String(opts.fencing) === '0') return { ok: true };
  if (process.env.REFILL_COMPLETION_FENCING === '0') return { ok: true };
  if (!version) return { ok: false, code: 'claim_unreadable' };
  const claim = readJsonFile(claimPath(store, task, version));
  if (!claim) return { ok: false, code: 'claim_unreadable' };
  if (claim.fencing !== opts.token) return { ok: false, code: 'fencing_mismatch' };
  return { ok: true };
}

// GIT_CONFIG_* scrub (the same lockdown-strip land-branch.test.js / qc-evidence-status.test.js
// use): a sandbox that forces GIT_CONFIG_COUNT/KEY_n/VALUE_n (e.g. protocol.*.allow=never)
// beats BOTH the repo config and -c flags — every git call here would fail. The fixture's
// git identity rides the env too (GIT_AUTHOR_*/GIT_COMMITTER_*), set by the caller when the
// operator's config is unavailable.
function gitEnv() {
  const e = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
  const count = Number(e.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) { delete e[`GIT_CONFIG_KEY_${i}`]; delete e[`GIT_CONFIG_VALUE_${i}`]; }
  }
  delete e.GIT_CONFIG_COUNT;
  delete e.GIT_CONFIG_PARAMETERS;
  delete e.GIT_ALLOW_PROTOCOL;
  // The repair commits under a fixed identity (the dispatch-author precedent): the
  // operator's git config is never read here, and a sandbox HOME without user.name/
  // user.email must not fail the repair commit.
  e.GIT_AUTHOR_NAME = e.GIT_AUTHOR_NAME || 'autopilot-completion-repair';
  e.GIT_AUTHOR_EMAIL = e.GIT_AUTHOR_EMAIL || 'autopilot@localhost';
  e.GIT_COMMITTER_NAME = e.GIT_COMMITTER_NAME || 'autopilot-completion-repair';
  e.GIT_COMMITTER_EMAIL = e.GIT_COMMITTER_EMAIL || 'autopilot@localhost';
  return e;
}

function git(repo, args, opts) {
  // Same defensive -c flags gate-verify.js uses: nothing in the repo config runs code.
  const full = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.excludesFile=/dev/null'].concat(args);
  const r = cp.spawnSync('git', full, {
    cwd: repo, encoding: 'utf8', timeout: (opts && opts.timeout) || 120000,
    env: gitEnv(),
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ---- reservation: (task, rejected_sha, class_key) claimed at most once, ever ----

function reservationOpen(opts, store, task, rejectedSha, classKey) {
  const file = reservationFile(store, task, rejectedSha, classKey);
  const rec = {
    schema_version: SCHEMA_VERSION,
    task, rejected_sha: rejectedSha, class_key: classKey,
    kind: opts.kind === 'conflict' ? 'conflict' : 'class',
    // The operation id: when the outcome is unknown this is what the owner queries
    // FIRST — a second repair for the same group is never dispatched (exit 6).
    operation_id: `rep-${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    owner_token: typeof opts.token === 'string' ? opts.token : null,
    reserved_at: Date.now(),
    status: 'reserved',
    result_sha: null,
    detail: null,
  };
  // The reservation is created with O_EXCL (fs.openSync 'wx') — NEVER existsSync-then-
  // rename: rename replaces an existing file, so two overlapping repairs of one group
  // would BOTH pass the existsSync check (both see no file) and both return reserved.
  // openExclusiveCreate is atomic at the filesystem level: exactly one creator gets the
  // file, the other gets EEXIST => already_reserved (exit 6), no matter the interleaving.
  // The store lock still wraps the create so the record write and the row writes that
  // follow it cannot interleave with another repair's row work.
  // TEST-ONLY seam (negative control): COMPLETION_REPAIR_NO_RESERVE=1 removes the atomic
  // reservation GATE — an existing reservation no longer blocks a re-dispatch (two
  // concurrent repairs of one group then both proceed; the corrupted reading). The
  // reservation file is STILL written on first use (the record stays visible), so the
  // mutant differs from the shipped path only in the gate, never in the artifacts.
  // The shipped default never sets it; the control run proves the reservation is
  // load-bearing.
  if (process.env.COMPLETION_REPAIR_NO_RESERVE === '1') {
    return withStoreLock(store, () => {
      try { openExclusiveCreate(file, rec); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
      return { ok: true, reserved: true, rec: fs.existsSync(file) ? readJsonFile(file) : rec };
    });
  }
  return withStoreLock(store, () => {
    try {
      openExclusiveCreate(file, rec);
    } catch (e) {
      if (e && e.code === 'EEXIST') return { ok: false, existing: readJsonFile(file) };
      throw e; // any other create error: fail closed (the verb turns it into exit 4)
    }
    return { ok: true, reserved: true, rec };
  });
}

function reservationFinish(store, task, rejectedSha, classKey, patch) {
  const file = reservationFile(store, task, rejectedSha, classKey);
  if (!fs.existsSync(file)) return;
  const rec = readJsonFile(file);
  if (!rec) return;
  const updated = Object.assign({}, rec, patch, { updated_at: Date.now() });
  // The reservation record is not a queue row: its terminal write replaces it in place.
  atomicCreateWrite(file, updated);
}

// ---- repair execution ----

function parseClassCmd(opts) {
  // Preferred: --class-argv <argv...> — every remaining argument after the flag is one
  // argv unit verbatim (fixture-safe; the caller owns the quoting). Legacy:
  // --class-cmd <one string>, split on whitespace outside quotes.
  const argvList = opts['class-argv'] !== undefined ? opts.__class_argv : null;
  if (argvList && argvList.length) return argvList;
  const raw = opts['class-cmd'] || opts.classCmd || opts.class_cmd || '';
  if (!raw) return [];
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) { if (cur) { parts.push(cur); cur = ''; } }
    else cur += ch;
  }
  if (cur) parts.push(cur);
  return parts;
}

function inside(real, root) { return real === root || real.startsWith(root + path.sep); }

// The merged report (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E): the class command's LAST
// stdout line parsed as JSON of the shape {"result":"merged","merge_sha":"<40 hex>"}.
// It is the class command declaring the rejected tip is ALREADY merged into the
// destination (the default scripts/repair-class-ancestry.js ancestry check answers
// this; any other command may too). Any other output — including repair-class-
// ancestry.js's {"result":"not_merged"} — is not a merged report and falls through to
// the existing worktree-dirty handling (a command that changed nothing lands no_change).
function mergedReport(stdout) {
  const last = String(stdout || '').trim().split('\n').pop() || '';
  let j = null;
  try { j = JSON.parse(last); } catch { return null; }
  if (!j || typeof j !== 'object' || j.result !== 'merged' || !isSha(String(j.merge_sha || ''))) return null;
  return { merge_sha: String(j.merge_sha).toLowerCase() };
}

// The repair worktree parent: an explicit --wt-parent, else TMPDIR (never the repo
// root — the repair runs isolated; a TMPDIR that lies inside the repo is rejected).
function wtParent(opts, repo) {
  const p = opts['wt-parent'] || opts.wt_parent;
  if (p) return p;
  let real = repo;
  try { real = fs.realpathSync(repo); } catch { /* keep as given */ }
  const tmp = fs.realpathSync(os.tmpdir());
  return inside(tmp, real) ? path.join(tmp, 'completion-repair') : tmp;
}

function runRepair(opts, store, task, rsha, ckey, operationId) {
  const kind = opts.kind === 'conflict' ? 'conflict' : 'class';
  const repo = opts.repo;
  if (!repo || !fs.existsSync(repo)) {
    reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'repo_unreadable' });
    die(4, `repo not a directory: ${repo}`);
  }
  const classCmd = parseClassCmd(opts);
  if (!classCmd.length) {
    reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'class_cmd_missing' });
    die(2, 'repair needs --class-cmd <argv...>');
  }
  // Isolated worktree for the repair — never at repo-root. The path is generated HERE
  // and used as-is: `git worktree add --quiet` prints NOTHING on stdout, so parsing the
  // command's stdout for the path would yield '' (and every later spawn would run with
  // cwd:'' — rc=null, never a repair).
  const wtPath = path.join(wtParent(opts, repo), `completion-repair-${process.pid}-${Date.now()}`);
  const wtDir = git(repo, ['worktree', 'add', '--quiet', '--detach', wtPath, rsha]);
  if (wtDir.status !== 0) {
    reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'worktree_unavailable' });
    die(7, `repair worktree unavailable: ${wtDir.stderr.trim()}`);
  }
  const cleanup = () => { git(repo, ['worktree', 'remove', '--force', wtPath]); };
  try {
    if (kind === 'conflict') {
      // Conflict repair (land-branch.js conflictPaths shape): merge the branch base
      // into the rejected tip INSIDE the worktree; the class command resolves what
      // the merge flags; the merge is committed.
      const mb = opts['merge-base'] || opts.merge_base;
      if (!mb) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'conflict_kind_needs_merge_base' }); cleanup(); die(2, 'conflict repair needs --merge-base'); }
      const mg = git(wtPath, ['merge', '--no-ff', '--no-commit', mb]);
      if (mg.status !== 0 && !/conflict/i.test(mg.stderr + mg.stdout)) {
        reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'merge_start_failed' });
        cleanup(); die(7, `merge did not start: ${mg.stderr.trim()}`);
      }
      const ran = cp.spawnSync(classCmd[0], classCmd.slice(1), { cwd: wtPath, encoding: 'utf8', timeout: 600000, stdio: ['ignore', 'pipe', 'pipe'] });
      if (ran.status !== 0) {
        git(wtPath, ['merge', '--abort']);
        reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'class_cmd_failed' });
        cleanup(); die(7, `class command failed rc=${ran.status}`);
      }
      // Unmerged paths still left after the class command: the conflictPaths reading
      // (reused from land-branch.js through its module export; inline fallback below).
      const left = unmergedPaths(wtPath);
      if (left.length) {
        git(wtPath, ['merge', '--abort']);
        reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'conflict_paths_unresolved:' + left.join(',') });
        cleanup(); die(7, `conflict paths still unmerged after the class command: ${left.join(', ')}`);
      }
      const add = git(wtPath, ['add', '-A']);
      if (add.status !== 0) { git(wtPath, ['merge', '--abort']); reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'git_add_failed' }); cleanup(); die(7, 'git add failed'); }
      const commit = git(wtPath, ['commit', '-q', '-m', `completion-repair: ${task} ${rsha.slice(0, 12)} ${ckey}`, '-m', `Fleet-Task: ${task}`]);
      if (commit.status !== 0) { git(wtPath, ['merge', '--abort']); reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'commit_failed' }); cleanup(); die(7, 'repair commit failed'); }
    } else {
      // Class repair: the class command runs in the worktree at the rejected tip.
      const ran = cp.spawnSync(classCmd[0], classCmd.slice(1), { cwd: wtPath, encoding: 'utf8', timeout: 600000, stdio: ['ignore', 'pipe', 'pipe'] });
      if (ran.status !== 0) {
        reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'class_cmd_failed' });
        cleanup(); die(7, `class command failed rc=${ran.status}`);
      }
      // Merged report: the class command says the rejected tip is already merged into
      // the destination. NO worktree repair happens — no add/commit, no new row, no
      // supersede, no branch-ref move (the tip is on the destination already; the next
      // run's ancestry precheck answers already_merged). The old row's repair record is
      // written as {status:'merged',merge_sha,at} plus the merge receipt under the
      // EXISTING field names (sha/destination/receipt, the same shape the merge path
      // writes), the reservation finishes, and the run ends 0.
      const merged = mergedReport(ran.stdout);
      if (merged) {
        const at = Date.now();
        const mergeReceipt = { sha: merged.merge_sha, destination: 'origin/develop', receipt: `class_cmd:${ckey}` };
        withStoreLock(store, () => {
          writeRowUpdate(store, task, rsha, {
            repair: { status: 'merged', merge_sha: merged.merge_sha, at },
            merge: mergeReceipt,
          });
        });
        reservationFinish(store, task, rsha, ckey, { status: 'merged', result_sha: merged.merge_sha, detail: 'class_cmd_reported_merged' });
        cleanup();
        process.stdout.write(JSON.stringify({ ok: true, reserved: true, changed: false, merged: true, merge_sha: merged.merge_sha, operation_id: operationId }) + '\n');
        process.exit(0);
      }
      const dirty = git(wtPath, ['status', '--porcelain']);
      if (dirty.status !== 0) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'git_status_failed' }); cleanup(); die(7, 'git status failed'); }
      if (dirty.stdout.trim() === '') {
        // Nothing changed: no new sha (the reservation stays consumed — one per group).
        reservationFinish(store, task, rsha, ckey, { status: 'no_change', detail: 'class_cmd_changed_nothing' });
        cleanup();
        process.stdout.write(JSON.stringify({ ok: true, reserved: true, changed: false, operation_id: operationId }) + '\n');
        process.exit(0);
      }
      const add = git(wtPath, ['add', '-A']);
      if (add.status !== 0) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'git_add_failed' }); cleanup(); die(7, 'git add failed'); }
      const commit = git(wtPath, ['commit', '-q', '-m', `completion-repair: ${task} ${rsha.slice(0, 12)} ${ckey}`, '-m', `Fleet-Task: ${task}`]);
      if (commit.status !== 0) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'commit_failed' }); cleanup(); die(7, 'repair commit failed'); }
    }
    const newSha = git(wtPath, ['rev-parse', 'HEAD']).stdout.trim().toLowerCase();
    if (!isSha(newSha)) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'new_sha_unreadable' }); cleanup(); die(7, 'repaired tip is not a full sha'); }
    // Residual conflict markers REFUSE the repair: gate-verify.js's built-in, reused
    // through its module export (the same walk, forms and prose exception).
    const markers = residualConflictMarkers(wtPath);
    if (!markers.ok) {
      reservationFinish(store, task, rsha, ckey, { status: 'refused', detail: 'residual_conflict_markers:' + markers.evidence });
      cleanup();
      process.stdout.write(JSON.stringify({ ok: false, code: 'residual_conflict_markers', evidence: markers.evidence, operation_id: operationId }) + '\n');
      process.exit(5);
    }
    // Unit 3 (superseded-tip-merges, fail closed): after the marker check passes and
    // BEFORE the worktree removal, point the row's branch ref at the repaired tip —
    // when the branch is checked out in another worktree, detach that checkout first,
    // then update-ref. Without this the branch keeps pointing at the rejected sha:
    // the next ticket-run's merge-time check sees the OLD tip with its green review/
    // gate receipts and merges the rejected sha, never re-reviewing the new sha or
    // re-running its gates. Fail closed: a refused move dies (exit 7) BEFORE the row
    // writes — a clean repair never leaves the branch on the rejected sha.
    const rowBranch = (() => { const r = readRow(store, task, rsha); return r && typeof r.branch === 'string' ? r.branch : null; })();
    if (rowBranch) {
      const branchRef = `refs/heads/${rowBranch}`;
      let checkedOutHere = null;
      const wl = git(repo, ['worktree', 'list', '--porcelain']);
      if (wl.status === 0) {
        let cur = null;
        for (const line of String(wl.stdout).split('\n')) {
          if (line.startsWith('worktree ')) cur = line.slice('worktree '.length).trim();
          else if (line.startsWith('branch ') && cur) {
            if (line.slice('branch '.length).trim() === branchRef) { checkedOutHere = cur; break; }
          }
        }
      }
      if (checkedOutHere) {
        // The branch is checked out in another worktree: detach it first, then move the
        // ref — update-ref under a checkout would leave that worktree's index staged
        // against the moved ref (the same corruption ticket-run.sh's merge side avoids).
        const det = git(checkedOutHere, ['checkout', '--detach']);
        if (det.status !== 0) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'branch_detach_failed:' + checkedOutHere }); cleanup(); die(7, `could not detach ${checkedOutHere} holding ${rowBranch}: ${det.stderr.trim()}`); }
      }
      const mv = git(repo, ['update-ref', branchRef, newSha]);
      if (mv.status !== 0) { reservationFinish(store, task, rsha, ckey, { status: 'failed', detail: 'branch_ref_move_failed' }); cleanup(); die(7, `could not move ${branchRef} to the repaired tip: ${mv.stderr.trim()}`); }
    }
    // New row for the new sha (stage committed — re-review and every gate re-run from
    // scratch). The old row keeps its stage and gains superseded_by + its own repair
    // record; its review/gate evidence stays on the old row where the receipt loops
    // can still read it.
    const oldRow = readRow(store, task, rsha);
    const newRow = {
      schema_version: SCHEMA_VERSION,
      task,
      ticket_version: typeof opts.version === 'string' ? opts.version : null,
      attempt_id: oldRow && oldRow.attempt_id ? oldRow.attempt_id : null,
      repo,
      branch: oldRow && oldRow.branch ? oldRow.branch : null,
      base_sha: oldRow && oldRow.base_sha ? oldRow.base_sha : null,
      commit_sha: newSha,
      created_at: Date.now(), updated_at: Date.now(),
      stage: 'committed',
      revision: 1,
      owner_token: typeof opts.token === 'string' ? opts.token : null,
      fencing_generation: oldRow ? oldRow.fencing_generation : null,
      lease_until: oldRow && Number.isFinite(Number(oldRow.lease_until)) ? Number(oldRow.lease_until) : null,
      review: null, gate: null, hot: null, train: null, merge: null, live: null,
      handin: null,
      repair: { rejected_sha: rsha, class_key: ckey, operation_id: operationId, status: 'repaired', result_sha: newSha },
      failure: null, ops: [], superseded_by: null,
    };
    withStoreLock(store, () => {
      atomicCreateWrite(rowPath(store, task, newSha), newRow);
      writeRowUpdate(store, task, rsha, {
        superseded_by: newSha,
        repair: { rejected_sha: rsha, class_key: ckey, operation_id: operationId, status: 'repaired', result_sha: newSha },
      });
    });
    reservationFinish(store, task, rsha, ckey, { status: 'repaired', result_sha: newSha });
    cleanup();
    return { ok: true, reserved: true, changed: true, rejected_sha: rsha, new_sha: newSha, operation_id: operationId };
  } catch (e) {
    try { cleanup(); } catch {}
    die(7, `repair error: ${e && e.message ? e.message : e}`);
  }
}

// Unmerged paths in a worktree: the conflictPaths shape land-branch.js reads
// (`git diff --name-only --diff-filter=U` + `git status --porcelain` DD/AU/UD/UA/DU/AA/UU
// lines). Reused from scripts/land-branch.js through its module export when loadable.
let conflictPathsImpl = null;
try { conflictPathsImpl = require(path.join(__dirname, 'land-branch.js')).conflictPaths; } catch { conflictPathsImpl = null; }
function unmergedPaths(wtPath) {
  const gitLocal = (args) => git(wtPath, args);
  if (typeof conflictPathsImpl === 'function') {
    try { return conflictPathsImpl(gitLocal); } catch { /* fall through to the inline shape */ }
  }
  const names = new Set();
  const diff = gitLocal(['diff', '--name-only', '--diff-filter=U']);
  for (const line of String(diff.stdout).split('\n')) {
    const t = line.trim();
    if (t) names.add(t);
  }
  const status = gitLocal(['status', '--porcelain']);
  for (const line of String(status.stdout).split('\n')) {
    if (!line || !/^(DD|AU|UD|UA|DU|AA|UU)/.test(line)) continue;
    let filePath = line.slice(3);
    const arrow = filePath.indexOf(' -> ');
    if (arrow >= 0) filePath = filePath.slice(arrow + 4);
    if (filePath) names.add(filePath);
  }
  return [...names].sort();
}

// Residual conflict markers: gate-verify.js's builtinNoConflictMarkers — the same
// walk, the same standard forms, the same prose-file exception for the lone =======.
// Reused through its module export; the worktree's HEAD is the base tree.
let gateVerifyMod = null;
try { gateVerifyMod = require(path.join(__dirname, 'gate-verify.js')); } catch { gateVerifyMod = null; }
function residualConflictMarkers(wtPath) {
  if (gateVerifyMod && typeof gateVerifyMod.builtinNoConflictMarkers === 'function') {
    try { return gateVerifyMod.builtinNoConflictMarkers(wtPath, wtPath, 'HEAD'); } catch { /* fall back to the same-form inline scan */ }
  }
  // Inline fallback: the identical forms (a module that cannot load must not let
  // residual markers through).
  const names = git(wtPath, ['ls-files']).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  for (const rel of names) {
    const abs = path.join(wtPath, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
    let text;
    try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    if (text.slice(0, 8000).includes('\0')) continue;
    const lone = !/\.(md|markdown|rst|adoc|txt)$/i.test(rel);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\r$/, '');
      if (/^(<{7}|>{7}|\|{7})( |$)/.test(line) || (lone && /^={7}$/.test(line))) {
        return { ok: false, evidence: `${rel}:${i + 1}` };
      }
    }
  }
  return { ok: true };
}

// ---- verbs ----

const cmd = (process.argv[2] || '');
const opts = parseArgs(process.argv.slice(3));
const store = storeRoot(opts);

function requireCommon(verb) {
  if (!opts.task || !safePart(opts.task)) die(2, `${verb} needs a safe --task`);
  if (typeof opts.version !== 'string' || !safePart(opts.version)) die(2, `${verb} needs a safe --version`);
  if (typeof opts.token !== 'string' || !opts.token) die(2, `${verb} needs --token`);
  if (!isSha(opts.rejected_sha || opts.rejectedSha || opts['rejected-sha'])) die(2, `${verb} needs a full 40-hex --rejected-sha`);
}
const rejectedShaOf = () => (opts.rejected_sha || opts.rejectedSha || opts['rejected-sha']).toLowerCase();
const classKeyOf = () => opts.class_key || opts.classKey || opts['class-key'];

switch (cmd) {
  case 'reserve': {
    requireCommon('reserve');
    const ckey = classKeyOf();
    if (!ckey) die(2, 'reserve needs --class-key');
    const fence = checkFence(store, opts, opts.task, opts.version);
    if (!fence.ok) die(3, `fenced ${fence.code} task=${opts.task} rejected=${rejectedShaOf()}`);
    const res = reservationOpen(opts, store, opts.task, rejectedShaOf(), ckey);
    if (!res.ok) {
      // Already reserved: query the operation_id, NEVER re-dispatch.
      process.stdout.write(JSON.stringify({ ok: false, code: 'already_reserved', reservation: res.existing }) + '\n');
      process.exit(6);
    }
    process.stdout.write(JSON.stringify({ ok: true, reserved: true, reservation: res.rec }) + '\n');
    process.exit(0);
    break;
  }

  case 'repair': {
    requireCommon('repair');
    const ckey = classKeyOf();
    if (!ckey) die(2, 'repair needs --class-key');
    if (!opts.repo) die(2, 'repair needs --repo');
    const rsha = rejectedShaOf();
    const fence = checkFence(store, opts, opts.task, opts.version);
    if (!fence.ok) die(3, `fenced ${fence.code} task=${opts.task} rejected=${rsha}`);
    const res = reservationOpen(opts, store, opts.task, rsha, ckey);
    if (!res.ok) {
      // One repair per (task, rejected_sha, class_key), ever. An unknown outcome is
      // queried through the reservation's operation_id — never re-dispatched.
      process.stdout.write(JSON.stringify({ ok: false, code: 'already_reserved', reservation: res.existing }) + '\n');
      process.exit(6);
    }
    const result = runRepair(opts, store, opts.task, rsha, ckey, res.rec.operation_id);
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exit(0);
    break;
  }

  case 'check-merge': {
    // Push/merge succeeded but the receipt never landed: the destination ref's
    // ancestry decides. already_merged => never merge again; unreadable => blocked.
    if (!isSha(opts.review_sha || opts.reviewSha || opts['review-sha'])) die(2, 'check-merge needs a full 40-hex --review-sha');
    if (!opts.repo) die(2, 'check-merge needs --repo');
    const destRef = opts['dest-ref'] || opts.dest_ref || opts.destRef;
    if (!destRef) die(2, 'check-merge needs --dest-ref');
    const repo = opts.repo;
    if (!fs.existsSync(repo)) die(4, `repo unreadable: ${repo}`);
    const reviewSha = (opts.review_sha || opts.reviewSha || opts['review-sha']).toLowerCase();
    // TEST-ONLY seam (negative control): COMPLETION_REPAIR_NO_SHA_CHECK=1 skips the
    // ancestry check — a stale review merges over a moved tip. Shipped default: never.
    if (process.env.COMPLETION_REPAIR_NO_SHA_CHECK === '1') {
      process.stdout.write(JSON.stringify({ ok: true, code: 'skipped_by_seam' }) + '\n');
      process.exit(0);
    }
    const destGiven = opts['dest-sha'] || opts.dest_sha || opts.destSha || '';
    let destSha = isSha(destGiven) ? String(destGiven).toLowerCase() : '';
    if (!destSha) {
      // A fully-qualified remote ref reads as-is; a short form (origin/develop) is
      // resolved through refs/remotes/ first, then as a bare ref.
      const cands = destRef.startsWith('refs/') ? [destRef]
        : [`refs/remotes/${destRef}`, destRef];
      for (const ref of cands) {
        const r = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
        if (isSha(r.stdout.trim())) { destSha = r.stdout.trim().toLowerCase(); break; }
      }
    }
    if (!isSha(destSha)) {
      // Indeterminate: the destination ref cannot be read. The caller persists blocked
      // (fail closed) — never a silent "not merged".
      process.stdout.write(JSON.stringify({ ok: false, code: 'indeterminate', reason: 'dest_ref_unreadable', dest_ref: destRef }) + '\n');
      process.exit(4);
    }
    const anc = git(repo, ['merge-base', '--is-ancestor', reviewSha, destSha]);
    if (anc.status === 0) {
      process.stdout.write(JSON.stringify({ ok: true, code: 'already_merged', review_sha: reviewSha, dest_sha: destSha }) + '\n');
      process.exit(0);
    }
    if (anc.status === 1) {
      process.stdout.write(JSON.stringify({ ok: true, code: 'not_merged', review_sha: reviewSha, dest_sha: destSha }) + '\n');
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ ok: false, code: 'indeterminate', reason: 'ancestry_check_failed', dest_sha: destSha }) + '\n');
    process.exit(4);
    break;
  }

  default:
    die(2, `unknown verb: ${cmd || '(none)'} (reserve|repair|check-merge)`);
}