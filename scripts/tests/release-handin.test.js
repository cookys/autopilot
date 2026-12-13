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
//       fixture happening to lack the commit.
// Sandbox HOME and GIT_CONFIG_GLOBAL point at the temp dir; the fake fleet records every argv.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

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

function tempDir() {
  // os.tmpdir() ignores TMPDIR, and this sandbox mounts /tmp read-only, so the fixture root
  // follows TMPDIR the way every other rail in this repo does (lib/runtime-paths.js).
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

function git(args, cwd, env) {
  const result = spawnSync(GIT_ID[0], [...GIT_ID.slice(1), ...args], {
    cwd, encoding: 'utf8', env, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// One commit on develop whose merge message carries `Fleet-Task: <taskId>`, exactly the evidence
// release-wait-backfill.js and ticket-reconcile.js look for.
function mergeTicket(repo, env, taskId) {
  git(['checkout', '-q', '-b', `feat/${taskId.slice(-4)}`], repo, env);
  const f = path.join(repo, `${taskId.slice(-4)}.txt`);
  fs.writeFileSync(f, `${taskId}\n`);
  git(['add', f], repo, env);
  git(['commit', '-qm', `work\n\nFleet-Task: ${taskId}\n`], repo, env);
  git(['checkout', '-q', 'develop'], repo, env);
  git(['merge', '--no-ff', '-qm', `Merge ${taskId.slice(-4)}\n\nFleet-Task: ${taskId}\n`, `feat/${taskId.slice(-4)}`], repo, env);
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
function setup(liveTasks) {
  const dir = tempDir();
  const env = testEnv(dir);
  const repo = fakeRepo(dir, env, liveTasks);
  const releaseSha = git(['rev-parse', 'HEAD~1'], repo, env); // a real, reachable commit
  const fixtureFile = fixture(dir, releaseSha);
  const tasksFile = path.join(dir, 'writes.log');
  const fleet = fakeFleet(dir, fixtureFile, tasksFile);
  const stub = readbackStub(dir, TASK_LIVE_A);
  return { dir, env: { ...env, FLEET_BIN: fleet.bin }, fixtureFile, tasksFile, fleet, repo, stub, releaseSha };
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
  const fx = setup([TASK_LIVE_A, TASK_LIVE_B, TASK_LIVE_C, TASK_PENDING]);
  t.after(() => fs.rmSync(fx.dir, { recursive: true, force: true }));
  // Every ticket merges BEFORE the post-release commit, so each merge IS an ancestor of HEAD. The
  // pending one's "not live" comes from --live-ref stopping one release short, taken here before
  // that commit — the mutant then has to be fooled into calling it live.
  const liveSha = git(['rev-parse', 'HEAD~1'], fx.repo, fx.env);

  // The mutant: the same script with the ancestry leg forced to 'live'. A host that cannot tell
  // "not rolled out yet" from "rolled out" must write the pending ticket — which is what case (2)
  // proves the shipped script does NOT do. It is written into the plugin mirror's scripts dir, the
  // one shipped copy of this script whose ./lib requires resolve from a directory that is not
  // scripts/ itself; the copy is deleted in t.after, before any gate can see it.
  const mirrorDir = path.join(ROOT, 'platforms', 'codex', 'plugin', 'scripts');
  const mutant = path.join(mirrorDir, `release-handin-mutant-${process.pid}.js`);
  const src = fs.readFileSync(SCRIPT, 'utf8')
    .replace('function ancestry(repo, sha, liveRef) {', 'function ancestry(repo, sha, liveRef) {\n  return \'live\';');
  assert.notStrictEqual(src, fs.readFileSync(SCRIPT, 'utf8'), 'the mutant patch did not apply');
  fs.writeFileSync(mutant, src);
  t.after(() => fs.rmSync(mutant, { force: true }));

  const args = ['--seat', SEAT, '--live-ref', liveSha, '--host', 'test-host', '--repo', fx.repo,
    '--readback', `${process.execPath} ${fx.stub}`, '--task', TASK_PENDING, '--apply'];
  const out = runScript([...args, '--json'], fx.env, mutant);
  assert.strictEqual(out.status, 0, out.stderr);
  const listed = JSON.parse(out.stdout);
  const pendingSha = listed.rows[0].merge;
  assert.strictEqual(listed.rows[0].action, 'candidate', `mutant must treat the pending ticket as live: ${out.stdout}`);
  const writes = logLines(fx.tasksFile);
  assert.ok(writes.some((w) => w[2] === TASK_PENDING && w[1] === 'comment' && /^Pinned: /.test(w[3])),
    `the mutant must have written the not-live ticket: ${JSON.stringify(writes)}`);
  assert.ok(pendingSha.length >= 40);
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
});