#!/usr/bin/env node
'use strict';

// route-table.test.js — the hub engine-reroute cache read path. Every fixture lives in a mkTestTmp dir used as
// XDG_STATE_HOME; the real HOME is never touched.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const R = require('./route-table.js');
const { mkTestTmp } = require('./test-tmp');

const ROLE = 'impl-S';

function stateHome() {
  const d = mkTestTmp('route-table-');
  fs.mkdirSync(path.join(d, 'fleet'));
  return d;
}

const writeTable = (d, obj) => fs.writeFileSync(path.join(d, 'fleet', 'route-table.json'), JSON.stringify(obj));
const table = (defaults = {}, overrides = []) => ({ schema: 'route.v1', fetched_at: 1000, rev: 7, defaults, overrides });
const envFor = (d, extra = {}) => ({ XDG_STATE_HOME: d, HOME: d, ...extra });
const eng = (runner, model, klass = 'K') => ({ runner, model, class: klass });
const row = (over = {}) => ({
  id: 'ov1', role: ROLE, seats: ['*'], engines: [eng('claude', 'm1')],
  from: 1000, until: 2000, at: 100, reason: 'r1', by: 'pm', ...over,
});

test('cachePath', () => {
  assert.strictEqual(R.cachePath({ XDG_STATE_HOME: '/x' }), '/x/fleet/route-table.json');
  assert.strictEqual(R.cachePath({ HOME: '/h' }), '/h/.local/state/fleet/route-table.json');
});

test('override in window; from/until boundaries; runner normalized', () => {
  const d = stateHome();
  writeTable(d, table({ [ROLE]: [eng('codex-cli', 'dm')] }, [row({ id: 'ovA', from: 1000, until: 2000, engines: [eng('claude', 'om')] })]));
  const env = envFor(d);
  for (const now of [1000, 1500, 1999]) {
    const r = R.lookup(ROLE, { env, now });
    assert.strictEqual(r.source, 'override', `now=${now}`);
    assert.deepStrictEqual(r.engines, [{ runner: 'claude-native', model: 'om', class: 'K' }]);
    assert.strictEqual(r.id, 'ovA');
    assert.strictEqual(r.until, 2000);
    assert.strictEqual(r.reason, 'r1');
  }
  for (const now of [999, 2000]) {
    const r = R.lookup(ROLE, { env, now });
    assert.strictEqual(r.source, 'default', `now=${now}`);
    assert.deepStrictEqual(r.engines, [{ runner: 'codex', model: 'dm', class: 'K' }]);
  }
});

test('specific seat beats *; higher at wins within a tier', () => {
  const d = stateHome();
  writeTable(d, table({}, [
    row({ id: 'star-low', seats: ['*'], at: 10, engines: [eng('claude', 'star-low')] }),
    row({ id: 'mine', seats: ['ns/c1/me'], at: 1, engines: [eng('claude', 'mine')] }),
    row({ id: 'star-high', seats: ['*'], at: 99, engines: [eng('claude', 'star-high')] }),
  ]));
  const env = envFor(d);
  let r = R.lookup(ROLE, { env, now: 1500, seat: 'ns/c1/me' });
  assert.strictEqual(r.id, 'mine'); // the row naming this seat wins over "*" even with the smaller at
  r = R.lookup(ROLE, { env, now: 1500, seat: 'other/seat' });
  assert.strictEqual(r.id, 'star-high'); // same tier: the larger at wins
});

test('a row whose engines all drop out is treated as absent', () => {
  const d = stateHome();
  writeTable(d, table({ [ROLE]: [eng('claude', 'def')] }, [row({ engines: [eng('', 'x'), { runner: 'bad runner', model: 'x' }, eng('-dash', 'x')] })]));
  const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
  assert.strictEqual(r.source, 'default');
  assert.deepStrictEqual(r.engines, [{ runner: 'claude-native', model: 'def', class: 'K' }]);
});

test('fallback: 沒設定 / 過期 / 讀不到', () => {
  // 沒設定: no row for this role and no default
  {
    const d = stateHome();
    writeTable(d, table({ 'impl-M': [eng('claude', 'm')] }, [row({ role: 'foreman' })]));
    const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
    assert.strictEqual(r.source, 'fallback');
    assert.deepStrictEqual(r.engines, []);
    assert.ok(r.note.startsWith('沒設定'));
  }
  // 過期: only this role/seat's overrides have passed until (a not-yet-started row keeps it 沒設定)
  {
    const d = stateHome();
    writeTable(d, table({}, [row({ from: 0, until: 500 }), row({ id: 'future', from: 3000, until: 4000 })]));
    const env = envFor(d);
    assert.ok(R.lookup(ROLE, { env, now: 1000 }).note.startsWith('沒設定'));
    const expired = R.lookup(ROLE, { env, now: 10000 });
    assert.ok(expired.note.startsWith('過期'));
    // All rows lapsed: the most recently expired row (largest until) names the lapse.
    assert.strictEqual(expired.id, 'future');
    assert.strictEqual(expired.until, 4000);
    assert.strictEqual(expired.reason, 'r1');
    assert.strictEqual(R.describe(expired), `模型來源=備援（改派 future 已過期，到 ${new Date(4000).toISOString()}，r1）`);
  }
  // 讀不到: no file
  {
    const d = stateHome(); // fleet/ exists but no route-table.json
    const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
    assert.strictEqual(r.source, 'fallback');
    assert.ok(r.note.startsWith('讀不到'));
  }
  // 讀不到: bad JSON
  {
    const d = stateHome();
    fs.writeFileSync(path.join(d, 'fleet', 'route-table.json'), '{nope');
    assert.ok(R.lookup(ROLE, { env: envFor(d), now: 1500 }).note.startsWith('讀不到'));
  }
  // 讀不到: wrong schema
  {
    const d = stateHome();
    writeTable(d, { ...table(), schema: 'route.v2' });
    assert.ok(R.lookup(ROLE, { env: envFor(d), now: 1500 }).note.startsWith('讀不到'));
  }
  // 讀不到: over 256KB (exactly 256KB is still read)
  for (const [target, expectRead] of [[256 * 1024, true], [256 * 1024 + 1, false]]) {
    const d = stateHome();
    const fit = table({ [ROLE]: [eng('claude', 'ok')] });
    const padLen = target - JSON.stringify({ ...fit, pad: '' }).length;
    writeTable(d, { ...fit, pad: 'x'.repeat(padLen) });
    assert.strictEqual(fs.statSync(path.join(d, 'fleet', 'route-table.json')).size, target);
    const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
    if (expectRead) assert.strictEqual(r.source, 'default');
    else {
      assert.strictEqual(r.source, 'fallback');
      assert.ok(r.note.startsWith('讀不到'));
    }
  }
});

test('{any:[…]} flattens in order, nested any included', () => {
  const d = stateHome();
  const engines = [{ any: [eng('claude', 'a'), { any: [eng('codex-cli', 'b')], pick: 'quota' }, eng('agy', 'c')], pick: 'quota' }];
  writeTable(d, table({ [ROLE]: engines }));
  const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
  assert.strictEqual(r.source, 'default');
  assert.deepStrictEqual(r.engines, [
    { runner: 'claude-native', model: 'a', class: 'K' },
    { runner: 'codex', model: 'b', class: 'K' },
    { runner: 'agy', model: 'c', class: 'K' },
  ]);
});

test('bad engines are dropped', () => {
  const d = stateHome();
  writeTable(d, table({ [ROLE]: [
    { runner: 'claude', model: 'has space' },
    { runner: 'claude', model: '' },
    { runner: 'bad!', model: 'ok' },
    { runner: '-leading-dash', model: 'ok' },
    { runner: 'ok/runner:a.b_c@x', model: 'ok', class: 'c1' },
    42,
  ] }));
  const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
  assert.strictEqual(r.source, 'default');
  assert.deepStrictEqual(r.engines, [{ runner: 'ok/runner:a.b_c@x', model: 'ok', class: 'c1' }]);
});

test('seat from member name: whoami consulted only when the name is addressed', () => {
  // related: a row's seats last segment is alice → whoami is called once, the full address matches the row
  {
    const d = stateHome();
    writeTable(d, table({}, [row({ id: 'alice-row', seats: ['nsA/courierB/alice'], engines: [eng('claude', 'for-alice')] })]));
    let calls = 0;
    const whoami = () => { calls += 1; return 'nsA/courierB'; };
    const r = R.lookup(ROLE, { env: envFor(d, { FLEET_MEMBER: 'alice' }), now: 1500, whoami });
    assert.strictEqual(r.source, 'override');
    assert.strictEqual(r.id, 'alice-row');
    assert.strictEqual(calls, 1);
    assert.strictEqual(R.ownSeat({ env: envFor(d, { FLEET_SEAT: 'alice' }), whoami }), 'nsA/courierB/alice');
  }
  // unrelated: no seat's last segment is bob → whoami is never called, only "*" rows can match
  {
    const d = stateHome();
    writeTable(d, table({ [ROLE]: [eng('claude', 'star')] }, [row({ id: 'alice-row', seats: ['nsA/courierB/alice'] })]));
    let calls = 0;
    const whoami = () => { calls += 1; return 'nsA/courierB'; };
    const r = R.lookup(ROLE, { env: envFor(d, { FLEET_MEMBER: 'bob' }), now: 1500, whoami });
    assert.strictEqual(r.source, 'default');
    assert.strictEqual(calls, 0);
  }
  // a seat argument or address env wins outright: no whoami, and a non-matching seat falls through
  {
    const d = stateHome();
    writeTable(d, table({}, [row({ seats: ['nsA/courierB/alice'] })]));
    let calls = 0;
    const whoami = () => { calls += 1; return 'x/y'; };
    const r = R.lookup(ROLE, { env: envFor(d, { FLEET_MEMBER: 'alice' }), now: 1500, seat: 'given/seat', whoami });
    assert.strictEqual(r.source, 'fallback');
    assert.strictEqual(calls, 0);
    assert.strictEqual(R.ownSeat({ env: envFor(d, { FLEET_ADDRESS: 'ns/c' }), whoami }), ''); // one slash: not a full address, no member either
  }
});

test('describe lines', () => {
  assert.strictEqual(R.describe({ source: 'default' }), '模型來源=表（預設）');
  assert.strictEqual(R.describe({ source: 'fallback', note: '過期' }), '模型來源=備援（過期）');
  assert.strictEqual(
    R.describe({ source: 'fallback', note: '過期', id: 'ovOld', until: 2000, reason: '換了' }),
    `模型來源=備援（改派 ovOld 已過期，到 ${new Date(2000).toISOString()}，換了）`);
  // Tie on until: the larger at wins.
  {
    const d = stateHome();
    writeTable(d, table({}, [row({ id: 'low-at', until: 500, at: 1 }), row({ id: 'high-at', until: 500, at: 9 })]));
    const r = R.lookup(ROLE, { env: envFor(d), now: 1000 });
    assert.strictEqual(r.id, 'high-at');
    assert.strictEqual(r.until, 500);
  }
  const d = stateHome();
  const reason = `a\nb\u0001c` + 'x'.repeat(200);
  writeTable(d, table({}, [row({ id: 'ovX', until: 2000, reason })]));
  const r = R.lookup(ROLE, { env: envFor(d), now: 1500 });
  const line = R.describe(r);
  assert.ok(line.startsWith('模型來源=表（暫時改派 ovX，到 '));
  assert.ok(line.includes('a b c'));
  assert.ok(!line.includes('\n'));
  const clean = line.slice(line.lastIndexOf('，') + 1, -1);
  assert.strictEqual(Array.from(clean).length, 120);
});

test('implRole', () => {
  assert.strictEqual(R.implRole('S_compile'), 'impl-S-build');
  assert.strictEqual(R.implRole('M'), 'impl-M');
  assert.strictEqual(R.implRole('L'), 'impl-L');
  assert.strictEqual(R.implRole('XL'), 'impl-L');
  for (const s of ['', 'unknown', 'XS', 'S', null, 5]) assert.strictEqual(R.implRole(s), 'impl-S');
});

test('CLI: lookup prints one JSON line with line; missing role exits 2', () => {
  const d = stateHome();
  writeTable(d, table({ [ROLE]: [eng('claude', 'dm')] }));
  const child = spawnSync(process.execPath, [path.join(__dirname, 'route-table.js'), 'lookup', ROLE], {
    encoding: 'utf8',
    env: { XDG_STATE_HOME: d, HOME: d },
  });
  assert.strictEqual(child.status, 0, child.stderr);
  const lines = child.stdout.split('\n').filter((s) => s.length > 0);
  assert.strictEqual(lines.length, 1);
  const out = JSON.parse(lines[0]);
  assert.strictEqual(out.source, 'default');
  assert.deepStrictEqual(out.engines, [{ runner: 'claude-native', model: 'dm', class: 'K' }]);
  assert.strictEqual(out.line, '模型來源=表（預設）');
  const bad = spawnSync(process.execPath, [path.join(__dirname, 'route-table.js'), 'lookup'], {
    encoding: 'utf8',
    env: { XDG_STATE_HOME: d, HOME: d },
  });
  assert.strictEqual(bad.status, 2);
});

test('stopped vendors are skipped with a reason; listed in the roster = allowed', () => {
  const d = stateHome();
  const home = path.join(d, 'ap');
  fs.mkdirSync(home);
  const env = envFor(d, { AUTOPILOT_HOME: home });
  const gated = [eng('kimi', 'kimi-code/k3'), eng('opencode', 'go/x'), eng('qoderclicn', 'q'), eng('cc-shim', 'MiniMax-M4'), eng('anthropic-compatible', 'glm-6')];
  // all stopped: the built-in choice applies, and the reason is recorded
  writeTable(d, table({ [ROLE]: [eng('codex', 'def')] }, [row({ engines: gated })]));
  let r = R.lookup(ROLE, { env, now: 1500 });
  assert.strictEqual(r.source, 'fallback');
  assert.deepStrictEqual(r.engines, []);
  assert.strictEqual(r.skipped.length, gated.length);
  assert.ok(R.describe(r).includes('改派全被擋'));
  // the next engine of the row takes over
  writeTable(d, table({}, [row({ engines: [gated[0], eng('codex', 'next')] })]));
  r = R.lookup(ROLE, { env, now: 1500 });
  assert.deepStrictEqual(r.engines.map((e) => e.model), ['next']);
  assert.ok(R.describe(r).includes('跳過 kimi:kimi-code/k3'));
  // the same for a default list
  writeTable(d, table({ [ROLE]: [gated[1]] }));
  assert.strictEqual(R.lookup(ROLE, { env, now: 1500 }).source, 'fallback');
});

test('a gated runner listed in the roster is dispatched', () => {
  const d = stateHome();
  const home = path.join(d, 'ap');
  fs.mkdirSync(home);
  const pool = require('./model-pool');
  const env = envFor(d, { AUTOPILOT_HOME: home });
  const doc = pool.builtinDoc();
  doc.role_pools = { implementer: { cloud: [], local: [{ runner: 'cc-shim', model: 'qwen4-a3b', hint: 't' }] } };
  fs.writeFileSync(pool.cachePath(env), JSON.stringify(doc));
  assert.ok(pool.loadCache(env).ok, pool.loadCache(env).why);
  writeTable(d, table({ [ROLE]: [eng('cc-shim', 'qwen4-a3b')] }));
  assert.deepStrictEqual(R.lookup(ROLE, { env, now: 1500 }).engines.map((e) => e.model), ['qwen4-a3b']);
});
