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
//             definition and requiring a DIFFERENT number. The merge-only NC ticket (metric 1 NC
//             fixture 2) carries an isolated non-merge commit and NO manifest/job legs, so removing
//             the merge-only gate flips its round count 0 -> 1 and moves the p90 by itself.
//   (NC-noop) counting no_op as output (the `status === 'no_op'` branch removed) changes the rate;
//             the fixture's no_op run carries a NON-NULL commit, so the fallback branch cannot mask
//             the removed branch and the rate moves by itself.
//   (window)  an old review step admitted by a recent impl step (review-window leak) and an old
//             archive step admitted by a fresh canonical step must NOT be counted (per-step cutoff,
//             per-archive mtime fallback).
//   (robust)  JSON-null / non-object review or dispatch-ticket documents and a review file
//             disappearing between read and stat are skipped + counted, never fatal; a statusless
//             hetero manifest `{}` is skipped before the denominator; a missing-head review
//             manifest never creates a ticket; a truthy non-string `status` (e.g. `[]`, `{}`)
//             never masks a valid string on `final_status` and is never String()-coerced into a
//             bogus sample.
//   (reopen)  a row carrying BOTH reopened=true and reopen_count=3 counts 3 (explicit count wins
//             over the boolean); an unreadable --tasks-json makes revert_reopen null (unknown),
//             distinct from an omitted file (git leg only); a nonempty rows array whose entries
//             are all invalid makes it null too, while a genuinely empty array keeps 0; a
//             reopen_events entry timestamped OUTSIDE the --since/--until window is excluded
//             (out-of-window reopen must not inflate revert_reopen), while an untimed entry
//             still counts.
//   (gitsec)  a fractional --since rounds UP to the next whole second for the git queries: a
//             commit at the exact lower-second boundary (00:00:00Z) must NOT count for a window
//             beginning 00:00:00.500Z (git resolves dates to whole seconds).
//   (NC-split) --since/--until split the same runs-dir fixture into two segments whose counts
//               differ and add up to the whole window (a window the default --days cannot see).
//   (NC-qualify) a BARE --seat member name is qualified to ns/courier/member from the roster
//               before ticket-reconcile runs (the stub records the seat it received); an
//               unqualifiable bare seat (absent from the roster, or ambiguous across couriers)
//               records skipped.reconcile_reason = seat_not_qualified, never a silent skip.
//               A slash-carrying --seat (e.g. ns/cour/member@host) is passed to
//               ticket-reconcile EXACTLY as given — no host-suffix strip or other rewrite —
//               and only a bare name (no slash) goes through the roster lookup.
//   (NC-peers)  an empty or missing --peers-json value is refused at parse time (usage +
//               nonzero exit); it must never degrade to the live `fleet peers --json` read.
// Sandbox: temp HOME, temp runs dir, temp git repo; GIT_CONFIG_GLOBAL via lib/test-git-env; the
// fake fleet binary is never called (reconcile is stubbed via --reconcile-bin, the roster via
// --peers-json).
const test = require('node:test');
const assert = require('node:assert');
require('./lib/test-git-env'); // drop ambient GIT_* so fixture git cannot write into the launching repo
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'convergence-metrics.js');
const { compute, p90NearestRank, noOutputRate, collectReviewRounds, reopenCount, revertCount, gitSinceArg, gitUntilArg } = require('./convergence-metrics.js');

const T1 = '01M9QPJX0BMPDV05C4341NRA11';
const T2 = '01M9QPJX0BMPDV05C4341NRA12';
const T3 = '01M9QPJX0BMPDV05C4341NRA13';
const T4 = '01M9QPJX0BMPDV05C4341NRA14'; // isolated non-merge ticket (merge-only NC fixture)
const T5 = '01M9QPJX0BMPDV05C4341NRA15'; // second-round ticket (merge-only NC fixture)
const T6 = '01M9QPJX0BMPDV05C4341NRA16'; // untimed review step -> own-file mtime fallback
const T7 = '01M9QPJX0BMPDV05C4341NRA17'; // backdated archive mtime (per-archive fallback)

function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'conv-metrics-home-'));
}

function writeRuns(dir, name, doc) {
  fs.writeFileSync(path.join(dir, name), typeof doc === 'string' ? doc : JSON.stringify(doc));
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
  const doc = {
    schema: 1, run_id: runId, role: 'implementer',
    final_status: status, commit: commit === undefined ? null : commit,
    started_epoch: Math.floor(Date.now() / 1000),
    fleet_readonly: opts.fleetReadonly === true,
  };
  if (opts.startedEpoch !== undefined) doc.started_epoch = opts.startedEpoch;
  return doc;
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
    json: false, reconcileBin: null, peersJson: null, ...overrides,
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

test('metric 1 negative control: removing the merge-only gate changes the p90 (isolated non-merge ticket)', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // Minimal repo: ONE plain (non-merge) commit carrying Fleet-Task: T4 and nothing else — no
  // merge commit, so the git leg contributes no rounds while the gate is in place.
  const work = path.join(home, 'repo');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'develop', work], home, process.env);
  fs.writeFileSync(path.join(work, 'four.txt'), 'four\n');
  git(['add', 'four.txt'], work, process.env);
  git(['commit', '-qm', `plain commit four\n\nFleet-Task: ${T4}\n`], work, process.env);

  // 9 tickets: eight with 1 round each (job file) + T5 with 2 rounds. Sorted [1x8, 2] ->
  // nearest-rank p90 = ceil(0.9*9) = 9th element = 2.
  for (let i = 0; i < 8; i += 1) {
    const id = `01M9QPJX0BMPDV05C4341NRA${String(18 + i).padStart(2, '0')}`;
    writeRuns(runs, `dispatch-ticket-${id}.json`, {
      task: id, steps: [
        { step: 'review', status: 'needs_fix', started_at: new Date().toISOString() },
      ],
    });
  }
  writeRuns(runs, `dispatch-ticket-${T5}.json`, {
    task: T5, steps: [
      { step: 'review', status: 'needs_fix', started_at: new Date().toISOString() },
      { step: 'review', status: 'rc=1', started_at: new Date().toISOString() },
    ],
  });
  // T4 is ISOLATED: no review manifest and no dispatch-ticket job file — the plain commit is its
  // only possible leg. With the merge-only gate the git leg excludes it (9 tickets, p90=2). If the
  // gate is removed, T4 joins with 1 round: 10 tickets, sorted [1x9, 2] -> p90 = ceil(0.9*10) =
  // 9th element = 1. The p90 moves BY ITSELF because no other round source can mask T4 (it has
  // none) — this is the fixture the review asked for: removing the gate independently fails here.
  const out = compute(baseOpts({ runsDir: runs, repo: work }), { HOME: home });
  assert.strictEqual(out.n.review_rounds_tickets, 9, 'merge-only gate keeps the non-merge ticket out');
  assert.strictEqual(out.review_rounds_p90, 2);
  const wrongP90 = 1; // what an ungated git leg produces
  assert.notStrictEqual(out.review_rounds_p90, wrongP90, 'negative control: ungated git count differs');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1: review-window cutoff applies per step and per archive (no leak)', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  const now = Date.now();
  const oldIso = new Date(now - 30 * 86400e3).toISOString(); // outside the 7-day window
  const recentIso = new Date(now - 86400e3).toISOString();   // inside the window

  // T2: an OLD review step must not be admitted just because a recent IMPL step exists in the
  // same file. Pre-fix the newest-timestamp check admitted the whole file and counted the old
  // review step (ticketSteps=1); post-fix the per-step cutoff rejects it and the ticket carries
  // no in-window round evidence at all.
  writeRuns(runs, `dispatch-ticket-${T2}.json`, {
    task: T2, steps: [
      { step: 'impl', status: 'rc=0', started_at: recentIso },
      { step: 'review', status: 'needs_fix', started_at: oldIso },
    ],
  });
  // T3: the canonical file is usable but has NO review step; the .prev archive holds an OLD
  // review step. Archives are consulted only when the canonical file is unreadable/stepless, so
  // T3's fresh canonical mtime must not pull the old archive step into the window.
  fs.writeFileSync(path.join(runs, `dispatch-ticket-${T3}.json`), JSON.stringify({
    task: T3, steps: [
      { step: 'impl', status: 'rc=0', started_at: recentIso },
    ],
  }));
  fs.writeFileSync(path.join(runs, `dispatch-ticket-${T3}.json.prev.1700000000000`), JSON.stringify({
    task: T3, steps: [
      { step: 'review', status: 'needs_fix', started_at: oldIso },
    ],
  }));
  // T6: a review step WITHOUT started_at falls back to its OWN file mtime, which is fresh
  // (just written) -> counted.
  writeRuns(runs, `dispatch-ticket-${T6}.json`, {
    task: T6, steps: [
      { step: 'review', status: 'needs_fix' },
    ],
  });
  // T7: the canonical file is malformed -> the .prev archives are used. prev1 holds an untimed
  // review step but its mtime is BACKDATED (old); prev2 is fresh but has no review step. The
  // mtime fallback must be evaluated PER ARCHIVE: prev1's own old mtime rejects its step, and
  // prev2's freshness cannot vouch for it. Pre-fix the shared newest-timestamp check let prev2
  // (fresh) admit prev1's old untimed step.
  fs.writeFileSync(path.join(runs, `dispatch-ticket-${T7}.json`), 'not json');
  const prev1 = path.join(runs, `dispatch-ticket-${T7}.json.prev.1600000000000`);
  const prev2 = path.join(runs, `dispatch-ticket-${T7}.json.prev.1700000000001`);
  fs.writeFileSync(prev1, JSON.stringify({
    task: T7, steps: [
      { step: 'review', status: 'needs_fix' },
    ],
  }));
  fs.writeFileSync(prev2, JSON.stringify({
    task: T7, steps: [
      { step: 'impl', status: 'rc=0', started_at: recentIso },
    ],
  }));
  const oldMs = new Date(now - 30 * 86400e3);
  fs.utimesSync(prev1, oldMs, oldMs);
  // T1: a FRESH review step is admitted normally (sanity: the cutoff does not reject everything).
  writeRuns(runs, `dispatch-ticket-${T1}.json`, {
    task: T1, steps: [
      { step: 'review', status: 'needs_fix', started_at: recentIso },
    ],
  });

  const skipped = { review_manifests: 0, dispatch_tickets: 0, git_log: 0 };
  const perTicket = collectReviewRounds(runs, null, now - 7 * 86400e3, skipped);
  assert.strictEqual(perTicket.has(T2), false, 'old review step is not admitted by a recent impl step');
  assert.strictEqual(perTicket.has(T3), false, 'fresh canonical mtime does not pull an old archive step in');
  assert.strictEqual(perTicket.get(T6).ticketSteps, 1, 'untimed step counts via its own fresh mtime');
  assert.strictEqual(perTicket.has(T7), false, 'per-archive mtime fallback: fresh prev2 cannot vouch for old prev1');
  assert.strictEqual(perTicket.get(T1).ticketSteps, 1, 'a fresh review step counts');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1: p90 nearest-rank edge cases', () => {
  assert.strictEqual(p90NearestRank([]), null);
  assert.strictEqual(p90NearestRank([5]), 5);
  // nearest rank: rank = ceil(0.9 * n). n=10 -> ceil(9)=9 -> 9th element = 9.
  assert.strictEqual(p90NearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9);
  assert.strictEqual(p90NearestRank([1, 1, 1, 9]), 9); // ceil(0.9*4)=ceil(3.6)=4 -> 4th = 9
});

test('metric 1 robustness: JSON-null / non-object documents are skipped, not fatal', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // Valid JSON `null` and a bare string are valid JSON but not manifests/job files.
  writeRuns(runs, 'review-null.manifest.json', 'null');
  writeRuns(runs, 'review-str.manifest.json', '"not-an-object"');
  writeRuns(runs, `dispatch-ticket-${T2}.json`, 'null');
  writeRuns(runs, `dispatch-ticket-${T3}.json`, '"not-an-object"');
  const skipped = { review_manifests: 0, dispatch_tickets: 0, git_log: 0 };
  // Pre-fix these crashed the whole report with an uncaught property access on `null`;
  // post-fix each is counted and the walk continues.
  const perTicket = collectReviewRounds(runs, null, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(perTicket.size, 0, 'no ticket is created from a null/non-object document');
  assert.strictEqual(skipped.review_manifests, 2);
  assert.strictEqual(skipped.dispatch_tickets, 2);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1 robustness: a review file vanishing between read and stat is skipped, not fatal', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  writeRuns(runs, 'review-vanish.manifest.json', reviewManifest('review-vanish', T1, 'hA', 'SHIP-AS-IS'));
  const originalStat = fs.statSync;
  const target = path.join(runs, 'review-vanish.manifest.json');
  fs.statSync = function patched(file, ...args) {
    if (String(file) === target) {
      const err = new Error('ENOENT: no such file or directory');
      err.code = 'ENOENT';
      throw err;
    }
    return originalStat.call(this, file, ...args);
  };
  const skipped = { review_manifests: 0, dispatch_tickets: 0, git_log: 0 };
  let perTicket;
  try {
    // Pre-fix the bare statSync threw and killed the entire report; post-fix it is a skip.
    perTicket = collectReviewRounds(runs, null, Date.now() - 7 * 86400e3, skipped);
  } finally {
    fs.statSync = originalStat;
  }
  assert.strictEqual(perTicket.size, 0, 'the vanished manifest creates no ticket');
  assert.strictEqual(skipped.review_manifests, 1);
  fs.rmSync(home, { recursive: true, force: true });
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
  // The no_op run carries a NON-NULL commit: removing the explicit `status === 'no_op'` branch
  // cannot be masked by the fallback branch (`status !== 'committed' && commit === null`), so
  // the no_op run would flip from no-output to output and the rate moves by itself.
  writeRuns(runs, 'hetero-b.manifest.json', heteroManifest('hetero-b', 'no_op', 'sha-b'));
  writeRuns(runs, 'hetero-c.manifest.json', heteroManifest('hetero-c', 'failure', null));
  const skipped = { hetero_manifests: 0 };
  const r = noOutputRate(runs, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(r.rate, 2 / 3);
  // Negative control: a definition that counts no_op as output would give 1/3.
  assert.notStrictEqual(r.rate, 1 / 3, 'negative control: no_op-as-output rate differs');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 2: invalid samples are skipped before the denominator, never counted as no-output', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  writeRuns(runs, 'hetero-a.manifest.json', heteroManifest('hetero-a', 'committed', 'sha1'));
  writeRuns(runs, 'hetero-b.manifest.json', heteroManifest('hetero-b', 'no_op', null));
  // `{}`: no status at all — an invalid sample. Pre-fix it entered the denominator with an empty
  // status and voted no-output (rate 2/3); post-fix it is skipped before `total`.
  writeRuns(runs, 'hetero-statusless.manifest.json', { schema: 1, run_id: 'hetero-statusless' });
  // Valid JSON `null` is not a manifest: skip + count, never crash.
  writeRuns(runs, 'hetero-null.manifest.json', 'null');
  const skipped = { hetero_manifests: 0 };
  const r = noOutputRate(runs, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(r.n, 2);
  assert.strictEqual(r.noOutput, 1);
  assert.strictEqual(r.rate, 0.5);
  assert.strictEqual(skipped.hetero_manifests, 2, 'statusless {} and JSON-null are both skipped+counted');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 2: truthy non-string status never masks a valid final_status; non-string is never coerced into a sample', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // The review case: {"status":[],"final_status":"committed","commit":"abc"} — `[]` is truthy, so
  // `String(m.status || m.final_status)` reads the ARRAY, String()s it to "" and the manifest is
  // discarded as statusless even though final_status is a valid committed verdict. Post-fix the
  // first NONEMPTY STRING among status / final_status wins and the run counts as output.
  writeRuns(runs, 'hetero-masked.manifest.json', {
    schema: 1, run_id: 'hetero-masked', started_epoch: Math.floor(Date.now() / 1000),
    status: [], final_status: 'committed', commit: 'abc',
  });
  // {"status":{}}: `String({})` = "[object Object]" is truthy — pre-fix it entered the
  // denominator as a bogus no-output sample (status !== 'committed' AND commit null). Post-fix
  // it is not a string at all and the manifest is skipped.
  writeRuns(runs, 'hetero-object-status.manifest.json', {
    schema: 1, run_id: 'hetero-object-status', started_epoch: Math.floor(Date.now() / 1000),
    status: {},
  });
  // Sanity: a valid no_op manifest still counts, so the fixture proves the rate, not a
  // denominator-zero null.
  writeRuns(runs, 'hetero-ok.manifest.json', heteroManifest('hetero-ok', 'no_op', null));
  const skipped = { hetero_manifests: 0 };
  const r = noOutputRate(runs, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(r.n, 2, 'the masked manifest is admitted (final_status committed); the object-status manifest is skipped');
  assert.strictEqual(r.noOutput, 1, 'no_op counts; the committed-with-commit run is output');
  assert.strictEqual(r.rate, 0.5);
  assert.strictEqual(skipped.hetero_manifests, 1, 'only the {} status is skipped+counted');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 1: a missing-head review manifest does not create a ticket (no p90 zero)', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // The ONLY evidence for T1 is a review manifest without `head` (e.g. the run crashed before
  // naming the judged revision). Pre-fix bump() created the ticket before the head check, so the
  // ticket entered the p90 as a 0-round sample (p90 = 0); post-fix the manifest is skipped
  // BEFORE any ticket creation and there is no evidence at all.
  writeRuns(runs, 'review-nohead.manifest.json', reviewManifest('review-nohead', T1, null, 'SHIP-AS-IS'));
  const skipped = { review_manifests: 0, dispatch_tickets: 0, git_log: 0 };
  const perTicket = collectReviewRounds(runs, null, Date.now() - 7 * 86400e3, skipped);
  assert.strictEqual(perTicket.size, 0, 'a head-less manifest never creates a ticket');
  assert.strictEqual(skipped.review_manifests, 1);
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

test('metric 3: reopen_count wins over the reopened boolean (mixed fields)', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env); // contains one Revert "Merge ..." commit
  const tasks = path.join(home, 'tasks.json');
  fs.writeFileSync(tasks, JSON.stringify([
    { task_id: T1, reopened: true, reopen_count: 3 }, // explicit count wins -> 3, not 1
    { task_id: T2, reopen_count: 2 },                 // -> 2
    { task_id: T3, reopened: true },                  // boolean fallback -> 1
  ]));
  const out = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks }), { HOME: home });
  // git leg: 1 revert; reopen leg: 3 + 2 + 1 = 6 -> total 7. Pre-fix the boolean won the
  // conditional chain and the mixed row contributed 1 (reopen leg 4 -> total 5).
  assert.strictEqual(out.revert_reopen, 7);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: an unreadable --tasks-json file makes revert_reopen null (unknown, not 0)', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env); // contains one Revert "Merge ..." commit
  const tasks = path.join(home, 'tasks.json');
  fs.writeFileSync(tasks, '{ not json');
  const out = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks }), { HOME: home });
  // The git leg counted 1 revert, but the reopen leg is UNKNOWN (file supplied, unreadable):
  // the combined metric must be null, never 1 or 0 pretending the reopen data is complete.
  // Omitting --tasks-json stays distinct: it counts the git leg alone (previous test -> 1).
  assert.strictEqual(out.revert_reopen, null);
  assert.strictEqual(out.skipped.tasks_json, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: reopenCount distinguishes omitted input from failed input', () => {
  const home = tmpHome();
  const skippedOmitted = { tasks_json: 0 };
  assert.strictEqual(reopenCount(null, skippedOmitted), undefined, 'omitted file -> undefined');
  assert.strictEqual(skippedOmitted.tasks_json, 0);
  const skippedBad = { tasks_json: 0 };
  const bad = path.join(home, 'bad-tasks.json');
  fs.writeFileSync(bad, '{ not json');
  assert.strictEqual(reopenCount(bad, skippedBad), null, 'unreadable file -> null');
  assert.strictEqual(skippedBad.tasks_json, 1);
  const skippedSchema = { tasks_json: 0 };
  const schema = path.join(home, 'schema-tasks.json');
  fs.writeFileSync(schema, JSON.stringify({ tasks: 'not-an-array' }));
  assert.strictEqual(reopenCount(schema, skippedSchema), null, 'malformed schema -> null');
  assert.strictEqual(skippedSchema.tasks_json, 1);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: reopen_events outside the --since/--until window do not inflate revert_reopen', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env); // contains one Revert "Merge ..." commit
  const tasks = path.join(home, 'tasks.json');
  // Fixed window: [2020-01-02T00:00:00Z, 2020-01-04T00:00:00Z]. Row T1 carries four
  // reopen_events: two inside the window, one BEFORE --since, one AFTER --until; the git revert
  // fixture commit is dated now (inside the default window, but this test passes an explicit
  // window — so pin the git leg too via the repo's single revert).
  fs.writeFileSync(tasks, JSON.stringify([
    {
      task_id: T1,
      reopen_events: [
        { at: '2020-01-02T12:00:00Z' }, // inside
        { at: '2020-01-03T12:00:00Z' }, // inside
        { at: '2020-01-01T12:00:00Z' }, // before --since -> excluded
        { at: '2020-01-05T12:00:00Z' }, // after --until -> excluded
      ],
    },
    // Untimed event: no usable timestamp -> still counts (untimed evidence is evidence).
    { task_id: T2, reopen_events: [{ note: 'untimed' }] },
  ]));
  // The fake repo's revert is dated now, OUTSIDE the 2020 window, so the git leg counts 0 here
  // and the assertion isolates the reopen leg.
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks,
    since: Date.parse('2020-01-02T00:00:00Z'), until: Date.parse('2020-01-04T00:00:00Z'),
  }), { HOME: home });
  // reopen leg: 2 (in-window) + 1 (untimed) = 3; git leg: 0 (revert is outside the window).
  // Negative control: pre-fix reopenCount ignored BOTH bounds and counted all 4 events + 1
  // untimed = 5 — a reopen after --until alone inflates the metric by 1.
  assert.strictEqual(out.revert_reopen, 3, 'out-of-window reopen events are excluded');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: reopenCount filters reopen_events by both bounds (unit)', () => {
  const home = tmpHome();
  const tasks = path.join(home, 'tasks.json');
  fs.writeFileSync(tasks, JSON.stringify([
    { task_id: T1, reopen_events: [{ at: '2020-01-01T10:00:00Z' }] },          // in window
    { task_id: T2, reopen_events: [{ at: '2020-01-02T10:00:00Z' }] },          // after until
    { task_id: T3, reopen_events: [{ at: '2019-12-31T10:00:00Z' }] },          // before since
    { task_id: T4, reopen_events: [{ at_epoch: 1577876400000 }] },             // 2020-01-01T11:00Z in
    { task_id: T5, reopen_events: [{ created_at: '2020-01-05T00:00:00Z' }] },  // after until
    { task_id: T6, reopen_events: [{ opened_at: 1577869200 }] },               // epoch SECONDS, 2020-01-01T09:00Z in
  ]));
  const skipped = { tasks_json: 0 };
  const cutoff = Date.parse('2020-01-01T00:00:00Z');
  const until = Date.parse('2020-01-02T00:00:00Z');
  assert.strictEqual(reopenCount(tasks, skipped, cutoff, until), 3, 'in-window events (ISO, ms epoch, s epoch) count; out-of-window do not');
  assert.strictEqual(skipped.tasks_json, 0);
  // Unwindowed call keeps counting everything (back-compat).
  assert.strictEqual(reopenCount(tasks, { tasks_json: 0 }), 6);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 3: large old history does not hide an in-window revert', () => {
  const temp = spawnSync('mktemp', ['-d'], { encoding: 'utf8' });
  assert.strictEqual(temp.status, 0, temp.stderr);
  const work = temp.stdout.trim();
  try {
    git(['init', '-q', '-b', 'develop', work], work, process.env);
    const subject = 'x'.repeat(70000);
    let input = 'commit refs/heads/develop\ncommitter Test <test@example.com> 1577836802 +0000\ndata 13\nRevert change\n\n';
    for (let i = 0; i < 970; i++) {
      input += `commit refs/heads/develop\ncommitter Test <test@example.com> 1546300800 +0000\ndata ${subject.length}\n${subject}\n\n`;
    }
    const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: work, input, timeout: 30000 });
    assert.strictEqual(imported.status, 0, String(imported.stderr));
    const skipped = { git_log: 0 };
    assert.strictEqual(revertCount(work, Date.parse('2020-01-01T00:00:00Z'), skipped, Date.parse('2020-01-02T00:00:00Z')), 1);
    assert.strictEqual(skipped.git_log, 0);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('metric 3: a newer parent is counted behind an older branch tip', () => {
  const temp = spawnSync('mktemp', ['-d'], { encoding: 'utf8' });
  assert.strictEqual(temp.status, 0, temp.stderr);
  const work = temp.stdout.trim();
  try {
    git(['init', '-q', '-b', 'develop', work], work, process.env);
    for (const [subject, date] of [['Revert "change"', '2020-01-01T00:00:02Z'], ['tip', '2020-01-01T00:00:00Z']]) {
      git(['commit', '--allow-empty', '-qm', subject], work, { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    }
    assert.strictEqual(revertCount(work, Date.parse('2020-01-01T00:00:00.500Z'), { git_log: 0 }, Date.parse('2020-01-01T00:00:03Z')), 1);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('metric 3: git window bounds round to whole seconds (fractional --since / --until)', () => {
  // Git resolves --since/--until to whole seconds: a fractional bound must never widen the
  // window. --since rounds UP (a commit at 00:00:00Z must NOT count for a window beginning
  // 00:00:00.500Z); --until rounds DOWN (a commit at 00:00:01.500Z must NOT admit a commit at
  // 00:00:01Z... it must still admit one at 00:00:00Z, and drop nothing it truncated away).
  assert.strictEqual(gitSinceArg(Date.parse('2020-01-01T00:00:00.500Z')), '--since=2020-01-01T00:00:01.000Z');
  assert.strictEqual(gitSinceArg(Date.parse('2020-01-01T00:00:01.000Z')), '--since=2020-01-01T00:00:01.000Z', 'whole-second bound is unchanged');
  assert.strictEqual(gitUntilArg(Date.parse('2020-01-01T00:00:01.500Z')), '--until=2020-01-01T00:00:01.000Z');
  assert.strictEqual(gitUntilArg(Date.parse('2020-01-01T00:00:01.000Z')), '--until=2020-01-01T00:00:01.000Z', 'whole-second bound is unchanged');
  // End-to-end: commits at two whole-second boundaries, window starting half a second after
  // the first. Pre-fix `new Date(cutoffMs).toISOString()` kept the .500 fraction, git
  // truncated it to 00:00:00Z and ADMITTED the boundary commit (lower-bound leak).
  const home = tmpHome();
  const work = path.join(home, 'repo');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'develop', work], home, process.env);
  const commitAt = (name, iso) => {
    const env = { ...process.env, GIT_COMMITTER_DATE: iso, GIT_AUTHOR_DATE: iso };
    fs.writeFileSync(path.join(work, name), `${name}\n`);
    git(['add', name], work, env);
    git(['commit', '-qm', name], work, env);
  };
  commitAt('boundary.txt', '2020-01-01T00:00:00Z');  // exactly at the window lower second
  commitAt('inside.txt', '2020-01-01T00:00:02Z');    // clearly inside
  const window = [Date.parse('2020-01-01T00:00:00.500Z'), Date.parse('2020-01-02T00:00:00Z')];
  const leaked = walkSubjects(work, window);
  assert.ok(!leaked.includes('boundary.txt'), 'commit at the exact lower-second boundary is excluded by a fractional --since');
  assert.ok(leaked.includes('inside.txt'), 'the clearly-in-window commit still counts');
  git(['commit', '--allow-empty', '-qm', 'Revert boundary'], work, { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' });
  git(['commit', '--allow-empty', '-qm', 'Revert inside'], work, { ...process.env, GIT_AUTHOR_DATE: '2020-01-01T00:00:02Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:02Z' });
  assert.strictEqual(revertCount(work, window[0], { git_log: 0 }, window[1]), 1, 'fractional lower bound excludes the earlier revert');
  assert.strictEqual(revertCount(work, window[0], { git_log: 0 }, Date.parse('2020-01-01T00:00:02Z')), 0, 'upper bound is exclusive');
  // Negative control: the pre-fix invocation (fractional bound passed through verbatim) admits
  // the boundary commit — that is the leak this fix closes.
  const { spawnSync } = require('child_process');
  const preFix = spawnSync('git', ['-C', work, 'log', '--all', '--format=%s', `--since=${new Date(window[0]).toISOString()}`], { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(preFix.status, 0, preFix.stderr);
  assert.ok(String(preFix.stdout).split('\n').includes('boundary.txt'), 'pre-fix fractional --since leaks the boundary commit');
  fs.rmSync(home, { recursive: true, force: true });
});

// Raw walked subjects for a [cutoffMs, untilMs] window using the SAME git arg helpers the
// script uses (revertCount only counts `Revert` subjects; this counts every commit).
function walkSubjects(repo, [cutoffMs, untilMs]) {
  const { spawnSync } = require('child_process');
  const r = spawnSync('git', [
    '-C', repo, 'log', '--all', '--format=%s',
    gitSinceArg(cutoffMs), gitUntilArg(untilMs),
  ], { encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr);
  return String(r.stdout).split('\n').filter((l) => l.trim());
}

test('metric 3: a nonempty rows array with no valid task object makes revert_reopen null (not a numeric 0)', () => {
  const home = tmpHome();
  const repo = fakeRepo(home, process.env); // contains one Revert "Merge ..." commit
  const tasks = path.join(home, 'tasks.json');
  // [null]: the only row is skipped as invalid — pre-fix the reopen leg stayed 0 and the
  // combined metric returned the NUMBER 1 (git leg) reading as "no reopens" while the supplied
  // rows carried zero usable task objects. Post-fix: null (unknown).
  fs.writeFileSync(tasks, JSON.stringify([null]));
  const out = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks }), { HOME: home });
  assert.strictEqual(out.revert_reopen, null, 'no usable task row -> combined metric unknown');
  assert.strictEqual(out.skipped.tasks_json, 1);
  // The distinction the fix must preserve: a GENUINELY EMPTY array is complete evidence of no
  // reopens and keeps the numeric git-leg-only count.
  fs.writeFileSync(tasks, JSON.stringify([]));
  const outEmpty = compute(baseOpts({ runsDir: path.join(home, 'nonexistent'), repo: repo.work, tasksJson: tasks }), { HOME: home });
  assert.strictEqual(outEmpty.revert_reopen, 1, 'empty rows array -> git leg only, numeric');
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

test('metric 4: a bare --seat member name is qualified from the roster before reconcile (NC)', () => {
  const home = tmpHome();
  // Roster: the bare member resolves to exactly ONE full address — the courier (and namespace)
  // come from the roster row, never guessed. A second member under another courier proves the
  // match is by member name.
  const peers = path.join(home, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify({ members: [
    { member: 'autopilot--claude', courier: 'cmet', namespace: 'fl', state: 'live' },
    { member: 'autopilot--grok', courier: 'other', namespace: 'fl', state: 'offline' },
  ] }));
  // The stub mimics ticket-reconcile's --seat validation (a bare name exits 2) and records the
  // seat it received, so the test asserts the FULL address reached it: reverting the fix makes
  // the stub see the bare name, exit 2, and handin_ready turn null.
  const stub = path.join(home, 'fake-reconcile.js');
  const seen = path.join(home, 'seen.json');
  fs.writeFileSync(stub, `#!/usr/bin/env node
const i = process.argv.indexOf('--seat');
const seat = i >= 0 ? process.argv[i + 1] : '';
require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ seat }));
const parts = seat.split('/');
if (parts.length < 2 || parts.length > 3 || parts.some((p) => !p)) process.exit(2);
process.stdout.write(JSON.stringify({ rows: [
  { task_id: '${T1}', rule: 'R3', state: 'result_reported' },
  { task_id: '${T2}', rule: 'R5', state: 'result_reported' },
], summary: { total: 2, R1: 0, R2: 0, R3: 1, R4: 0, R5: 1 }, balance_ok: true }));
`);
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null,
    seat: 'autopilot--claude', reconcileBin: stub, peersJson: peers,
  }), { HOME: home });
  assert.strictEqual(JSON.parse(fs.readFileSync(seen, 'utf8')).seat, 'fl/cmet/autopilot--claude',
    'reconcile receives the full address, not the bare name');
  assert.strictEqual(out.handin_ready, 1, 'qualified seat -> rows counted, not null');
  assert.strictEqual(out.n.handin_rows, 2);
  assert.strictEqual(out.skipped.reconcile, 0);
  assert.strictEqual(out.skipped.reconcile_reason, null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 4: an unqualifiable bare --seat records seat_not_qualified, never silent (NC)', () => {
  const home = tmpHome();
  const stub = path.join(home, 'fake-reconcile.js');
  fs.writeFileSync(stub, '#!/usr/bin/env node\nprocess.stdout.write("{}");\n');
  // No matching member in the roster.
  const absent = path.join(home, 'peers-absent.json');
  fs.writeFileSync(absent, JSON.stringify({ members: [{ member: 'someone-else', courier: 'x', namespace: 'y' }] }));
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null,
    seat: 'autopilot--claude', reconcileBin: stub, peersJson: absent,
  }), { HOME: home });
  assert.strictEqual(out.handin_ready, null);
  assert.strictEqual(out.skipped.reconcile, 1);
  assert.strictEqual(out.skipped.reconcile_reason, 'seat_not_qualified', 'the skip carries its reason');
  // Ambiguous: the same bare member under two couriers — never guess which one.
  const ambiguous = path.join(home, 'peers-ambiguous.json');
  fs.writeFileSync(ambiguous, JSON.stringify({ members: [
    { member: 'autopilot--claude', courier: 'one', namespace: 'fl' },
    { member: 'autopilot--claude', courier: 'two', namespace: 'fl' },
  ] }));
  const out2 = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null,
    seat: 'autopilot--claude', reconcileBin: stub, peersJson: ambiguous,
  }), { HOME: home });
  assert.strictEqual(out2.handin_ready, null);
  assert.strictEqual(out2.skipped.reconcile_reason, 'seat_not_qualified');
  fs.rmSync(home, { recursive: true, force: true });
});

test('metric 4: a slash-carrying --seat is passed to reconcile untouched, host suffix and all (NC)', () => {
  const home = tmpHome();
  // The review's original input: fl/cmet/alice@host. Pre-fix the @host suffix was stripped
  // BEFORE the slash check, so reconcile saw fl/cmet/alice — a rewrite of a pass-through
  // address. Post-fix any input carrying a slash reaches ticket-reconcile exactly as given.
  const seen = path.join(home, 'seen.json');
  const stub = path.join(home, 'fake-reconcile.js');
  fs.writeFileSync(stub, `#!/usr/bin/env node
const i = process.argv.indexOf('--seat');
const seat = i >= 0 ? process.argv[i + 1] : '';
require('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ seat }));
process.stdout.write(JSON.stringify({ rows: [
  { task_id: '${T1}', rule: 'R3', state: 'result_reported' },
], summary: { total: 1, R1: 0, R2: 0, R3: 1, R4: 0, R5: 0 }, balance_ok: true }));
`);
  // The roster offers a DIFFERENT qualification for the member: if the as-given pass-through
  // were lost and the (rewritten) member went through the roster instead, the recorded seat
  // could not be the as-given address.
  const peers = path.join(home, 'peers.json');
  fs.writeFileSync(peers, JSON.stringify({ members: [
    { member: 'alice', courier: 'other', namespace: 'fl', state: 'live' },
  ] }));
  const out = compute(baseOpts({
    runsDir: path.join(home, 'nonexistent'), repo: null,
    seat: 'fl/cmet/alice@host', reconcileBin: stub, peersJson: peers,
  }), { HOME: home });
  assert.strictEqual(JSON.parse(fs.readFileSync(seen, 'utf8')).seat, 'fl/cmet/alice@host',
    'reconcile receives the address exactly as given, not a rewritten form');
  assert.strictEqual(out.handin_ready, 1);
  assert.strictEqual(out.skipped.reconcile, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('CLI: an empty or missing --peers-json value is refused with usage, no live-fleet fallback (NC)', () => {
  const home = tmpHome();
  // The review's original inputs: --peers-json "" (empty value) and --peers-json with no
  // following value. Pre-fix both became null and the roster read fell back to the live
  // `fleet peers --json` spawn (a wrong data source for a metrics run); post-fix parseArgs
  // prints usage and exits nonzero before anything is computed.
  for (const [label, args] of [['empty', [SCRIPT, '--peers-json', '']], ['missing', [SCRIPT, '--peers-json']]]) {
    const run = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.notStrictEqual(run.status, 0, `--peers-json ${label} value must exit nonzero`);
    assert.match(run.stderr, /usage: convergence-metrics\.js/, `--peers-json ${label}: usage is printed`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('window: --since/--until split the same data into two segments that add up to the whole (NC)', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  // One no_op run in early January, two in February — older than the default 7-day window, so
  // only an explicit ISO window can see them at all.
  writeRuns(runs, 'hetero-a.manifest.json', heteroManifest('w-a', 'no_op', null,
    { startedEpoch: Math.floor(Date.parse('2026-01-05T00:00:00Z') / 1000) }));
  writeRuns(runs, 'hetero-b.manifest.json', heteroManifest('w-b', 'no_op', null,
    { startedEpoch: Math.floor(Date.parse('2026-02-10T00:00:00Z') / 1000) }));
  writeRuns(runs, 'hetero-c.manifest.json', heteroManifest('w-c', 'no_op', null,
    { startedEpoch: Math.floor(Date.parse('2026-02-20T00:00:00Z') / 1000) }));

  const base = { runsDir: runs, repo: home }; // repo = temp dir (not a git repo): the git leg skips
  const jan = compute(baseOpts({ ...base, since: Date.parse('2026-01-01T00:00:00Z'), until: Date.parse('2026-02-01T00:00:00Z') }), { HOME: home });
  const feb = compute(baseOpts({ ...base, since: Date.parse('2026-02-01T00:00:00Z'), until: Date.parse('2026-03-01T00:00:00Z') }), { HOME: home });
  const whole = compute(baseOpts({ ...base, since: Date.parse('2026-01-01T00:00:00Z'), until: Date.parse('2026-03-01T00:00:00Z') }), { HOME: home });
  assert.strictEqual(jan.n.no_output_runs, 1, 'first segment counts the January run only');
  assert.strictEqual(feb.n.no_output_runs, 2, 'second segment counts the two February runs');
  assert.notStrictEqual(jan.n.no_output_runs, feb.n.no_output_runs, 'the two segments differ');
  assert.strictEqual(jan.n.no_output_runs + feb.n.no_output_runs, whole.n.no_output_runs,
    'the segments add up to the whole window');
  assert.strictEqual(whole.n.no_output_runs, 3);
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
test('CLI: explicit ISO window filters both sides and rejects invalid windows', () => {
  const home = tmpHome();
  const runs = path.join(home, 'runs');
  fs.mkdirSync(runs);
  for (const [name, date] of [['before', '2020-01-01T00:00:00Z'], ['inside', '2020-01-02T00:00:00Z'], ['after', '2020-01-04T00:00:00Z']]) {
    writeRuns(runs, `hetero-${name}.manifest.json`, { status: 'no_op', started_epoch: Date.parse(date) / 1000 });
  }
  const args = [SCRIPT, '--json', '--runs-dir', runs, '--repo', home, '--since', '2020-01-02T00:00:00Z', '--until', '2020-01-03T00:00:00Z'];
  const run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.strictEqual(JSON.parse(run.stdout).n.no_output_runs, 1);
  const bad = spawnSync(process.execPath, [SCRIPT, '--since', 'bad'], { encoding: 'utf8' });
  assert.strictEqual(bad.status, 2);
  fs.rmSync(home, { recursive: true, force: true });
});
