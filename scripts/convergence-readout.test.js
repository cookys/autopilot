'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'convergence-readout.js');

// A temp dir per test: HOME sandbox (the default state path lives under $HOME/.autopilot),
// TMPDIR for the fleet stdout temp file, and the state file passed explicitly.
function sandbox(label) {
  const dir = mkTestTmp(`conv-${label}-`);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { dir, home, state: path.join(home, 'state', 'convergence-readout.json'), tmp: dir };
}

function run(sbx, args, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 20000,
    env: { PATH: '/usr/bin:/bin', HOME: sbx.home, TMPDIR: sbx.tmp, ...extraEnv },
  });
}

function fleetJsonFile(sbx, tasks) {
  const file = path.join(sbx.dir, 'fleet.json');
  fs.writeFileSync(file, JSON.stringify(tasks));
  return file;
}

function last(out) {
  const lines = out.split('\n').filter(Boolean);
  assert.match(lines[0], /^S4 口徑：/);
  assert.match(lines[1], /^S8 口徑：/);
  return lines[lines.length - 1] + '\n';
}

const MARK = 'Plan: docs/plans/x.md@abc1234 Phase: p1';

const NOT_STARTED = { task_id: 'A', title: '開工前', body: `前情\n${MARK}\n後文` };
const ALREADY_STARTED = { task_id: 'B', title: '開工後', body: `前情\n${MARK}\n後文`, first_progress_at: '2026-12-11T09:00:00Z' };
const MERGED_NO_STEP = { task_id: 'C', title: '合併未讀回', stage: { stage: 'merged' } };
const MERGED_WITH_STEP = { task_id: 'D', title: '合併有下一步', stage: { stage: 'merged' }, next_step: '等 PM' };

test('S8 fixed batch reports missing and empty populations as unverified', () => {
  const sbx = sandbox('s8-batch');
  const file = fleetJsonFile(sbx, [MERGED_NO_STEP, MERGED_WITH_STEP, { task_id: 'E', stage: { stage: 'merged' } }]);
  const batch = path.join(sbx.dir, 'batch.ids');
  fs.writeFileSync(batch, 'C\nD\nMISSING\n');
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', file, '--s8-batch', batch]);
  assert.match(r.stdout, /S8批次：總數=3 無下一步=1 未讀到=1 非merged=0 結果=未驗/);
  fs.writeFileSync(batch, '');
  const empty = run(sbx, ['--state', sbx.state, '--fleet-json', file, '--s8-batch', batch]);
  assert.match(empty.stdout, /S8批次：總數=0 無下一步=0 未讀到=0 非merged=0 結果=未驗/);
  fs.writeFileSync(batch, 'D\n');
  const clean = run(sbx, ['--state', sbx.state, '--fleet-json', file, '--s8-batch', batch]);
  assert.match(clean.stdout, /S8批次：總數=1 無下一步=0 未讀到=0 非merged=0 結果=通過/);
  const unmerged = fleetJsonFile(sbx, [{ task_id: 'D', stage: { stage: 'implement' } }]);
  const notEligible = run(sbx, ['--state', sbx.state, '--fleet-json', unmerged, '--s8-batch', batch]);
  assert.match(notEligible.stdout, /S8批次：總數=1 無下一步=0 未讀到=0 非merged=1 結果=未驗/);
});

test('first run exits 1 and writes the state file', () => {
  const sbx = sandbox('first');
  const file = fleetJsonFile(sbx, [NOT_STARTED, ALREADY_STARTED, MERGED_NO_STEP, MERGED_WITH_STEP]);
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(r.status, 1, `rc=${r.status} ${r.stderr}`);
  assert.strictEqual(last(r.stdout), 'S4=1（上次 無） S8=1（上次 無）\n');
  const state = JSON.parse(fs.readFileSync(sbx.state, 'utf8'));
  assert.strictEqual(state.s4, 1);
  assert.strictEqual(state.s8, 1);
  assert.ok(typeof state.at === 'string' && state.at.length > 0);
});

test('S4 grows -> exit 0; state now holds the new numbers', () => {
  const sbx = sandbox('s4-grow');
  const file = fleetJsonFile(sbx, [NOT_STARTED, MERGED_NO_STEP]);
  const first = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(first.status, 1, first.stderr);
  const grown = fleetJsonFile(sbx, [NOT_STARTED, { task_id: 'A2', title: MARK }, MERGED_NO_STEP]);
  const second = run(sbx, ['--state', sbx.state, '--fleet-json', grown]);
  assert.strictEqual(second.status, 0, `rc=${second.status} ${second.stderr}`);
  assert.strictEqual(last(second.stdout), 'S4=2（上次 1） S8=1（上次 1）\n');
  const state = JSON.parse(fs.readFileSync(sbx.state, 'utf8'));
  assert.deepStrictEqual({ s4: state.s4, s8: state.s8 }, { s4: 2, s8: 1 });
});

test('numbers unchanged -> exit 1, state rewritten with the same numbers', () => {
  const sbx = sandbox('same');
  const file = fleetJsonFile(sbx, [NOT_STARTED, MERGED_NO_STEP]);
  const first = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(first.status, 1, first.stderr);
  const second = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(second.status, 1, `rc=${second.status} ${second.stderr}`);
  assert.strictEqual(last(second.stdout), 'S4=1（上次 1） S8=1（上次 1）\n');
  const state = JSON.parse(fs.readFileSync(sbx.state, 'utf8'));
  assert.deepStrictEqual({ s4: state.s4, s8: state.s8 }, { s4: 1, s8: 1 });
});

test('S8 shrinks -> exit 1', () => {
  const sbx = sandbox('s8-shrink');
  // MERGED_NO_STEP counts S8 (next_step absent); MERGED_WITH_STEP does not (next_step set).
  const file = fleetJsonFile(sbx, [NOT_STARTED, MERGED_NO_STEP]);
  const first = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(first.status, 1, first.stderr);
  assert.strictEqual(last(first.stdout), 'S4=1（上次 無） S8=1（上次 無）\n');
  const shrunk = fleetJsonFile(sbx, [NOT_STARTED, MERGED_WITH_STEP]);
  const second = run(sbx, ['--state', sbx.state, '--fleet-json', shrunk]);
  assert.strictEqual(second.status, 1, `rc=${second.status} ${second.stderr}`);
  assert.strictEqual(last(second.stdout), 'S4=1（上次 1） S8=0（上次 1）\n');
  const state = JSON.parse(fs.readFileSync(sbx.state, 'utf8'));
  assert.deepStrictEqual({ s4: state.s4, s8: state.s8 }, { s4: 1, s8: 0 });
});

test('bad JSON under --fleet-json -> exit 0, one 讀取失敗 line, state untouched', () => {
  const sbx = sandbox('badjson');
  // Seed the state with a known previous reading.
  fs.mkdirSync(path.dirname(sbx.state), { recursive: true });
  fs.writeFileSync(sbx.state, JSON.stringify({ s4: 5, s8: 7, at: '2026-12-11T00:00:00.000Z' }) + '\n');
  const before = fs.readFileSync(sbx.state, 'utf8');
  const bad = path.join(sbx.dir, 'bad.json');
  fs.writeFileSync(bad, '{"tasks": [ truncated');
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', bad]);
  assert.strictEqual(r.status, 0, `rc=${r.status} ${r.stderr}`);
  assert.match(r.stdout, /^讀取失敗：/);
  assert.strictEqual(r.stdout.trim().split('\n').length, 1);
  assert.strictEqual(fs.readFileSync(sbx.state, 'utf8'), before);
});

test('marker in comments counts as S4; a row with first_progress_at does not', () => {
  const sbx = sandbox('marker-source');
  const tasks = [
    { task_id: 'CM1', title: '標題', body: '無標記', comments: [{ text: `回覆\n${MARK}\n续` }] },
    { task_id: 'CM2', title: MARK, body: '無標記', comments: [] },
    { task_id: 'CM3', title: '標題', body: '無標記', comments: [{ text: '一般討論' }] },
    { task_id: 'FP1', title: '開工了', body: MARK, first_progress_at: '2026-12-11T09:00:00Z', comments: [] },
    // Negative controls: the marker shape must fail these.
    { task_id: 'NG1', title: 'Plan: 缺 Phase', body: 'Plan: docs/x.md', comments: [] },
    { task_id: 'NG2', title: 'Phase: 缺 Plan 前綴', body: 'x Plan: docs/x.md Phase: p1 y', comments: [] },
  ];
  const file = fleetJsonFile(sbx, tasks);
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(r.status, 1, r.stderr);
  // CM1 (comment) and CM2 (title) count; FP1 started; NG1/NG2 wrong shape; CM3 no marker.
  assert.strictEqual(last(r.stdout), 'S4=2（上次 無） S8=0（上次 無）\n');
  const state = JSON.parse(fs.readFileSync(sbx.state, 'utf8'));
  assert.strictEqual(state.s4, 2);
});

test('stage must be an object with stage.stage === "merged"; next_step empty or absent counts S8', () => {
  const sbx = sandbox('s8-shape');
  const tasks = [
    { task_id: 'S1', stage: { stage: 'merged' } },
    { task_id: 'S2', stage: { stage: 'merged' }, next_step: '   ' },
    { task_id: 'S3', stage: 'merged' }, // stage not an object -> not S8
    { task_id: 'S4', stage: { stage: 'review' } },
    { task_id: 'S5', stage: { stage: 'merged' }, next_step: '等 PM' },
  ];
  const file = fleetJsonFile(sbx, tasks);
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(last(r.stdout), 'S4=0（上次 無） S8=2（上次 無）\n');
});

test('default state path is $HOME/.autopilot/state/convergence-readout.json', () => {
  const sbx = sandbox('default-state');
  const file = fleetJsonFile(sbx, [NOT_STARTED, MERGED_NO_STEP]);
  const r = run(sbx, ['--fleet-json', file]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(last(r.stdout), 'S4=1（上次 無） S8=1（上次 無）\n');
  const def = path.join(sbx.home, '.autopilot', 'state', 'convergence-readout.json');
  assert.ok(fs.existsSync(def), `missing ${def}`);
  const state = JSON.parse(fs.readFileSync(def, 'utf8'));
  assert.deepStrictEqual({ s4: state.s4, s8: state.s8 }, { s4: 1, s8: 1 });
  assert.strictEqual(sbx.state, path.join(sbx.home, 'state', 'convergence-readout.json'));
});

test('fleet binary comes from AUTOPILOT_FLEET_BIN; failure prints one line and leaves state alone', () => {
  const sbx = sandbox('fleet-bin');
  fs.mkdirSync(path.dirname(sbx.state), { recursive: true });
  fs.writeFileSync(sbx.state, JSON.stringify({ s4: 2, s8: 2, at: '2026-12-11T00:00:00.000Z' }) + '\n');
  const before = fs.readFileSync(sbx.state, 'utf8');
  // A stub fleet that always fails: the read path must surface it as one 讀取失敗 line, exit 0.
  const stub = path.join(sbx.dir, 'fleet');
  fs.writeFileSync(stub, '#!/bin/sh\necho "courier down" >&2\nexit 3\n', { mode: 0o755 });
  const r = run(sbx, ['--state', sbx.state], { AUTOPILOT_FLEET_BIN: stub });
  assert.strictEqual(r.status, 0, `rc=${r.status} ${r.stderr}`);
  assert.strictEqual(r.stdout, '讀取失敗：courier down\n');
  assert.strictEqual(fs.readFileSync(sbx.state, 'utf8'), before);
});

test('pure counters: countS4 / countS8 / hasMarker edge shapes', () => {
  const cr = require('./convergence-readout.js');
  assert.strictEqual(cr.hasMarker(`x\n${MARK}\ny`), true);
  assert.strictEqual(cr.hasMarker('Plan: no phase part'), false);
  assert.strictEqual(cr.hasMarker('x Plan: docs/x.md Phase: p1'), false); // must start the line
  assert.strictEqual(cr.hasMarker(null), false);
  assert.deepStrictEqual(cr.count([]), { s4: 0, s8: 0 });
  assert.strictEqual(cr.count([null, 7, 'x']).s4, 0); // non-object rows are ignored
  assert.strictEqual(cr.count([{ stage: { stage: 'merged' }, next_step: null }]).s8, 1);
  assert.strictEqual(cr.count([{ stage: { stage: 'merged' }, next_step: 0 }]).s8, 0); // a number is a value
});
test('S4 counts not-started children of an open plan umbrella; writes ids and a frozen baseline', () => {
  const sbx = sandbox('plan-parent');
  const tasks = [
    { task_id: 'U', title: '開 trio 盤點，寫成一份計畫交 PM 審' },
    { task_id: 'K1', title: '子單一', parent_task_id: 'U' },
    { task_id: 'K2', title: '子單二', parent_id: 'U' },
    { task_id: 'K3', title: '已開工', parent_task_id: 'U', first_progress_at: '2026-12-11T09:00:00Z' },
    // Dispatched without a progress stamp counts as started (PM 01M9PH1796).
    { task_id: 'K4', title: '派過工', parent_task_id: 'U', comments: [{ text: '[已派] codex 一路，派工編號 hetero-1797095341-665875-0697' }] },
    { task_id: 'K5', title: '只標已派', parent_task_id: 'U', comments: [{ text: '[已派] 本機一路' }] },
    // Negative controls: a parent whose title is not a plan, and a parent that is not open (absent).
    { task_id: 'V', title: '一般母單' },
    { task_id: 'N1', title: '一般子單', parent_task_id: 'V' },
    { task_id: 'N2', title: '母單已結', parent_task_id: 'GONE' },
  ];
  const file = fleetJsonFile(sbx, tasks);
  const r = run(sbx, ['--state', sbx.state, '--fleet-json', file]);
  assert.strictEqual(r.status, 1, r.stderr);
  assert.strictEqual(last(r.stdout), 'S4=2（上次 無） S8=0（上次 無）\n');
  assert.strictEqual(fs.readFileSync(`${sbx.state}.s4-ids.txt`, 'utf8'), 'K1\nK2\n');
  assert.strictEqual(fs.readFileSync(`${sbx.state}.s4-baseline.txt`, 'utf8'), 'K1\nK2\n');
  // A second run with fewer rows rewrites the ids file but never the baseline.
  const file2 = fleetJsonFile(sbx, tasks.filter((t) => t.task_id !== 'K2'));
  run(sbx, ['--state', sbx.state, '--fleet-json', file2]);
  assert.strictEqual(fs.readFileSync(`${sbx.state}.s4-ids.txt`, 'utf8'), 'K1\n');
  assert.strictEqual(fs.readFileSync(`${sbx.state}.s4-baseline.txt`, 'utf8'), 'K1\nK2\n');
});

test('G1 counts failed exams and unqualified formal implementer manifests without writing state', () => {
  const sbx = sandbox('g1');
  const runs = path.join(sbx.dir, 'runs');
  fs.mkdirSync(runs);
  const qualified = path.join(sbx.dir, 'qualified.json');
  fs.writeFileSync(qualified, JSON.stringify([
    { runner: 'good', model: 'm', role: 'implementer', status: 'qualified' },
    { runner: 'bad', model: 'm', role: 'implementer', status: 'failed' },
    { runner: 'other', model: 'm', role: 'reviewer', status: 'failed' },
  ]));
  for (const [name, row] of Object.entries({
    a: { role: 'implementer', runner: 'good', model: 'm' },
    b: { kind: 'implementer', runner: 'bad', model: 'm' },
    c: { role: 'reviewer', runner: 'bad', model: 'm' },
  })) fs.writeFileSync(path.join(runs, `${name}.manifest.json`), JSON.stringify(row));
  const r = run(sbx, ['--runs-dir', runs, '--qualified-file', qualified]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /正式路徑資格測試失敗數：1/);
  assert.match(r.stdout, /未合格引擎正式派工數：1/);
  assert.match(r.stdout, /G1\(a\) 有考試紀錄且未合格卻被派：1/);
  assert.match(r.stdout, /G1\(b\) 無考試紀錄引擎派工數：0（不算 G1 未過；前五：無）/);
  assert.ok(!fs.existsSync(sbx.state));
});

test('G1 splits no-record engines from recorded-but-unqualified ones and lists the top five', () => {
  const sbx = sandbox('g1-split');
  const runs = path.join(sbx.dir, 'runs');
  fs.mkdirSync(runs);
  const qualified = path.join(sbx.dir, 'qualified.json');
  fs.writeFileSync(qualified, JSON.stringify([
    { runner: 'muse', model: 'm', role: 'implementer', admission_status: 'degraded' },
    { runner: 'nobody', model: 'm', role: 'implementer', admission_status: 'no_record' },
  ]));
  const rows = [['muse', 'm'], ['codex', 'x'], ['codex', 'x'], ['codex', 'x'], ['grok', 'g'], ['grok', 'g'], ['nobody', 'm'], ['e4', 'm'], ['e5', 'm'], ['e6', 'm']];
  rows.forEach(([runner, model], i) => fs.writeFileSync(path.join(runs, `r${i}.manifest.json`), JSON.stringify({ kind: 'implementer', runner, model })));
  const r = run(sbx, ['--runs-dir', runs, '--qualified-file', qualified]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /G1\(a\) 有考試紀錄且未合格卻被派：1/);
  assert.match(r.stdout, /G1\(b\) 無考試紀錄引擎派工數：9（不算 G1 未過；前五：codex\/x=3、grok\/g=2、e4\/m=1、e5\/m=1、e6\/m=1）/);
});

test('G1 refuses missing or malformed inputs instead of reporting zero', () => {
  const sbx = sandbox('g1-invalid');
  const file = path.join(sbx.dir, 'bad.json');
  fs.writeFileSync(file, '{}');
  const r = run(sbx, ['--runs-dir', sbx.dir, '--qualified-file', file]);
  assert.notStrictEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /正式路徑資格測試失敗數：0/);
});
