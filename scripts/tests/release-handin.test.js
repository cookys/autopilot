'use strict';
require('../lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/tests/release-handin.test.js
//
// release-handin.js: the ticket is handed in on the ORIGINAL card once the release it waits for is
// live. Five cases over one fake fleet and one fake repo — four live, one negative control:
//   (1) three tickets whose merge commit IS an ancestor of --live-ref are candidates, and
//       --apply writes exactly the sequence the contract names on each: the readback first, then
//       EITHER `task result <id> done` whose text leads with `Pinned: <host> <sha16>` (all_met) OR
//       ONE `[release-handin]` comment leading with the same pin line and naming the gap (not met).
//       No child ticket is ever created: every write names one of the three.
//   (2) the ticket whose merge commit is NOT an ancestor of --live-ref is untouched: no write at
//       all, reason not_live. This is the case the pre-fix path left waiting forever.
//   (3) a second pass writes nothing: a ticket already carrying the pin is skipped (already_pinned)
//       and one already handed in is skipped (handed_in). The pin is never commented or handed in
//       twice, in either --json or --apply form.
//   (4) --task <id> limits the pass to that ticket; the others are not read.
//   (5) NEGATIVE CONTROL: with the ancestry leg stubbed to always answer "live" (a mutant copy of
//       the script whose `ancestry` returns 'live' unconditionally), case (2)'s ticket becomes a
//       candidate and gets written. Proves case (2) is decided by the live ref and not by the
//       fixture happening to lack the commit. The unmutated script is shown skipping the same
//       ticket as not_live on the SAME fixture first, so the control cannot be vacuous.
//   (7) MULTI-REPO: the ticket's merge commit is live in the SECOND --repo while the first holds
//       only a not_live merge for the same id. The candidate must name the repo holding the live
//       merge — readback and the pin must not run against the wrong repo's sha.
//   (8) --no-readback --apply: with the readback off the pin is still written (one comment leading
//       with `Pinned:`), the row counts as applied, and --apply exits 0 — no mode left broken.
// Sandbox HOME and GIT_CONFIG_GLOBAL point at the temp dir; the fake fleet records every argv.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { ancestry: modAncestry } = require('../release-handin.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'release-handin.js');
const TASK_LIVE_A = '01M9K9EM79K96S5PTNVZQ6WQER';
const TASK_LIVE_B = '01M9K9EM79K96S5PTNVZQ6WQEA';
const TASK_LIVE_C = '01M9K9EM79K96S5PTNVZQ6WQEB';
const TASK_PENDING = '01M9K9EM79K96S5PTNVZQ6WQEC'; // merged, but not yet an ancestor of HEAD
const TASK_NOWAIT = '01M9K9EM79K96S5PTNVZQ6WQED'; // no release wait at all
const TASK_CLEARED = '01M9K9EM79K96S5PTNVZQ6WQEE'; // wait satisfied and CLEARED by the courier
const TASK_CLEARED_NO_REF = '01M9K9EM79K96S5PTNVZQ6WQEF'; // cleared ball, no release sha anywhere
const SEAT = 'tw/courier/member';

// The suite builds every fixture under os.tmpdir(). On a host whose /tmp is read-only (the dispatch
// verification command runs `env -u TMPDIR node --test ...`), os.tmpdir() resolves to /tmp and every
// mkdtemp dies with EROFS. When os.tmpdir() is not writable, repoint TMPDIR at lib/big-tmp.js's root
// ($AUTOPILOT_BIG_TMP, else /fast/<user>/autopilot-tmp); when even that resolves to the unwritable
// os.tmpdir() (a host where the whole fast tree is read-only), fall back to a scratch dir under the
// worktree, removed at exit. On a writable host this whole block is a no-op. (Same block as
// affected-suites.test.js.)
{
  let writable = false;
  try { fs.accessSync(os.tmpdir(), fs.constants.W_OK); writable = true; } catch { /* EROFS/EACCES */ }
  if (!writable) {
    const { bigTmpRoot } = require('../lib/big-tmp.js');
    let root = bigTmpRoot();
    if (root === os.tmpdir()) { // big-tmp fell through to the unwritable os.tmpdir()
      root = fs.mkdtempSync(path.join(__dirname, '..', '.release-handin-scratch-'));
      process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    process.env.TMPDIR = root;
  }
}

function tempDir() {
  // tempDir() follows TMPDIR the way every other rail in this repo does (lib/runtime-paths.js); the
  // block above guarantees TMPDIR names a writable root even when os.tmpdir() does not.
  const base = String(process.env.TMPDIR || os.tmpdir());
  return fs.mkdtempSync(path.join(base, 'release-handin-'));
}

function testEnv(dir) {
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: 'file:git+ssh:http:https',
  };
  delete env.GIT_DIR;
  return env;
}

const GIT_ID = ['git', '-c', 'user.name=t', '-c', 'user.email=t@t'];
// Commit shas are only stable across runs when the dates are pinned too: two fixture repos built
// in the same second can otherwise collide on identical (tree, message, parent, author) tuples and
// produce the SAME sha, which silently breaks any test that compares shas between repos.
const GIT_DATE = '2026-12-14T00:00:00+00:00';
const GIT_DATE_ENV = { GIT_AUTHOR_DATE: GIT_DATE, GIT_COMMITTER_DATE: GIT_DATE };

function git(args, cwd, env) {
  const result = spawnSync(GIT_ID[0], [...GIT_ID.slice(1), ...args], {
    cwd, encoding: 'utf8', env: { ...env, ...GIT_DATE_ENV }, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// One commit on develop whose merge message carries `Fleet-Task: <taskId>`, exactly the evidence
// release-wait-backfill.js and ticket-reconcile.js look for. `fileTag`/`branchTag` keep two
// fixtures that merge the SAME id distinct: identical (tree, message, parent, author, date)
// tuples hash to the SAME sha, which would silently break any test comparing shas between repos.
function mergeTicket(repo, env, taskId, { fileTag = '', branchTag = '' } = {}) {
  const branch = `feat/${taskId.slice(-4)}${branchTag}`;
  git(['checkout', '-q', '-b', branch], repo, env);
  const f = path.join(repo, `${taskId.slice(-4)}${fileTag}.txt`);
  fs.writeFileSync(f, `${taskId}\n`);
  git(['add', f], repo, env);
  git(['commit', '-qm', `work\n\nFleet-Task: ${taskId}\n`], repo, env);
  git(['checkout', '-q', 'develop'], repo, env);
  git(['merge', '--no-ff', '-qm', `Merge ${taskId.slice(-4)}\n\nFleet-Task: ${taskId}\n`, branch], repo, env);
  return git(['rev-parse', 'HEAD'], repo, env);
}

// Fake fleet: `tasks` cats the fixture, `task show <id> --json` answers from the fixture PLUS the
// writes this same process already made (a second pass over the same card is the scenario under
// test, and the pin only exists after the first write), and every write verb appends one JSON line
// to the log.
function fakeFleet(dir, fixture, tasksFile) {
  const bin = path.join(dir, 'fake-fleet');
  const log = path.join(dir, 'fleet.log');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(${JSON.stringify(fixture)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'tasks') {
  process.stdout.write('warning: noisy\\n' + JSON.stringify(fixture));
  process.exit(0);
}
if (argv[0] === 'task' && argv[1] === 'show') {
  const row = (fixture.tasks || []).find((t) => t.task_id === argv[2]) || { task_id: argv[2], state: 'unknown' };
  // What earlier passes wrote to THIS card comes back the way the courier returns it: a comment is
  // a comment, a hand-in is a hand-in. Without this the second pass could never see the pin it is
  // supposed to skip, and the case would pass for the wrong reason.
  const seen = ${JSON.stringify(log)};
  const mine = fs.existsSync(seen)
    ? fs.readFileSync(seen, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l))
      .filter((w) => w[2] === argv[2] && (w[1] === 'comment' || (w[1] === 'result' && w[3] === 'done')))
    : [];
  const comments = [...(Array.isArray(row.comments) ? row.comments : []),
    ...mine.filter((w) => w[1] === 'comment').map((w) => ({ text: w[3] }))];
  const handedIn = mine.filter((w) => w[1] === 'result').pop();
  process.stdout.write(JSON.stringify({
    ...row,
    ...(comments.length ? { comments } : {}),
    ...(handedIn ? { state: 'result_reported', result_text: handedIn[4] } : {}),
  }));
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(tasksFile)}, JSON.stringify(argv) + '\\n');
process.exit(0);
`, { mode: 0o755 });
  return { bin, log };
}

// The readback stub: one JSON line per call, answering either an all-met card or a card with one
// unmet item, chosen by the task id it is asked about. A node stub, not bash: the rail's result is
// JSON and `echo 'a' "$var" 'b'` would splice spaces into the string it is building.
function readbackStub(dir, metTask) {
  const file = path.join(dir, 'readback-stub.js');
  fs.writeFileSync(file, `#!${process.execPath}
const argv = process.argv.slice(2);
const i = argv.indexOf('--task');
const task = i >= 0 ? argv[i + 1] : '';
const allMet = task === ${JSON.stringify(metTask)};
process.stdout.write(JSON.stringify({
  schema: 'readback-verdict/1', task, status: 'verdict', all_met: allMet,
  handin_text: allMet ? 'Used: user tw/courier/member ev 2026-12-14' : null,
  items: allMet
    ? [{ n: 1, text: 'rail ships', verdict: 'met', reading: 'rc=0' }]
    : [
      { n: 1, text: 'rail ships', verdict: 'met', reading: 'rc=0' },
      { n: 2, text: 'host pin', verdict: 'unmet', reading: 'Pinned: line absent' },
    ],
}) + '\\n');
`, { mode: 0o755 });
  return file;
}

// The wait names the release component and a hex sha, the shape the typed-wait grammar accepts.
// The sha is the pre-release base commit: what decides "live" is the merge commit git re-derives
// from `Fleet-Task: <id>`, so a wait whose sha is a real (older) commit reads as the live fact.
// TASK_CLEARED is the shape the courier actually leaves behind once a wait is satisfied —
// `waiting_on` back to null, `ball_reason` holding only the component, and the release sha quoted
// in the ticket's own evidence line. That is the live symptom this script exists for.
function fixture(dir, releaseSha) {
  const p = path.join(dir, 'tasks-fixture.json');
  const wait = `release:autopilot@${releaseSha}`;
  fs.writeFileSync(p, JSON.stringify({
    envelope: { complete: true },
    tasks: [
      { task_id: TASK_LIVE_A, state: 'waiting', waiting_on: { raw: wait } },
      { task_id: TASK_LIVE_B, state: 'waiting', waiting_on: { raw: wait } },
      { task_id: TASK_LIVE_C, state: 'waiting', comments: [{ text: '等上線後讀回' }], waiting_on: wait },
      { task_id: TASK_PENDING, state: 'waiting', waiting_on: { raw: wait } },
      { task_id: TASK_NOWAIT, state: 'running' },
      {
        task_id: TASK_CLEARED,
        state: 'task_accepted',
        waiting_on: null,
        ball_reason: 'release:autopilot',
        ball_holder: 'train:autopilot',
        evidence_extension_reason: `憑據：已合 develop ${releaseSha.slice(0, 12)}，含於換版 ${releaseSha.slice(0, 12)}（01M9QE7MMV）。上線後讀回。`,
      },
      // The cleared ball but NO release sha in any declared field: still not enough to act on.
      { task_id: TASK_CLEARED_NO_REF, state: 'task_accepted', waiting_on: null, ball_reason: 'release:autopilot' },
    ],
  }, null, 2));
  return p;
}

function fakeRepo(dir, env, liveTasks) {
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(['init', '-q', '-b', 'develop', repo], repo, env);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], repo, env);
  git(['commit', '-qm', 'base'], repo, env);
  // The three already-live tickets merge first; the pending one merges last, and then ONE more
  // commit lands on develop so the live ref moves past it: --live-ref HEAD is the pinned live sha.
  for (const t of liveTasks) mergeTicket(repo, env, t);
  fs.writeFileSync(path.join(repo, 'after.txt'), 'after\n');
  git(['add', 'after.txt'], repo, env);
  git(['commit', '-qm', 'post-release work'], repo, env);
  return repo;
}

function runScript(args, env, script = SCRIPT) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 60000 });
}

function logLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// One fixture: repo + fleet + readback stub. The repo is built FIRST so the wait can name a real
// commit sha (the typed-wait grammar only accepts hex), and FLEET_BIN points every child at the
// fake fleet — the script reads the binary through lib/fleet-read.js, never from argv.
function setup(liveTasks, { pending = false } = {}) {
  const dir = tempDir();
  const env = testEnv(dir);
  const repo = fakeRepo(dir, env, liveTasks);
  // With `pending`, TASK_PENDING's merge lands AFTER the post-release commit and liveSha is taken
  // BEFORE that merge (test (2)/(5) shape): the pending merge is then strictly NOT an ancestor of
  // liveSha by construction, not by accident of parent order.
  const liveSha = pending ? git(['rev-parse', 'HEAD'], repo, env) : git(['rev-parse', 'HEAD~1'], repo, env);
  if (pending) mergeTicket(repo, env, TASK_PENDING);
  const fixtureFile = fixture(dir, liveSha);
  const tasksFile = path.join(dir, 'writes.log');
  const fleet = fakeFleet(dir, fixtureFile, tasksFile);
  const stub = readbackStub(dir, TASK_LIVE_A);
  return { dir, env: { ...env, FLEET_BIN: fleet.bin }, fixtureFile, tasksFile, fleet, repo, stub, releaseSha: liveSha };
}

const BASE_ARGS = ['--seat', SEAT, '--live-ref', 'HEAD', '--host', 'test-host'];

test('(1) three already-live tickets are candidates; --apply writes pin + readback + handin on each', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const args = [...BASE_ARGS, '--repo', fx.repo, '--readback', `${process.execPath} ${fx.stub}`, '--task', TASK_LIVE_A,
    '--task', TASK_LIVE_B, '--task', TASK_LIVE_C];

  const dry = runScript([...args, '--json'], fx.env);
  assert.strictEqual(dry.status, 0, dry.stderr);
  const listed = JSON.parse(dry.stdout);
  assert.strictEqual(listed.summary.candidates, 3, JSON.stringify(listed.rows));
  assert.strictEqual(listed.summary.skipped, 0);
  // The dry run writes nothing at all.
  assert.deepStrictEqual(logLines(fx.tasksFile), []);

  const applied = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(applied.status, 0, applied.stderr);
  const doc = JSON.parse(applied.stdout);
  assert.strictEqual(doc.summary.apply_failed, 0, JSON.stringify(doc.rows));
  const writes = logLines(fx.tasksFile);
  const verbs = writes.map((w) => w.slice(0, 3).join(' '));

  // A: all_met -> the hand-in on the SAME ticket, carrying the pin line and a Used: line.
  const doneA = writes.find((w) => w[1] === 'result' && w[2] === TASK_LIVE_A && w[3] === 'done');
  assert.ok(doneA, `expected the all-met ticket to be handed in: ${JSON.stringify(writes)}`);
  assert.match(String(doneA[4]), /^Pinned: test-host [0-9a-f]{16}\n/, `hand-in must lead with the pin: ${doneA[4]}`);
  assert.ok(String(doneA[4]).includes('Used:'), `hand-in text must carry a Used: line: ${doneA[4]}`);
  // Exactly one comment per not-met ticket, and it is the pin + the gap in ONE note.
  for (const id of [TASK_LIVE_B, TASK_LIVE_C]) {
    assert.ok(!writes.some((w) => w[1] === 'result' && w[2] === id), `${id} must not be handed in`);
    const notes = writes.filter((w) => w[1] === 'comment' && w[2] === id);
    assert.strictEqual(notes.length, 1, `expected exactly one note on ${id}: ${JSON.stringify(notes)}`);
    assert.match(notes[0][3], /^Pinned: test-host [0-9a-f]{16}\n/, `the note must lead with the pin: ${notes[0][3]}`);
    assert.ok(notes[0][3].includes('[release-handin]'), `the note must carry the rail's outcome: ${notes[0][3]}`);
    assert.ok(notes[0][3].includes('缺項'), `the note must name what is missing: ${notes[0][3]}`);
  }
  // Never a child ticket: no write anywhere names a task other than the three.
  const touched = [...new Set(writes.map((w) => w[2]))].sort();
  assert.deepStrictEqual(touched, [TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C].sort());
});

test('(2) a merged ticket whose commit is NOT live is untouched (not_live)', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  // The pending ticket merges AFTER the "after.txt" commit. The pinned live ref is taken BEFORE
  // that commit — a rollout that stopped one release short — so the pending merge commit is not
  // an ancestor of --live-ref while the three earlier ones still are.
  const liveSha = git(['rev-parse', 'HEAD~1'], fx.repo, fx.env);
  const pendingSha = mergeTicket(fx.repo, fx.env, TASK_PENDING);

  const args = ['--seat', SEAT, '--live-ref', liveSha, '--host', 'test-host', '--repo', fx.repo];
  const dry = runScript([...args, '--json'], fx.env);
  assert.strictEqual(dry.status, 0, dry.stderr);
  const listed = JSON.parse(dry.stdout);
  const row = listed.rows.find((r) => r.task_id === TASK_PENDING);
  assert.strictEqual(row.action, 'skip');
  assert.strictEqual(row.reason, 'not_live', JSON.stringify(listed.rows));
  assert.strictEqual(listed.summary.by_reason.not_live, 1);
  // The three live ones are still candidates in the same pass: the rule is per ticket.
  assert.strictEqual(listed.summary.candidates, 3);

  const applied = runScript([...args, '--readback', `${process.execPath} ${fx.stub}`, '--apply', '--json'], fx.env);
  assert.strictEqual(applied.status, 0, applied.stderr);
  const writes = logLines(fx.tasksFile);
  assert.ok(!writes.some((w) => w[2] === TASK_PENDING), `the not-live ticket must not be written: ${JSON.stringify(writes)}`);
  assert.ok(!writes.some((w) => w[2] === TASK_NOWAIT), `a ticket with no release wait must not be written: ${JSON.stringify(writes)}`);
  assert.ok(pendingSha.length >= 40);
});

test('(3) a second pass writes nothing: already-pinned and already-handed-in are both skipped', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const args = [...BASE_ARGS, '--repo', fx.repo, '--readback', `${process.execPath} ${fx.stub}`,
    '--task', TASK_LIVE_A, '--task', TASK_LIVE_B];

  const first = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(first.status, 0, first.stderr);
  // A is the all-met ticket (handed in, pin rides inside the hand-in text); B is not met (one
  // comment carrying the pin and the gap). Both must now be recognised on a second read.
  const afterFirst = logLines(fx.tasksFile);
  assert.ok(afterFirst.some((w) => w[1] === 'result' && w[2] === TASK_LIVE_A), JSON.stringify(afterFirst));
  assert.ok(afterFirst.some((w) => w[1] === 'comment' && w[2] === TASK_LIVE_B && /^Pinned: /.test(w[3])),
    JSON.stringify(afterFirst));

  const second = runScript([...args, '--json'], fx.env);
  assert.strictEqual(second.status, 0, second.stderr);
  const listed = JSON.parse(second.stdout);
  const byId = Object.fromEntries(listed.rows.map((r) => [r.task_id, r]));
  assert.strictEqual(byId[TASK_LIVE_B].reason, 'already_pinned', JSON.stringify(listed.rows));
  assert.strictEqual(byId[TASK_LIVE_A].reason, 'handed_in', JSON.stringify(listed.rows));
  assert.strictEqual(listed.summary.candidates, 0, JSON.stringify(listed.rows));
  // The second pass wrote nothing at all: no pin commented twice, no second hand-in.
  assert.deepStrictEqual(logLines(fx.tasksFile), afterFirst, 'the second pass wrote again');

  // And an --apply pass still writes nothing either, which is the shape a repeated schedule hits.
  const third = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(third.status, 0, third.stderr);
  assert.strictEqual(JSON.parse(third.stdout).summary.applied, 0);
  assert.deepStrictEqual(logLines(fx.tasksFile), afterFirst, 'the --apply second pass wrote again');
});

test('(4) --task limits the pass; the other tickets are not read', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const listed = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_B, '--json'], fx.env);
  assert.strictEqual(listed.status, 0, listed.stderr);
  const doc = JSON.parse(listed.stdout);
  assert.deepStrictEqual(doc.rows.map((r) => r.task_id), [TASK_LIVE_B]);
  assert.strictEqual(doc.summary.candidates, 1);
  assert.strictEqual(doc.summary.skipped, 0);
});

// The live shape: the courier CLEARS a satisfied wait, so `waiting_on` is null and only
// `ball_reason` and the ticket's own evidence line remain. Reading that as "no release wait" is
// what left the three 2026-12-13 tickets stuck after the rollout.
test('(6) a satisfied-and-cleared release wait is a candidate, not "no release wait"', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C, TASK_CLEARED]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const listed = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_CLEARED, '--json'], fx.env);
  assert.strictEqual(listed.status, 0, listed.stderr);
  const doc = JSON.parse(listed.stdout);
  const row = doc.rows[0];
  assert.strictEqual(row.task_id, TASK_CLEARED);
  assert.strictEqual(row.action, 'candidate', JSON.stringify(doc.rows));
  assert.strictEqual(row.wait_cleared, true);
  assert.strictEqual(row.reason, undefined, 'a cleared wait must not be reported as skipped');
  // The sha comes from git, re-derived from the Fleet-Task trailer, not from the ticket text.
  assert.ok(/^[0-9a-f]{40}$/.test(row.merge), JSON.stringify(row));
  assert.match(row.release, /^release:autopilot@[0-9a-f]{10}$/, JSON.stringify(row));

  const applied = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_CLEARED,
    '--readback', `${process.execPath} ${fx.stub}`, '--apply', '--json'], fx.env);
  assert.strictEqual(applied.status, 0, applied.stderr);
  const writes = logLines(fx.tasksFile);
  assert.deepStrictEqual([...new Set(writes.map((w) => w[2]))], [TASK_CLEARED]);
  assert.ok(writes.some((w) => w[1] === 'comment' && /^Pinned: test-host [0-9a-f]{16}\n/.test(w[3])),
    JSON.stringify(writes));

  // The cleared ball with NO release sha in any declared field is still not actionable.
  const noRef = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_CLEARED_NO_REF, '--json'], fx.env);
  assert.strictEqual(noRef.status, 0, noRef.stderr);
  const nr = JSON.parse(noRef.stdout).rows[0];
  assert.strictEqual(nr.action, 'skip');
  assert.strictEqual(nr.reason, 'unknown_sha', JSON.stringify(nr)); // no merge commit for this id
});

test('(5) NEGATIVE CONTROL: an ancestry stub that always says "live" hands in the not-live ticket', (t) => {
  // Same fixture shape as case (2): the pending ticket merges AFTER liveSha is taken, so its
  // merge commit is strictly NOT an ancestor of --live-ref by construction (agy review
  // 2026-12-14: the old fixture took liveSha = HEAD~1 AFTER the pending merge, which git
  // resolves through the merge's first parent — the liveSha assertion and the "not live" verdict
  // both rested on parent order, and the unmutated script was never shown to block the ticket).
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C], { pending: true });
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const liveSha = fx.releaseSha;
  const pendingSha = git(['rev-parse', 'HEAD'], fx.repo, fx.env);
  // The fixture must be REAL for this control: the pending ticket's merge commit is NOT an
  // ancestor of liveSha, and the shipped script must skip it as not_live — on THIS fixture,
  // before the mutant runs. Without these two legs the mutant below proves nothing about the
  // ancestry check (a vacuous negative control).
  const isAncestor = spawnSync('git', ['-C', fx.repo, 'merge-base', '--is-ancestor', pendingSha, liveSha],
    { encoding: 'utf8', env: fx.env, timeout: 30000 });
  assert.strictEqual(isAncestor.status, 1,
    `fixture broken: the pending merge must not be an ancestor of liveSha (rc=${isAncestor.status})`);

  const args = ['--seat', SEAT, '--live-ref', liveSha, '--host', 'test-host', '--repo', fx.repo,
    '--readback', `${process.execPath} ${fx.stub}`, '--task', TASK_PENDING, '--apply'];
  const clean = runScript([...args, '--json'], fx.env); // the UNMUTATED script, same fixture
  assert.strictEqual(clean.status, 0, clean.stderr);
  const cleanDoc = JSON.parse(clean.stdout);
  assert.strictEqual(cleanDoc.rows[0].action, 'skip', `unmutated script must skip the not-live ticket: ${clean.stdout}`);
  assert.strictEqual(cleanDoc.rows[0].reason, 'not_live', JSON.stringify(cleanDoc.rows));
  assert.deepStrictEqual(logLines(fx.tasksFile), [], 'the unmutated pass must write nothing');

  // The mutant: the same script with the ancestry leg forced to 'live'. A host that cannot tell
  // "not rolled out yet" from "rolled out" must write the pending ticket — which is what the
  // legs above prove the shipped script does NOT do. Keep the mutant inside the fixture.
  const mutant = path.join(fx.dir, `release-handin-mutant-${process.pid}.js`);
  assert.strictEqual(path.dirname(mutant), fx.dir, 'mutant must stay in the fixture');
  const src = fs.readFileSync(SCRIPT, 'utf8')
    // Every `./lib/<name>` require is repointed at the repo's own copy: the mutant runs from the
    // fixture directory, so a relative require there would resolve against the fixture, not the repo.
    // The extension is optional — the script requires git-env-sanitize both ways.
    .replace(/require\(['"]\.\/lib\/([\w.-]+?)(\.js)?['"]\)/g, (_, name, ext) =>
      `require(${JSON.stringify(path.join(ROOT, 'scripts', 'lib', `${name}${ext || ''}`))})`)
    .replace('function ancestry(repo, sha, liveRef) {', 'function ancestry(repo, sha, liveRef) {\n  return \'live\';');
  assert.notStrictEqual(src, fs.readFileSync(SCRIPT, 'utf8'), 'the mutant patch did not apply');
  fs.writeFileSync(mutant, src);
  t.after(() => fs.rmSync(mutant, { force: true }));

  const out = runScript([...args, '--json'], fx.env, mutant);
  assert.strictEqual(out.status, 0, out.stderr);
  const listed = JSON.parse(out.stdout);
  assert.strictEqual(listed.rows[0].action, 'candidate', `mutant must treat the pending ticket as live: ${out.stdout}`);
  const writes = logLines(fx.tasksFile);
  assert.ok(writes.some((w) => w[2] === TASK_PENDING && w[1] === 'comment' && /^Pinned: /.test(w[3])),
    `the mutant must have written the not-live ticket: ${JSON.stringify(writes)}`);
  assert.ok(pendingSha.length >= 40);
});

// The ticket's merge lives in ONE of several --repos. The first repo asked may hold a merge for
// the same Fleet-Task id that is NOT live in that repo (a repo whose develop carries the merge
// but whose pinned rollout sha sits on a different line of history): the candidate must be
// decided by, and read back and pinned against, the repo holding the LIVE merge — not latched
// onto the first repo that merely HAS a merge.
test('(7) multi-repo: the candidate names the repo holding the live merge, not the first one asked', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  // aSha: fx.repo's merge for the id (setup([TASK_LIVE_A]) ends with one post-release commit on
  // top, so the merge is HEAD~1); liveSha is the pinned rollout sha, the commit right after it.
  const aSha = git(['rev-parse', 'HEAD~1'], fx.repo, fx.env);
  const liveSha = git(['rev-parse', 'HEAD'], fx.repo, fx.env);
  // repoB: its own history, ALSO merged TASK_LIVE_A. The file/branch tags keep its merge sha
  // distinct from fx.repo's even though the dates are pinned (identical tuples hash identically).
  const repoB = path.join(fx.dir, 'repo-b');
  fs.mkdirSync(repoB);
  git(['init', '-q', '-b', 'develop', repoB], repoB, fx.env);
  fs.writeFileSync(path.join(repoB, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], repoB, fx.env);
  git(['commit', '-qm', 'base'], repoB, fx.env);
  mergeTicket(repoB, fx.env, TASK_LIVE_A, { fileTag: '-b', branchTag: '-b' }); // same Fleet-Task id, unrelated history
  const bMergeSha = git(['rev-parse', 'HEAD'], repoB, fx.env); // repoB's merge for the id
  assert.notStrictEqual(aSha, bMergeSha, 'the two repos must hold DIFFERENT merge commits for the id');
  // liveSha (fx.repo's pinned sha) does not resolve in repoB at all (unrelated history): the
  // first repo asked holds a merge for the id whose ancestry is UNKNOWN, while the second
  // repo's merge is LIVE at liveSha. Asking repoB first must not latch.
  assert.strictEqual(modAncestry(repoB, bMergeSha, liveSha), 'unknown',
    'fixture: liveSha must not resolve in repoB (unknown, not silently not_live)');
  assert.strictEqual(modAncestry(fx.repo, aSha, liveSha), 'live',
    'fixture: fx.repo merge must be live at the pinned sha');

  const args = [...BASE_ARGS, '--live-ref', liveSha, '--repo', repoB, '--repo', fx.repo,
    '--task', TASK_LIVE_A, '--readback', `${process.execPath} ${fx.stub}`];
  const listed = runScript([...args, '--json'], fx.env);
  assert.strictEqual(listed.status, 0, listed.stderr);
  const doc = JSON.parse(listed.stdout);
  const row = doc.rows.find((r) => r.task_id === TASK_LIVE_A);
  // The pre-fix classify() latched `merge` onto the FIRST repo carrying a merge for the id
  // (repoB here) and, when a later repo held the live one, broke out with mergeState 'live' but
  // never re-pointed merge — so readback ran in the wrong repo and `Pinned:` recorded the
  // non-live repo's sha.
  assert.strictEqual(row.action, 'candidate', JSON.stringify(doc.rows));
  assert.strictEqual(path.resolve(row.repo), path.resolve(fx.repo),
    `the row must name the repo holding the live merge, got ${row.repo}`);
  assert.strictEqual(row.merge, aSha, `the row must carry the live merge sha, got ${row.merge}`);

  const applied = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(applied.status, 0, applied.stderr);
  const writes = logLines(fx.tasksFile);
  // TASK_LIVE_A is the stub's all-met ticket, so its pin rides inside the hand-in text; any
  // other write on it (a gap comment) would be a second pin — the readback ran in the wrong repo.
  const onA = writes.filter((w) => w[2] === TASK_LIVE_A);
  assert.strictEqual(onA.length, 1, `exactly one write on the ticket, in the live repo: ${JSON.stringify(onA)}`);
  assert.strictEqual(onA[0][1], 'result', `the all-met ticket must be handed in, not commented: ${JSON.stringify(onA[0])}`);
  assert.strictEqual(onA[0][3], 'done');
  const text = String(onA[0][4] ?? ''); // argv: [fleet, task, result, <id>, done, <text>]
  assert.ok(text.includes(`Pinned: test-host ${aSha.slice(0, 16)}`),
    `the pin must carry the live repo's sha16: ${text}`);
  assert.ok(!text.includes(bMergeSha.slice(0, 16)),
    `the pin must not carry the non-live repo's sha16: ${text}`);
});

// --no-readback is a real mode: with the rail off, --apply still writes the pin on each candidate
// and counts the row as applied (exit 0). The pre-fix applyRow() returned at `rb.skipped` with
// applied=false, so every candidate landed in summary.apply_failed and --apply always exited 1 —
// --no-readback had no working mode at all.
test('(8) --no-readback --apply writes the pin, counts applied, exits 0', (t) => {
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const args = [...BASE_ARGS, '--repo', fx.repo, '--no-readback', '--task', TASK_LIVE_A,
    '--task', TASK_LIVE_B];

  const dry = runScript([...args, '--json'], fx.env);
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.strictEqual(JSON.parse(dry.stdout).summary.candidates, 2);

  const applied = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(applied.status, 0, `--no-readback --apply must exit 0: ${applied.stderr}`);
  const doc = JSON.parse(applied.stdout);
  assert.strictEqual(doc.summary.apply_failed, 0, JSON.stringify(doc.rows));
  assert.strictEqual(doc.summary.applied, 2, JSON.stringify(doc.rows));
  const writes = logLines(fx.tasksFile);
  // One pin comment per candidate, leading with the pin line, naming that the readback was off.
  for (const id of [TASK_LIVE_A, TASK_LIVE_B]) {
    const notes = writes.filter((w) => w[1] === 'comment' && w[2] === id);
    assert.strictEqual(notes.length, 1, `expected exactly one note on ${id}: ${JSON.stringify(writes)}`);
    assert.match(notes[0][3], /^Pinned: test-host [0-9a-f]{16}\n/, `the note must lead with the pin: ${notes[0][3]}`);
  }
  // A second --apply pass skips both: the pin is already on the cards.
  const second = runScript([...args, '--apply', '--json'], fx.env);
  assert.strictEqual(second.status, 0, second.stderr);
  assert.strictEqual(JSON.parse(second.stdout).summary.candidates, 0, JSON.stringify(doc.rows));
});

test('unit: the release wait grammar and the pin line shape match finish-triage.js', () => {
  const mod = require('../release-handin.js');
  assert.deepStrictEqual(mod.releaseRefs('release:autopilot@abc1234'), ['release:autopilot@abc1234']);
  assert.deepStrictEqual(mod.releaseRefs('external:release:widget@deadbeef123'), ['release:widget@deadbeef123']);
  assert.deepStrictEqual(mod.releaseRefs('task:01M9K9EM79K96S5PTNVZQ6WQER'), []);
  assert.strictEqual(mod.waitingRaw({ waiting_on: { raw: ' release:a@b ' } }), 'release:a@b');
  assert.strictEqual(mod.waitingRaw({}), '');

  const sha16 = 'a1b2c3d4e5f60718';
  assert.strictEqual(mod.pinnedLineFor(`x\nPinned: host1 ${sha16}\ny`, sha16), true);
  assert.strictEqual(mod.pinnedLineFor(`Pinned: host1 ${sha16}abcdef9`, sha16), true, 'a longer sha still counts');
  assert.strictEqual(mod.pinnedLineFor(`Pinned: host1 ffffffffffffffff`, sha16), false);
  assert.strictEqual(mod.pinnedLineFor('Pin: not-needed docs only, no live binary', sha16), false);
  assert.strictEqual(mod.pinnedLineFor(`Pinned: ${sha16}`, sha16), false, 'a pin without a host is not a pin');
  assert.strictEqual(mod.pinnedLineFor(`Pinned: host1\n${sha16}`, sha16), false, 'a sha on the next line is not a pin');
  assert.strictEqual(mod.pinnedLineFor(`Pinned: host1 ${sha16}\r\nnext`, sha16), true, 'CRLF line endings remain valid');
});
test('fresh task read failure skips without readback or writes', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const source = fs.readFileSync(fx.fleet.bin, 'utf8').replace("if (argv[0] === 'task' && argv[1] === 'show') {", "if (argv[0] === 'task' && argv[1] === 'show') { process.exit(1);");
  fs.writeFileSync(fx.fleet.bin, source);
  const out = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_A, '--readback', `${process.execPath} ${fx.stub}`, '--apply', '--json'], fx.env);
  assert.strictEqual(out.status, 0, out.stderr);
  const row = JSON.parse(out.stdout).rows[0];
  assert.strictEqual(row.action, 'skip');
  assert.strictEqual(row.reason, 'read_error');
  assert.deepStrictEqual(logLines(fx.tasksFile), []);
});

test('multi-repo nonlive reason and merge identify the same evidence', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const other = path.join(fx.dir, 'other');
  fs.mkdirSync(other);
  const repoB = fakeRepo(other, fx.env, [TASK_LIVE_A]);
  const bSha = mergeTicket(repoB, fx.env, TASK_LIVE_A, { fileTag: '-unique', branchTag: '-unique' });
  const aSha = git(['rev-parse', 'HEAD~1'], fx.repo, fx.env);
  // A ref that exists only in repo A and precedes its merge.
  git(['branch', 'rollout', 'HEAD~2'], fx.repo, fx.env);
  const args = ['--seat', SEAT, '--live-ref', 'rollout', '--repo', repoB, '--task', TASK_LIVE_A, '--json'];
  const unknown = runScript(args, fx.env);
  assert.strictEqual(unknown.status, 0, unknown.stderr);
  assert.strictEqual(JSON.parse(unknown.stdout).rows[0].reason, 'unknown_sha');
  const mixed = runScript([...args, '--repo', fx.repo], fx.env);
  assert.strictEqual(mixed.status, 0, mixed.stderr);
  const row = JSON.parse(mixed.stdout).rows[0];
  assert.strictEqual(row.reason, 'not_live');
  assert.strictEqual(row.merge, aSha.slice(0, 12));
  assert.notStrictEqual(row.merge, bSha.slice(0, 12));
});

test('readback and live-ref require non-empty values', () => {
  for (const flag of ['--readback', '--live-ref']) {
    for (const suffix of [[flag, ''], [flag]]) {
      const out = runScript(['--seat', SEAT, '--repo', '.', ...suffix], process.env);
      assert.strictEqual(out.status, 2, `${suffix.join(' ')}: ${out.stderr}`);
    }
  }
});

test('a valid old pin cannot validate a malformed current pin on another line', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const sha = git(['rev-parse', 'HEAD~1'], fx.repo, fx.env);
  const doc = JSON.parse(fs.readFileSync(fx.fixtureFile, 'utf8'));
  doc.tasks.find((row) => row.task_id === TASK_LIVE_A).comments = [
    { text: `Pinned: old-host ${'a'.repeat(40)}\nPinned: new-host ${sha.slice(0, 16)} trailing-text` },
  ];
  fs.writeFileSync(fx.fixtureFile, JSON.stringify(doc));
  const out = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_A, '--json'], fx.env);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(JSON.parse(out.stdout).rows[0].action, 'candidate');
});

test('unit: handinText puts a valid 「給操作員看：」 line first and drops one that carries a ticket id', () => {
  const mod = require('../release-handin.js');
  // A valid line on the SECOND line of the rail's text: it leads the hand-in, the rest keeps order.
  const moved = mod.handinText({ handin_text: 'Used: user tw/courier/member ev 2026-12-14\n給操作員看：頁面做好了，開網址就可以看' });
  assert.strictEqual(moved.split('\n')[0], '給操作員看：頁面做好了，開網址就可以看', moved);
  assert.strictEqual(moved.split('\n')[1], 'Used: user tw/courier/member ev 2026-12-14', moved);
  // The same line carrying a 26-char ticket id: the line is gone, everything else still travels.
  const dropped = mod.handinText({ handin_text: `Used: user tw/courier/member ev 2026-12-14\n給操作員看：單 ${TASK_LIVE_A} 已合併` });
  assert.ok(!dropped.includes('給操作員看'), `the unreadable line must not travel: ${dropped}`);
  assert.ok(!dropped.includes(TASK_LIVE_A), `the ticket id must not travel: ${dropped}`);
  assert.ok(dropped.includes('Used: user tw/courier/member ev 2026-12-14'), dropped);
  // No such line: the rail's text goes out unchanged.
  assert.strictEqual(mod.handinText({ handin_text: 'Used: n/a nothing to show' }), 'Used: n/a nothing to show');
});


// (9) --showcase-dir: a hand-in refreshes the showcase page from the same
// result. With a valid 「給操作員看：」 line + an image attachment, the page's
// SHOWCASE.json gets log[0] = the sentence and images[0] = the cover; with no
// line, the stale description is removed and the hand-in still goes through.
function showcaseStubFleet(dir, handinText) {
  const stub = path.join(dir, 'showcase-readback.js');
  fs.writeFileSync(stub, `#!${process.execPath}
process.stdout.write(JSON.stringify({ schema: 'readback-verdict/1', status: 'verdict', all_met: true,
  handin_text: ${JSON.stringify(handinText)},
  items: [{ n: 1, text: 'rail ships', verdict: 'met', reading: 'rc=0' }] }) + '\\n');
`, { mode: 0o755 });
  const pub = path.join(dir, 'fake-showcase-publish');
  fs.writeFileSync(pub, ['#!/bin/sh', 'echo "published /open/0123456789abcdef0123456789abcdef"', ''].join('\n'), { mode: 0o755 });
  return { stub, pub };
}

test('(9) --apply --showcase-dir refreshes the page from the hand-in result', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const showcaseDir = path.join(fx.dir, 'showcase-demo');
  fs.mkdirSync(showcaseDir);
  fs.writeFileSync(path.join(showcaseDir, 'SHOWCASE.json'), JSON.stringify({
    seat: SEAT, title: '舊頁', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  const withLine = showcaseStubFleet(fx.dir, '讀回通過\n給操作員看：合併已上線，現在可以正常使用。\nUsed: 已確認');
  const applied = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_A,
    '--readback', withLine.stub, '--showcase-dir', showcaseDir,
    '--showcase-attachments', 'shot.png,notes.txt', '--showcase-title', '測試交件',
    '--apply', '--json'], { ...fx.env, SHOWCASE_PUBLISH_BIN: withLine.pub });
  assert.strictEqual(applied.status, 0, applied.stderr);
  const doc = JSON.parse(applied.stdout);
  const row = doc.rows.find((r) => r.task_id === TASK_LIVE_A);
  assert.strictEqual(row.applied, true, JSON.stringify(row));
  assert.strictEqual(row.showcase.written, true, JSON.stringify(row));
  assert.strictEqual(row.showcase_publish.status, 'published', JSON.stringify(row));
  const onDisk = JSON.parse(fs.readFileSync(path.join(showcaseDir, 'SHOWCASE.json'), 'utf8'));
  assert.strictEqual(onDisk.log[0], '合併已上線，現在可以正常使用。');
  assert.strictEqual(onDisk.images[0], 'shot.png');
  assert.ok(!JSON.stringify(onDisk).includes('舊描述'));
  // The hand-in itself still went out exactly once.
  const writes = logLines(fx.tasksFile).filter((w) => w[2] === TASK_LIVE_A);
  assert.strictEqual(writes.length, 1, JSON.stringify(writes));
  assert.strictEqual(writes[0][1], 'result');
});

test('(9b) --apply --showcase-dir with no operator line clears the stale description, hand-in not blocked', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const showcaseDir = path.join(fx.dir, 'showcase-demo');
  fs.mkdirSync(showcaseDir);
  fs.writeFileSync(path.join(showcaseDir, 'SHOWCASE.json'), JSON.stringify({
    seat: SEAT, title: '舊頁', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  fs.writeFileSync(path.join(showcaseDir, 'operator-line.json'), JSON.stringify({ sentence: '舊描述：上次的句子' }));
  const noLine = showcaseStubFleet(fx.dir, '讀回通過\nUsed: n/a\n附：截圖已附');
  const applied = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_A,
    '--readback', noLine.stub, '--showcase-dir', showcaseDir, '--apply', '--json'],
    { ...fx.env, SHOWCASE_PUBLISH_BIN: noLine.pub });
  assert.strictEqual(applied.status, 0, applied.stderr);
  const doc = JSON.parse(applied.stdout);
  const row = doc.rows.find((r) => r.task_id === TASK_LIVE_A);
  assert.strictEqual(row.applied, true, JSON.stringify(row));
  assert.strictEqual(row.showcase.cleared, true, JSON.stringify(row));
  const onDisk = JSON.parse(fs.readFileSync(path.join(showcaseDir, 'SHOWCASE.json'), 'utf8'));
  assert.deepStrictEqual(onDisk.log, ['讀回通過', 'Used: n/a', '附：截圖已附']);
});


test('(9c) --apply --showcase-dir clear failure skips publishing, hand-in still succeeds', (t) => {
  const fx = setup([TASK_LIVE_A]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  const showcaseDir = path.join(fx.dir, 'showcase-demo');
  fs.mkdirSync(showcaseDir);
  const specFile = path.join(showcaseDir, 'SHOWCASE.json');
  fs.writeFileSync(specFile, JSON.stringify({
    seat: SEAT, title: '舊頁', updated_at: '2026-12-30T00:00:00+08:00',
    log: ['舊描述：上次的句子', '其餘一', '其餘二'], images: ['old.png'],
  }));
  fs.writeFileSync(path.join(showcaseDir, 'operator-line.json'), JSON.stringify({ sentence: '舊描述：上次的句子' }));
  fs.chmodSync(specFile, 0o444); // readable, not writable: the clear must fail loudly
  const noLine = showcaseStubFleet(fx.dir, '讀回通過\nUsed: n/a\n附：截圖已附');
  try {
    const applied = runScript([...BASE_ARGS, '--repo', fx.repo, '--task', TASK_LIVE_A,
      '--readback', noLine.stub, '--showcase-dir', showcaseDir, '--apply', '--json'],
      { ...fx.env, SHOWCASE_PUBLISH_BIN: noLine.pub });
    assert.strictEqual(applied.status, 0, applied.stderr);
    const doc = JSON.parse(applied.stdout);
    const row = doc.rows.find((r) => r.task_id === TASK_LIVE_A);
    assert.strictEqual(row.applied, true, JSON.stringify(row));
    assert.strictEqual(row.showcase.clear_failed, true, JSON.stringify(row));
    assert.strictEqual(row.showcase_publish.status, 'skipped', JSON.stringify(row));
    const writes = logLines(fx.tasksFile).filter((w) => w[2] === TASK_LIVE_A);
    assert.strictEqual(writes.length, 1, 'hand-in went out exactly once');
    assert.strictEqual(writes[0][1], 'result');
  } finally {
    fs.chmodSync(specFile, 0o644);
  }
});

test('handin scratch logs are not tracked', () => {
  const result = spawnSync('git', ['ls-files', '--', '.tmp/handin-*.log'], { cwd: ROOT, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout, '', `tracked scratch logs: ${result.stdout}`);
});
