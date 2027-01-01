#!/usr/bin/env node
'use strict';
// Where `noncq.js drain` gets its quota input.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const NONCQ = path.join(__dirname, 'noncq.js');
const HOUR = 3600 * 1000;

function harness(name, fiveHourPct) {
  const now = Date.now();
  return {
    kind: 'harness', harness: name, alias: name, stale: false, source: 'quota_reader',
    seven_day_pct: 10, five_hour_pct: fiveHourPct, last_read_ms: now,
    windows: [
      { kind: 'five_hour', used_pct: fiveHourPct, resets_at_ms: now + HOUR, seen_at_ms: now },
      { kind: 'seven_day', used_pct: 10, resets_at_ms: now + 5 * HOUR, seen_at_ms: now },
    ],
  };
}

function world(t, rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'noncq-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fleet = path.join(root, 'fleet');
  const table = path.join(root, 'table.json');
  if (rows) fs.writeFileSync(table, JSON.stringify(rows));
  fs.writeFileSync(fleet, rows ? `#!/bin/sh\ncat '${table}'\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    AUTOPILOT_NONCQ_DIR: path.join(root, 'queue'),
    AUTOPILOT_FLEET_BIN: fleet,
    AUTOPILOT_FLEET_READ_CACHE: '0',
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(root, 'runs'),
  };
  const drain = (...args) => {
    const r = spawnSync(process.execPath, [NONCQ, 'drain', '--dry-run', '--json', ...args], {
      env, encoding: 'utf8', timeout: 30000,
    });
    return { status: r.status, stderr: r.stderr, json: r.status === 0 ? JSON.parse(r.stdout) : null };
  };
  return { root, drain };
}

test('without --pace the live quota table is the input', (t) => {
  const r = world(t, [harness('minimax', 10)]).drain();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.json.qualifying.includes('minimax'), JSON.stringify(r.json.qualifying));
  assert.equal(r.json.quota_error, undefined);
});

test('an unreadable quota table dispatches nothing, says why and exits 0', (t) => {
  const r = world(t, null).drain();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.qualifying, []);
  assert.deepEqual(r.json.dispatched, []);
  assert.ok(r.json.quota_error);
  assert.match(r.stderr, /quota table unreadable .*nothing dispatched/);
});

test('a pace file passed with --pace is still judged stale', (t) => {
  const w = world(t, [harness('minimax', 10)]);
  const file = path.join(w.root, 'pace.json');
  const pace = (generated) => JSON.stringify({
    schema: 'capacity.pace/1',
    generated_at: new Date(generated).toISOString(),
    rows: [{ pool: 'minimax', class: 'other', status: 'ok', stale: false, used_pct: 10, hours_to_reset: 5 }],
  });
  fs.writeFileSync(file, pace(Date.now()));
  assert.ok(w.drain('--pace', file).json.qualifying.includes('minimax'), 'fresh control');
  fs.writeFileSync(file, pace(Date.now() - 3 * HOUR));
  assert.deepEqual(w.drain('--pace', file).json.qualifying, []);
});

test('a full 5-hour window takes no work', (t) => {
  const r = world(t, [harness('minimax', 100)]).drain();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.json.qualifying.includes('minimax'));
  assert.match(r.stderr, /five_hour_full/);
});
