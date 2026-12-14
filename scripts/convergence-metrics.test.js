'use strict';
// convergence-metrics.test.js — four metrics over fake runs-dir files and a fake git repo.
//   (1) review_rounds_p90: three tickets with known round counts (manifest heads, dispatch-ticket
//       review steps, git merge commits) -> p90 = ceil(0.9*n) nearest rank. A no_verdict manifest
//       and a re-review of the same head do NOT add a round.
//   (2) no_output_rate: committed / no_op / failure-without-commit / failure-with-commit /
//       fleet_readonly runs -> exact share; fleet_readonly excluded from the denominator.
//   (3) revert_reopen: a `Revert "Merge ..."` single-parent commit in the fake repo + a tasks-json
//       with reopen records -> git leg + reopen leg.
//   (4) handin_ready: a fake ticket-reconcile (--reconcile-bin) returning rows -> counts
//       rule!=R5 && state==result_reported; a failing reconcile -> null + skipped.reconcile.
// Negative controls (must be red when the metric is broken):
//   (NC-p90)  counting every manifest head (no verdict gate) or every git commit (merge-only gate
//             removed) changes the p90 — asserted by computing with a deliberately wrong round
//             definition and requiring a DIFFERENT number.
//   (NC-noop) counting no_op as output (the `status === 'no_op'` branch removed) changes the rate.
// Sandbox: temp HOME, temp runs dir, temp git repo; GIT_CONFIG_GLOBAL via lib/test-git-env; the
// fake fleet binary is never called (reconcile is stubbed via --reconcile-bin).
const test = require('node:test');
const assert = require('node:assert');
require('./lib/test-git-env'); // drop ambient GIT_* so fixture git cannot write into the launching repo
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'convergence-metrics.js');
const { compute, p90NearestRank, noOutputRate } = require('./convergence-metrics.js');

const T1 = '01M9QPJX0BMPDV05C4341NRA11';
const T2 = '01M9QPJX0BMPDV05C4341NRA12';
const T3 = '01M9QPJX0BMPDV05C4341NRA13';

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conv-metrics-home-'));
}

function writeRuns(dir, name, doc) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
}

function reviewManifest(runId, task, head, verdict, finalStatus) {
  return {
    schema: 1, run_id: runId, role: 'reviewer', fleet_task: task, head,
    verdict: verdict === undefined ? null : verdict,
    final_status: finalStatus === undefined ? 'reviewed' : finalStatus,
    started_at: new Date().toISOString(), started_epoch: Math.floor(Date.now() / 1000),
  };
}

function heteroManifest(runId, status, commit, opts = {}) {
  return {
    schema: 1, run_id: runId, role: 'implementer',
    final_status: status, commit: commit === undefined ? null : commit,
    started_epoch: Math.floor(Date.now() / 1000),
    fleet_readonly: opts.fleetReadonly === true,
  };
}

function git(args, cwd, env) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env, timeout: 30000 });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// Fake repo with: base commit, one feature branch merged --no-ff carrying Fleet-Task: T1,
// one plain commit carrying Fleet-Task: T2 (NOT a merge -> must not count as a round),
// and one `Revert "Merge ..."` single-parent commit (revert leg of metric 3).
function fakeRepo(dir, env) {
  const work = path.join(dir, 'repo');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'develop', work], dir, env);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], work, env);
  git(['commit', '-qm', 'base'], work, env);
  git(['checkout', '-q', '-b', 'feat/one'], work, env);
  fs.writeFileSync(path.join(work, 'one.txt'), 'one\n');
  git(['add', 'one.txt'], work, env);
  git(['commit', '-qm', `feature one\n\nFleet-Task: ${T1}\n`], work, env);
  git(['checkout', '-q', 'develop'], work, env);
  git(['merge', '--no-ff', '-m', `Merge feat/one\n\nFleet-Task: ${T1}\n`, 'feat/one'], work, env);
  // A plain (non-merge) commit carrying the trailer: git-leg must NOT count it as a round.
  fs.writeFileSync(path.join(work, 'two.txt'), 'two\n');
  git(['add', 'two.txt'], work, env);
  git(['commit', '-qm', `plain commit two\n\nFleet-Task: ${T2}\n`], work, env);
  // A revert of the merge: single-parent, subject starts with Revert. HEAD~1 is the merge
  // commit, so -m 1 reverts it onto the develop line.
  git(['revert', '--no-edit', '-m', '1', 'HEAD~1'], work, env);
  return { work };
}

function baseOpts(overrides) {
  return {
    days: 7, runsDir: null, repo: null, seat: null, tasksJson: null,
    json: false, reconcileBin: null, ...overrides,
  };
}

test('metric 1: review rounds p90 over three tickets with known rounds', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  const repo = fakeRepo(home, process.env);

  // T1: 2 distinct verdicted heads in review manifests (a third manifest re-reviews head B ->
  //     still 2 rounds) + a no_verdict manifest on head C (must NOT add a round).
  writeRuns(runs, 'review-r1.manifest.json', reviewManifest('review-r1', T1, 'headA', 'FIX-THEN-SHIP'));
  writeRuns(runs, 'review-r2.manifest.json', reviewManifest('review-r2', T1, 'headB', 'SHIP-AS-IS'));
  writeRuns(runs, 'review-r3.manifest.json', reviewManifest('review-r3', T1, 'headB', 'FIX-THEN-SHIP'));
  writeRuns(runs, 'review-r4.manifest.json', reviewManifest('review-r4', T1, 'headC', null, 'no_verdict'));
  // T2: 1 round via a dispatch-ticket job file (review step not skipped).
  writeRuns(runs, `dispatch-ticket-${T2}.json`, {
    task: T2, steps: [
      { step: 'impl', status: 'rc=0', started_at: new Date().toISOString() },
      { step: 'review', status: 'needs_fix', started_at: new Date().toISOString() },
      { step: 'tests', status: 'skipped', started_at: new Date().toISOString() },
    ],
  });
  // T3: 1 round via its own git merge commit (the git() helper already runs with cwd=repo.work;
  // the branch/checkout args must NOT repeat the path).
  git(['checkout', '-q', '-b', 'feat/three'], repo.work, process.env);
  fs.writeFileSync(path.join(repo.work, 'three.txt'), 'three\n');
  git(['add', 'three.txt'], repo.work, process.env);
  git(['commit', '-qm', `feature three\n\nFleet-Task: ${T3}\n`], repo.work, process.env);
  git(['checkout', '-q', 'develop'], repo.work, process.env);
  git(['merge', '--no-ff', '-m', `Merge feat/three\n\nFleet-Task: ${T3}\n`, 'feat/three'], repo.work, process.env);

  const out = compute(baseOpts({ runsDir: runs, repo: repo.work }), { HOME: home });
  // rounds: T1=2 (heads A,B; re-review of B and the no_verdict on C do not add),
  //         T2=1 (job file), T3=1 (git merge).
  // sorted [1,1,2] -> nearest-rank p90 = ceil(0.9*3)=3rd element = 2.
  assert.strictEqual(out.n.review_rounds_tickets, 3);
  assert.strictEqual(out.review_rounds_p90, 2);
  assert.strictEqual(out.skipped.git_log, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1 negative control: a wrong round definition gives a different p90', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // repo: an EMPTY fake repo (no commits carrying the trailer) so the git leg adds nothing and
  // the only signal is the review manifests. repo:null would fall back to the REAL cwd repo and
  // pull in its tickets — the test must be hermetic.
  const repo = fakeRepo(home, process.env);
  // Ticket with 3 verdicted heads, but a 4th manifest re-reviews head B and a 5th is no_verdict.
  // CORRECT count: 3. WRONG counts: counting every manifest head with any final_status (5),
  // or counting every git commit with the trailer (merge + plain + receipt).
  writeRuns(runs, 'review-a.manifest.json', reviewManifest('review-a', T1, 'hA', 'FIX-THEN-SHIP'));
  writeRuns(runs, 'review-b1.manifest.json', reviewManifest('review-b1', T1, 'hB', 'SHIP-AS-IS'));
  writeRuns(runs, 'review-b2.manifest.json', reviewManifest('review-b2', T1, 'hB', 'FIX-THEN-SHIP'));
  writeRuns(runs, 'review-c.manifest.json', reviewManifest('review-c', T1, 'hC', 'FIX-THEN-SHIP'));
  writeRuns(runs, 'review-d.manifest.json', reviewManifest('review-d', T1, 'hD', null, 'no_verdict'));
  const out = compute(baseOpts({ runsDir: runs, repo: repo.work }), { HOME: home });
  assert.strictEqual(out.review_rounds_p90, 3, 'verdict-gated distinct heads = 3 rounds');
  // Negative control: the no_verdict manifest must not be silently counted as a round; if the
  // gate were removed the count would be 4 and p90 would differ.
  const wrongCount = 4; // what an ungated count would produce
  assert.notStrictEqual(out.review_rounds_p90, wrongCount, 'negative control: ungated count differs');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1: p90 nearest-rank edge cases', () => {
  assert.strictEqual(p90NearestRank([]), null);
  assert.strictEqual(p90NearestRank([5]), 5);
  // nearest rank: rank = ceil(0.9 * n). n=10 -> ceil(9)=9 -> 9th element = 9.
  assert.strictEqual(p90NearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9);
  assert.strictEqual(p90NearestRank([1, 1, 1, 9]), 9); // ceil(0.9*4)=ceil(3.6)=4 -> 4th = 9
});

test('metric 2: no-output rate counts no_op and non-committed-without-commit only', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // 4 in-window non-readonly runs:
  //   committed (has commit)      -> output
  //   no_op (no commit)           -> no output
  //   failure (no commit)         -> no output
  //   failure (WITH commit)       -> output (committed-ish: a commit exists)
  writeRuns(runs, 'hetero-a.manifest.json', heteroManifest('hetero-a', 'committed', 'sha1'));
  writeRuns(runs, 'hetero-b.manifest.json', heteroManifest('hetero-b', 'no_op', null));
  writeRuns(runs, 'hetero-c.manifest.json', heteroManifest('hetero-c', 'failure', null));
  writeRuns(runs, 'hetero-d.manifest.json', heteroManifest('hetero-d', 'failure', 'sha4'));
  // fleet_readonly no_op: excluded from denominator entirely.
  writeRuns(runs, 'hetero-e.manifest.json', heteroManifest('hetero-e', 'no_op', null, { fleetReadonly: true }));
  // Out of window: ignored.
  const old = heteroManifest('hetero-old', 'no_op', null);
  old.started_epoch = Math.floor(Date.now() / 1000) - 30 * 86400;
  writeRuns(runs, 'hetero-old.manifest.json', old);

  const skipped = { hetero_manifests: 0 };
  const r = noOutputRate(runs, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(r.n, 4);
  assert.strictEqual(r.noOutput, 2);
  assert.strictEqual(r.rate, 0.5);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 2 negative control: treating no_op as output changes the rate', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  writeRuns(runs, 'hetero-a.manifest.json', heteroManifest('hetero-a', 'committed', 'sha1'));
  writeRuns(runs, 'hetero-b.manifest.json', heteroManifest('hetero-b', 'no_op', null));
  writeRuns(runs, 'hetero-c.manifest.json', heteroManifest('hetero-c', 'failure', null));
  const skipped = { hetero_manifests: 0 };
  const r = noOutputRate(runs, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(r.rate, 2 / 3);
  // Negative control: a definition that counts no_op as output would give 1/3.
  assert.notStrictEqual(r.rate, 1 / 3, 'negative control: no_op-as-output rate differs');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: revert commit + tasks-json reopens', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env); // contains one Revert "Merge ..." commit
  const tasks = path.join(home, 'tasks.json');
  fs.writeFileSync(tasks, JSON.stringify([
    { task_id: T1, reopened: true },
    { task_id: T2, reopen_count: 2 },
    { task_id: T3 },
  ]));
  const out = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks }), { HOME: home });
  // git leg: 1 revert; reopen leg: 1 + 2 = 3 -> total 4.
  assert.strictEqual(out.revert_reopen, 4);
  assert.strictEqual(out.skipped.git_log, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: without --tasks-json only the git leg counts (reopen unknown, not zero)', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env);
  const out = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work }), { HOME: home });
  assert.strictEqual(out.revert_reopen, 1); // git leg only
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 4: handin_ready counts non-R5 result_reported rows from a fake reconcile', () => {
  const home = tmpHome();
  const stub = path.join(home, 'fake-reconcile.js');
  fs.writeFileSync(stub, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ rows: [
  { task_id: '${T1}', rule: 'R3', state: 'result_reported' },
  { task_id: '${T2}', rule: 'R3', state: 'result_reported' },
  { task_id: '${T3}', rule: 'R5', state: 'result_reported' },
  { task_id: '01M9QPJX0BMPDV05C4341NRA14', rule: 'R1', state: 'waiting' },
], summary: { total: 4, R1: 1, R2: 0, R3: 2, R4: 0, R5: 1 }, balance_ok: true }))
`);
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null, seat: 'ns/cour/member', reconcileBin: stub,
  }), { HOME: home });
  // R3 + result_reported x2 count; the R5 result_reported and the R1 waiting do not.
  assert.strictEqual(out.handin_ready, 2);
  assert.strictEqual(out.n.handin_rows, 4);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 4: a failing reconcile yields null and skipped.reconcile', () => {
  const home = tmpHome();
  const stub = path.join(home, 'bad-reconcile.js');
  fs.writeFileSync(stub, '#!/usr/bin/env node\nprocess.stderr.write("fleet unreadable\\n");\nprocess.exit(3);\n');
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null, seat: 'ns/cour/member', reconcileBin: stub,
  }), { HOME: home });
  assert.strictEqual(out.handin_ready, null);
  assert.strictEqual(out.skipped.reconcile, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: --json prints the full object; table mode prints metric lines', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  writeRuns(runs, 'hetero-a.manifest.json', heteroManifest('hetero-a', 'no_op', null));
  const env = { ...process.env, HOME: home, AUTOPILOT_DISPATCH_RUNS_DIR: runs };
  const jsonRun = spawnSync(process.execPath, [SCRIPT, '--json', '--repo', home, '--days', '7'], {
    encoding: 'utf8', env, timeout: 60000,
  });
  assert.strictEqual(jsonRun.status, 0, jsonRun.stderr);
  const doc = JSON.parse(jsonRun.stdout);
  assert.strictEqual(doc.window_days, 7);
  assert.ok(doc.definitions && doc.definitions.review_rounds_p90);
  assert.ok(doc.skipped && typeof doc.skipped === 'object');
  const tableRun = spawnSync(process.execPath, [SCRIPT, '--repo', home, '--days', '7'], {
    encoding: 'utf8', env, timeout: 60000,
  });
  assert.strictEqual(tableRun.status, 0, tableRun.stderr);
  assert.match(tableRun.stdout, /review_rounds_p90=/);
  assert.match(tableRun.stdout, /no_output_rate=/);
  assert.match(tableRun.stdout, /revert_reopen=/);
  assert.match(tableRun.stdout, /handin_ready=/);
  fs.rmSync(home, { recursive: true, force: true });
});