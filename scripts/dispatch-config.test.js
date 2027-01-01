'use strict';
require('./lib/test-tmp').isolateTmp('dc-');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const dc = require('./lib/dispatch-config');
const cli = path.join(__dirname, 'dispatch-config.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-'));
const env = { ...process.env, AUTOPILOT_HOME: tmp, AUTOPILOT_FLEET_ADDRESS: 'seat-a', AUTOPILOT_FLEET_BIN: '/nonexistent-fleet', HOME: tmp };
const run = (args) => spawnSync('node', [cli, ...args], { encoding: 'utf8', env });
assert.notEqual(run(['set', 'max_attempts=3', '--until', '2099-01-01T00:00:00Z']).status, 0); // no reason
assert.notEqual(run(['set', 'max_attempts=3', '--reason', 'x']).status, 0); // no until
assert.notEqual(run(['set', 'max_attempts=3', '--reason', 'x', '--until', '2099-01-01T00:00:00Z']).status, 0); // >7d
assert.notEqual(run(['set', 'max_attempts=3', '--reason', 'x', '--until', '2020-01-01T00:00:00Z']).status, 0); // past
const until = new Date(Date.now() + 864e5).toISOString();
assert.equal(run(['set', 'max_attempts=3', '--reason', 'cap it', '--until', until]).status, 0);
const f = path.join(tmp, 'dispatch-config', 'seat-a.json');
assert.equal(fs.statSync(f).mode & 0o777, 0o600);
assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).items.max_attempts.value, 3);
assert.equal(run(['clear', 'max_attempts']).status, 0);
assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).items.max_attempts, undefined);
const show = run(['show', '--json']);
assert.equal(show.status, 0);
assert.ok(JSON.parse(show.stdout).items.max_attempts);

// (5) set refreshes status items immediately; new row has last_dispatch_at null, counts 0.
const until2 = new Date(Date.now() + 864e5).toISOString();
assert.equal(run(['set', 'engine_by_size.S=glimmer-1.5', '--reason', 'prefer glimmer', '--until', until2]).status, 0);
let st = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-config-status.json'), 'utf8'));
let row = st.seats.find((s) => s.seat === 'seat-a');
assert.ok(row && row.last_dispatch_at === null && row.dispatches_24h === 0 && row.explicit_24h === 0);
assert.ok(row.items.some((i) => i.item === 'engine_by_size.S' && i.source === 'override' && i.value[0] === 'glimmer-1.5'));
// second set preserves last_dispatch_at (still null) and counts.
assert.equal(run(['set', 'max_attempts=4', '--reason', 'cap', '--until', until2]).status, 0);
st = JSON.parse(fs.readFileSync(path.join(tmp, 'dispatch-config-status.json'), 'utf8'));
row = st.seats.find((s) => s.seat === 'seat-a');
assert.equal(row.last_dispatch_at, null); assert.ok(row.items.some((i) => i.item === 'max_attempts' && i.value === 4));
// (7) corrupt / flat override files are refused and left untouched.
fs.writeFileSync(f, '{not json');
assert.notEqual(run(['set', 'max_attempts=3', '--reason', 'x', '--until', until2]).status, 0);
assert.notEqual(run(['clear', 'max_attempts']).status, 0);
assert.equal(fs.readFileSync(f, 'utf8'), '{not json');
fs.writeFileSync(f, JSON.stringify({ max_attempts: { value: 9, reason: 'flat', until: until2 } }));
assert.notEqual(run(['set', 'max_attempts=3', '--reason', 'x', '--until', until2]).status, 0);
// (5, parallel) two concurrent set processes must both land.
const { spawn } = require('child_process');
const until3 = new Date(Date.now() + 864e5).toISOString();
fs.rmSync(f, { force: true });
const child = (args) => new Promise((resolve) => { const c = spawn('node', [cli, ...args], { env }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('close', (code) => resolve({ code, err })); });
(async () => { const [r1, r2] = await Promise.all([
  child(['set', 'max_attempts=3', '--reason', 'one', '--until', until3]),
  child(['set', 'disk_stop_gb=5', '--reason', 'two', '--until', until3]),
]);
assert.equal(r1.code, 0, r1.err); assert.equal(r2.code, 0, r2.err);
const both = JSON.parse(fs.readFileSync(f, 'utf8')).items;
assert.equal(both.max_attempts.value, 3); assert.equal(both.disk_stop_gb.value, 5);
// Concurrent writes to two other seats must preserve seat-a verbatim.
const seatA = dc.readStatus(env).seats.find(row => row.seat === 'seat-a');
assert.ok(seatA);
const writes = await Promise.all(['seat-b', 'seat-c'].map((seat, i) =>
  child(['set', 'max_attempts=' + (i + 4), '--seat', seat, '--reason', seat, '--until', until3])));
for (const result of writes) assert.equal(result.code, 0, result.err);
const rows = dc.readStatus(env).seats;
assert.equal(rows.length, 3);
assert.deepEqual(rows.find(row => row.seat === 'seat-a'), seatA);
for (const [seat, value] of [['seat-b', 4], ['seat-c', 5]]) {
  const row = rows.find(row => row.seat === seat);
  assert.equal(row.items.find(item => item.item === 'max_attempts').value, value);
}
// (10) dispatch-hetero cap task id: --fleet-task, then AUTOPILOT_FLEET_TASK, then prompt line.
const shell = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
const dcIdx = shell.indexOf('_dc_task="${FLEET_TASK_ARG:-${AUTOPILOT_FLEET_TASK:-}}"');
assert.ok(dcIdx >= 0 && shell.indexOf('Fleet-Task:', dcIdx) > dcIdx);
})();

console.log('dispatch-config.test.js: ok');

const { test } = require('node:test');
const { cachePath } = require('./lib/model-pool');
const sizeOrders = require('./lib/routing-table').load().local_first.size_model_order;
const builtins = sizeOrders.S;
function checkOrder(t, key, defaults, size, expected, displayKey = key) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-order-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ctx = { ...env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_REPO: 'r' };
  const poolDoc = { schema: 'fleet.model-pool/1', version: 1, local_engines: [{ id: 'eng-a' }, { id: 'eng-b' }], dispatch_defaults: defaults };
  fs.mkdirSync(path.dirname(cachePath(ctx)), { recursive: true });
  fs.writeFileSync(cachePath(ctx), JSON.stringify(poolDoc));
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args], { env: ctx, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  invoke('set', key + '=eng-a', '--reason', 'test', '--until', until);
  const shown = JSON.parse(invoke('show', '--json', '--size', size)).items;
  assert.ok(Object.keys(shown).every(k => dc.parseItem(k).size === size));
  const items = dc.readStatus(ctx).seats[0].items;
  const order = dc.orderForSize({ env: ctx, repo: 'r', size, poolDoc }).order;
  assert.deepEqual([shown[displayKey].value, items.find(i => i.item === displayKey).value, order], [expected, expected, expected]);
}

test('size override includes repo defaults and builtins', t =>
  checkOrder(t, 'engine_by_size.S', { engine_by_repo: { r: { S: ['eng-b'] } } }, 'S', ['eng-a', 'eng-b', ...builtins]));
test('repo override includes size defaults and builtins', t =>
  checkOrder(t, 'engine_by_repo.r.S', { engine_by_size: { S: ['eng-b'] } }, 'S', ['eng-a', 'eng-b', ...builtins]));
test('S_compile uses its own repo override and size default', t =>
  checkOrder(t, 'engine_by_repo.r.S_compile', { engine_by_size: { S_compile: ['eng-b'] } }, 'S_compile', ['eng-a', 'eng-b', ...sizeOrders.S_compile]));
test('unset S_compile uses its builtin compile engine, not the S order', t =>
  checkOrder(t, 'engine_by_size.S_compile', {}, 'S_compile', ['eng-a', ...sizeOrders.S_compile]));

// Model-table size ordering (01MB59Z2VY974P9EYPD9DQMZCH): a fake engine named in
// dispatch_defaults.engine_by_size leads only while a local_engines row serves it;
// removing the row makes validateValue reject the default and the builtin leads.
for (const size of ['XS', 'S', 'M', 'S_compile', 'L']) {
  test(`orderForSize ${size}: fake model first with a row, builtin first without`, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-size-'));
    try {
      const ctx = { ...env, HOME: home, AUTOPILOT_HOME: home, AUTOPILOT_REPO: 'r' };
      const defaults = { engine_by_size: { [size]: ['fake-9'] } };
      const withRow = { schema: 'fleet.model-pool/1', version: 1, local_engines: [{ id: 'fake-9', model: 'fake-9' }], dispatch_defaults: defaults };
      assert.equal(dc.orderForSize({ env: ctx, size, poolDoc: withRow }).order[0], 'fake-9', `${size} with row`);
      const withoutRow = { schema: 'fleet.model-pool/1', version: 1, local_engines: [], dispatch_defaults: defaults };
      const order = dc.orderForSize({ env: ctx, size, poolDoc: withoutRow }).order;
      assert.ok(order, `${size} without row still has a builtin order`);
      assert.equal(order[0], sizeOrders[size][0], `${size} without row falls back to builtin`);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
}
