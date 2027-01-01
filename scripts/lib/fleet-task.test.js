'use strict';

// fleet-task.test.js — unit tests for scripts/lib/fleet-task.js `comment()` and `bin()`.
// Stub fleet binary via FLEET_BIN records its argv (one line per call); the hub breaker is
// parked in a per-test dir (AUTOPILOT_LIVE_DIR) so no shared state is touched.
// Run: node --test scripts/lib/fleet-task.test.js
require('./test-tmp').isolateTmp('ft-');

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

// ---- shortHex: fleet refuses any body with a 32+ hex run (long_hex_run) ----

const SHA40 = '0123456789abcdef0123456789abcdef01234567';
const DIGEST32 = '0123456789abcdef0123456789abcdef';

test('shortHex cuts a 32+ hex run to its first 16 chars, leaves shorter runs and task ids alone', () => {
  const ft = freshModule();
  assert.equal(ft.shortHex(`commit=${SHA40}`), 'commit=0123456789abcdef');
  assert.equal(ft.shortHex(`k=${DIGEST32}`), 'k=0123456789abcdef');
  // uppercase hex runs are cut the same way
  assert.equal(ft.shortHex('v=0123456789ABCDEF0123456789ABCDEF'), 'v=0123456789ABCDEF');
  // a 26-char fleet task id (ULID: not a pure hex run) and a 12-char sha pass through
  assert.equal(ft.shortHex('task=01M9GB2AN9A20M8P01Z64NRXK9 head=abc123def456'),
    'task=01M9GB2AN9A20M8P01Z64NRXK9 head=abc123def456');
  // several runs in one body
  assert.equal(ft.shortHex(`${SHA40} ${DIGEST32}`), '0123456789abcdef 0123456789abcdef');
});

test('comment() truncates long hex runs in the body before sending', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = makeFleetStub(log);
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, () =>
    ft.comment('01M9GB2AN9A20M8P01Z64NRXK9', `[writeback] key=r|T|${DIGEST32}\ncommit=${SHA40}`));
  assert.equal(res.ok, true, JSON.stringify(res));
  const logged = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(logged, /[0-9a-fA-F]{32,}/, `the sent body carries no 32+ hex run: ${logged}`);
  assert.ok(logged.includes('0123456789abcdef'), 'the truncated 16-char form is what was sent');
});

test('progress(), blocked() and dispatchEnding() truncate long hex runs too', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = makeFleetStub(log);
  const ft = freshModule();
  const runInAll = (fn) => runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, fn);
  assert.equal(runInAll(() => ft.progress('T1', `sha=${SHA40}`)).ok, true);
  assert.equal(runInAll(() => ft.blocked('T1', 'ns/courier/member', `note ${SHA40}`)).ok, true);
  assert.equal(runInAll(() => ft.dispatchEnding('T1', { role: 'impl', runId: 'r1', status: 'ok', sha: SHA40, log: '-' })).ok, true);
  const logged = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(logged, /[0-9a-fA-F]{32,}/, `no 32+ hex run is ever sent: ${logged}`);
  assert.ok(logged.includes('sha=0123456789abcdef'), `the truncated sha was sent: ${logged}`);
});

test('writebackKey truncates the 32-hex claim digest in the key line (same truncated key on comparison)', () => {
  const ft = freshModule();
  const key = ft.writebackKey('run-x', '01M9GB2AN9A20M8P01Z64NRXK9', DIGEST32);
  assert.doesNotMatch(key, /[0-9a-fA-F]{32,}/, `the key carries no 32+ hex run: ${key}`);
  assert.ok(key.endsWith('|0123456789abcdef'), `the digest is truncated in the key: ${key}`);
});

test('writebackVerified: a refused comment returns ok:false with the fleet error line', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = path.join(dir, 'fleet-wb-refuse.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${log}"`,
    'if [ "$1 $2" = "task show" ]; then printf \'%s\\n\' \'{"task_id":"T1","comments":[]}\'; exit 0; fi',
    'echo "refused: quota_exhausted: seat over the hourly write budget" >&2',
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, () =>
    ft.writebackVerified('T1', 'run-x', DIGEST32, 'body', () => ({ ok: true, verdict: 'success' })));
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.reason, 'comment_failed');
  assert.equal(res.error, 'refused: quota_exhausted: seat over the hourly write budget');
});

test('writebackVerified: a rerun whose key is already on the ticket posts no second comment', () => {
  const dir = tmpDir();
  const log = path.join(dir, 'fleet.log');
  const stub = path.join(dir, 'fleet-wb-present.sh');
  fs.writeFileSync(stub, [
    '#!/usr/bin/env bash',
    `printf '%s\\n' "$*" >> "${log}"`,
    'if [ "$1 $2" = "task show" ]; then printf \'%s\\n\' \'{"task_id":"T1","comments":[{"text":"[writeback] key=run-x|T1|0123456789abcdef\\nbody"}]}\'; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(stub, 0o755);
  const ft = freshModule();
  const res = runIn(ft, { FLEET_BIN: stub, AUTOPILOT_LIVE_DIR: dir }, () =>
    ft.writebackVerified('T1', 'run-x', DIGEST32, 'body', () => ({ ok: true, verdict: 'success' })));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.already_present, true);
  assert.equal(res.comments, 0);
  assert.ok(!fs.readFileSync(log, 'utf8').includes('task comment'), 'no second comment was sent');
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