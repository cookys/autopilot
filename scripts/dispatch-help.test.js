'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const entry = path.join(__dirname, 'dispatch.js');
const help = env => spawnSync(process.execPath, [entry, '--help'], { cwd: __dirname, env, encoding: 'utf8', timeout: 15000 });
test('--help exits 0 and lists the available engines after the original help', () => {
  const r = help(process.env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /可用引擎（一行一個）：/);
  assert.match(r.stdout, /glimmer-1\.5/);
  assert.match(r.stdout, /deepseek-flash|opencode-deepseek-v4\.1-flash/);
  assert.match(r.stdout, /runner:model/);
  assert.match(r.stdout, /--check/, 'the original help text must still be printed');
  assert.ok(r.stdout.indexOf('--check') < r.stdout.indexOf('可用引擎（一行一個）：'), 'the engine list must come after the original help');
});
test('--help prints only the original help and still exits 0 when the engine list cannot be built', () => {
  // AUTOPILOT_ROUTING_TABLE_PATH pointing at nothing makes the routing table unreadable,
  // so building the list throws; --help must fall back to the original text, exit 0.
  const r = help({ ...process.env, AUTOPILOT_ROUTING_TABLE_PATH: path.join(__dirname, 'no-such-routing-table.json') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--check/, 'the original help text must still be printed');
  assert.doesNotMatch(r.stdout, /可用引擎（一行一個）：/, 'no engine list may be printed when the list cannot be built');
  assert.equal(r.stderr, '', 'a failed list must not leak an error');
});
