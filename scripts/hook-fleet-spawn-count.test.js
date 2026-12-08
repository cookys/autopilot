#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');

const EVENTS = ['Stop', 'UserPromptSubmit', 'Stop x2', 'UserPromptSubmit challenge x2'];
const run = (script) => execFileSync(process.execPath, [script, '--json'], { encoding: 'utf8', timeout: 60000 })
  .trim().split('\n').map(line => JSON.parse(line));
const row = (rows, seat, event) => rows.find(r => r.seat === seat && r.event === event);

test('measurement reports every workload for both seats with the recorded argv', () => {
  const rows = run(path.join(__dirname, 'hook-fleet-spawn-count.js'));
  assert.deepEqual(rows.map(r => [r.seat, r.event]), ['pm--claude', 'autopilot--claude'].flatMap(seat =>
    EVENTS.map(event => [seat, event])));
  for (const r of rows) {
    assert.equal(r.spawns, r.argv.length);
    assert.equal(r.spawns, r.fleet + r.inbox, 'every recorded call is fleet or inbox-cli');
  }
  const pmStop = row(rows, 'pm--claude', 'Stop');
  assert.equal(pmStop.fleet, 2, 'PM Stop keeps both baseline fleet reads');
  assert.equal(pmStop.inbox, 1, 'PM Stop reads the inbox through inbox-cli once');
  assert.equal(row(rows, 'autopilot--claude', 'Stop').spawns, 0, 'non-PM Stop calls neither PM gate fleet reader');
  assert.equal(row(rows, 'pm--claude', 'Stop x2').inbox, 1, 'two PM Stops inside the TTL share one inbox-cli read');
  for (const seat of ['pm--claude', 'autopilot--claude']) {
    assert.equal(row(rows, seat, 'UserPromptSubmit challenge x2').fleet, 1, 'two challenges for one task share one task show');
  }
});

test('the Codex mirror resolves the source checkout hooks and reports the same rows', () => {
  const rows = run(path.join(__dirname, '../platforms/codex/plugin/scripts/hook-fleet-spawn-count.js'));
  assert.deepEqual(rows.map(r => [r.seat, r.event, r.fleet, r.inbox]),
    run(path.join(__dirname, 'hook-fleet-spawn-count.js')).map(r => [r.seat, r.event, r.fleet, r.inbox]));
});

test('an explicit root override is resolved to an absolute path and must hold the hooks', () => {
  const script = path.join(__dirname, 'hook-fleet-spawn-count.js');
  const bad = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 30000,
    env: { ...process.env, AUTOPILOT_SPAWN_COUNT_ROOT: path.join(__dirname, 'no-such-checkout') } });
  assert.notEqual(bad.status, 0, 'an invalid override fails instead of measuring this checkout');
  assert.match(bad.stderr, /AUTOPILOT_SPAWN_COUNT_ROOT=.*no-such-checkout/);
  const rel = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 60000, cwd: path.join(__dirname, '..', '..'),
    env: { ...process.env, AUTOPILOT_SPAWN_COUNT_ROOT: path.basename(path.join(__dirname, '..')) } });
  assert.equal(rel.status, 0, rel.stderr);
  assert.equal(rel.stdout.trim().split('\n').length, 8, 'a relative override measures that checkout');
});
