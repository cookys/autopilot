'use strict';

// stage-event.test.js — unit tests for emitReview and token validation.
// Uses a stub fleet binary (FLEET_BIN) that records its arguments.
// Run: node --test scripts/lib/stage-event.test.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { spawnSync } = require('child_process');

const SE_PATH = path.join(__dirname, 'stage-event.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'stage-event-test-'));
}

// Create a stub fleet binary that appends its args (one JSON array per line) to a log file.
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

// Run the stage-event CLI as a subprocess, capturing stdout.
function runCli(args, env) {
  const r = spawnSync(process.execPath, [SE_PATH, ...args], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, ...env },
  });
  return { stdout: r.stdout.trim(), stderr: r.stderr.trim(), status: r.status };
}

test('emitReview: writes [review] verdict=... engine=... run=... to fleet comment', () => {
  const dir = tmpDir();
  const logFile = path.join(dir, 'fleet-calls.log');
  const stub = makeFleetStub(logFile);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const { stdout } = runCli([
    'review',
    '--task', 'TASK123',
    '--engine', 'cc-shim/mini',
    '--event', 'run-abc',
    '--verdict', 'SHIP-AS-IS',
  ], {
    FLEET_BIN: stub,
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
  });

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, true, `expected ok, got: ${stdout}`);
  assert.ok(
    result.line.includes('[review] verdict=SHIP-AS-IS engine=cc-shim/mini run=run-abc'),
    `unexpected line: ${result.line}`
  );

  // Verify fleet was called with task comment
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(calls.length, 1, 'one fleet call');
  const args = calls[0];
  assert.ok(args.includes('task'), 'fleet called with task subcommand');
  assert.ok(args.includes('comment'), 'fleet called with comment subcommand');
  assert.ok(args.includes('TASK123'), 'fleet called with task id');
  assert.ok(args.includes('[review]'), 'fleet comment contains [review]');
});

test('emitReview: dedup — second call with same task+event+verdict is skipped', () => {
  const dir = tmpDir();
  const logFile = path.join(dir, 'fleet-calls.log');
  const stub = makeFleetStub(logFile);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const env = {
    FLEET_BIN: stub,
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
  };
  const args = ['review', '--task', 'TASK456', '--engine', 'grok/fast', '--event', 'run-xyz', '--verdict', 'REJECT'];

  runCli(args, env);
  const { stdout: stdout2 } = runCli(args, env);

  const result2 = JSON.parse(stdout2);
  assert.strictEqual(result2.ok, true);
  assert.strictEqual(result2.skipped, 'duplicate', `expected duplicate skip, got: ${stdout2}`);

  // Only one fleet call made
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(calls.length, 1, 'only one fleet call after dedup');
});

test('emitReview: different verdict for same task+event is not a duplicate', () => {
  const dir = tmpDir();
  const logFile = path.join(dir, 'fleet-calls.log');
  const stub = makeFleetStub(logFile);
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const env = {
    FLEET_BIN: stub,
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
  };

  runCli(['review', '--task', 'T1', '--engine', 'e', '--event', 'ev', '--verdict', 'SHIP-AS-IS'], env);
  const { stdout } = runCli(['review', '--task', 'T1', '--engine', 'e', '--event', 'ev', '--verdict', 'FIX-THEN-SHIP'], env);

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, true, `expected ok for different verdict, got: ${stdout}`);
  assert.ok(!result.skipped, 'different verdict should not be skipped');

  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.strictEqual(calls.length, 2, 'two fleet calls for two different verdicts');
});

test('emitReview: bad token (empty engine) returns bad token error', () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const { stdout } = runCli([
    'review', '--task', 'T1', '--engine', '', '--event', 'ev', '--verdict', 'SHIP-AS-IS',
  ], {
    FLEET_BIN: '/bin/true',
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
  });

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'bad token');
});

test('emitReview: bad token (verdict with whitespace) returns bad token error', () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const { stdout } = runCli([
    'review', '--task', 'T1', '--engine', 'eng', '--event', 'ev', '--verdict', 'has space',
  ], {
    FLEET_BIN: '/bin/true',
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
  });

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'bad token');
});

test('emitReview: AUTOPILOT_TASK_FAIL_WRITE=0 skips', () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const { stdout } = runCli([
    'review', '--task', 'T1', '--engine', 'eng', '--event', 'ev', '--verdict', 'SHIP-AS-IS',
  ], {
    FLEET_BIN: '/bin/true',
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
    AUTOPILOT_TASK_FAIL_WRITE: '0',
  });

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.skipped, 'disabled');
});

test('emitReview: no task id skips', () => {
  const dir = tmpDir();
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const { stdout } = runCli([
    'review', '--task', '', '--engine', 'eng', '--event', 'ev', '--verdict', 'SHIP-AS-IS',
  ], {
    FLEET_BIN: '/bin/true',
    AUTOPILOT_SESSION_MODE_DIR: stateDir,
    XDG_RUNTIME_DIR: '',
    AUTOPILOT_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: '',
  });

  const result = JSON.parse(stdout);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.skipped, 'no-task');
});