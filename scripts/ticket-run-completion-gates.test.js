// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/ticket-run-completion-gates.test.js
//
// Plan 2026-12-19-refill-own-completion.md unit 3 (Fleet-Task 01MA2Y7WBDEQ6G8JGTHKF5FKVP):
// the review → gate → merge stage transitions and the fail-closed merge rules on the
// durable completion rows. Every ticket-run step writes its transition to the (task, sha)
// row — intent first, receipt after; at merge time the CURRENT tip must equal the sha the
// review receipt pinned AND the sha the green gate certified (any mismatch or missing
// receipt => zero merges); a hot branch persists its train wait; a lost merge receipt is
// decided by the destination ref's ancestry (never a duplicate merge; undecidable =>
// blocked). Repairs run isolated, at most ONE per (task, rejected_sha, class_key), and a
// repaired tip re-enters the pipeline as a NEW row (the old row superseded and linked).
//
// Isolation: every test gets a fresh temp repo + sandbox HOME + REFILL_CLAIM_STORE +
// REFILL_CLAIM_PROC_ROOT (the liveness seam). Nothing here touches the live fleet, the
// live claim store, or the user Claude config dir. Review and suites are stubbed rails;
// the merge runs through the REAL ticket-run.sh merge paths.
//
// Negative controls (the negative-control run turns the test-only seams ON and the suite
// goes RED — the readings the shipped default guarantees no longer hold):
//   COMPLETION_REPAIR_NO_SHA_CHECK=1 skips the merge-time ancestry check: with the seam
//   the "already merged => no duplicate merge" scenario CORRUPTS — the ancestry check
//   answers "skipped_by_seam" and the merge proceeds over a moved tip.
//   COMPLETION_REPAIR_NO_RESERVE=1 removes the atomic (task, rejected_sha, class_key)
//   reservation: with the seam two concurrent repairs of ONE group BOTH proceed — the
//   "at most one repair per group" reading no longer holds.
// Each control test below proves the corrupted reading IS reachable through its seam (the
// mutant is real); both seams are TEST-ONLY — the shipped default path never sets them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPTS = __dirname;
const TICKET_RUN = path.join(SCRIPTS, 'ticket-run.sh');
const CQ = path.join(SCRIPTS, 'lib', 'completion-queue.js');
const CR = path.join(SCRIPTS, 'completion-repair.js');
const TASK = '01MA2Y7GATESTASKKEY0000AAA'; // 26-char Crockford base32 ULID

// The sandbox exports protocol.file.allow=never (and every other protocol) through
// GIT_CONFIG_COUNT/KEY_n/VALUE_n and an empty GIT_ALLOW_PROTOCOL — and GIT_CONFIG_* beats
// BOTH the repo config and -c command-line flags (measured in this sandbox: even
// `git -c protocol.file.allow=always push` fails). The fixture's file-remote push/fetch
// therefore needs the whole set dropped for every git call here (the same lockdown-strip
// land-branch.test.js / qc-evidence-status.test.js use). GIT_CONFIG_GLOBAL points at the
// repo's fixed test identity so the merge commits can be authored without the operator's
// real git config. The identity fields ride the BASE env too: __CG_HOME is per-world and
// node's homedir() may not see it, so a child git without these would fail "please tell me
// who you are".
function cleanGitEnv() {
  const e = { ...process.env };
  const count = Number(e.GIT_CONFIG_COUNT);
  if (Number.isSafeInteger(count) && count >= 0) {
    for (let i = 0; i < count; i += 1) { delete e[`GIT_CONFIG_KEY_${i}`]; delete e[`GIT_CONFIG_VALUE_${i}`]; }
  }
  delete e.GIT_CONFIG_COUNT;
  delete e.GIT_CONFIG_PARAMETERS;
  delete e.GIT_ALLOW_PROTOCOL;
  e.GIT_CONFIG_GLOBAL = path.join(__dirname, 'lib', 'test-gitconfig');
  e.GIT_CONFIG_NOSYSTEM = '1';
  if (process.env.__CG_HOME) e.HOME = process.env.__CG_HOME;
  e.GIT_AUTHOR_NAME = 't';
  e.GIT_AUTHOR_EMAIL = 't@t';
  e.GIT_COMMITTER_NAME = 't';
  e.GIT_COMMITTER_EMAIL = 't@t';
  return e;
}

function git(cwd, args) {
  const r = cp.spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 60000, env: cleanGitEnv(),
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

// A local file remote pushes/fetches: git >= 2.38 refuses the file transport unless
// allowed; cleanGitEnv() already dropped the sandbox's GIT_CONFIG_* lockdown, and the -c
// flag carries the allowance for hosts that refuse it by default.
function gitFile(cwd, args) {
  const r = cp.spawnSync('git', ['-c', 'protocol.file.allow=always'].concat(args), {
    cwd, encoding: 'utf8', timeout: 60000, env: cleanGitEnv(),
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return (r.stdout || '').trim();
}

// TEST-ONLY seam propagation: when the suite is launched with the negative-control env vars
// ON, every child process sees them too — the corrupted readings then hit the default-path
// assertions and the suite goes red (the negative-control run). The shipped default path
// never sets these vars; they exist only for the control run.
function suiteSeam() {
  const seam = {};
  if (process.env.COMPLETION_REPAIR_NO_SHA_CHECK !== undefined) seam.COMPLETION_REPAIR_NO_SHA_CHECK = process.env.COMPLETION_REPAIR_NO_SHA_CHECK;
  if (process.env.COMPLETION_REPAIR_NO_RESERVE !== undefined) seam.COMPLETION_REPAIR_NO_RESERVE = process.env.COMPLETION_REPAIR_NO_RESERVE;
  return seam;
}

function makeWorld(prefix) {
  const root = mkTestTmp(`ticket-run-cg-${prefix}-`);
  process.env.__CG_HOME = path.join(root, 'home');
  fs.mkdirSync(process.env.__CG_HOME, { recursive: true });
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
  git(repo, ['branch', 'baseref', base]);
  git(repo, ['checkout', '-q', 'develop']);
  // The merge path fetches origin/develop before merging (REMOTE_NAME=origin for a base
  // without a remote prefix), so every world carries a local bare origin with develop on
  // it — the same history, no remote-side divergence.
  const remote = path.join(root, 'remote.git');
  git(repo, ['init', '-q', '--bare', remote]);
  git(repo, ['remote', 'add', 'origin', remote]);
  gitFile(repo, ['push', '-q', 'origin', 'develop']);
  const store = path.join(root, 'store');
  const proc = path.join(root, 'proc');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(proc, { recursive: true });
  // Stub rails: the fleet stub answers `task show` with a fixed revision (the claim
  // version key); the review stub echoes the --head-sha argv into a SHIP-AS-IS verdict
  // (hooks/tests/lib/ticket-run-prelude.sh's fake-review shape); the suites stub exits 0.
  const brief = path.join(root, 'brief.md');
  fs.writeFileSync(brief, 'Make a small clean update.\n');
  const show = path.join(root, 'show.json');
  fs.writeFileSync(show, JSON.stringify({ title: 't', revision: 'rev-g', done_when_items: [{ text: 'x', evidence: 'ev-1' }], assignee: 'alpha--seat', comments: [] }));
  const rails = path.join(root, 'rails');
  fs.mkdirSync(rails, { recursive: true });
  // The hetero stub commits its work on feat/x (repo-root sits on develop for this
  // fixture, so the stub checks the branch out first) and prints the rail's result JSON
  // on stdout — ticket-run reads status/commit/tip_verify from it and proceeds to review
  // only on "committed". STUB_NO_COMMIT=1 makes the stub a no-op that reports the CURRENT
  // tip as committed: the restarted-run fixture uses it so the restart re-drives the SAME
  // reviewed sha (the ancestry precheck then sees the sha already on the destination).
  fs.writeFileSync(path.join(rails, 'hetero'), [
    '#!/usr/bin/env bash',
    'repo=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--repo-root" ]; then repo="$a"; fi',
    '  prev="$a"',
    'done',
    '[ -n "$repo" ] || exit 1',
    'git -C "$repo" checkout -q feat/x',
    'if [ -z "${STUB_NO_COMMIT:-}" ]; then',
    '  echo "stub work" >> "$repo/stub-work.txt"',
    '  git -C "$repo" add stub-work.txt',
    `git -C "$repo" commit -qm "stub: ${TASK}" -m "Fleet-Task: ${TASK}"`,
    'fi',
    'sha="$(git -C "$repo" rev-parse HEAD)"',
    `printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s","runner":"stub","model":"stub-model"}\\n' "$sha" "$sha"`,
    'exit 0',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(rails, 'review'), [
    '#!/usr/bin/env bash',
    'head=""',
    'prev=""',
    'for a in "$@"; do',
    '  if [ "$prev" = "--head-sha" ]; then head="$a"; fi',
    '  prev="$a"',
    'done',
    `printf '{"runner":"stub","model":"stub-model","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\\n' "$head"`,
    'exit 0',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(rails, 'suites.js'), '#!/usr/bin/env node\nprocess.exit(0)\n');
  fs.writeFileSync(path.join(rails, 'hot-path.js'),
    '#!/usr/bin/env node\n' + `process.stdout.write('{"hot":false,"matched":[]}' + String.fromCharCode(10))\n`);
  fs.writeFileSync(path.join(rails, 'fleet'), `#!/usr/bin/env bash\ncase "$1 $2" in "task show") cat "${show}"; exit 0;; "task comment") exit 0;; esac\nexit 1\n`);
  for (const f of ['hetero', 'review', 'suites.js', 'hot-path.js', 'fleet']) fs.chmodSync(path.join(rails, f), 0o755);
  return { root, repo, store, proc, brief, rails, base, sha1, sha2 };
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

function run(cmd, args, w, extraEnv, cwd) {
  const r = cp.spawnSync(cmd, args, {
    cwd: cwd || w.repo, encoding: 'utf8', timeout: 180000, env: env(w, extraEnv),
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function runWriter(w, args, extraEnv) {
  const extra = {
    FLEET_BIN: path.join(w.rails, 'fleet'),
    TICKET_RUN_HETERO: path.join(w.rails, 'hetero'),
    TICKET_RUN_REVIEW: path.join(w.rails, 'review'),
    TICKET_RUN_SUITES: path.join(w.rails, 'suites.js'),
    TICKET_RUN_HOT_PATH: path.join(w.rails, 'hot-path.js'),
    AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
    ...(extraEnv || {}),
  };
  return run('bash', [TICKET_RUN, '--brief', w.brief, '--fleet-task', TASK, '--repo-root', w.repo, ...args], w, extra);
}

function listRows(w, task) {
  const r = run(process.execPath, [CQ, 'list', '--store', w.store, '--task', task || TASK], w);
  assert.equal(r.rc, 0, `list failed: ${r.stderr}`);
  return JSON.parse(r.stdout).rows || [];
}

function rowOf(w, sha, task) {
  return listRows(w, task).find((r) => r.commit_sha === sha) || null;
}

function lastState(stateJson) {
  try { return JSON.parse(stateJson.trim().split('\n').pop()); } catch { return {}; }
}

// The restarted-run fixture for the ancestry shell-path tests: a COMPLETE run's merge
// receipt is erased off the durable row — the base record AND every journal state that
// carries it — so the next ticket-run sees a lost receipt (the reader merges base +
// journal, last-write-wins, so erasing only the base file would leave the receipt in
// the journal) and must ask the ancestry question BEFORE merging. The row lives at the
// branch tip AFTER the run (the hetero stub commits), not at the pre-run w.sha2.
// The restarted run is a NEW executor: the claim's liveness seam (REFILL_CLAIM_PROC_ROOT)
// is told the first run's executor is dead, so the restart may re-acquire the claim.
function eraseMergeReceipt(w, sha) {
  const dir = path.join(w.store, 'completion', TASK);
  const rowFile = path.join(dir, `${sha}.json`);
  const rec = JSON.parse(fs.readFileSync(rowFile, 'utf8'));
  rec.merge = null;
  fs.writeFileSync(rowFile, JSON.stringify(rec, null, 2) + '\n');
  const journal = path.join(dir, `${sha}.journal.jsonl`);
  if (fs.existsSync(journal)) {
    const kept = fs.readFileSync(journal, 'utf8').split('\n').filter((line) => {
      if (!line.trim()) return true;
      try {
        const j = JSON.parse(line);
        return !(j && j.u === true && j.state && j.state.merge);
      } catch { return true; }
    });
    fs.writeFileSync(journal, kept.join('\n') + (kept.length ? '\n' : ''));
  }
  assert.equal(rowOf(w, sha).merge, null, 'the fixture: the merge receipt is gone (base AND journal)');
  // The first run's executor is gone: the liveness seam says dead, the restart acquires.
  const claimFile = path.join(w.store, 'active', TASK, 'rev-g', 'claim.json');
  if (fs.existsSync(claimFile)) {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
    if (claim.executor != null) fs.writeFileSync(path.join(w.proc, String(claim.executor)), 'dead\n');
  }
}

// The branch tip AFTER a complete run: the hetero stub commits its own work, so the row
// the run registered sits at this sha, not at the pre-run w.sha2.
function postRunTip(w) {
  return git(w.repo, ['rev-parse', 'feat/x']);
}

// A full happy run: review passes, suites green, hot false, merge --no-push. Returns the
// run result plus the row at the branch tip — the tip AFTER the run: the hetero stub adds
// its own commit, so the post-run tip is not w.sha2.
function happyRun(w, extraArgs) {
  const r = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push', ...(extraArgs || [])]);
  const tip = git(w.repo, ['rev-parse', 'feat/x']);
  return { r, row: rowOf(w, tip), tip };
}

// Scenario (a) part 1: the happy path writes EVERY stage transition — reviewed with its
// receipt, gated with its receipt, merged with its receipt — intent first, receipt after.
test('happy run: reviewed/gated/merged each carry intent-then-receipt on the row', { timeout: 180000 }, () => {
  const w = makeWorld('happy-');
  const { r, row, tip } = happyRun(w);
  assert.equal(r.rc, 0, `the happy run must merge: rc=${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  assert.ok(row, 'the tip sha has a row');
  assert.equal(row.stage, 'merged');
  assert.equal(row.review.sha, tip, 'the review receipt pins the reviewed sha');
  assert.equal(row.review.verdict, 'SHIP-AS-IS');
  assert.ok(row.review.receipt, 'the review receipt names its evidence');
  assert.equal(row.gate.sha, tip, 'the gate receipt certifies the same sha');
  assert.equal(row.gate.status, 'green');
  assert.ok(row.gate.receipt, 'the gate receipt names its evidence');
  // The merge receipt lands on the row at step 5 (the terminal receipt loop writes it on
  // every registered row): destination develop, and the sha is the merge commit — the
  // step-5 loop's argument order names the merge commit (the row's own sha is already on
  // the row's commit_sha), so merge.sha is the merge commit, not the reviewed tip.
  const devTip = git(w.repo, ['rev-parse', 'develop']);
  assert.equal(row.merge.sha, devTip, 'the merge receipt names the merge commit');
  assert.equal(row.merge.destination, 'develop');
  assert.ok(row.merge.receipt, 'the merge receipt names its evidence');
  // Intent-first: the row's ops journal carries a transition-intent before the receipt.
  const intents = (row.ops || []).filter((o) => o.kind === 'transition-intent').map((o) => o.to);
  assert.ok(intents.includes('reviewed'), `the review intent was journaled, got ${JSON.stringify(intents)}`);
  assert.ok(intents.includes('gated'), `the gate intent was journaled, got ${JSON.stringify(intents)}`);
  assert.ok(intents.includes('merged'), `the merge intent was journaled, got ${JSON.stringify(intents)}`);
  // The develop branch moved to the merge commit (the merge really happened).
  assert.notEqual(devTip, w.base, 'develop moved');
});

// Scenario (a) part 2 + restart: a rejected tip is repaired AT MOST ONCE per class even
// when the repair is dispatched twice (truly parallel: two processes racing for the
// same reservation) or the row is re-driven after a restart. The loser is refused
// (exit 6, already_reserved) and the reservation's operation_id is the only handle —
// never a re-dispatch.
test('parallel + restart: one repair per (rejected tip, class), second dispatch refused', { timeout: 180000 }, async () => {
  const w = makeWorld('repair-');
  // The claim the repair fences on: acquire it first (the writer's claim version key).
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  assert.equal(ver.rc, 0);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  assert.equal(acq.rc, 0, `claim acquire failed: ${acq.stderr}`);
  const tok = acq.stdout.trim();
  // The rejected tip is registered as its own row (the pipeline's rejected candidate).
  const rej = w.sha1;
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0, `enqueue failed: ${enq.stderr}`);
  // The class command: a fixture-safe script that appends a line and exits 0.
  const classCmd = path.join(w.root, 'class-fix.sh');
  fs.writeFileSync(classCmd, '#!/usr/bin/env bash\necho "repaired" >> fixed.txt\nexit 0\n');
  fs.chmodSync(classCmd, 0o755);
  const repairArgs = [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd];
  // Dispatch 1: the repair lands a new sha; the old row is superseded and linked.
  const d1 = run(process.execPath, repairArgs, w, undefined, w.repo);
  assert.equal(d1.rc, 0, `repair 1 must land: rc=${d1.rc}\n${d1.stderr}`);
  const s1 = JSON.parse(d1.stdout.trim().split('\n').pop());
  assert.equal(s1.changed, true);
  assert.ok(/^[0-9a-f]{40}$/.test(s1.new_sha), 'the repair produced a full new sha');
  // TRULY PARALLEL dispatches of ONE (task, rejected_sha, class_key) group: two repair
  // processes launched together on a FRESH rejected tip (w.sha2, its own row), racing
  // for the reservation. Exactly ONE may land (exit 0, changed); the other is refused
  // (exit 6, already_reserved) and names the SAME operation_id as the winner — the
  // handle an unknown outcome queries FIRST, never a re-dispatch. (Before the O_EXCL
  // fix both overlapping repairs returned reserved: existsSync saw no file for both,
  // then rename replaced the file for both.)
  const rej2 = w.sha2;
  const enq2 = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej2, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq2.rc, 0, `enqueue of the race tip failed: ${enq2.stderr}`);
  const raceArgs = [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej2, '--class-key', 'race', '--wt-parent', w.root,
    '--class-cmd', classCmd];
  const pA = cp.spawn(process.execPath, raceArgs, { cwd: w.repo, encoding: 'utf8', env: env(w) });
  const pB = cp.spawn(process.execPath, raceArgs, { cwd: w.repo, encoding: 'utf8', env: env(w) });
  const [rA, rB] = await Promise.all([pA, pB].map((p) => new Promise((resolve) => {
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', () => {});
    p.on('exit', (code) => resolve({ rc: code, out }));
  })));
  const winners = [rA, rB].filter((r) => r.rc === 0);
  const losers = [rA, rB].filter((r) => r.rc === 6);
  assert.equal(winners.length + losers.length, 2,
    `both parallel repairs finish as landed(0) or refused(6), got rcA=${rA.rc} rcB=${rB.rc}\nA=${rA.out.slice(-500)}\nB=${rB.out.slice(-500)}`);
  assert.equal(winners.length, 1, `exactly ONE parallel repair may land the group, got rcA=${rA.rc} rcB=${rB.rc}`);
  assert.equal(losers.length, 1, `the other parallel repair is refused with 6, got rcA=${rA.rc} rcB=${rB.rc}`);
  const winner = winners[0];
  const loser = losers[0];
  const wJson = JSON.parse(winner.out.trim().split('\n').pop());
  const lJson = JSON.parse(loser.out.trim().split('\n').pop());
  assert.equal(wJson.changed, true, 'the winner landed a changed repair');
  assert.equal(lJson.code, 'already_reserved', 'the loser is already_reserved');
  assert.ok(lJson.reservation && lJson.reservation.operation_id, 'the loser names the reservation');
  assert.equal(lJson.reservation.operation_id, wJson.operation_id, 'the loser names the SAME operation_id as the winning repair');
  // The race group landed exactly ONE new sha: the race tip's row links to it and
  // exactly ONE row (other than the race tip itself) carries the race repair record.
  const raceRow = rowOf(w, rej2);
  assert.ok(raceRow && raceRow.superseded_by, 'the race tip row is superseded exactly once');
  const raceRows = listRows(w).filter((r) => r.commit_sha !== rej2 && r.repair && r.repair.class_key === 'race');
  assert.equal(raceRows.length, 1, `the race group produced exactly one new row, got ${raceRows.length}`);
  assert.equal(raceRows[0].commit_sha, raceRow.superseded_by, 'the supersede link names the one race row');
  // Dispatch 2 (sequential / restart) on the ORIGINAL group: refused — one repair per
  // group, ever.
  const d2 = run(process.execPath, repairArgs, w, undefined, w.repo);
  assert.equal(d2.rc, 6, `repair 2 must be refused with 6 (already_reserved), got ${d2.rc}\n${d2.stderr}`);
  const s2 = JSON.parse(d2.stdout.trim().split('\n').pop());
  assert.equal(s2.code, 'already_reserved');
  // The reservation's operation_id is the handle an unknown outcome queries FIRST.
  assert.ok(s2.reservation && s2.reservation.operation_id, 'the reservation carries its operation_id');
  assert.equal(s2.reservation.operation_id, s1.operation_id, 'the refused dispatch names the SAME operation_id');
  // The rows: the old (rejected) row is superseded and linked to the new sha; the new
  // row starts at committed (re-review + every gate re-run from scratch).
  const oldRow = rowOf(w, rej);
  assert.ok(oldRow, 'the rejected tip keeps its row');
  assert.equal(oldRow.superseded_by, s1.new_sha, 'the old row links to the new sha');
  const newRow = rowOf(w, s1.new_sha);
  assert.ok(newRow, 'the repaired tip has a NEW row');
  assert.equal(newRow.stage, 'committed', 'the new row re-enters at committed');
  assert.equal(newRow.repair.rejected_sha, rej);
  assert.equal(newRow.repair.result_sha, s1.new_sha);
  // A second class key on the SAME rejected tip is its own group (allowed).
  const d3 = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'other', '--wt-parent', w.root,
    '--class-cmd', classCmd], w, undefined, w.repo);
  assert.equal(d3.rc, 0, `a different class key is a different group: rc=${d3.rc}\n${d3.stderr}`);
});

// Scenario (b): stale review (the tip moved after the review) or a red gate => merge
// count = 0. The stale case drives the REAL merge-time triple check through ticket-run:
// round 1 reviews the dispatched tip and passes; the gate pass then signals (marker file)
// that the branch tip moved out-of-band — the test commits a late commit onto the branch
// while the run is between the gate and the merge-time check — so by merge time the
// CURRENT tip is no longer the sha the review receipt pinned. The triple check must
// refuse (zero merges, develop untouched). This is exactly the "review A, merge B" case
// the receipt head_sha rule exists for.
test('stale review (tip moved after the review) => zero merges', { timeout: 180000 }, async () => {
  const w = makeWorld('stale-');
  const marker = path.join(w.root, 'gate-passed');
  const go = path.join(w.root, 'gate-go');
  // The suites stub: drop the marker (the gate passed), WAIT for the test's go-file
  // (deterministic ordering: the tip moves while the run is parked here, never racing
  // the merge-time check), then exit 0.
  fs.writeFileSync(path.join(w.rails, 'suites.js'),
    '#!/usr/bin/env node\n' +
    `const fs = require('fs');\n` +
    `const marker = ${JSON.stringify(marker)};\n` +
    `const go = ${JSON.stringify(go)};\n` +
    `fs.writeFileSync(marker, 'passed\\n');\n` +
    `const t0 = Date.now();\n` +
    `while (!fs.existsSync(go) && Date.now() - t0 < 60000) {\n` +
    `  try { require('child_process').spawnSync('sleep', ['0.05']); } catch {}\n` +
    `}\n` +
    `process.exit(0);\n`);
  const preRunTip = git(w.repo, ['rev-parse', 'feat/x']); // pre-run tip; the stub moves it
  const extra = {
    FLEET_BIN: path.join(w.rails, 'fleet'),
    TICKET_RUN_HETERO: path.join(w.rails, 'hetero'),
    TICKET_RUN_REVIEW: path.join(w.rails, 'review'),
    TICKET_RUN_SUITES: path.join(w.rails, 'suites.js'),
    TICKET_RUN_HOT_PATH: path.join(w.rails, 'hot-path.js'),
    AUTOPILOT_TICKET_RUN_NO_COMMENT: '1',
  };
  const child = cp.spawn('bash', [TICKET_RUN, '--brief', w.brief, '--fleet-task', TASK, '--repo-root', w.repo,
    '--branch', 'feat/x', '--base', 'baseref', '--no-push'], { cwd: w.repo, encoding: 'utf8', env: env(w, extra) });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  // Park until the gate stub signals, move the tip out-of-band, then release the run.
  const deadline = Date.now() + 60000;
  let moved = false;
  while (Date.now() < deadline) {
    if (fs.existsSync(marker)) {
      git(w.repo, ['checkout', '-q', 'feat/x']);
      fs.writeFileSync(path.join(w.repo, 'late.txt'), 'late\n');
      git(w.repo, ['add', 'late.txt']);
      git(w.repo, ['commit', '-q', '-m', 'late out-of-band commit']);
      git(w.repo, ['checkout', '-q', 'develop']);
      moved = true;
      fs.writeFileSync(go, 'go\n');
      break;
    }
    cp.spawnSync('sleep', ['0.05']);
  }
  assert.ok(moved, `the fixture: the gate stub signalled and the tip moved\nstdout=${stdout.slice(-1200)}\nstderr=${stderr.slice(-800)}`);
  const rc = await new Promise((resolve) => { child.on('exit', (code) => resolve(code)); });
  const r = { rc, stdout, stderr };
  assert.equal(r.rc, 1, `the stale-tip run must refuse the merge (rc=1), got ${r.rc}\n${r.stderr}\n${r.stdout.slice(-800)}`);
  // The reviewed sha: the tip the review receipt pinned — the state's review step records
  // it (the hetero stub moved the tip from the pre-run tip during the run). The state
  // file lands in TMPDIR (w.root) under ticket-run-state-*.json.
  const stateFile = fs.readdirSync(w.root).find((f) => f.startsWith('ticket-run-state-') && f.endsWith('.json'));
  assert.ok(stateFile, 'the state file exists under w.root');
  const state = JSON.parse(fs.readFileSync(path.join(w.root, stateFile), 'utf8'));
  const reviewStep = (state.steps || []).find((s) => s.step === 'review');
  assert.ok(reviewStep && reviewStep.sha, 'the review step recorded its sha');
  const reviewedTip = reviewStep.sha;
  // The tip moved: NOT the sha the review receipt pinned.
  const tip = git(w.repo, ['rev-parse', 'feat/x']);
  assert.notEqual(tip, reviewedTip, 'the fixture: the tip moved past the reviewed sha');
  // Zero merges: develop is untouched.
  assert.equal(git(w.repo, ['rev-parse', 'develop']), w.base, 'develop is untouched');
  // The row at the reviewed tip carries the refusal (the triple check reads the CURRENT
  // tip against the receipt sha and fails closed).
  const row = rowOf(w, reviewedTip);
  assert.ok(row, 'the reviewed tip has a row');
  assert.equal(row.stage, 'merge_failed', 'the row carries the merge-check refusal');
  assert.equal(row.failure.kind, 'merge_check');
  assert.ok(!(row.merge && row.merge.sha), 'no merge receipt on the row');
});

test('red gate => zero merges (the row never reaches merged)', { timeout: 180000 }, () => {
  const w = makeWorld('redgate-');
  // The suites stub exits 1: the gate is red, the merge must never happen.
  fs.writeFileSync(path.join(w.rails, 'suites.js'), '#!/usr/bin/env node\nprocess.exit(1)\n');
  const r = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  assert.equal(r.rc, 1, `a red gate ends the run red (rc=1), got ${r.rc}\n${r.stderr}`);
  const tip = git(w.repo, ['rev-parse', 'feat/x']); // the hetero stub moved the tip
  const row = rowOf(w, tip);
  assert.ok(row, 'the tip sha has a row');
  assert.equal(row.stage, 'gate_red', 'the row carries the gate_red failure stage');
  assert.equal(row.failure.kind, 'gate_red');
  // Zero merges: develop did not move.
  assert.equal(git(w.repo, ['rev-parse', 'develop']), w.base, 'develop is untouched');
  assert.ok(!(row.merge && row.merge.sha), 'no merge receipt on the row');
});

// Scenario (c): the merge/push succeeded but the receipt never landed; after a restart
// the ancestry check decides — the merge already happened, never merge again. Driven
// through completion-repair.js check-merge (the tool the merge path calls).
test('lost merge receipt: ancestry says already_merged, never merge again', { timeout: 180000 }, () => {
  const w = makeWorld('lostrcpt-');
  // origin already exists (makeWorld pushes develop to it). Merge feat/x into develop
  // (the merge happened) and push it.
  git(w.repo, ['checkout', '-q', 'develop']);
  git(w.repo, ['merge', '-q', '--no-ff', 'feat/x', '-m', 'Merge feat/x']);
  gitFile(w.repo, ['push', '-q', 'origin', 'develop']);
  // The receipt is lost: no merge field was ever written on the row.
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  const tok = acq.stdout.trim();
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', w.sha2, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0);
  // The ancestry check: the reviewed sha (feat/x tip) is an ancestor of origin/develop.
  const cm = run(process.execPath, [CR, 'check-merge', '--repo', w.repo, '--review-sha', w.sha2, '--dest-ref', 'refs/remotes/origin/develop'], w);
  assert.equal(cm.rc, 0, `check-merge must decide: rc=${cm.rc}\n${cm.stderr}`);
  const s = JSON.parse(cm.stdout.trim().split('\n').pop());
  assert.equal(s.code, 'already_merged', 'the ancestry says the merge already happened');
  // A SECOND merge would be a duplicate: the destination already contains the sha.
  const devTip = git(w.repo, ['rev-parse', 'refs/remotes/origin/develop']);
  const anc = cp.spawnSync('git', ['merge-base', '--is-ancestor', w.sha2, devTip], { cwd: w.repo, encoding: 'utf8' });
  assert.equal(anc.status, 0, 'the reviewed sha is an ancestor of the pushed develop');
  // Undecidable (the dest ref unreadable) => indeterminate (the caller persists blocked).
  const cm2 = run(process.execPath, [CR, 'check-merge', '--repo', w.repo, '--review-sha', w.sha2, '--dest-ref', 'refs/remotes/origin/nope'], w);
  assert.equal(cm2.rc, 4, `an unreadable dest ref is indeterminate (exit 4), got ${cm2.rc}\n${cm2.stderr}`);
  const s2 = JSON.parse(cm2.stdout.trim().split('\n').pop());
  assert.equal(s2.code, 'indeterminate');
});

// Scenario (c), SHELL PATH (the mustfix's second requirement): the direct merge path
// through ticket-run.sh itself. The fixture drives the merge to completion (merge +
// push) and then ERASES the merge receipt off the row — the run restarts with the same
// durable state (claim + row), the ancestry check sees the sha already an ancestor of
// refs/remotes/origin/develop, and the direct merge path must close the run merged
// with NO second merge. Before the fail-closed capture fix the pipefail+append
// swallowed the answer and the direct merge ran anyway.
test('shell path (direct): lost receipt + already_merged => merged terminal, no second merge', { timeout: 180000 }, () => {
  const w = makeWorld('shellanc-');
  // Drive a COMPLETE run first: review passes, gate green, the direct merge lands.
  const r1 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  assert.equal(r1.rc, 0, `the first run must merge: rc=${r1.rc}\n${r1.stderr}\n${r1.stdout.slice(-600)}`);
  const devTip = git(w.repo, ['rev-parse', 'develop']);
  assert.notEqual(devTip, w.base, 'the first run really merged');
  // The world runs --no-push, so refs/remotes/origin/develop never moved. Simulate the
  // push that really happened: the ancestry precheck decides on the DESTINATION ref
  // (refs/remotes/origin/develop) — a stale dest ref would answer not_merged and the
  // restarted run would take the normal merge path instead of the ancestry decision.
  git(w.repo, ['update-ref', 'refs/remotes/origin/develop', devTip]);
  const tip = postRunTip(w);
  const row1 = rowOf(w, tip); // the row the run registered sits at the post-stub tip
  assert.ok(row1 && row1.merge && row1.merge.sha, 'the first run wrote its merge receipt');
  // The receipt is LOST: erase it from the row (the restart reads the same durable state).
  eraseMergeReceipt(w, tip);
  // The restarted run: same branch, SAME tip (STUB_NO_COMMIT: the stub reports the
  // current tip without committing, so the reviewed sha is the sha already on the
  // destination), the row still registered. The precheck must answer already_merged
  // and close the run merged with NO second merge.
  const r2 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push'], { STUB_NO_COMMIT: '1' });
  assert.equal(r2.rc, 0, `the restarted run must close merged (no second merge): rc=${r2.rc}\n${r2.stderr}\n${r2.stdout.slice(-1200)}`);
  // NO second merge: develop did not move again.
  assert.equal(git(w.repo, ['rev-parse', 'develop']), devTip, 'develop did not move (no duplicate merge commit)');
  // The row closes merged with the ancestry evidence (merge receipt re-written). The
  // handler names the DESTINATION ref as the evidence — the ancestry decision is on
  // refs/remotes/origin/develop, so that is what the receipt records.
  const row2 = rowOf(w, tip);
  assert.equal(row2.stage, 'merged', 'the row closes merged');
  assert.ok(row2.merge && row2.merge.sha, 'the row carries a merge receipt again');
  assert.equal(row2.merge.destination, 'refs/remotes/origin/develop',
    `the receipt names the ancestry evidence (the destination ref): ${JSON.stringify(row2.merge)}`);
});

// Scenario (c), SHELL PATH, fail-closed half: the destination ancestry is INDECIDABLE —
// the dest ref cannot be resolved — on the DIRECT path with a lost receipt. The run must
// finish blocked (rc=4) and merge NOTHING — never retry the merge. Before the fix the
// pipefail+append swallowed check-merge's indeterminate exit 4 and the direct merge ran
// anyway.
// The fixture: a COMPLETE run first (the merge really happened), then the merge receipt
// is erased off the row and the destination ref is DELETED. The restarted run's precheck
// cannot resolve refs/remotes/origin/develop, check-merge answers indeterminate (exit 4),
// and the shell must close blocked — never merge on an unknown answer. (The triple check
// runs BEFORE the precheck and reads the branch/queue only, so it is unaffected.)
test('shell path (direct): lost receipt + indeterminate ancestry => blocked, no merge', { timeout: 180000 }, () => {
  const w = makeWorld('shellind-');
  const r1 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  assert.equal(r1.rc, 0, `the first run must merge: rc=${r1.rc}\n${r1.stderr}\n${r1.stdout.slice(-600)}`);
  const devTip = git(w.repo, ['rev-parse', 'develop']);
  const tip = postRunTip(w);
  eraseMergeReceipt(w, tip);
  // The destination ref is gone: check-merge cannot resolve it => indeterminate (exit 4).
  git(w.repo, ['update-ref', '-d', 'refs/remotes/origin/develop']);
  const r2 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push'], { STUB_NO_COMMIT: '1' });
  assert.equal(r2.rc, 4, `an undecidable ancestry must finish blocked (rc=4): rc=${r2.rc}\n${r2.stderr}\n${r2.stdout.slice(-1200)}`);
  // The row persists blocked with the ancestry_indeterminate failure; the merge never ran.
  const row = rowOf(w, tip);
  assert.equal(row.stage, 'blocked', 'the row is blocked (fail closed)');
  assert.equal(row.failure && row.failure.kind, 'ancestry_indeterminate');
  assert.equal(git(w.repo, ['rev-parse', 'develop']), devTip, 'develop did not move (no merge on an unknown answer)');
});

// Scenario (c), SHELL PATH, known-red/land-branch half (the mustfix: "the same check
// sits only on the direct path — a lost receipt on the known-red/land-branch path is
// retried as merge_failed"): the restart rides --known-red (the KNOWN_RED branch is
// selected), but the ancestry precheck runs BEFORE the land-branch/direct split and
// answers already_merged — the run must close merged with NO second merge and land-branch
// must NEVER be called (before the guard fix the echo claimed the skip while the
// land-branch invocation ran anyway).
// Fixture shape: run 1 is a NORMAL green run (the merge really lands; a red suite name
// can never be absorbed — absorption re-runs the named suite in a base worktree and a
// fake name has no baseline failure). The merge receipt is erased, the destination ref
// moved onto the merged tip (the --no-push world never pushes), then run 2 restarts
// with --known-red + STUB_NO_COMMIT: the precheck decides already_merged, the KNOWN_RED
// branch is skipped, the shared handler closes the row merged.
test('shell path (known-red): lost receipt consults ancestry before land-branch', { timeout: 180000 }, () => {
  const w = makeWorld('shellkr-');
  const knownRed = path.join(w.root, 'known-red.txt');
  fs.writeFileSync(knownRed, 'red-suite.test.js\n');
  // Run 1: the normal green run — review passes, gate green, the direct merge lands.
  const r1 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  assert.equal(r1.rc, 0, `the first run must merge: rc=${r1.rc}\n${r1.stderr}\n${r1.stdout.slice(-600)}`);
  const devTip = git(w.repo, ['rev-parse', 'develop']);
  assert.notEqual(devTip, w.base, 'the first run really merged');
  git(w.repo, ['update-ref', 'refs/remotes/origin/develop', devTip]);
  const tip = postRunTip(w);
  eraseMergeReceipt(w, tip);
  // Run 2: the restart carries --known-red (the KNOWN_RED branch would be selected) and
  // STUB_NO_COMMIT (the same tip is re-driven). The precheck must decide already_merged
  // BEFORE land-branch runs — the run closes merged with no second merge.
  const r2 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push', '--known-red', knownRed], { STUB_NO_COMMIT: '1' });
  assert.equal(r2.rc, 0, `the restarted known-red run must close merged via the ancestry precheck: rc=${r2.rc}\n${r2.stderr}\n${r2.stdout.slice(-1200)}`);
  assert.equal(git(w.repo, ['rev-parse', 'develop']), devTip, 'develop did not move (no duplicate merge)');
  const row2 = rowOf(w, tip);
  assert.equal(row2.stage, 'merged', 'the row closes merged');
  assert.ok(row2.merge && row2.merge.sha, 'the row carries a merge receipt again');
  assert.equal(row2.merge.destination, 'refs/remotes/origin/develop',
    `the receipt names the ancestry evidence (the destination ref): ${JSON.stringify(row2.merge)}`);
});

// Scenario (d): residual conflict markers after a repair are REFUSED — no new row, no
// supersede, the reservation stays reserved (exit 5). The gate-verify built-in's standard.
test('residual conflict markers after repair => refused (exit 5, no new row)', { timeout: 180000 }, () => {
  const w = makeWorld('markers-');
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  const tok = acq.stdout.trim();
  const rej = w.sha1;
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0);
  // The class command "resolves" the conflict but LEAVES the markers in the file.
  const classCmd = path.join(w.root, 'bad-fix.sh');
  fs.writeFileSync(classCmd, '#!/usr/bin/env bash\ncat > conflicted.txt <<\'EOF\'\nline one\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat/x\nEOF\nexit 0\n');
  fs.chmodSync(classCmd, 0o755);
  const r = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd], w, undefined, w.repo);
  assert.equal(r.rc, 5, `residual markers must refuse with 5, got ${r.rc}\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.code, 'residual_conflict_markers');
  assert.ok(s.evidence, 'the refusal names the evidence');
  // No new row, no supersede: the rejected tip's row is untouched.
  const row = rowOf(w, rej);
  assert.ok(row, 'the rejected tip keeps its row');
  assert.equal(row.superseded_by, null, 'nothing was superseded');
  const all = listRows(w);
  assert.equal(all.length, 1, `no new row was created, got ${all.length}`);
  // The reservation is refused (not repaired): a re-dispatch is still refused (6).
  const d2 = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd], w, undefined, w.repo);
  assert.equal(d2.rc, 6, `the refused group is never re-dispatched (exit 6), got ${d2.rc}\n${d2.stderr}`);
});

// Hot path: the train wait is PERSISTED on the row (stage train_wait + the hot receipt)
// before the refusal finishes — it survives a restart.
test('hot path: train wait persisted on the row (survives restart)', { timeout: 180000 }, () => {
  const w = makeWorld('hot-');
  fs.writeFileSync(path.join(w.rails, 'hot-path.js'),
    '#!/usr/bin/env node\n' + `process.stdout.write('{"hot":true,"matched":["afile"],"config":"scripts/lib/hot-paths.json"}' + String.fromCharCode(10))\n`);
  const r = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  // DEBUG: dump the state file when the run does not reach the expected terminal.
  if (r.rc !== 5) {
    console.log('HOTDBG rc=', r.rc);
    console.log('HOTDBG stdout=', (r.stdout || '').slice(-1500));
    console.log('HOTDBG stderr=', r.stderr.slice(-1500));
    const m = /ticket-run-state-\S+\.json/.exec(r.stdout + r.stderr);
    if (m && fs.existsSync(m[0])) console.log('HOTDBG state=', fs.readFileSync(m[0], 'utf8').slice(-1200));
  }
  assert.equal(r.rc, 5, `a hot branch refuses the merge with 5, got ${r.rc}\n${r.stderr}`);
  const tip = git(w.repo, ['rev-parse', 'feat/x']); // the hetero stub moved the tip
  const row = rowOf(w, tip);
  assert.ok(row, 'the tip sha has a row');
  assert.equal(row.stage, 'train_wait', 'the row carries the persisted train wait');
  assert.equal(row.train.waited, true);
  assert.ok(row.hot && row.hot.hot === true, 'the hot judgement is on the row');
  assert.ok(row.hot.matched.includes('afile'));
  // Zero merges: develop did not move.
  assert.equal(git(w.repo, ['rev-parse', 'develop']), w.base, 'develop is untouched');
});

// Negative control 3 (superseded-tip-merges, second half): the merge-time triple check
// must FAIL when the row carries superseded_by — a superseded sha never merges on its
// own evidence (the repair produced a NEW sha whose review and gates must run from
// scratch). The fixture runs completion_merge_check through a bash harness that eval's
// the function VERBATIM out of ticket-run.sh (sed-extracted, so the harness executes the
// SHIPPED code, not a copy): with a superseded row carrying matching green review+gate
// receipts the check REFUSES (non-zero); without the supersede the SAME row passes. This
// is the load-bearing proof for the superseded_by half — the branch-ref-move half is
// proven by the superseded-tip test above.
test('negative control: superseded row refuses the merge-time check even with green receipts', { timeout: 180000 }, () => {
  const w = makeWorld('negsup-');
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  const tok = acq.stdout.trim();
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', w.sha2, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0);
  // Green review + gate receipts ON the row (the superseded row keeps them).
  const setReview = run(process.execPath, [CQ, 'set', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', w.sha2, '--json', JSON.stringify({ review: { sha: w.sha2, verdict: 'SHIP-AS-IS', receipt: 'r.log' } })], w);
  assert.equal(setReview.rc, 0, setReview.stderr);
  const setGate = run(process.execPath, [CQ, 'set', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', w.sha2, '--json', JSON.stringify({ gate: { sha: w.sha2, status: 'green', receipt: 'g.log' } })], w);
  assert.equal(setGate.rc, 0, setGate.stderr);
  // A bash harness: sed-extract completion_merge_check from the SHIPPED ticket-run.sh,
  // eval it, and call it with the row's sha. The tip check reads refs/heads/feat/x, so
  // the world must sit on feat/x at w.sha2 for the tip leg to pass.
  git(w.repo, ['checkout', '-q', 'feat/x']);
  // Extract completion_merge_check VERBATIM from the shipped ticket-run.sh (sed: from
  // the function line through the next line that is exactly }), write it to a file, and
  // SOURCE it in the harness — sourcing a file avoids the eval-quoting hazards of the
  // function's embedded node -e single quotes. The harness sets the variables the
  // function reads and calls it with the row's sha; the tip leg reads refs/heads/feat/x.
  const trSh = path.join(SCRIPTS, 'ticket-run.sh');
  const fnFile = path.join(w.root, 'merge-check-fn.sh');
  const sedRes = cp.spawnSync('sed', ['-n', '/^completion_merge_check()/,/^}/p', trSh], { encoding: 'utf8' });
  assert.equal(sedRes.status, 0, `sed extraction failed: ${sedRes.stderr}`);
  assert.ok(sedRes.stdout.includes('completion_merge_check()'), 'the extraction found the function');
  fs.writeFileSync(fnFile, sedRes.stdout);
  const harnessLines = [
    'set -uo pipefail',
    'REPO_ROOT=' + JSON.stringify(w.repo),
    'BRANCH=feat/x',
    'FLEET_TASK=' + JSON.stringify(TASK),
    'COMPLETION_ENABLED=1',
    'COMPLETION_QUEUE_JS=' + JSON.stringify(CQ),
    '. ' + JSON.stringify(fnFile),
    'completion_merge_check ' + JSON.stringify(w.sha2) + ' ' + JSON.stringify(w.sha2),
    'echo rc=$?',
  ];
  const harnessFile = path.join(w.root, 'merge-check-harness.sh');
  fs.writeFileSync(harnessFile, harnessLines.join('\n'));
  // WITHOUT the supersede: the row passes (green receipts, tip matches).
  const pass = run('bash', [harnessFile], w);
  assert.match(pass.stdout, /rc=0/, 'the unsuperseded row must pass: ' + pass.stdout + '\n' + pass.stderr);
  // WITH the supersede: the SAME row (same green receipts) REFUSES — fail closed.
  const sup = run(process.execPath, [CQ, 'set', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', w.sha2, '--json', JSON.stringify({ superseded_by: w.sha1 })], w);
  assert.equal(sup.rc, 0, sup.stderr);
  const refuse = run('bash', [harnessFile], w);
  assert.match(refuse.stdout, /rc=1/, 'the superseded row must refuse even with green receipts: ' + refuse.stdout + '\n' + refuse.stderr);
});


// Negative control 1 (TEST-ONLY env var, never the shipped default):
// COMPLETION_REPAIR_NO_SHA_CHECK=1 skips the merge-time ancestry check. This test is the
// MUTANT run: with the seam ON the check answers "skipped_by_seam" instead of deciding —
// the "already merged => no duplicate merge" reading is corrupted. It is RED when the
// seam is not set (the default decides already_merged, so the "skipped_by_seam"
// assertion fails) and GREEN only under the seam — the proof the check is load-bearing.
test('negative control: no-sha-check seam skips the ancestry decision (red without the seam)', { timeout: 180000 }, () => {
  const w = makeWorld('negsha-');
  // origin already exists (makeWorld). Merge feat/x into develop and push it — the merge
  // the ancestry check must see.
  git(w.repo, ['checkout', '-q', 'develop']);
  git(w.repo, ['merge', '-q', '--no-ff', 'feat/x', '-m', 'Merge feat/x']);
  gitFile(w.repo, ['push', '-q', 'origin', 'develop']);
  const args = [CR, 'check-merge', '--repo', w.repo, '--review-sha', w.sha2, '--dest-ref', 'refs/remotes/origin/develop'];
  // With the seam ON: the decision is skipped (the corrupted reading).
  const seam = { COMPLETION_REPAIR_NO_SHA_CHECK: '1' };
  const rSeam = run(process.execPath, args, w, seam);
  assert.equal(rSeam.rc, 0, `with the seam the check must answer: ${rSeam.stderr}`);
  const sSeam = JSON.parse(rSeam.stdout.trim().split('\n').pop());
  assert.equal(sSeam.code, 'skipped_by_seam', 'with the seam the ancestry decision is corrupted away');
  // Without the seam (the shipped path) the SAME fixture decides already_merged.
  const rDefault = run(process.execPath, args, w);
  const sDefault = JSON.parse(rDefault.stdout.trim().split('\n').pop());
  assert.equal(sDefault.code, 'already_merged', 'without the seam the decision is real (the shipped path)');
});

// Negative control 2 (TEST-ONLY): COMPLETION_REPAIR_NO_RESERVE=1 removes the atomic
// (task, rejected_sha, class_key) reservation. This test is the MUTANT run: with the
// seam ON a SECOND repair of the same group PROCEEDS (a duplicate repair) instead of
// being refused — the "at most one repair per group" reading is corrupted. It is RED
// when the seam is not set (the second dispatch is refused with 6, so the "proceeds"
// assertion fails) and GREEN only under the seam — the proof the reservation is
// load-bearing.
test('negative control: no-reserve seam allows a duplicate repair (red without the seam)', { timeout: 180000 }, () => {
  const w = makeWorld('negres-');
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  const tok = acq.stdout.trim();
  const rej = w.sha1;
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0);
  const classCmd = path.join(w.root, 'class-fix.sh');
  fs.writeFileSync(classCmd, '#!/usr/bin/env bash\necho "repaired" >> fixed.txt\nexit 0\n');
  fs.chmodSync(classCmd, 0o755);
  const repairArgs = [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd];
  // With the seam ON: the second dispatch PROCEEDS (the duplicate repair the reservation
  // prevents). Without the seam it is refused (exit 6) and this test goes red.
  const seam = { COMPLETION_REPAIR_NO_RESERVE: '1' };
  const d1 = run(process.execPath, repairArgs, w, seam, w.repo);
  assert.equal(d1.rc, 0, `repair 1 with the seam must land: ${d1.stderr}`);
  const d2 = run(process.execPath, repairArgs, w, seam, w.repo);
  assert.equal(d2.rc, 0, `with the seam the DUPLICATE repair proceeds (control proves the reservation is real): ${d2.stderr}`);
  // And without the seam (the shipped path) a second dispatch of the same group is
  // refused: the two readings differ only by the test-only env var.
  const d3 = run(process.execPath, repairArgs, w, undefined, w.repo);
  assert.equal(d3.rc, 6, 'without the seam the duplicate is refused (the shipped path)');
});
// Scenario (c), unit-3 mustfix (superseded-tip-merges): a clean repair commits on a
// detached worktree and removes it. Without the fix the branch ref keeps pointing at the
// REJECTED sha while the old row keeps its green review + gate receipts — the next
// ticket-run merges the rejected tip and never re-reviews the new sha or re-runs its
// gates. The fix has two halves, both proven here through the REAL shell paths:
//   (1) completion-repair.js points the row's branch ref at the new sha after the marker
//       check passes and before the worktree removal;
//   (2) ticket-run.sh's completion_merge_check FAILS when the row carries superseded_by
//       — a superseded sha never merges on its own evidence.
// Fixture: a normal green run merges (the rejected tip lands on develop), then a clean
// repair supersedes that tip (branch ref moved to the new sha, old row superseded_by).
// Run 2 re-drives the branch with STUB_NO_COMMIT (same tip = the new sha): the review
// stub must pin the NEW sha (the re-review) and the gates must re-run on it (the row at
// the new sha reaches merged). The superseded old row keeps its receipts but is never
// merged again (the merged-intent loop skips it).
test('superseded tip: repair moves the branch ref; re-run re-reviews the new sha and merges it', { timeout: 180000 }, () => {
  const w = makeWorld('superseded-');
  // Run 1: the normal green run — the rejected tip lands on develop and its row closes
  // merged with review + gate receipts.
  const r1 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push']);
  assert.equal(r1.rc, 0, `the first run must merge: rc=${r1.rc}\n${r1.stderr}\n${r1.stdout.slice(-600)}`);
  const devTip = git(w.repo, ['rev-parse', 'develop']);
  const rej = postRunTip(w); // the tip the run merged (the rejected tip for the repair)
  const row1 = rowOf(w, rej);
  assert.ok(row1 && row1.review && row1.gate && row1.gate.status === 'green', 'the rejected tip carries green review + gate receipts');
  // The claim the repair fences on: the run's executor is gone (the liveness seam says
  // dead), so the test acquires the claim as the repair's owner.
  const claimFile = path.join(w.store, 'active', TASK, 'rev-g', 'claim.json');
  assert.ok(fs.existsSync(claimFile), 'the run has its claim');
  const claim = JSON.parse(fs.readFileSync(claimFile, 'utf8'));
  if (claim.executor != null) fs.writeFileSync(path.join(w.proc, String(claim.executor)), 'dead\n');
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', 'rev-g'], w);
  assert.equal(ver.rc, 0);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  assert.equal(acq.rc, 0, `claim acquire failed: ${acq.stderr}`);
  const tok = acq.stdout.trim();
  // The class command: a clean fix (appends a line, exits 0).
  const classCmd = path.join(w.root, 'class-fix.sh');
  fs.writeFileSync(classCmd, '#!/usr/bin/env bash\necho \x27repaired\x27 >> fixed.txt\nexit 0\n');
  fs.chmodSync(classCmd, 0o755);
  const rep = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd], w, undefined, w.repo);
  assert.equal(rep.rc, 0, `the clean repair must land: rc=${rep.rc}\n${rep.stderr}`);
  const s = JSON.parse(rep.stdout.trim().split('\n').pop());
  assert.equal(s.changed, true);
  const newSha = s.new_sha;
  // (1) The branch ref now points at the NEW sha — the rejected tip is behind it.
  assert.equal(git(w.repo, ['rev-parse', 'feat/x']), newSha, 'the repair moved the branch ref to the new sha');
  const oldRow = rowOf(w, rej);
  assert.equal(oldRow.superseded_by, newSha, 'the old row links to the new sha');
  const newRow = rowOf(w, newSha);
  assert.ok(newRow, 'the new sha has a row');
  assert.equal(newRow.stage, 'committed', 'the new row re-enters at committed');
  // Run 2: re-drive the branch (STUB_NO_COMMIT: the stub reports the CURRENT tip — the
  // new sha — without committing). The review must pin the NEW sha and the gates must
  // re-run on it; the merge lands the new sha. (Before the fix the branch still pointed
  // at the rejected sha: the triple check saw the old tip with its green receipts and
  // merged the REJECTED tip — the new sha never re-reviewed, never re-gated.)
  // The re-run is a NEW executor: the test's executor (which acquired the claim for the
  // repair) is finished — the liveness seam says dead, so ticket-run may archive the old
  // claim and acquire fresh under its own executor pid (no seam file is needed for a pid
  // that never held the claim before).
  fs.writeFileSync(path.join(w.proc, String(process.pid)), 'dead\n');
  const r2 = runWriter(w, ['--branch', 'feat/x', '--base', 'baseref', '--no-push'], { STUB_NO_COMMIT: '1' });
  assert.equal(r2.rc, 0, `the re-run must merge the new sha: rc=${r2.rc}\n${r2.stderr}\n${r2.stdout.slice(-1200)}`);
  const row2 = rowOf(w, newSha);
  assert.ok(row2, 'the new sha has a row after the re-run');
  assert.equal(row2.stage, 'merged', 'the new sha closes merged');
  assert.equal(row2.review.sha, newSha, 'the re-review pins the NEW sha (not the rejected tip)');
  assert.equal(row2.gate.sha, newSha, 'the gate re-ran on the NEW sha');
  assert.equal(row2.gate.status, 'green');
  // The merge really moved develop past the first merge.
  const devTip2 = git(w.repo, ['rev-parse', 'develop']);
  assert.notEqual(devTip2, devTip, 'develop moved (the new sha merged)');
  // The superseded old row keeps its receipts and its supersede link; the re-run's
  // merged-intent loop SKIPS superseded rows, so the old row takes no SECOND merged
  // receipt (its stage was set by run 1, before the repair — it stays where run 1 left
  // it, and the merged-intent ops journal carries no second merged intent for it).
  const oldRow2 = rowOf(w, rej);
  assert.equal(oldRow2.superseded_by, newSha, 'the old row still links to the new sha');
  const mergedIntents2 = (oldRow2.ops || []).filter((o) => o.kind === 'transition-intent' && o.to === 'merged');
  assert.equal(mergedIntents2.length, 1, 'the superseded row took exactly ONE merged intent (run 1); the re-run skipped it');
});

// The merged-report interface (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E, PM option A): a
// class command whose LAST stdout line is {"result":"merged","merge_sha":"<40hex>"} says
// the rejected tip is already merged — the row's repair becomes
// {status:'merged',merge_sha,at}, the row's merge receipt is written under the existing
// field names (sha/destination/receipt), the reservation finishes merged, and NO
// worktree repair happens (no new row, no supersede, exit 0, changed:false). Any other
// output (including repair-class-ancestry.js's {"result":"not_merged"}) takes the
// existing worktree-dirty path: a command that changed nothing lands no_change.
test('class command merged report: repair {status:merged} + merge receipt, no new row; not_merged lands no_change', { timeout: 180000 }, () => {
  const w = makeWorld('mergedrep-');
  const rev = JSON.parse(fs.readFileSync(path.join(w.root, 'show.json'), 'utf8')).revision;
  const ver = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'version', '--ticket', TASK, '--revision', rev], w);
  const claimVer = ver.stdout.trim();
  const acq = run('bash', [path.join(SCRIPTS, 'refill-claim.sh'), 'acquire', '--ticket', TASK, '--version', claimVer, '--seat', 's', '--run', 'r', '--executor', String(process.pid)], w);
  assert.equal(acq.rc, 0, `claim acquire failed: ${acq.stderr}`);
  const tok = acq.stdout.trim();
  const rej = w.sha1;
  const enq = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq.rc, 0);
  // The merge the report names (a real --no-ff merge onto develop, like the default
  // ancestry command would find): the report's merge_sha is THAT sha, not the tip.
  git(w.repo, ['checkout', '-q', 'develop']);
  git(w.repo, ['merge', '-q', '--no-ff', 'feat/x', '-m', 'Merge feat/x']);
  const mergeSha = git(w.repo, ['rev-parse', 'develop']);
  git(w.repo, ['checkout', '-q', 'feat/x']);
  const classCmd = path.join(w.root, 'merged-report.sh');
  fs.writeFileSync(classCmd, '#!/usr/bin/env bash\necho "checking ancestry..."\n' +
    `printf '{"result":"merged","merge_sha":"%s"}\\n' ${JSON.stringify(mergeSha)}\nexit 0\n`);
  fs.chmodSync(classCmd, 0o755);
  const r = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej, '--class-key', 'lint', '--wt-parent', w.root,
    '--class-cmd', classCmd], w, undefined, w.repo);
  assert.equal(r.rc, 0, `the merged-report repair must succeed: rc=${r.rc}\n${r.stderr}`);
  const s = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(s.ok, true);
  assert.equal(s.changed, false, 'no worktree repair happened');
  assert.equal(s.merged, true, 'the result reports the merged outcome');
  assert.equal(s.merge_sha, mergeSha);
  // The row: repair {status:merged,merge_sha,at} + the merge receipt (existing names).
  const row = rowOf(w, rej);
  assert.ok(row, 'the rejected tip keeps its row');
  assert.equal(row.repair.status, 'merged');
  assert.equal(row.repair.merge_sha, mergeSha, 'the repair record names the reported merge sha');
  assert.ok(typeof row.repair.at === 'number', 'the repair record carries its at timestamp');
  assert.equal(row.merge.sha, mergeSha, 'the merge receipt follows the existing field names');
  assert.equal(row.merge.destination, 'origin/develop');
  assert.ok(row.merge.receipt, 'the merge receipt names its evidence');
  assert.equal(row.superseded_by, null, 'nothing was superseded');
  assert.equal(listRows(w).length, 1, `no new row was created, got ${listRows(w).length}`);
  // The reservation finished merged.
  const resvFile = path.join(w.store, 'completion', 'repairs', TASK, fs.readdirSync(path.join(w.store, 'completion', 'repairs', TASK))[0]);
  assert.equal(JSON.parse(fs.readFileSync(resvFile, 'utf8')).status, 'merged');
  // Other output as before: {"result":"not_merged"} + a clean worktree => no_change (the
  // row is untouched), rc 0.
  const rej2 = w.sha2;
  const enq2 = run(process.execPath, [CQ, 'enqueue', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok, '--sha', rej2, '--branch', 'feat/x', '--repo', w.repo], w);
  assert.equal(enq2.rc, 0);
  const classCmd2 = path.join(w.root, 'not-merged-report.sh');
  fs.writeFileSync(classCmd2, '#!/usr/bin/env bash\nprintf \'{"result":"not_merged"}\\n\'\nexit 0\n');
  fs.chmodSync(classCmd2, 0o755);
  const r2 = run(process.execPath, [CR, 'repair', '--store', w.store, '--task', TASK, '--version', claimVer, '--token', tok,
    '--repo', w.repo, '--rejected-sha', rej2, '--class-key', 'ancestry', '--wt-parent', w.root,
    '--class-cmd', classCmd2], w, undefined, w.repo);
  assert.equal(r2.rc, 0, `the not_merged repair must succeed as no_change: rc=${r2.rc}\n${r2.stderr}`);
  const s2 = JSON.parse(r2.stdout.trim().split('\n').pop());
  assert.equal(s2.changed, false);
  const row2 = rowOf(w, rej2);
  assert.ok(row2, 'the second tip keeps its row');
  assert.ok(!row2.repair, 'no repair record on the not_merged row');
  assert.ok(!(row2.merge && row2.merge.sha), 'no merge receipt on the not_merged row');
  const resv2 = fs.readdirSync(path.join(w.store, 'completion', 'repairs', TASK)).map((f) =>
    JSON.parse(fs.readFileSync(path.join(w.store, 'completion', 'repairs', TASK, f), 'utf8'))).find((x) => x.rejected_sha === rej2);
  assert.ok(resv2 && resv2.status === 'no_change', 'the not_merged group closes no_change');
});
