'use strict';
// fleet-rows (Fleet-Task 01MAC952QEF7E4W1HDTNW5MS0W): the Fleet tab's slim reader for
// `fleet tasks --tree --json`. A fake `fleet` in a temp dir prints a >2 MB row array (the
// bulk in `comments`); the script's own output stays under 200 KB and both sides agree on
// the rows the Fleet tab reads (count, id, state, first title line). The real fleet CLI is
// never called: FLEET_BIN points at the fake.
require('../../scripts/lib/test-tmp').isolateTmp('fr-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'fleet-rows.js');

// The fake `fleet`: prints a >2 MB tasks tree, or exits 3 with a two-line stderr under FAKE_EXIT=3.
const FAKE_SOURCE = `#!/usr/bin/env node
if (process.env.FAKE_SUMMARY_ONLY === '1' && !process.argv.includes('--no-comments')) { process.stderr.write('the whole table was read\\n'); process.exit(9); }
if (process.env.FAKE_EXIT === '3') { process.stderr.write('boom\\nsecond line\\n'); process.exit(3); }
const rows = [];
for (let i = 0; i < 300; i++) {
  rows.push({
    task_id: '01BIGTASK' + String(i).padStart(18, '0'),
    kind: 'work',
    state: i % 7 === 0 ? 'open' : 'running',
    parent_task_id: '',
    assignee: 'host-a/autopilot--claude',
    title: 'task ' + i + '\\n' + 't'.repeat(300),
    progress: 'step ' + i + '\\n' + 'p'.repeat(200),
    comments: 'C'.repeat(12000),
    observed_at: '2026-12-25T00:00:00Z',
    progress_at: '2026-12-25T01:00:00Z',
    updated_at: '2026-12-25T01:00:00Z',
    activity_at: '2026-12-25T01:00:00Z',
    updated_ms: 1766612400000,
    watch_ids: i % 5 === 0 ? ['01WATCH123456789012345678'] : [],
  });
}
rows.push({ task_id: '01FINISHEDTASK00000001', kind: 'work', state: 'done', title: 'finished', comments: 'Z'.repeat(9000) });
rows.push({ task_id: '01DECLINED000000000001', kind: 'work', state: 'declined', title: 'no', comments: 'Z'.repeat(9000) });
rows.push({ task_id: '01OBSERVED000000000001', kind: 'observed_run', state: 'unknown', title: 'pid 42\\n' + 'o'.repeat(9000), parent_task_id: '01BIGTASK' + '0'.repeat(18), comments: 'Z'.repeat(9000) });
rows.push({ task_id: '01LONGTITLE00000000001', kind: 'work', state: 'running', title: 'L'.repeat(1000), comments: 'Z'.repeat(9000) });
rows.push({ task_id: '01MINIMAL000000000001', kind: 'work', state: 'running', title: 'minimal row' });
process.stdout.write(JSON.stringify(rows));
`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-rows-'));
const fakeFleet = path.join(tmp, 'fleet');
fs.writeFileSync(fakeFleet, FAKE_SOURCE, { mode: 0o755 });
fs.chmodSync(fakeFleet, 0o755); // the script spawns the binary directly: it must be executable

const runScript = (env) =>
  spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, ...env } });
const runFake = (args, env) =>
  spawnSync(process.execPath, [fakeFleet, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...env } });

// The same computation over both arrays: the rows the Fleet tab reads — count, id, state and
// the title's first non-empty line capped at 400 characters (the script's own cut rules).
const TERMINAL = new Set(['done', 'declined', 'cancelled', 'canceled']);
const firstLine = (s) => s.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
const cap400 = (s) => { const chars = [...s]; return chars.length <= 400 ? s : chars.slice(0, 400).join(''); };
const view = (arr) =>
  arr
    .filter((o) => o && typeof o === 'object' && !TERMINAL.has(o.state) && o.kind !== 'observed_run')
    .map((o) => ({ id: o.task_id, state: o.state, title: cap400(firstLine(o.title ?? '')) }));

test('fleet-rows: a >2 MB tree comes back under 200 KB, identical to the raw in rows, ids, states and first title lines', () => {
  const raw = runFake(['tasks', '--tree', '--json']);
  assert.equal(raw.status, 0, raw.stderr);
  assert.ok(Buffer.byteLength(raw.stdout, 'utf8') > 2_000_000, 'the fake tree is over 2 MB');

  const r = runScript({ FLEET_BIN: fakeFleet });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(Buffer.byteLength(r.stdout, 'utf8') < 200_000, 'slim output stays under 200 KB: ' + r.stdout.length);

  const slim = JSON.parse(r.stdout);
  assert.ok(Array.isArray(slim));
  assert.deepStrictEqual(view(slim), view(JSON.parse(raw.stdout)));

  // an observed_run row keeps only the four fields the wait-on-child rule reads
  const obs = slim.find((o) => o.kind === 'observed_run');
  assert.deepStrictEqual(Object.keys(obs).sort(), ['kind', 'parent_task_id', 'state', 'task_id']);
  // a row without optional fields prints no empty ones
  const min = slim.find((o) => o.task_id === '01MINIMAL000000000001');
  assert.deepStrictEqual(Object.keys(min).sort(), ['kind', 'state', 'task_id', 'title']);
  // a first title line over 400 characters is cut at exactly 400, whole characters
  const long = slim.find((o) => o.task_id === '01LONGTITLE00000000001');
  assert.equal([...long.title].length, 400);
});

test('fleet-rows: the fake fleet exit code passes through, with its stderr first line and an empty stdout', () => {
  const r = runScript({ FLEET_BIN: fakeFleet, FAKE_EXIT: '3' });
  assert.equal(r.status, 3);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.trim(), 'boom');
});

// 01MB34RQ: the pane refuses a read over 2 MB, so the hub is asked for the comment-less table, not the whole one (25 MB).
test('fleet-rows: reads the comment-less table, never the whole one', () => {
  const run = runScript({ FLEET_BIN: fakeFleet, FAKE_SUMMARY_ONLY: '1' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(Buffer.byteLength(run.stdout, 'utf8') < 2_000_000);
});
