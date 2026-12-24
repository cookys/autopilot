'use strict';
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/ticket-run-completion-recovery.test.js
//
// Plan 2026-12-19-refill-own-completion.md unit 2 (Fleet-Task 01MA2Y7WBDEQ6G8JGTHKF5FKVP):
// the durable (task, commit sha) completion queue and the after-death handoff. A worker (or
// ticket-run itself) SIGKILLed after it committed but before it enqueued leaves an OPEN attempt
// record (ticket-run persists it BEFORE dispatch) and a retained branch with trailer-bearing
// commits. refill-sweep.sh --completion-recovery reconciles exactly those attempts: one row per
// post-base sha, idempotent across repeated recoveries, and it never seizes an executor that is
// alive or whose liveness is unknown. An invalidated fencing token (a re-acquire bumped the CAS
// generation) can no longer produce side effects.
//
// Isolation: every test gets a fresh temp repo + sandbox HOME + REFILL_CLAIM_STORE +
// REFILL_CLAIM_PROC_ROOT (the liveness seam refill-claim.sh reads). Nothing here touches the
// live fleet, the live claim store, or the user Claude config dir.
//
// Negative controls (the negative-control run turns the test-only seams ON and the suite goes
// RED — the readings the shipped default guarantees no longer hold):
//   REFILL_COMPLETION_FENCING=0 disables the generation check in lib/completion-queue.js: with
//   the seam the "invalidated token cannot produce side effects" scenario CORRUPTS — the dead
//   token's mutation succeeds and writes instead of being refused (exit 3, row untouched).
//   REFILL_SWEEP_NO_REF_RECONCILE=1 makes refill-sweep.sh skip the ref/trailer reconciliation:
//   with the seam the "missing branch ref persists blocked" scenario CORRUPTS — the ambiguous
//   attempt silently counts zero and nothing durable is persisted instead of blocked=1.
// Each control test below proves the corrupted reading IS reachable through its seam (the
// mutant is real); both seams are TEST-ONLY — the shipped default path never sets them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const SWEEP = path.join(SCRIPTS, 'refill-sweep.sh');
const CLAIM = path.join(SCRIPTS, 'refill-claim.sh');
const CQ = path.join(SCRIPTS, 'lib', 'completion-queue.js');
const TASK = '01MA2Y7TESTTASKKEY0000AAA';

function git(cwd, args) {
  const r = cp.spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: process.env.__CR_HOME, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function makeWorld(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ticket-run-cr-${prefix}-`));
  process.env.__CR_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.__CR_HOME, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', '-b', 'feat/x']);
  fs.writeFileSync(path.join(repo, 'afile'), 'a\n');
  git(repo, ['add', 'afile']);
  git(repo, ['commit', '-q', '-m', 'c1', '-m', `Fleet-Task: ${TASK}`]);
  const sha1 = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'afile'), 'b\n');
  git(repo, ['commit', '-q', '-am', 'c2', '-m', `Fleet-Task: ${TASK}`]);
  const sha2 = git(repo, ['rev-parse', 'HEAD']);
  const store = path.join(root, 'store');
  const proc = path.join(root, 'proc');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(proc, { recursive: true });
  return { root, repo, store, proc, base, sha1, sha2 };
}

// TEST-ONLY seam propagation: when the suite is launched with the negative-control env vars
// ON, every child process sees them too — the corrupted readings then hit the default-path
// assertions and the suite goes red (the negative-control run). The shipped default path never
// sets these vars; they exist only for the control run.
function suiteSeam() {
  const seam = {};
  if (process.env.REFILL_COMPLETION_FENCING !== undefined) seam.REFILL_COMPLETION_FENCING = process.env.REFILL_COMPLETION_FENCING;
  if (process.env.REFILL_SWEEP_NO_REF_RECONCILE !== undefined) seam.REFILL_SWEEP_NO_REF_RECONCILE = process.env.REFILL_SWEEP_NO_REF_RECONCILE;
  return seam;
}

function env(w, extra) {
  return {
    PATH: process.env.PATH,
    HOME: path.join(w.root, 'home'),
    TMPDIR: w.root,
    LANG: 'C.UTF-8',
    REFILL_CLAIM_STORE: w.store,
    REFILL_CLAIM_PROC_ROOT: w.proc,
    ...suiteSeam(),
    ...(extra || {}),
  };
}

function run(cmd, args, w, extraEnv) {
  const r = cp.spawnSync(cmd, args, {
    cwd: w.repo, encoding: 'utf8', timeout: 120000, env: env(w, extraEnv),
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function claimAcquire(w, version, executor, extraEnv) {
  const r = run('bash', [CLAIM, 'acquire', '--ticket', TASK, '--version', version, '--seat', 's', '--run', 'r', '--executor', String(executor)], w, extraEnv);
  assert.equal(r.rc, 0, `claim acquire failed: ${r.stderr}`);
  return r.stdout.trim();
}

function claimToken(w, version) {
  const j = JSON.parse(fs.readFileSync(path.join(w.store, 'active', TASK, version, 'claim.json'), 'utf8'));
  return j.fencing;
}

function attemptOpen(w, attempt, token, extra) {
  const args = [CQ, 'attempt-open', '--store', w.store, '--task', TASK, '--version', 'rev1',
    '--attempt', attempt, '--token', token, '--branch', 'feat/x', '--base', w.base, '--repo', w.repo];
  if (extra && extra.executor != null) args.push('--executor', String(extra.executor));
  const r = run(process.execPath, args, w);
  assert.equal(r.rc, 0, `attempt-open failed: ${r.stderr}`);
  return r.stdout.trim();
}

function listRows(w) {
  const r = run(process.execPath, [CQ, 'list', '--store', w.store, '--task', TASK], w);
  assert.equal(r.rc, 0, `list failed: ${r.stderr}`);
  return JSON.parse(r.stdout).rows || [];
}

function recovery(w, extraEnv) {
  return run('bash', [SWEEP, '--completion-recovery'], w, extraEnv);
}

// The scenario the ticket names: SIGKILL worker and ticket-run AFTER the commits landed but
// BEFORE the enqueue. The attempt record (persisted before dispatch) stays open; the branch is
// retained. Two recoveries must produce exactly one row per post-base sha, one pipeline, zero
// orphans — and a second recovery must not duplicate anything.
test('SIGKILL after commit before enqueue: two recoveries leave one row per sha, 0 orphans', { timeout: 120000 }, () => {
  const w = makeWorld('dead-');
  const tok = claimAcquire(w, 'rev1', 999999);
  // The executor pid is confirmed dead (the seam says so; the real probe would too).
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  attemptOpen(w, 'att-1', tok, { executor: 424242 });
  // Simulate the kill window: the attempt record exists, NO row was enqueued.

  const r1 = recovery(w);
  assert.equal(r1.rc, 0, `recovery 1 must exit 0\n${r1.stderr}`);
  const s1 = JSON.parse(r1.stdout.trim().split('\n').pop());
  assert.equal(s1.attempts, 1);
  assert.equal(s1.recovered, 1);
  assert.equal(s1.blocked, 0);
  assert.equal(s1.kept, 0);

  const r2 = recovery(w);
  assert.equal(r2.rc, 0, `recovery 2 must exit 0\n${r2.stderr}`);
  const s2 = JSON.parse(r2.stdout.trim().split('\n').pop());
  assert.equal(s2.attempts, 1);
  // Idempotent: the second recovery sees the same attempt open and re-enqueues the same shas;
  // the queue keeps ONE row per (task, sha) — no duplicate, no orphan.
  const rows = listRows(w);
  assert.equal(rows.length, 2, `exactly one row per post-base sha, got ${rows.length}`);
  const shas = rows.map((r) => r.commit_sha).sort();
  assert.deepEqual(shas, [w.sha1, w.sha2].sort());
  for (const row of rows) {
    assert.equal(row.task, TASK);
    assert.equal(row.attempt_id, 'att-1');
    assert.equal(row.stage, 'committed', 'a recovered row lands in committed (recovered is the intent, committed the stage)');
    assert.equal(row.branch, 'feat/x');
    assert.equal(row.base_sha, w.base);
  }
  // 0 orphans: every row file on disk belongs to a sha of this attempt, and no stray row
  // exists for the base commit (pre-base) or any foreign sha.
  const dir = path.join(w.store, 'completion', TASK);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 2, `no orphan row files, got ${files.length}`);
  assert.ok(files.includes(`${w.sha1}.json`));
  assert.ok(files.includes(`${w.sha2}.json`));
});

// The claim store is the fence: a token invalidated by a re-acquire (fencing_generation bumped)
// can no longer produce side effects — enqueue and transition both refuse with exit 3 and the
// row on disk is untouched.
test('invalidated token cannot produce side effects (fenced exit 3, row untouched)', { timeout: 120000 }, () => {
  const w = makeWorld('fence-');
  // The first claim's executor is confirmed DEAD through the liveness seam, so the re-acquire
  // archives it and mints a new token — that is exactly the invalidation the fence must catch.
  fs.writeFileSync(path.join(w.proc, '999999'), 'dead\n');
  const tok1 = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  attemptOpen(w, 'att-1', tok1, { executor: 424242 });
  // A live claim exists under rev1; enqueue a row with the CURRENT token, then re-acquire to
  // invalidate it. The re-acquire archives the old claim and mints a new token + generation.
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha1, '--branch', 'feat/x'], w);
  assert.equal(enq.rc, 0, `first enqueue must succeed: ${enq.stderr}`);
  const before = fs.readFileSync(path.join(w.store, 'completion', TASK, `${w.sha1}.json`), 'utf8');

  // Re-acquire: the seam says the old executor (999999) is dead, so the claim is archived and a
  // NEW token mints. The old token is now invalid.
  const r = run('bash', [CLAIM, 'acquire', '--ticket', TASK, '--version', 'rev1', '--seat', 's2', '--run', 'r2', '--executor', '888888'], w);
  assert.equal(r.rc, 0, `re-acquire must succeed after the old executor is dead: ${r.stderr}`);
  const tok2 = r.stdout.trim();
  assert.notEqual(tok2, tok1, 'the re-acquire mints a new token');

  // The invalidated token can no longer mutate: transition refuses with 3, no journal row.
  const tr = run(process.execPath, [CQ, 'transition', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha1, '--to', 'merged'], w);
  assert.equal(tr.rc, 3, `a fenced transition must exit 3, got ${tr.rc}\n${tr.stderr}`);
  const after = fs.readFileSync(path.join(w.store, 'completion', TASK, `${w.sha1}.json`), 'utf8');
  assert.equal(after, before, 'the row on disk is untouched by a fenced mutation');
  assert.ok(!fs.existsSync(path.join(w.store, 'completion', TASK, `${w.sha1}.journal.jsonl`)), 'no journal row was appended by a fenced mutation');
  // A second enqueue with the dead token is refused too (no side effect).
  const enq2 = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha2], w);
  assert.equal(enq2.rc, 3, `a fenced enqueue must exit 3, got ${enq2.rc}\n${enq2.stderr}`);
  assert.ok(!fs.existsSync(path.join(w.store, 'completion', TASK, `${w.sha2}.json`)), 'the fenced enqueue wrote no row');
});

// Liveness: an attempt whose executor is ALIVE, or whose liveness is UNKNOWN, is never seized —
// the attempt stays open and no row is backfilled. Only a confirmed-dead executor is reconciled.
test('alive and unknown executors are not seized (attempt stays open, no row)', { timeout: 120000 }, () => {
  const w = makeWorld('liveness-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '111111'), 'alive\n');
  fs.writeFileSync(path.join(w.proc, '222222'), 'unknown\n');
  attemptOpen(w, 'att-alive', tok, { executor: 111111 });
  attemptOpen(w, 'att-unknown', tok, { executor: 222222 });
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0 (kept is not a failure)\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.attempts, 2);
  assert.equal(s.kept, 2, 'both alive and unknown executors are kept');
  assert.equal(s.recovered, 0);
  assert.equal(s.blocked, 0);
  assert.equal(listRows(w).length, 0, 'no row is backfilled for a kept attempt');
  // The attempts are still open — a later round (once the executor is confirmed dead) picks them up.
  const att = JSON.parse(run(process.execPath, [CQ, 'attempts', '--store', w.store, '--task', TASK, '--state', 'open'], w).stdout);
  assert.equal(att.attempts.length, 2);
  assert.match(r.stderr, /executor_alive/);
  assert.match(r.stderr, /executor_unknown/);
});

// Ambiguity is durable, never a silent zero: an attempt whose retained branch ref is GONE
// (deleted after the kill) persists blocked on the attempt record with the reason — the sweep
// reports it and the record carries state=failed detail=blocked:*.
test('missing branch ref persists blocked (never silently zero)', { timeout: 120000 }, () => {
  const w = makeWorld('ambig-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  attemptOpen(w, 'att-1', tok, { executor: 424242 });
  git(w.repo, ['checkout', '-q', 'develop']); // leave the branch so it can be deleted
  git(w.repo, ['branch', '-D', 'feat/x']); // the retained ref is gone
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0 (blocked is durable, not a failure)\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.blocked, 1, 'the ambiguous attempt is counted as blocked, not zero');
  assert.equal(s.recovered, 0);
  assert.equal(listRows(w).length, 0, 'no row is invented for an ambiguous attempt');
  const att = JSON.parse(run(process.execPath, [CQ, 'attempts', '--store', w.store, '--task', TASK], w).stdout);
  assert.equal(att.attempts.length, 1);
  assert.equal(att.attempts[0].state, 'failed');
  assert.match(att.attempts[0].detail, /^blocked:branch_ref_missing$/);
  assert.match(r.stderr, /branch_ref_missing/);
});

// Scope rule (範圍裁定): a branch WITHOUT an attempt record is neither processed nor counted.
// Recovery only ever reconciles the attempt records ticket-run persisted before dispatch.
test('a branch without an attempt record is not processed', { timeout: 120000 }, () => {
  const w = makeWorld('noscope-');
  claimAcquire(w, 'rev1', 999999);
  // No attempt-open at all: the branch feat/x exists with trailer commits, but nobody owns it.
  const r = recovery(w);
  assert.equal(r.rc, 0);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.attempts, 0, 'no attempt record means nothing to reconcile');
  assert.equal(s.recovered, 0);
  assert.equal(listRows(w).length, 0, 'the unowned branch produces no row');
});

// [rev-list-silent-zero] MUST-FIX: a FAILED git rev-list (base absent from the repo) is not
// an empty range. The old `|| ""` coercion turned the failure into an empty sha list, which
// counted recovered and skipped persistBlocked — a base missing from the repo was reported
// as a successful handoff with zero rows while the tip stayed unqueued. A failed rev-list
// now persists blocked (rev_list_failed); only a REAL empty range counts recovered.
test('rev-list failure (base absent from repo) persists blocked, never recovered', { timeout: 120000 }, () => {
  const w = makeWorld('revfail-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  // A base sha that is well-formed (40 hex) but does NOT exist in this repo: the attempt
  // record stores it (the writer resolved it elsewhere or it was pruned), and recovery's
  // rev-list base..tip FAILS on it.
  const absentBase = '0'.repeat(40);
  const ao = run(process.execPath, [CQ, 'attempt-open', '--store', w.store, '--task', TASK, '--version', 'rev1',
    '--attempt', 'att-1', '--token', tok, '--branch', 'feat/x', '--base', absentBase, '--repo', w.repo, '--executor', '424242'], w);
  assert.equal(ao.rc, 0, `attempt-open failed: ${ao.stderr}`);
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0 (blocked is durable, not a failure)\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.blocked, 1, 'the failed rev-list is counted as blocked, not recovered');
  assert.equal(s.recovered, 0, 'a failed rev-list never counts recovered');
  assert.equal(listRows(w).length, 0, 'no row is invented for a failed rev-list');
  const att = JSON.parse(run(process.execPath, [CQ, 'attempts', '--store', w.store, '--task', TASK], w).stdout);
  assert.equal(att.attempts[0].state, 'failed');
  assert.match(att.attempts[0].detail, /^blocked:rev_list_failed$/);
  assert.match(r.stderr, /rev_list_failed/);
});

// [rev-list-silent-zero] companion: a GENUINELY empty range (base == branch tip, the branch
// carries nothing past the base) is a real empty range — recovered, NOT blocked. The two
// readings differ only by whether rev-list fails or returns an empty list.
test('genuinely empty range (base == tip) counts recovered, not blocked', { timeout: 120000 }, () => {
  const w = makeWorld('emptyrange-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  // base = the branch tip itself: base..tip is a real empty range (nothing past the base).
  const ao = run(process.execPath, [CQ, 'attempt-open', '--store', w.store, '--task', TASK, '--version', 'rev1',
    '--attempt', 'att-1', '--token', tok, '--branch', 'feat/x', '--base', w.sha2, '--repo', w.repo, '--executor', '424242'], w);
  assert.equal(ao.rc, 0, `attempt-open failed: ${ao.stderr}`);
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.recovered, 1, 'a real empty range counts recovered');
  assert.equal(s.blocked, 0, 'a real empty range is not blocked');
  assert.equal(listRows(w).length, 0, 'an empty range backfills no row');
});

// [base-tip-only] recovery half: an attempt whose base_sha is EMPTY (the writer could not
// resolve BASE at attempt-open) lists EVERY task-trailer commit on the branch, not just the
// tip. Pre-base/foreign commits get no row — an unbound base must not invent rows for shas
// the attempt never wrote.
test('empty base_sha lists every task-trailer commit on the branch (not tip only)', { timeout: 120000 }, () => {
  const w = makeWorld('emptybase-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  // attempt-open WITHOUT --base: base_sha stays empty (the writer could not resolve it).
  const ao = run(process.execPath, [CQ, 'attempt-open', '--store', w.store, '--task', TASK, '--version', 'rev1',
    '--attempt', 'att-1', '--token', tok, '--branch', 'feat/x', '--repo', w.repo, '--executor', '424242'], w);
  assert.equal(ao.rc, 0, `attempt-open failed: ${ao.stderr}`);
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.recovered, 1);
  assert.equal(s.blocked, 0);
  const rows = listRows(w);
  assert.equal(rows.length, 2, `every task-trailer commit is enqueued, got ${rows.length} rows`);
  const shas = rows.map((r) => r.commit_sha).sort();
  assert.deepEqual(shas, [w.sha1, w.sha2].sort(), 'both post-base task commits are recovered, not just the tip');
});

// ---- [base-tip-only] writer half: the REAL ticket-run.sh writer with a REF base ----------
// The tests above open attempts through the completion-queue CLI. These two scenarios drive
// the actual writer (ticket-run.sh) with a REF name as --base and inspect the attempt record
// the writer persists BEFORE dispatch: base_sha MUST be the resolved full commit sha, never
// the bare ref. Under the old code a ref base was stored as-is only when it was already
// 40-hex; a ref name (branch, origin/develop, short sha) persisted an EMPTY base_sha, and
// recovery then fell back to the tip-only enqueue — the earlier post-base task commits were
// lost from the completion queue.
const TICKET_RUN = path.join(SCRIPTS, 'ticket-run.sh');
// ticket-run.sh validates the fleet task as a 26-char Crockford base32 ULID; TASK above is
// 25 chars (fine for the CLI-level tests), so the writer scenarios use a valid 26-char id.
const WRITER_TASK = '01MA2Y7WRTSTPRBKEY5JZCS6K0';

// Fixture repo shaped like makeWorld's (develop base + feat/x with two task-trailer commits)
// plus a `baseref` branch at the BASE commit — the run names this ref as --base.
function makeWriterWorld(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ticket-run-cr-writer-${prefix}-`));
  process.env.__CR_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.__CR_HOME, { recursive: true });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'develop']);
  git(repo, ['config', 'user.name', 't']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-q', '-b', 'feat/x']);
  fs.writeFileSync(path.join(repo, 'afile'), 'a\n');
  git(repo, ['add', 'afile']);
  git(repo, ['commit', '-q', '-m', 'c1', '-m', `Fleet-Task: ${WRITER_TASK}`]);
  const sha1 = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'afile'), 'b\n');
  git(repo, ['commit', '-q', '-am', 'c2', '-m', `Fleet-Task: ${WRITER_TASK}`]);
  const sha2 = git(repo, ['rev-parse', 'HEAD']);
  // The REF the run names as --base: a branch at the base commit (feat/x branched from it).
  git(repo, ['branch', 'baseref', base]);
  git(repo, ['checkout', '-q', 'develop']);
  const store = path.join(root, 'store');
  const proc = path.join(root, 'proc');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(proc, { recursive: true });
  // Stub rails: every dispatch rail exits 0 so the writer run reaches its terminal fast;
  // the fleet stub answers `task show` with a fixed revision (the claim version key).
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Make a small clean update.\n');
  const show = path.join(root, 'show.json');
  fs.writeFileSync(show, JSON.stringify({ title: 't', revision: 'rev-w', done_when_items: [{ text: 'x', evidence: 'ev-1' }], assignee: 'alpha--seat', comments: [] }));
  const rails = path.join(root, 'rails');
  fs.mkdirSync(rails, { recursive: true });
  fs.writeFileSync(path.join(rails, 'hetero'), '#!/usr/bin/env bash\nexit 0\n');
  fs.writeFileSync(path.join(rails, 'review'), '#!/usr/bin/env bash\nexit 0\n');
  fs.writeFileSync(path.join(rails, 'suites.js'), '#!/usr/bin/env node\nprocess.exit(0)\n');
  fs.writeFileSync(path.join(rails, 'hot-path.js'), '#!/usr/bin/env node\nprocess.stdout.write(\'{"hot":false,"matched":[]}\\n\')\n');
  fs.writeFileSync(path.join(rails, 'fleet'), `#!/usr/bin/env bash\ncase "$1 $2" in "task show") cat "${show}"; exit 0;; esac\nexit 1\n`);
  for (const f of ['hetero', 'review', 'suites.js', 'hot-path.js', 'fleet']) fs.chmodSync(path.join(rails, f), 0o755);
  return { root, repo, store, proc, brief, rails, base, sha1, sha2 };
}

function runWriter(w, args) {
  const extra = {
    FLEET_BIN: path.join(w.rails, 'fleet'),
    TICKET_RUN_HETERO: path.join(w.rails, 'hetero'),
    TICKET_RUN_REVIEW: path.join(w.rails, 'review'),
    TICKET_RUN_SUITES: path.join(w.rails, 'suites.js'),
    TICKET_RUN_HOT_PATH: path.join(w.rails, 'hot-path.js'),
    AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
  };
  return run('bash', [TICKET_RUN, '--brief', w.brief, '--fleet-task', WRITER_TASK, '--repo-root', w.repo, ...args], w, extra);
}

function writerAttemptRecords(w) {
  const dir = path.join(w.store, 'completion', 'attempts', WRITER_TASK);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

test('writer resolves a ref base to the full sha before attempt-open', { timeout: 120000 }, () => {
  const w = makeWriterWorld('refbase-');
  // The stub rails make the run reach its terminal fast; the attempt record is persisted
  // BEFORE the first dispatch, and attempt-close does not clear base_sha — the record under
  // inspection is the one the writer built with the resolved base.
  runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  const atts = writerAttemptRecords(w);
  assert.equal(atts.length, 1, `the writer persisted exactly one attempt record, got ${atts.length}`);
  assert.equal(atts[0].base_sha, w.base, `base_sha must be the resolved full sha of baseref, got ${atts[0].base_sha}`);
  assert.notEqual(atts[0].base_sha, 'baseref', 'base_sha is never the bare ref name');
});

// The SIGKILL-before-enqueue window through the REAL writer: the attempt record carries the
// resolved base, the run dies before it enqueues, and recovery must enqueue EVERY post-base
// task commit. Under the old tip-only fallback the earlier commit (sha1) was lost.
test('writer SIGKILL window: recovery enqueues every post-base commit, not just the tip', { timeout: 120000 }, () => {
  const w = makeWriterWorld('kill-');
  runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  const atts = writerAttemptRecords(w);
  assert.equal(atts.length, 1, `the writer persisted one attempt record, got ${atts.length}`);
  const rec = atts[0];
  assert.equal(rec.base_sha, w.base, 'the attempt record carries the resolved full base sha');
  // Simulate the kill window: reopen the attempt as open (the writer's record state before
  // its EXIT trap closes it) and confirm the executor dead through the liveness seam. The
  // enqueue never happened — no row exists yet.
  const attFile = path.join(w.store, 'completion', 'attempts', WRITER_TASK, `${rec.attempt_id}.json`);
  const openRec = JSON.parse(fs.readFileSync(attFile, 'utf8'));
  openRec.state = 'open';
  openRec.detail = null;
  fs.writeFileSync(attFile, JSON.stringify(openRec) + '\n');
  fs.writeFileSync(path.join(w.proc, String(rec.executor)), 'dead\n');
  const r = recovery(w);
  assert.equal(r.rc, 0, `recovery must exit 0\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.recovered, 1, 'the kill-window attempt is recovered');
  assert.equal(s.blocked, 0, 'the kill-window attempt is not blocked');
  const list = JSON.parse(run(process.execPath, [CQ, 'list', '--store', w.store, '--task', WRITER_TASK], w).stdout);
  const rows = (list.rows || []).map((x) => x.commit_sha);
  assert.deepEqual(rows.sort(), [w.sha1, w.sha2].sort(), 'recovery enqueued BOTH post-base task commits, not just the tip');
});

// [version-cmd-gated] MUST-FIX: `refill-claim.sh version` must not be gated by the safe
// ticket/version pre-case. The version verb is exempt and still prints the version key.
test('refill-claim.sh version still works (exempt from the safe-component pre-case)', { timeout: 120000 }, () => {
  const w = makeWorld('version-');
  // The version verb needs only a ticket; no active claim exists.
  const r = run('bash', [CLAIM, 'version', '--ticket', TASK], w);
  assert.equal(r.rc, 0, `version must exit 0, got ${r.rc}\n${r.stderr}`);
  // With a revision it passes the revision through; without one it prints a stable digest.
  const r2 = run('bash', [CLAIM, 'version', '--ticket', TASK, '--revision', 'rev-z'], w);
  assert.equal(r2.rc, 0, `version --revision must exit 0\n${r2.stderr}`);
  assert.equal(r2.stdout.trim(), 'rev-z', 'version passes the revision through');
  assert.match(r.stdout.trim(), /^[0-9a-f]{32}$/, 'version without a revision prints the stable digest');
});

// [completion-gc-cli] MUST-FIX: completion-gc accepts --task as a --ticket alias and applies
// the max-age default (7) BEFORE the integer check, so omitting --max-age-days runs the
// default reap instead of exiting 2. A planted old handed_in row is reaped by the default;
// a fresh one is kept; a non-integer --max-age-days still refuses with 2.
test('completion-gc --task alias + default max-age reap (no --max-age-days)', { timeout: 120000 }, () => {
  const w = makeWorld('gc-');
  const dir = path.join(w.store, 'completion', TASK);
  fs.mkdirSync(dir, { recursive: true });
  const oldSha = 'a'.repeat(40);
  const freshSha = 'b'.repeat(40);
  const oldAt = Date.now() - 10 * 86400000; // 10 days old: past the default 7-day age
  fs.writeFileSync(path.join(dir, `${oldSha}.json`), JSON.stringify({ schema_version: 1, task: TASK, commit_sha: oldSha, stage: 'handed_in', created_at: oldAt, updated_at: oldAt }) + '\n');
  fs.writeFileSync(path.join(dir, `${freshSha}.json`), JSON.stringify({ schema_version: 1, task: TASK, commit_sha: freshSha, stage: 'handed_in', created_at: Date.now(), updated_at: Date.now() }) + '\n');
  // --task alias, NO --max-age-days: the default 7 applies and the old row is reaped.
  const r = run('bash', [CLAIM, 'completion-gc', '--task', TASK], w);
  assert.equal(r.rc, 0, `completion-gc --task without --max-age-days must exit 0 (default 7), got ${r.rc}\n${r.stderr}`);
  assert.equal(r.stdout.trim(), '1', 'the default reap removes exactly the one old handed_in row');
  assert.ok(!fs.existsSync(path.join(dir, `${oldSha}.json`)), 'the old row is reaped');
  assert.ok(fs.existsSync(path.join(dir, `${freshSha}.json`)), 'the fresh row is kept');
  // --ticket still works (the alias did not break the original flag).
  const r2 = run('bash', [CLAIM, 'completion-gc', '--ticket', TASK], w);
  assert.equal(r2.rc, 0, `completion-gc --ticket must still exit 0\n${r2.stderr}`);
  // A non-integer --max-age-days still refuses with 2 (the integer check is kept).
  const r3 = run('bash', [CLAIM, 'completion-gc', '--task', TASK, '--max-age-days', 'x'], w);
  assert.equal(r3.rc, 2, `a non-integer max-age-days must still refuse with 2, got ${r3.rc}`);
});

// Negative control 1 (TEST-ONLY env var, never the shipped default): REFILL_COMPLETION_FENCING=0
// disables the generation check in lib/completion-queue.js. This test is the MUTANT run: with the
// seam ON the dead token's mutation SUCCEEDS and writes — the corrupted reading the shipped
// default prevents. It is RED when the seam is not set (the default path refuses with 3, so the
// "must succeed" assertions fail) and GREEN only under the seam — which is exactly the proof the
// fence is load-bearing: the shipped path (no seam) refuses, the seam-off path corrupts.
test('negative control: REFILL_COMPLETION_FENCING=0 lets a dead token mutate (red without the seam)', { timeout: 120000 }, () => {
  const w = makeWorld('negfence-');
  fs.writeFileSync(path.join(w.proc, '999999'), 'dead\n');
  const tok1 = claimAcquire(w, 'rev1', 999999);
  const r = run('bash', [CLAIM, 'acquire', '--ticket', TASK, '--version', 'rev1', '--seat', 's2', '--run', 'r2', '--executor', '888888'], w);
  assert.equal(r.rc, 0, `re-acquire must succeed: ${r.stderr}`);
  // tok1 is now invalid. With the fencing seam ON the queue does NOT check the claim, so the
  // dead token mutates freely; without the seam these calls must refuse (exit 3) and this test
  // goes red — the mutant reading is only reachable through the test-only seam.
  const seam = { REFILL_COMPLETION_FENCING: '0' };
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha1], w, seam);
  assert.equal(enq.rc, 0, `with the seam the dead-token enqueue must succeed (control proves the fence is real): ${enq.stderr}`);
  assert.ok(fs.existsSync(path.join(w.store, 'completion', TASK, `${w.sha1}.json`)), 'the corrupted mutation wrote a row');
  const tr = run(process.execPath, [CQ, 'transition', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha1, '--to', 'merged'], w, seam);
  assert.equal(tr.rc, 0, 'with the seam the dead-token transition must succeed');
  const rows = listRows(w);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].stage, 'merged', 'the dead token moved the stage — the corruption the default path prevents');
  // And the same dead token WITHOUT the seam is refused: the two readings differ only by the
  // test-only env var, so the shipped default path (seam unset) never reaches this state.
  const enqDefault = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', 'rev1', '--token', tok1, '--sha', w.sha2], w);
  assert.equal(enqDefault.rc, 3, 'without the seam the dead token is refused (the shipped path)');
  assert.ok(!fs.existsSync(path.join(w.store, 'completion', TASK, `${w.sha2}.json`)), 'the refused mutation wrote no row');
});

// Negative control 2 (TEST-ONLY): the sweep reads REFILL_SWEEP_NO_REF_RECONCILE=1 (a seam the
// shipped default never sets) to skip the ref/trailer reconciliation. This test is the MUTANT
// run: with the seam ON an ambiguous attempt (branch ref gone) silently counts ZERO instead of
// persisting blocked — the corrupted reading. It is RED without the seam (blocked=1, the record
// carries the durable state), so the two readings differ only by the test-only env var: the
// shipped path never produces the silent zero.
test('negative control: no-ref-reconcile seam silently counts zero (red without the seam)', { timeout: 120000 }, () => {
  const w = makeWorld('negrecon-');
  const tok = claimAcquire(w, 'rev1', 999999);
  fs.writeFileSync(path.join(w.proc, '424242'), 'dead\n');
  attemptOpen(w, 'att-1', tok, { executor: 424242 });
  git(w.repo, ['checkout', '-q', 'develop']);
  git(w.repo, ['branch', '-D', 'feat/x']);
  const r = recovery(w, { REFILL_SWEEP_NO_REF_RECONCILE: '1' });
  assert.equal(r.rc, 0);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  // The corrupted reading: the ambiguous attempt vanishes (blocked=0) instead of being reported.
  assert.equal(s.blocked, 0, 'with the seam the blocked count is corrupted to zero');
  assert.equal(s.recovered, 0);
  // And the attempt record is left open — no durable blocked state was persisted.
  const att = JSON.parse(run(process.execPath, [CQ, 'attempts', '--store', w.store, '--task', TASK], w).stdout);
  assert.equal(att.attempts[0].state, 'open', 'the corrupted path never persists the durable blocked state');
  // Without the seam (the shipped path) the same fixture reports blocked=1 and persists it:
  // the two readings differ only by the test-only env var.
  const rDefault = recovery(w);
  const sDefault = JSON.parse(rDefault.stdout.trim().split('\n').pop());
  assert.equal(sDefault.blocked, 1, 'without the seam the blocked count is real (the shipped path)');
});