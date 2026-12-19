'use strict';
// node --test scripts/gate-time-watch.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JS = path.join(__dirname, 'gate-time-watch.js');
const DAY = 86400000;

function setup({ runs, kind = 'fast', durations = [], reds = [], list = '[]', listFails = false, extraEnv = {}, dirOverride }) {
  const d = dirOverride || fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-'));
  const iso = new Date().toISOString();
  fs.writeFileSync(path.join(d, 'gate-runs.tsv'), runs.map((s) => `${iso}\t${s}\t${kind}\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), reds.map(([p, days]) => `${new Date(Date.now() - days * DAY).toISOString()}\t${p}\tfail\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'list.json'), list);
  const log = path.join(d, 'open.log');
  const env = {
    ...process.env,
    // Both passes are date-gated (defaults 2026-12-17 review / 2026-12-20 apply): pin them far away unless a test
    // overrides them, so an ordinary test never opens the review task nor apply-edits the real repo this script
    // lives in. extraEnv spreads last so a test's own AUTOPILOT_GATE_REVIEW_AT / _APPLY_AT wins.
    AUTOPILOT_GATE_REVIEW_AT: '2999-01-01T00:00:00Z',
    AUTOPILOT_GATE_APPLY_AT: '2999-01-01T00:00:00Z',
    ...extraEnv,
    AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv'),
    AUTOPILOT_GATE_WATCH_OPEN_CMD: `{ echo "$1"; cat; } >> ${JSON.stringify(log)}`,
    AUTOPILOT_GATE_WATCH_LIST_CMD: listFails ? 'exit 1' : `cat ${JSON.stringify(path.join(d, 'list.json'))}`,
  };
  const r = spawnSync(process.execPath, [JS], { env, encoding: 'utf8' });
  return { r, opened: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('p50 over 300s triggers and opens one task with slowest and candidates', () => {
  const { r, opened } = setup({ runs: [310, 320, 330, 340, 350], durations: [['a.test.js', 50], ['b.test.js', 5]] });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(opened, /^gate 超時：砍測試\n/);
  assert.match(opened, /a\.test\.js 50s/);
});

test('negative control: normal runs do not trigger and print nothing', () => {
  const { r, opened } = setup({ runs: [100, 120, 90, 110, 130], durations: [['a.test.js', 50]] });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(opened, '');
  assert.strictEqual(r.stdout + r.stderr, '');
});

test('post-merge full/selective runs never count: one 2993s full row in a sandbox HOME does not open the task', () => {
  for (const kind of ['full', 'selective']) {
    const { r, opened } = setup({ runs: [2993], kind, durations: [['a.test.js', 50]] });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(opened, '');
  }
});

test('a single run over 600s triggers even when p50 is low', () => {
  const { opened } = setup({ runs: [100, 100, 100, 700], durations: [['a.test.js', 20]] });
  assert.ok(opened.includes('gate 超時：砍測試'));
});

test('14-day boundary: failed 13 days ago is not a candidate, 15 days ago is', () => {
  const { opened } = setup({
    runs: [400, 400, 400],
    durations: [['recent.test.js', 30], ['old.test.js', 30], ['never.test.js', 30], ['fast.test.js', 3]],
    reds: [['recent.test.js', 13], ['old.test.js', 15]],
  });
  const cand = opened.split('刪除候選')[1];
  assert.ok(!cand.includes('recent.test.js'));
  assert.ok(cand.includes('old.test.js'));
  assert.ok(cand.includes('never.test.js'));
  assert.ok(!cand.includes('fast.test.js'));
});

test('idempotent: an open task with the same title is not reopened; a done one is', () => {
  const open = setup({ runs: [400, 400, 400], list: JSON.stringify([{ title: 'gate 超時：砍測試', state: 'running' }]) });
  assert.strictEqual(open.r.status, 0);
  assert.strictEqual(open.opened, '');
  const done = setup({ runs: [400, 400, 400], list: JSON.stringify([{ title: 'gate 超時：砍測試', state: 'done' }]) });
  assert.ok(done.opened.includes('gate 超時'));
});

test('listing failure is unknown state: exit 3, nothing opened', () => {
  const { r, opened } = setup({ runs: [400, 400, 400], listFails: true });
  assert.strictEqual(r.status, 3);
  assert.match(r.stderr, /state unknown/);
  assert.strictEqual(opened, '');
});

// Real-fleet path with a fake `fleet` on PATH (no *_CMD overrides).
function fakeFleet({ extraEnv = {}, runsSec = [400, 400, 400], openOut = 'OPENID00000000000000000001 open', commentRc = 0, listJson = '[]', showJson = '{"comments":[]}' }) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-fleet-'));
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(d, 'calls.log');
  fs.writeFileSync(path.join(d, 'list.json'), listJson);
  fs.writeFileSync(path.join(d, 'show.json'), showJson);
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/sh
echo "$1 $2" >> ${JSON.stringify(log)}
case "$1 $2" in
  "tasks --mine") cat ${JSON.stringify(path.join(d, 'list.json'))} ;;
  "task open") echo ${JSON.stringify(openOut)} ;;
  "task comment") exit ${commentRc} ;;
  "task show") cat ${JSON.stringify(path.join(d, 'show.json'))} ;;
esac
`, { mode: 0o755 });
  const runs = path.join(d, 'gate-runs.tsv');
  const iso = new Date().toISOString();
  fs.writeFileSync(runs, runsSec.map((s) => `${iso}\t${s}\tfast\t-\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), 'a.test.js\t50\n');
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), '');
  // Both date-gated passes pinned far away before extraEnv: a review-opening test writes gate-14d-review-opened
  // in the same process, which would otherwise let applyDueStep edit the real repo this script lives in.
  const env = { ...process.env, AUTOPILOT_GATE_REVIEW_AT: '2999-01-01T00:00:00Z', AUTOPILOT_GATE_APPLY_AT: '2999-01-01T00:00:00Z', ...extraEnv, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv') };
  delete env.AUTOPILOT_GATE_WATCH_OPEN_CMD;
  delete env.AUTOPILOT_GATE_WATCH_LIST_CMD;
  const r = spawnSync(process.execPath, [JS], { env, encoding: 'utf8' });
  return { r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

test('open succeeds but no task id in output: exit 3, no comment', () => {
  const { r, calls } = fakeFleet({ openOut: 'opened (no id)' });
  assert.strictEqual(r.status, 3);
  assert.ok(!calls.includes('task comment'));
});

test('open succeeds but comment fails: exit 3 (body missing is not success)', () => {
  const { r } = fakeFleet({ commentRc: 1 });
  assert.strictEqual(r.status, 3);
  assert.match(r.stderr, /opening the task failed/);
});

test('happy path: open then comment, exit 0 and one line on stdout', () => {
  const { r, calls } = fakeFleet({});
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(calls, /task open[\s\S]*task comment/);
  assert.match(r.stdout, /opened/);
});

test('existing title-only task without body gets the body attached; with body it is left alone', () => {
  const list = JSON.stringify([{ task_id: 'EXIST00000000000000000001', title: 'gate 超時：砍測試', state: 'running' }]);
  const bare = fakeFleet({ listJson: list });
  assert.strictEqual(bare.r.status, 0, bare.r.stderr);
  assert.match(bare.calls, /task comment/);
  assert.ok(!bare.calls.includes('task open'));
  const full = fakeFleet({ listJson: list, showJson: JSON.stringify({ comments: [{ text: '最慢 10 項：\nx' }] }) });
  assert.strictEqual(full.r.status, 0);
  assert.ok(!full.calls.includes('task comment'));
});

test('14-day review: silent before the date; after it opens once, split by red record, marker blocks a second', () => {
  const durations = [['never.test.js', 30], ['red.test.js', 40], ['fast.test.js', 3]];
  const reds = [['red.test.js', 2]];
  const before = setup({ runs: [100], durations, reds, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2999-01-01T00:00:00Z' } });
  assert.strictEqual(before.opened, '');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rv-'));
  const env = { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' };
  const first = setup({ runs: [100], durations, reds, extraEnv: env, dirOverride: d });
  assert.strictEqual(first.r.status, 0, first.r.stderr);
  assert.match(first.opened, /^移出 gate 的測試：14 天判定\n/);
  const [delPart, backPart] = first.opened.split('放回 gate');
  assert.ok(delPart.includes('never.test.js 30s') && !delPart.includes('red.test.js') && !delPart.includes('fast.test.js'));
  assert.ok(backPart.includes('red.test.js 40s') && !backPart.includes('never.test.js'));
  fs.rmSync(path.join(d, 'open.log'));
  const second = setup({ runs: [100], durations, reds, extraEnv: env, dirOverride: d });
  assert.strictEqual(second.opened, '');
});

test('review task: an existing one (any state) is reused, never duplicated; marker is written', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rv2-'));
  const list = JSON.stringify([{ title: '移出 gate 的測試：14 天判定', state: 'done' }]);
  const r = setup({ runs: [100], durations: [['n.test.js', 30]], list, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' }, dirOverride: d });
  assert.strictEqual(r.r.status, 0, r.r.stderr);
  assert.strictEqual(r.opened, '');
  assert.ok(fs.existsSync(path.join(d, 'gate-14d-review-opened')));
});

test('review task: unreadable task list is exit 3 and nothing is opened', () => {
  const r = setup({ runs: [100], durations: [['n.test.js', 30]], listFails: true, extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' } });
  assert.strictEqual(r.r.status, 3);
  assert.strictEqual(r.opened, '');
});

test('review task: a title-only task from a failed comment gets its body, then the marker', () => {
  const list = JSON.stringify([{ task_id: 'REVIEW0000000000000000001A', title: '移出 gate 的測試：14 天判定', state: 'running' }]);
  const f = fakeFleet({ listJson: list, runsSec: [100], extraEnv: { AUTOPILOT_GATE_REVIEW_AT: '2000-01-01T00:00:00Z' } });
  assert.strictEqual(f.r.status, 0, f.r.stderr);
  assert.match(f.calls, /task comment/);
  assert.ok(!f.calls.includes('task open'));
});

test('--review-list prints the complete lists past the 3500-byte task cap and has no side effects', () => {
  const durations = Array.from({ length: 150 }, (_, i) => [`suites/long-name-padding-padding-${i}.test.js`, 20 + i]);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-rl-'));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  const r = spawnSync(process.execPath, [JS, '--review-list'], { env: { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv') }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(Buffer.byteLength(r.stdout) > 3500);
  assert.ok(r.stdout.includes('long-name-padding-padding-0.test.js') && r.stdout.includes('long-name-padding-padding-149.test.js'));
  assert.ok(!r.stdout.includes('截斷'));
  assert.strictEqual(fs.existsSync(path.join(d, 'gate-14d-review-opened')), false);
});

// ── --apply-review: landing the 14-day judgment (move-out = the marker line, never deletion) ──
// The script edits the repo it lives in, so each apply test copies it into a fixture repo first.
function applyRepo({ durations = [], reds = [], suites = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-apply-'));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.copyFileSync(JS, path.join(root, 'scripts', 'gate-time-watch.js'));
  for (const [p, body] of Object.entries(suites)) {
    const f = path.join(root, p);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-apd-'));
  fs.writeFileSync(path.join(d, 'test-durations.tsv'), durations.map(([p, s]) => `${p}\t${s}\n`).join(''));
  fs.writeFileSync(path.join(d, 'test-reds.tsv'), reds.map(([p, days]) => `${new Date(Date.now() - days * DAY).toISOString()}\t${p}\tfail\t-\n`).join(''));
  const baseEnv = {
    ...process.env,
    AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv'),
    // Keep the automatic review/apply passes out of the way unless a test pins them: the bare run
    // must not open the review task or apply the split on its own.
    AUTOPILOT_GATE_REVIEW_AT: '2999-01-01T00:00:00Z',
    AUTOPILOT_GATE_APPLY_AT: '2999-01-01T00:00:00Z',
  };
  return {
    root,
    d,
    run: (args = ['--apply-review'], extraEnv = {}) => spawnSync(process.execPath, [path.join(root, 'scripts', 'gate-time-watch.js'), ...args], { env: { ...baseEnv, ...extraEnv }, encoding: 'utf8' }),
  };
}

const appliedRows = (d) => (fs.existsSync(path.join(d, 'gate-review-applied.tsv')) ? fs.readFileSync(path.join(d, 'gate-review-applied.tsv'), 'utf8').trim().split('\n').filter(Boolean) : []);

test('apply-review: the marker lands on the delete candidate and off the put-back candidate, one row each', () => {
  const { root, d, run } = applyRepo({
    durations: [['hooks/tests/never.test.sh', 30], ['hooks/tests/red.test.sh', 40], ['hooks/tests/fast.test.sh', 3]],
    reds: [['hooks/tests/red.test.sh', 2]],
    suites: {
      'hooks/tests/never.test.sh': '#!/usr/bin/env bash\nexit 0\n',
      'hooks/tests/red.test.sh': '#!/usr/bin/env bash\n# fast-gate: full-only (old reason)\nexit 0\n',
      'hooks/tests/fast.test.sh': '#!/usr/bin/env bash\nexit 0\n',
    },
  });
  const r = run();
  assert.strictEqual(r.status, 0, r.stderr);
  const never = fs.readFileSync(path.join(root, 'hooks/tests/never.test.sh'), 'utf8');
  assert.ok(never.startsWith('# fast-gate: full-only'), 'the marker is line 1');
  assert.ok(never.includes('#!/usr/bin/env bash'), 'the shebang survives below it');
  const red = fs.readFileSync(path.join(root, 'hooks/tests/red.test.sh'), 'utf8');
  assert.ok(!red.includes('fast-gate'), 'the put-back candidate lost its marker');
  assert.strictEqual(fs.readFileSync(path.join(root, 'hooks/tests/fast.test.sh'), 'utf8'), '#!/usr/bin/env bash\nexit 0\n', 'a fast suite is untouched');
  const rows = appliedRows(d);
  assert.strictEqual(rows.length, 2);
  assert.ok(rows[0].includes('\tapply\tmove-out\thooks/tests/never.test.sh\t30'));
  assert.ok(rows[1].includes('\tapply\tput-back\thooks/tests/red.test.sh\t40'));
});

test('apply-review is idempotent: a second run changes nothing and appends nothing', () => {
  const { root, d, run } = applyRepo({
    durations: [['hooks/tests/a.test.sh', 30]],
    suites: { 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\nexit 0\n' },
  });
  assert.strictEqual(run().status, 0);
  const after = fs.readFileSync(path.join(root, 'hooks/tests/a.test.sh'), 'utf8');
  const rows = appliedRows(d);
  const again = run();
  assert.strictEqual(again.status, 0, again.stderr);
  assert.strictEqual(fs.readFileSync(path.join(root, 'hooks/tests/a.test.sh'), 'utf8'), after, 'no second marker');
  assert.deepStrictEqual(appliedRows(d), rows, 'no second row');
});

test('negative control: a suite that fails within 14 days is never moved out — it is put back', () => {
  const { root, run } = applyRepo({
    durations: [['hooks/tests/red.test.sh', 40]],
    reds: [['hooks/tests/red.test.sh', 1]],
    suites: { 'hooks/tests/red.test.sh': '#!/usr/bin/env bash\nexit 0\n' },
  });
  assert.strictEqual(run().status, 0);
  const text = fs.readFileSync(path.join(root, 'hooks/tests/red.test.sh'), 'utf8');
  assert.ok(!text.includes('fast-gate'), 'a recently-red suite keeps its place in the gate');
});

test('negative control: a missing candidate fails the run (exit 3) instead of silently skipping it', () => {
  const { d, run } = applyRepo({ durations: [['hooks/tests/ghost.test.sh', 30]], suites: {} });
  const r = run();
  assert.strictEqual(r.status, 3);
  assert.match(r.stderr, /ghost\.test\.sh/);
  assert.deepStrictEqual(appliedRows(d), [], 'nothing is recorded for a failed path');
});

test('negative control: a stale marker past the 40-line window is replaced, not stacked', () => {
  const pad = Array.from({ length: 42 }, (_, i) => `# pad line ${i}`).join('\n');
  const stale = `#!/usr/bin/env bash\n${pad}\n# fast-gate: full-only (stale, out of the window)\nexit 0\n`;
  const { root, run } = applyRepo({ durations: [['hooks/tests/a.test.sh', 30]], suites: { 'hooks/tests/a.test.sh': stale } });
  assert.strictEqual(run().status, 0);
  const text = fs.readFileSync(path.join(root, 'hooks/tests/a.test.sh'), 'utf8');
  assert.ok(text.startsWith('# fast-gate: full-only'), 'the visible marker is line 1');
  assert.strictEqual(text.split('\n').filter((l) => /fast-gate: full-only/.test(l)).length, 1, 'exactly one marker line');
  assert.ok(text.includes('#!/usr/bin/env bash'), 'the rest of the suite is intact');
});

test('automatic apply: silent before the open marker or the date; after both it lands once and skips applied paths', () => {
  const durations = [['hooks/tests/a.test.sh', 30]];
  const suites = { 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\nexit 0\n' };
  const mk = (opts) => applyRepo({ durations, suites, ...opts });
  // before the review task was opened: never applies
  const a = mk();
  const before = a.run([]);
  assert.strictEqual(before.status, 0, before.stderr);
  assert.ok(!fs.readFileSync(path.join(a.root, 'hooks/tests/a.test.sh'), 'utf8').includes('fast-gate'));
  // opened, but the apply date is in the future: silent
  fs.writeFileSync(path.join(a.d, 'gate-14d-review-opened'), 'x\n');
  const future = a.run([], { AUTOPILOT_GATE_APPLY_AT: '2999-01-01T00:00:00Z' });
  assert.strictEqual(future.status, 0);
  assert.ok(!fs.readFileSync(path.join(a.root, 'hooks/tests/a.test.sh'), 'utf8').includes('fast-gate'));
  // both in the past: lands once, then the applied row skips it on the next run (silent, no output)
  const now = a.run([], { AUTOPILOT_GATE_APPLY_AT: '2000-01-01T00:00:00Z' });
  assert.strictEqual(now.status, 0, now.stderr);
  assert.match(now.stdout, /moved out 1/);
  const again = a.run([], { AUTOPILOT_GATE_APPLY_AT: '2000-01-01T00:00:00Z' });
  assert.strictEqual(again.status, 0);
  assert.strictEqual(again.stdout, '', 'an all-applied split is silent');
  assert.strictEqual(appliedRows(a.d).length, 1, 'still exactly one row');
});

test('the automatic pass runs inside the default invocation once its date and open marker are both past', () => {
  const { root, d, run } = applyRepo({ durations: [['hooks/tests/a.test.sh', 30]], suites: { 'hooks/tests/a.test.sh': '#!/usr/bin/env bash\nexit 0\n' } });
  fs.writeFileSync(path.join(d, 'gate-14d-review-opened'), 'x\n');
  const listed = run(['--review-list']);
  assert.strictEqual(listed.status, 0);
  assert.ok(!fs.readFileSync(path.join(root, 'hooks/tests/a.test.sh'), 'utf8').includes('fast-gate'), '--review-list has no side effects');
  const quiet = { AUTOPILOT_GATE_APPLY_AT: '2000-01-01T00:00:00Z', AUTOPILOT_GATE_WATCH_OPEN_CMD: 'cat > /dev/null', AUTOPILOT_GATE_WATCH_LIST_CMD: 'echo []' };
  const bare = run([], quiet);
  assert.strictEqual(bare.status, 0, bare.stderr);
  assert.ok(fs.readFileSync(path.join(root, 'hooks/tests/a.test.sh'), 'utf8').startsWith('# fast-gate: full-only'), 'the bare run applied the split');
});

// Negative control for the marker form: node only special-cases a `#!` shebang on line 1, so a `#` marker above a
// JS suite's shebang is a syntax error (the suite would leave the fast gate and stop loading), and a `//` marker
// above the shebang pushes it to line 2 and breaks the file just the same. Shell keeps `#` at line 1. This case is
// red while the marker is one fixed form at a fixed position.
test('negative control: a moved-out .test.js still passes node --check and node --test', () => {
  const { root, run } = applyRepo({
    durations: [['hooks/tests/never.test.js', 30], ['hooks/tests/red.test.js', 40]],
    reds: [['hooks/tests/red.test.js', 2]],
    suites: {
      'hooks/tests/never.test.js': '#!/usr/bin/env node\nconst t = require("node:test");\nt("ok", () => {});\n',
      'hooks/tests/red.test.js': '// fast-gate: full-only (old reason)\nconst t = require("node:test");\nt("ok", () => {});\n',
    },
  });
  const ok = (label, res) => assert.strictEqual(res.status, 0, `${label}: ${res.stderr}`);
  ok('apply-review', run());
  const js = path.join(root, 'hooks/tests/never.test.js');
  const lines = fs.readFileSync(js, 'utf8').split('\n');
  assert.strictEqual(lines[0], '#!/usr/bin/env node', 'the shebang stays on line 1');
  assert.ok(/^\/\/ fast-gate: full-only/.test(lines[1]), `the JS marker is line 2 (got ${JSON.stringify(lines[1])})`);
  assert.strictEqual(lines.filter((l) => /fast-gate: full-only/.test(l)).length, 1, 'exactly one marker line');
  ok('node --check', spawnSync(process.execPath, ['--check', js], { encoding: 'utf8' }));
  ok('node --test', spawnSync(process.execPath, ['--test', js], { encoding: 'utf8' }));
  // The put-back candidate keeps no marker and still parses.
  const back = path.join(root, 'hooks/tests/red.test.js');
  assert.ok(!fs.readFileSync(back, 'utf8').includes('fast-gate'), 'the marker is gone');
  ok('node --check (put-back)', spawnSync(process.execPath, ['--check', back], { encoding: 'utf8' }));
});

// The automatic pass lands only paths with no `apply` row. One new candidate must not reopen the recorded
// ones: a suite an operator restored by hand stays restored, and no second row is appended for a recorded path.
test('automatic apply: a new candidate does not reopen or re-record a path already applied', () => {
  const durations = [['hooks/tests/old.test.sh', 30], ['hooks/tests/new.test.sh', 60]];
  const suites = {
    'hooks/tests/old.test.sh': '#!/usr/bin/env bash\nexit 0\n',
    'hooks/tests/new.test.sh': '#!/usr/bin/env bash\nexit 0\n',
  };
  const { root, d, run } = applyRepo({ durations, suites });
  fs.writeFileSync(path.join(d, 'gate-14d-review-opened'), 'x\n');
  const past = { AUTOPILOT_GATE_APPLY_AT: '2000-01-01T00:00:00Z' };
  const writeDurs = (rows) => fs.writeFileSync(path.join(d, 'test-durations.tsv'), rows.map(([p, s]) => `${p}\t${s}\n`).join(''));
  assert.match(run([], past).stdout, /moved out 2/);
  const rowsAfterFirst = appliedRows(d);
  assert.strictEqual(rowsAfterFirst.length, 2);
  // An operator restores one recorded suite into the gate by hand.
  fs.writeFileSync(path.join(root, 'hooks/tests/new.test.sh'), '#!/usr/bin/env bash\nexit 0\n');
  // A third slow candidate shows up later.
  fs.writeFileSync(path.join(root, 'hooks/tests/extra.test.sh'), '#!/usr/bin/env bash\nexit 0\n');
  writeDurs([...durations, ['hooks/tests/extra.test.sh', 90]]);
  const second = run([], past);
  assert.strictEqual(second.status, 0, second.stderr);
  assert.match(second.stdout, /moved out 1/, 'only the new suite is landed');
  assert.ok(!fs.readFileSync(path.join(root, 'hooks/tests/new.test.sh'), 'utf8').includes('fast-gate'), 'the restored suite is not re-moved-out');
  assert.ok(fs.readFileSync(path.join(root, 'hooks/tests/extra.test.sh'), 'utf8').startsWith('# fast-gate: full-only'), 'the new suite is landed');
  assert.deepStrictEqual(appliedRows(d).slice(0, 2), rowsAfterFirst, 'the earlier rows are not rewritten');
  assert.strictEqual(appliedRows(d).filter((r) => r.includes('hooks/tests/new.test.sh')).length, 1, 'no second row for a recorded path');
});

test('usage: an unknown flag is exit 2 and names all three modes', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gtw-usage-'));
  const r = spawnSync(process.execPath, [JS, '--bogus'], { env: { ...process.env, AUTOPILOT_TEST_DURATIONS_FILE: path.join(d, 'test-durations.tsv') }, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /--selftest \| --review-list \| --apply-review/);
});
