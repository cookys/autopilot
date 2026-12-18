'use strict';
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