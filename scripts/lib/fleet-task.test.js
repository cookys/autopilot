'use strict';

// fleet-task.test.js — unit tests for scripts/lib/fleet-task.js `comment()` and `bin()`.
// Stub fleet binary via FLEET_BIN records its argv (one line per call); the hub breaker is
// parked in a per-test dir (AUTOPILOT_LIVE_DIR) so no shared state is touched.
// Run: node --test scripts/lib/fleet-task.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const FT_PATH = path.join(__dirname, 'fleet-task.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-task-test-'));
}

// Stub fleet: appends its full argv (space-joined) to logFile, one line per call.
function makeFleetStub(logFile) {
  const stub = path.join(path.dirname(logFile), 'fleet-stub.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$(printf '%s ' "$@" | sed 's/ $//')" >> "${logFile}"`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  return stub;
}

// A fresh module instance per test (require cache would share the memo maps).
function freshModule() {
  delete require.cache[require.resolve(FT_PATH)];
  return require(FT_PATH);
}

function runIn(module, env, fn) {
  const saved = { ...process.env };
  try {
    // An explicit `undefined` value must DELETE the variable, not stringify to "undefined".
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = String(v);
    }
    return fn();
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in saved)) delete process.env[k];
    }
    Object.assign(process.env, saved);
  }
}

const { test } = require('node:test');

test('comment() sends `task comment <id> <text>` via the FLEET_BIN stub and returns ok', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = makeFleetStub(log);
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, () =>
    ft.comment('01M9QPJQM1JGF05B7GGF2VV2PF', '[intake] step=review task=01M9QPJQM1JGF05B7GGF2VV2PF'));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fs.readFileSync(log, 'utf8').trim(),
    'task comment 01M9QPJQM1JGF05B7GGF2VV2PF [intake] step=review task=01M9QPJQM1JGF05B7GGF2VV2PF');
});

test('comment() returns the failure, never throws, when the stub exits non-zero', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = path.join(dir, 'fleet-fail.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$(printf '%s ' "$@" | sed 's/ $//')" >> "${log}"`,
    'echo "comment_refused" >&2',
    'exit 7',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, () =>
    ft.comment('T1', 'line'));
  assert.equal(res.ok, false);
  assert.equal(res.status, 7);
  assert.equal(res.error, 'comment_refused');
});

test('bin() prefers FLEET_BIN over ~/.local/bin/fleet and PATH', () => {
  const dir = tmpDir();
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: '/x/fleet', HOME: dir, AUTOPILOT_LIVE_DIR: dir }, () => ft.bin());
  assert.equal(res, '/x/fleet');
  // Without FLEET_BIN but with $HOME/.local/bin/fleet present, that wins over PATH.
  fs.mkdirSync(path.join(dir, '.local', 'bin'), { recursive: true });
  const cand = path.join(dir, '.local', 'bin', 'fleet');
  fs.writeFileSync(cand, '#!/usr/bin/env bash\nexit 0\n');
  fs.chmodSync(cand, 0o755);
  const res2 = runIn(ft, { FLEET_BIN: undefined, HOME: dir, AUTOPILOT_LIVE_DIR: dir }, () => ft.bin());
  assert.equal(res2, cand);
  // Nothing set: the bare `fleet` on PATH.
  const res3 = runIn(ft, { FLEET_BIN: undefined, HOME: tmpDir(), AUTOPILOT_LIVE_DIR: dir }, () => ft.bin());
  assert.equal(res3, 'fleet');
});

test('ticket-run-style one-shot: the child sees comment() land in the stub log', () => {
  // End-to-end shape ticket-run.sh uses: spawn `node -e` requiring fleet-task.js with
  // FLEET_BIN pointed at the stub; the line must arrive verbatim.
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = makeFleetStub(log);
  const line = '[intake] step=handin task=01M9QPJQM1JGF05B7GGF2VV2PF branch=feat/x head=abc123def456 hot=0 review=-:- gate_run=- load=-/- train=- readback=- next=-';
  const r = spawnSync(process.execPath, [
    '-e',
    'const ft = require(process.argv[1]); const res = ft.comment(process.argv[2], process.argv[3]); process.stdout.write(JSON.stringify(res));',
    FT_PATH, '01M9QPJQM1JGF05B7GGF2VV2PF', line,
  ], {
    encoding: 'utf8',
    env: { ...process.env, FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  assert.equal(fs.readFileSync(log, 'utf8').trim(), `task comment 01M9QPJQM1JGF05B7GGF2VV2PF ${line}`);
});