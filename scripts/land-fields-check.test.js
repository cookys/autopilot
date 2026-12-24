'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/land-fields-check.test.js
// land-fields-check.js: first-parent merges on --target after --since,
// each Fleet-Task trailer one row, classified from the ticket's [land]
// comment by lib/land-fields. Four statuses + multi-task merge + no_task;
// unreadable is never backfilled (negative control: mapping it to missing
// would let --apply write a comment on a ticket that was never read);
// --apply repairs old_format/missing only through lib/land-writeback.js
// --backfill (never a `task result` call), is idempotent (second run:
// gaps 0, no duplicate record/comment), and terminal tickets with an
// old_format/missing row are closed_skip, not gaps, in read-only mode and
// under --apply alike. Fake fleet only (FLEET_BIN); the state dir is a temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'land-fields-check.js');
const { classifyFromComments } = require('./land-fields-check.js');
const GIT_ID = ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];

const T_OK = '01TEST00000000000000000031';
const T_OLD = '01TEST00000000000000000032';
const T_MISS = '01TEST00000000000000000033';
const T_UNREAD = '01TEST00000000000000000034';
const T_MULTI_A = '01TEST00000000000000000035';
const T_MULTI_B = '01TEST00000000000000000036';
const T_CLOSED = '01TEST00000000000000000037';
const T_BACKFILL_CLOSE = '01TEST00000000000000000038';
const T_OLD_2 = '01TEST00000000000000000039';

const FAIL_FLEET_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'land-check-fail-fleet-'));
const FAIL_FLEET = path.join(FAIL_FLEET_DIR, 'fleet');
fs.writeFileSync(FAIL_FLEET, '#!/bin/sh\necho "land-fields-check test refused a real fleet call" >&2\nexit 1\n', { mode: 0o755 });
const SAVED_FLEET_ENV = {
  FLEET_BIN: process.env.FLEET_BIN,
  AUTOPILOT_FLEET_BIN: process.env.AUTOPILOT_FLEET_BIN,
  PATH: process.env.PATH,
};
process.env.FLEET_BIN = FAIL_FLEET;
process.env.AUTOPILOT_FLEET_BIN = FAIL_FLEET;
process.env.PATH = `${FAIL_FLEET_DIR}:${process.env.PATH || ''}`;
test.after(() => {
  for (const [key, value] of Object.entries(SAVED_FLEET_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(FAIL_FLEET_DIR, { recursive: true, force: true });
});

function gitEnv(dir) {
  const e = { ...process.env, HOME: dir, GIT_ALLOW_PROTOCOL: 'file:git+ssh:http:https' };
  delete e.GIT_DIR;
  for (const k of Object.keys(e)) if (k.startsWith('GIT_CONFIG_')) delete e[k];
  e.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
  e.GIT_CONFIG_NOSYSTEM = '1';
  return e;
}
function git(args, cwd, env) {
  const r = spawnSync(GIT_ID[0], [...GIT_ID.slice(1), ...args], { cwd, encoding: 'utf8', env, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'land-fields-check-test-')); }

function landLine(merge12, extra) {
  return `[land] merge=${merge12} target=develop cleanup=ok train=none component=widget hosts=registered kind=readback next=git log -1 => feature${extra || ''}`;
}

// Bare remote + clone on develop; merges one feature branch per entry.
// Each entry: { files, tasks: [ids], msg? }. Returns { bare, work, merges }
// where merges[i] = { sha, tasks } in the order created.
function makeRepo(dir, env, entries) {
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(['init', '-q', '--bare', bare], dir, env);
  git(['clone', '-q', bare, work], dir, env);
  git(['checkout', '-q', '-b', 'develop'], work, env);
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(['add', 'a.txt'], work, env);
  git(['commit', '-qm', 'base'], work, env);
  git(['push', '-q', '-u', 'origin', 'develop'], work, env);
  const merges = [];
  entries.forEach((entry, i) => {
    const branch = `feat/${i}`;
    git(['checkout', '-q', '-b', branch], work, env);
    for (const [rel, content] of Object.entries(entry.files || { [`f${i}.txt`]: `feature ${i}\n` })) {
      fs.mkdirSync(path.join(work, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(work, rel), content);
    }
    git(['add', '-A'], work, env);
    const trailers = (entry.tasks || []).map((t) => `\nFleet-Task: ${t}`).join('');
    git(['commit', '-qm', `feature ${i}${trailers}\n`], work, env);
    git(['checkout', '-q', 'develop'], work, env);
    git(['merge', '-q', '--no-ff', branch, '-m', `Merge branch '${branch}'`], work, env);
    merges.push({ sha: git(['rev-parse', 'HEAD'], work, env), tasks: entry.tasks || [] });
  });
  git(['push', '-q', 'origin', 'develop'], work, env);
  return { bare, work, merges };
}

// Fake fleet: `task show <id> --json` answers from the JSON fixture file
// (path in FLEET_FIXTURE). T_UNREAD always exits 1 (unreadable). A fixture
// row may be a string (raw stdout, e.g. malformed) or an object printed as
// JSON. `task comment`/`task result` append one log line each.
function fakeFleet(dir) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'fleet');
  const log = path.join(dir, 'fleet-calls.log');
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s' "$*" | tr '\\n' ' ' >> "${log}"
printf '\\n' >> "${log}"
if [ "$1" = task ] && [ "$2" = show ]; then
  id="$3"
  if [ "$id" = "${T_UNREAD}" ]; then echo "fleet: task not found" >&2; exit 1; fi
  FLEET_FIXTURE="\${FLEET_FIXTURE:?}" node -e '
    const fs = require("fs");
    const fixture = JSON.parse(fs.readFileSync(process.env.FLEET_FIXTURE, "utf8"));
    const row = fixture[process.argv[1]];
    if (row === undefined) { console.error("no fixture for " + process.argv[1]); process.exit(1); }
    process.stdout.write(typeof row === "string" ? row : JSON.stringify(row));
  ' "$id"
  exit $?
fi
exit 0
`, { mode: 0o755 });
  return { bin, binDir, log };
}

function showRow({ state = 'running', comments = [], done_when_items = [] }) {
  return { task: { task_id: 'x', state, comments, done_when_items } };
}

function writeFixture(dir, rows) {
  const p = path.join(dir, 'fixture.json');
  fs.writeFileSync(p, JSON.stringify(rows));
  return p;
}

function runCheck(work, { fleetBin, binDir, stateDir, fixture, extraArgs = [], expectStatus = null } = {}) {
  const env = {
    ...gitEnv(path.dirname(work)),
    FLEET_BIN: fleetBin, AUTOPILOT_FLEET_BIN: fleetBin, FLEET_FIXTURE: fixture, AUTOPILOT_STATE_DIR: stateDir,
    PATH: `${binDir}:${process.env.PATH || ''}`,
  };
  const result = spawnSync('node', [SCRIPT, '--repo', work, '--target', 'develop', '--since', '1970-01-01T00:00:00Z', ...extraArgs],
    { cwd: work, encoding: 'utf8', env, timeout: 60000 });
  if (expectStatus !== null) assert.strictEqual(result.status, expectStatus, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  return result;
}

function allCalls(log) { return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []; }
function commentCalls(log) { return allCalls(log).filter((l) => l.startsWith('task comment ')); }
function resultCalls(log) { return allCalls(log).filter((l) => l.startsWith('task result ')); }
function recordLines(stateDir) {
  const p = path.join(stateDir, 'land-records.jsonl');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}

// Fixture where every merge is classified differently:
//   ok, old_format (v:1 line), missing (no comment), unreadable (exit 1),
//   multi-task merge (one ok, one missing), no_task merge, and a terminal
//   old_format ticket (closed_skip in read-only mode and under --apply).
function fiveRepo(dir, env) {
  const entries = [
    { tasks: [T_OK] },
    { tasks: [T_OLD] },
    { tasks: [T_MISS] },
    { tasks: [T_UNREAD] },
    { tasks: [T_MULTI_A, T_MULTI_B] },
    { tasks: [] },
    { tasks: [T_CLOSED] },
  ];
  const { work, merges } = makeRepo(dir, env, entries);
  const rows = {
    [T_OK]: showRow({ comments: [{ text: landLine(merges[0].sha.slice(0, 12)) }] }),
    [T_OLD]: showRow({ comments: [{ text: `[land] merge=${merges[1].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] }),
    [T_MISS]: showRow({ comments: [] }),
    [T_MULTI_A]: showRow({ comments: [{ text: landLine(merges[4].sha.slice(0, 12)) }] }),
    [T_MULTI_B]: showRow({ comments: [] }),
    [T_CLOSED]: showRow({ state: 'done', comments: [{ text: `[land] merge=${merges[6].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] }),
  };
  return { work, merges, rows };
}

test('read-only: four statuses, multi-task merge counts once per task, no_task separate; gaps and exit 1', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, rows } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, expectStatus: 3 });
    const lines = result.stdout.trim().split('\n');
    const summary = lines.at(-1);
    // T_CLOSED (state done, old_format line) is closed_skip, not a gap, even
    // read-only: old_format drops from 2 to 1 and gaps from 4 to 3.
    assert.strictEqual(summary, 'total=8 ok=2 old_format=1 missing=2 unreadable=1 no_task=1 closed_skip=1 gaps=3', summary);
    const byTask = {};
    for (const line of lines.slice(0, -1)) {
      const [task, merge, at, status, kind] = line.split('\t');
      byTask[task] = { merge, status, kind };
      assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(at), `merge time must be ISO: ${at}`);
      assert.ok(/^[0-9a-f]{12}$/.test(merge), `merge must be 12 hex: ${merge}`);
    }
    assert.strictEqual(byTask[T_OK].status, 'ok');
    assert.strictEqual(byTask[T_OK].kind, 'readback');
    assert.strictEqual(byTask[T_OLD].status, 'old_format');
    assert.strictEqual(byTask[T_MISS].status, 'missing');
    assert.strictEqual(byTask[T_UNREAD].status, 'unreadable');
    assert.strictEqual(byTask[T_MULTI_A].status, 'ok');
    assert.strictEqual(byTask[T_MULTI_B].status, 'missing');
    assert.strictEqual(byTask[T_CLOSED].status, 'closed_skip');
    assert.strictEqual(byTask['-'].status, 'no_task');
    // Read-only: no writes of any kind.
    assert.strictEqual(commentCalls(fleet.log).length, 0);
    assert.strictEqual(resultCalls(fleet.log).length, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'state', 'land-records.jsonl')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only --json carries rows and summary', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, rows } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, extraArgs: ['--json'], expectStatus: 3 });
    const doc = JSON.parse(result.stdout);
    assert.strictEqual(doc.rows.length, 8);
    assert.strictEqual(doc.summary.gaps, 3);
    assert.strictEqual(doc.summary.closed_skip, 1);
    assert.strictEqual(doc.summary.unreadable, 1);
    assert.strictEqual(doc.rows.find((r) => r.task === T_CLOSED).status, 'closed_skip');
    assert.strictEqual(doc.rows.find((r) => r.task === T_UNREAD).status, 'unreadable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unreadable alone exits 3 and --apply never writes a comment on it', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges } = makeRepo(dir, env, [{ tasks: [T_UNREAD] }]);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, {});
    const read = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, expectStatus: 3 });
    assert.ok(read.stdout.includes('unreadable=1'), read.stdout);
    const applied = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, extraArgs: ['--apply'], expectStatus: 3 });
    assert.ok(applied.stdout.includes('unreadable=1'), applied.stdout);
    assert.strictEqual(commentCalls(fleet.log).length, 0, 'unreadable must not be backfilled');
    assert.strictEqual(recordLines(path.join(dir, 'state')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--apply repairs old_format and missing, skips terminal, never calls task result', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges, rows } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const stateDir = path.join(dir, 'state');
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture, extraArgs: ['--apply'], expectStatus: 3 });
    const lines = result.stdout.trim().split('\n');
    assert.ok(lines.at(-1).includes('closed_skip=1'), lines.at(-1));
    assert.ok(lines.at(-1).includes('gaps=0'), lines.at(-1));
    // old_format (T_OLD, T_MULTI_B) + missing (T_MISS) got a comment; unreadable and terminal did not.
    const comments = commentCalls(fleet.log);
    assert.strictEqual(comments.length, 3, comments.join(' | '));
    for (const task of [T_OLD, T_MISS, T_MULTI_B]) {
      assert.strictEqual(comments.filter((c) => c.startsWith(`task comment ${task} `)).length, 1);
      assert.ok(comments.find((c) => c.startsWith(`task comment ${task} `)).includes(' component='), comments.join(' | '));
    }
    assert.strictEqual(resultCalls(fleet.log).length, 0, 'backfill must never hand in');
    assert.strictEqual(recordLines(stateDir).length, 3);
    // The three records match the three merges, one each.
    assert.deepStrictEqual(recordLines(stateDir).map((r) => r.merge).sort(), [merges[1], merges[2], merges[4]].map((m) => m.sha.slice(0, 12)).sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--apply twice: gaps 0 on the second run and no duplicate record or comment', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges, rows } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const stateDir = path.join(dir, 'state');
    runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture, extraArgs: ['--apply'], expectStatus: 3 }); // unreadable dominates exit
    const firstComments = commentCalls(fleet.log).length;
    const firstRecords = recordLines(stateDir).length;
    // A fresh read of the ticket now sees the v:2 line the first --apply
    // posted, so a second run finds ok everywhere. Build that read from
    // the merges themselves: T_OLD (v:1), T_MISS (none), T_MULTI_B (none).
    const updated = { ...rows };
    updated[T_OLD] = showRow({ comments: [{ text: landLine(merges[1].sha.slice(0, 12)) }] });
    updated[T_MISS] = showRow({ comments: [{ text: landLine(merges[2].sha.slice(0, 12)) }] });
    updated[T_MULTI_B] = showRow({ comments: [{ text: landLine(merges[4].sha.slice(0, 12)) }] });
    updated[T_CLOSED] = showRow({ state: 'done', comments: [{ text: `[land] merge=${merges[6].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] });
    const fixture2 = writeFixture(dir, updated);
    const second = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture: fixture2, extraArgs: ['--apply'], expectStatus: 3 }); // gaps=0 but unreadable still exits 3
    assert.ok(second.stdout.includes('gaps=0'), second.stdout);
    assert.strictEqual(commentCalls(fleet.log).length, firstComments, 'no second comment for an already-ok row');
    assert.strictEqual(recordLines(stateDir).length, firstRecords, 'no second local record');
    assert.strictEqual(resultCalls(fleet.log).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--apply with an existing local record adds only the comment (record dedup)', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges } = makeRepo(dir, env, [{ tasks: [T_OLD_2] }]);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, { [T_OLD_2]: showRow({ comments: [] }) });
    const stateDir = path.join(dir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'land-records.jsonl'),
      `${JSON.stringify({ v: 2, task: T_OLD_2, merge: merges[0].sha.slice(0, 12), target: 'develop' })}\n`);
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture, extraArgs: ['--apply'], expectStatus: 0 });
    assert.ok(result.stdout.includes('gaps=0'), result.stdout);
    assert.strictEqual(recordLines(stateDir).length, 1, 'pre-existing record must not be duplicated');
    assert.strictEqual(commentCalls(fleet.log).length, 1, 'comment is still posted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--apply downgrades a derived kind=close to kind=ask with the 補寫 note, never hands in', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    // docs-only change (hosts=none) + explicit kind=close derived from a
    // done_when cmd that is a git command: deriveNext gives readback, so use
    // a fixture whose done_when is empty — hosts=none but kind=ask. To force
    // close, use a done_when item with an explicit... deriveNext never emits
    // close without an explicit kind, so exercise the downgrade through the
    // writeback CLI directly with --kind close --next.
    const { work } = makeRepo(dir, env, [{ tasks: [T_BACKFILL_CLOSE], files: { 'docs/notes.md': 'notes\n' } }]);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, { [T_BACKFILL_CLOSE]: showRow({ comments: [] }) });
    const env2 = { ...gitEnv(dir), FLEET_BIN: fleet.bin, AUTOPILOT_FLEET_BIN: fleet.bin, FLEET_FIXTURE: fixture, AUTOPILOT_STATE_DIR: path.join(dir, 'state'), PATH: `${fleet.binDir}:${process.env.PATH || ''}` };
    const merge = git(['log', '--first-parent', '--merges', '-n', '1', '--format=%H'], work, env);
    const cli = spawnSync('node', [path.join(__dirname, 'lib', 'land-writeback.js'),
      '--repo', work, '--merge', merge, '--target', 'develop', '--fleet-task', T_BACKFILL_CLOSE,
      '--cleanup', 'ok', '--kind', 'close', '--next', 'docs only', '--hosts', 'none', '--backfill'],
      { cwd: work, encoding: 'utf8', env: env2, timeout: 60000 });
    assert.strictEqual(cli.status, 0, cli.stdout + cli.stderr);
    assert.strictEqual(JSON.parse(cli.stdout).writeback, 'ok');
    assert.strictEqual(resultCalls(fleet.log).length, 0, 'backfill kind=close must not hand in');
    const comment = commentCalls(fleet.log)[0];
    assert.ok(comment.includes(' kind=ask '), comment);
    assert.ok(comment.includes('補寫'), comment);
    const records = recordLines(path.join(dir, 'state'));
    assert.strictEqual(records[0].kind, 'ask');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--limit caps the number of repairs per run', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, rows } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, extraArgs: ['--apply', '--limit', '1'], expectStatus: 3 });
    assert.strictEqual(commentCalls(fleet.log).length, 1, 'only one repair per run at --limit 1');
    assert.ok(result.stdout.includes('gaps=2'), result.stdout); // exit 3 dominates; one of three gaps repaired, one terminal -> closed_skip
    // Terminal rows are classified before --limit, so closed_skip=1 holds
    // even though the limit was hit before the loop reached T_CLOSED.
    assert.ok(result.stdout.includes('closed_skip=1'), result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--since as a commit bounds the range; bad args exit 2', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, rows, merges } = fiveRepo(dir, env);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, rows);
    const env2 = { ...gitEnv(dir), FLEET_BIN: fleet.bin, AUTOPILOT_FLEET_BIN: fleet.bin, FLEET_FIXTURE: fixture, AUTOPILOT_STATE_DIR: path.join(dir, 'state'), PATH: `${fleet.binDir}:${process.env.PATH || ''}` };
    // --since the 4th merge: only the last three merges are in range.
    const bounded = spawnSync('node', [SCRIPT, '--repo', work, '--target', 'develop', '--since', merges[3].sha],
      { cwd: work, encoding: 'utf8', env: env2, timeout: 60000 });
    assert.strictEqual(bounded.status, 1, bounded.stdout + bounded.stderr);
    assert.ok(bounded.stdout.includes('total=4'), bounded.stdout); // multi(2) + no_task + closed
    const bad = spawnSync('node', [SCRIPT, '--repo', work, '--target', 'develop', '--since', 'not-a-date'],
      { cwd: work, encoding: 'utf8', env: env2, timeout: 60000 });
    assert.strictEqual(bad.status, 2, bad.stdout + bad.stderr);
    const missing = spawnSync('node', [SCRIPT, '--repo', work, '--target', 'develop'],
      { cwd: work, encoding: 'utf8', env: env2, timeout: 60000 });
    assert.strictEqual(missing.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyFromComments: an old-format line first and a complete v:2 line second is ok (negative control: first-match-wins returns old_format)', () => {
  // A backfill only appends, so the v:1 line stays ahead of the new v:2
  // line. Classifying on the first match would forever report old_format
  // and re-post a comment on every --apply run.
  const oldLine = `[land] merge=abcdef012345 target=develop cleanup=ok train=none`;
  const newLine = landLine('abcdef012345');
  assert.deepStrictEqual(classifyFromComments([oldLine, newLine], 'abcdef012345'), { status: 'ok', kind: 'readback' });
  // A complete line first also wins.
  assert.deepStrictEqual(classifyFromComments([newLine, oldLine], 'abcdef012345'), { status: 'ok', kind: 'readback' });
  // Only the old-format line present stays old_format; none at all stays missing.
  assert.deepStrictEqual(classifyFromComments([oldLine], 'abcdef012345'), { status: 'old_format', kind: null });
  assert.deepStrictEqual(classifyFromComments([], 'abcdef012345'), { status: 'missing', kind: null });
  // A parseable v:2 line missing one of the four new fields (here hosts)
  // is not complete; only an incomplete line plus no complete one falls
  // back to old_format.
  const incomplete = `[land] merge=abcdef012345 target=develop cleanup=ok train=none component=widget kind=readback next=git log -1 => feature`;
  assert.deepStrictEqual(classifyFromComments([incomplete], 'abcdef012345'), { status: 'old_format', kind: 'readback' });
  assert.deepStrictEqual(classifyFromComments([incomplete, newLine], 'abcdef012345'), { status: 'ok', kind: 'readback' });
});

test('--apply with --limit 1: two running gaps and one terminal gap give closed_skip=1 and gaps=1 (terminal classification precedes the limit)', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges } = makeRepo(dir, env, [
      // Terminal gap created first, so git-log order puts it LAST in rows:
      // with the old loop the --limit 1 break stopped at the first running
      // gap and this row stayed old_format, so closed_skip would be 0 and
      // gaps 2. The pre-pass must classify it before the limit applies.
      { tasks: [T_CLOSED] },
      { tasks: [T_OLD] },
      { tasks: [T_MISS] },
    ]);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, {
      [T_CLOSED]: showRow({ state: 'done', comments: [{ text: `[land] merge=${merges[0].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] }),
      [T_OLD]: showRow({ state: 'running', comments: [{ text: `[land] merge=${merges[1].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] }),
      [T_MISS]: showRow({ state: 'running', comments: [] }),
    });
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, extraArgs: ['--apply', '--limit', '1'], expectStatus: 1 });
    const summary = result.stdout.trim().split('\n').at(-1);
    assert.strictEqual(summary, 'total=3 ok=1 old_format=1 missing=0 unreadable=0 no_task=0 closed_skip=1 gaps=1', summary);
    assert.strictEqual(commentCalls(fleet.log).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read-only: one terminal gap and one running gap give closed_skip=1 and gaps=1', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges } = makeRepo(dir, env, [
      { tasks: [T_CLOSED] },
      { tasks: [T_MISS] },
    ]);
    const fleet = fakeFleet(dir);
    const fixture = writeFixture(dir, {
      [T_CLOSED]: showRow({ state: 'cancelled', comments: [{ text: `[land] merge=${merges[0].sha.slice(0, 12)} target=develop cleanup=ok train=none` }] }),
      [T_MISS]: showRow({ state: 'running', comments: [] }),
    });
    const result = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir: path.join(dir, 'state'), fixture, expectStatus: 1 });
    const summary = result.stdout.trim().split('\n').at(-1);
    assert.strictEqual(summary, 'total=2 ok=0 old_format=0 missing=1 unreadable=0 no_task=0 closed_skip=1 gaps=1', summary);
    const rows = result.stdout.trim().split('\n').slice(0, -1);
    assert.strictEqual(rows.find((l) => l.startsWith(`${T_CLOSED}\t`)).split('\t')[3], 'closed_skip');
    assert.strictEqual(rows.find((l) => l.startsWith(`${T_MISS}\t`)).split('\t')[3], 'missing');
    assert.strictEqual(commentCalls(fleet.log).length, 0, 'read-only writes nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a second --apply run after a backfill comment sees the old line first and the new line second, so no second comment is posted', (t) => {
  const dir = tempDir();
  try {
    const env = gitEnv(dir);
    const { work, merges } = makeRepo(dir, env, [{ tasks: [T_OLD] }]);
    const fleet = fakeFleet(dir);
    const stateDir = path.join(dir, 'state');
    const merge12 = merges[0].sha.slice(0, 12);
    const first = writeFixture(dir, {
      [T_OLD]: showRow({ state: 'running', comments: [{ text: `[land] merge=${merge12} target=develop cleanup=ok train=none` }] }),
    });
    runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture: first, extraArgs: ['--apply'], expectStatus: 0 });
    assert.strictEqual(commentCalls(fleet.log).length, 1);
    // After the backfill the ticket's comments are old first, new second.
    // First-match-wins would classify old_format again and post a duplicate.
    const second = writeFixture(dir, {
      [T_OLD]: showRow({ state: 'running', comments: [
        { text: `[land] merge=${merge12} target=develop cleanup=ok train=none` },
        { text: landLine(merge12) },
      ] }),
    });
    const again = runCheck(work, { fleetBin: fleet.bin, binDir: fleet.binDir, stateDir, fixture: second, extraArgs: ['--apply'], expectStatus: 0 });
    assert.ok(again.stdout.includes('gaps=0'), again.stdout);
    assert.strictEqual(commentCalls(fleet.log).length, 1, 'already-ok row must not get a second comment');
    assert.strictEqual(recordLines(stateDir).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
