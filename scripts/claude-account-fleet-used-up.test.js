#!/usr/bin/env node
'use strict';
// The fleet quota table may only ADD an exclusion to the account pick: a used-up alias it can match.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const gen = require('./lib/fixtures/gen-account-pick-g37-golden');
const { cli } = require('./claude-account.js');
const { makeFixture } = require('./lib/account-fixtures/shim-install.js');

const NOW = gen.NOW;
const SNAP = (alias, pct) => ({ schema: 'codeforge.quota/1', alias, root: null, written_at_ms: NOW - 60e3, five_hour: { pct, resets_at: NOW / 1000 + 3600 }, seven_day: null });
const POOL = (aliases, over) => Object.assign({ kind: 'pool', vendor: 'anthropic', aliases, used_up: false, seven_day_pct: 30, seven_day_resets_at_ms: NOW + 3600e3, stale: false }, over || {});

// rows: array = the fleet answers it; null = the fleet fails.
async function pickWith(rows) {
  const fx = makeFixture({ aliases: [{ alias: 'a' }, { alias: 'b' }], snapshots: { a: SNAP('a', 0.2), b: SNAP('b', 0.5) } });
  try {
    const bin = path.join(fx.liveDir, 'fake-fleet');
    const table = path.join(fx.liveDir, 'pool.json');
    fs.writeFileSync(table, JSON.stringify(rows));
    fs.writeFileSync(bin, rows ? `#!/bin/sh\n/bin/cat '${table}'\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    let out = '';
    let err = '';
    const env = Object.assign({}, fx.env, { AUTOPILOT_FLEET_BIN: bin, FLEET_BIN: bin });
    const code = await cli(['pick'], { env, realHome: fx.realHome, warn: () => {}, now: () => NOW, write: (fd, d) => { if (fd === 1) out += d.toString(); else err += d.toString(); } });
    return { code, out, err };
  } finally { fx.cleanup(); }
}

const UNCHANGED = 'a class=ok used=0.2 source=snapshot\n';

test('an alias in a used_up pool is not picked', async () => {
  assert.equal((await pickWith([POOL(['uuid-x', 'a'], { used_up: true })])).out, 'b class=ok used=0.5 source=snapshot\n');
});

test('an alias in a pool at 100% with the reset ahead is not picked', async () => {
  assert.equal((await pickWith([POOL(['a'], { seven_day_pct: 100 })])).out, 'b class=ok used=0.5 source=snapshot\n');
});

test('a stale or expired read at 100% with the reset ahead still excludes', async () => {
  for (const over of [{ stale: true }, { read_expired: true }]) {
    const got = await pickWith([POOL(['a'], Object.assign({ seven_day_pct: 100 }, over))]);
    assert.equal(got.out, 'b class=ok used=0.5 source=snapshot\n', JSON.stringify(over));
  }
});

test('every alias used up: nothing is picked', async () => {
  const got = await pickWith([POOL(['a', 'b'], { used_up: true })]);
  assert.equal(got.code, 3);
  assert.equal(got.out, '');
});

test('an unreadable table, no matching alias, or a row that does not say used up changes nothing', async () => {
  const cases = {
    fleet_fails: null,
    not_an_array: {},
    other_alias: [POOL(['zz'], { used_up: true })],
    other_vendor: [POOL(['a'], { used_up: true, vendor: 'openai' })],
    mixed_pool: [POOL(['a'], { used_up: true, mixed_accounts: ['x'] })],
    reset_passed: [POOL(['a'], { seven_day_pct: 100, seven_day_resets_at_ms: NOW - 1 })],
    flag_reset_passed: [POOL(['a'], { used_up: true, used_up_resets_at_ms: NOW - 1 })],
    below_full: [POOL(['a'], { seven_day_pct: 99 })],
  };
  for (const [name, rows] of Object.entries(cases)) {
    const got = await pickWith(rows);
    assert.equal(got.code, 0, name);
    assert.equal(got.out, UNCHANGED, name);
  }
});
