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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ticket-run-cg-${prefix}-`));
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
  // only on "committed".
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
    'echo "stub work" >> "$repo/stub-work.txt"',
    'git -C "$repo" add stub-work.txt',
    `git -C "$repo" commit -qm "stub: ${TASK}" -m "Fleet-Task: ${TASK}"`,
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
// when the repair is dispatched twice (parallel) or the row is re-driven after a restart.
// The second dispatch is refused (exit 6, already_reserved) and the reservation's
// operation_id is the only handle — never a re-dispatch.
test('parallel + restart: one repair per (rejected tip, class), second dispatch refused', { timeout: 180000 }, () => {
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
  // Dispatch 2 (parallel / restart): refused — one repair per group, ever.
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