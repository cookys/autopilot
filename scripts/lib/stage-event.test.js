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
const { mkTestTmp } = require('./test-tmp');

const SE_PATH = path.join(__dirname, 'stage-event.js');

function tmpDir() {
  return mkTestTmp('stage-event-test-');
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

// ---- mergedWaitSkipReason (obsfold-1224 M3) ------------------------------------------------
// A ticket whose FIRST merge carried product files parks a release wait and stays open for
// the rollout readback. A LATER test-only merge on the same ticket used to classify as
// no_product_files and auto-close the ticket — ending it while the earlier product merge's
// wait is still pending. The fix: a first-parent history that already mentions the ticket
// (or a failed lookup) always answers '' — the wait is written, the close is withheld.
const { execFileSync } = require('child_process');

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}

// A repo whose first-parent history is: base -> MERGE-1 (message mentions <ticket>) ->
// MERGE-2 (test-only). Returns { repo, merge2, feat2Tip }.
function repoWithPriorMerge(dir, ticket) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@example.test']);
  git(dir, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  git(dir, ['add', 'a.js']);
  git(dir, ['commit', '-qm', 'base']);
  git(dir, ['checkout', '-qb', 'feat1']);
  fs.writeFileSync(path.join(dir, 'b.js'), 'x\n');
  git(dir, ['add', 'b.js']);
  git(dir, ['commit', '-qm', 'product']);
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '--no-ff', '-qm', `merge for ${ticket} (product files)`, 'feat1']);
  const merge1 = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-qb', 'feat2']);
  fs.writeFileSync(path.join(dir, 't.test.js'), 'x\n');
  git(dir, ['add', 't.test.js']);
  git(dir, ['commit', '-qm', 'tests only']);
  const feat2Tip = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '--no-ff', '-qm', `merge 2 for ${ticket} (tests only)`, 'feat2']);
  const merge2 = git(dir, ['rev-parse', 'HEAD']).trim();
  return { merge1, merge2, feat2Tip };
}

test('mergedWaitSkipReason: a prior merge for the SAME ticket writes the wait (no auto-close)', () => {
  const { mergedWaitSkipReason } = require(SE_PATH);
  const dir = path.join(tmpDir(), 'repo');
  const ticket = '01MREPRO123ABC';
  const { merge2, feat2Tip } = repoWithPriorMerge(dir, ticket);
  const skip = mergedWaitSkipReason(dir, merge2, feat2Tip, ticket);
  assert.strictEqual(skip, '', `a prior merge for the ticket must write the wait, got: ${skip}`);
});

test('mergedWaitSkipReason: no prior merge for the ticket — a pure test merge still skips', () => {
  const { mergedWaitSkipReason } = require(SE_PATH);
  const dir = path.join(tmpDir(), 'repo');
  const { merge2, feat2Tip } = repoWithPriorMerge(dir, '01MREPRO123ABC');
  // A DIFFERENT ticket id, absent from history: the classification decides (test-only skip).
  const skip = mergedWaitSkipReason(dir, merge2, feat2Tip, '01MOTHER999XYZ');
  assert.strictEqual(skip, 'no_product_files', `an unrelated ticket's test-only merge still skips the wait, got: ${skip}`);
});

// A repo whose main first-parent history is: base -> MERGE-1 (its message mentions only
// otherTicket, but the merged branch carries a product commit mentioning branchTicket) ->
// MERGE-2 (test-only). Returns { merge2, feat2Tip }.
function repoWithTicketOnMergedBranch(dir, branchTicket, otherTicket) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@example.test']);
  git(dir, ['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  git(dir, ['add', 'a.js']);
  git(dir, ['commit', '-qm', 'base']);
  git(dir, ['checkout', '-qb', 'feat1']);
  fs.writeFileSync(path.join(dir, 'b.js'), 'x\n');
  git(dir, ['add', 'b.js']);
  git(dir, ['commit', '-qm', `product for ${branchTicket}`]);
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '--no-ff', '-qm', `merge for ${otherTicket} (product files)`, 'feat1']);
  git(dir, ['checkout', '-qb', 'feat2']);
  fs.writeFileSync(path.join(dir, 't.test.js'), 'x\n');
  git(dir, ['add', 't.test.js']);
  git(dir, ['commit', '-qm', 'tests only']);
  const feat2Tip = git(dir, ['rev-parse', 'HEAD']).trim();
  git(dir, ['checkout', '-q', 'main']);
  git(dir, ['merge', '--no-ff', '-qm', 'merge 2 (tests only)', 'feat2']);
  const merge2 = git(dir, ['rev-parse', 'HEAD']).trim();
  return { merge2, feat2Tip };
}

test('handInClose shares the prior-ticket and test-only classification', () => {
  const dir = path.join(tmpDir(), 'repo');
  const ticket = '01MREPRO123ABC';
  const { merge2 } = repoWithPriorMerge(dir, ticket);
  const log = path.join(path.dirname(dir), 'handin.log');
  const savedFleet = process.env.FLEET_BIN;
  const savedSuppression = process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT;
  process.env.FLEET_BIN = makeFleetStub(log);
  delete process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT;
  try {
    const { handInClose } = require('./land-writeback');
    const withheld = handInClose(ticket, merge2, 'main', {}, null, dir);
    assert.strictEqual(withheld.withheld, true);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /task result/);
    const allowed = handInClose('01MOTHER999XYZ', merge2, 'main', {}, null, dir);
    assert.strictEqual(allowed.ok, true);
    assert.match(fs.readFileSync(log, 'utf8'), /task result 01MOTHER999XYZ done/);
  } finally {
    if (savedFleet === undefined) delete process.env.FLEET_BIN; else process.env.FLEET_BIN = savedFleet;
    if (savedSuppression === undefined) delete process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT; else process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT = savedSuppression;
  }
});

test('mergedWaitSkipReason: a prior merge whose branch carried this ticket writes the wait', () => {
  const { mergedWaitSkipReason } = require(SE_PATH);
  const dir = path.join(tmpDir(), 'repo');
  const ticket = '01M9TH43500T3NVNW7517GKB3V';
  const { merge2, feat2Tip } = repoWithTicketOnMergedBranch(dir, ticket, '01MOTHER999XYZ');
  const skip = mergedWaitSkipReason(dir, merge2, feat2Tip, ticket);
  assert.strictEqual(skip, '', `a prior merge whose branch carried the ticket must write the wait, got: ${skip}`);
});

test('mergedWaitSkipReason: ticket absent from all ancestors — a pure test merge still skips', () => {
  const { mergedWaitSkipReason } = require(SE_PATH);
  const dir = path.join(tmpDir(), 'repo');
  const { merge2, feat2Tip } = repoWithTicketOnMergedBranch(dir, '01MBRANCHOTHER', '01MOTHER999XYZ');
  const skip = mergedWaitSkipReason(dir, merge2, feat2Tip, '01MABSENT999XYZ');
  assert.strictEqual(skip, 'no_product_files', `an absent ticket's test-only merge still skips the wait, got: ${skip}`);
});

test('mergedWaitSkipReason: a failed history lookup writes the wait (fail-safe)', () => {
  const { mergedWaitSkipReason } = require(SE_PATH);
  const dir = path.join(tmpDir(), 'repo');
  const { merge2, feat2Tip } = repoWithTicketOnMergedBranch(dir, '01MBRANCHOTHER', '01MOTHER999XYZ');
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, 'git must be on PATH');
  const wrapDir = tmpDir();
  const wrapper = path.join(wrapDir, 'git');
  fs.writeFileSync(wrapper, [
    '#!/usr/bin/env bash',
    'for arg in "$@"; do',
    '  if [ "$arg" = "log" ]; then exit 1; fi',
    'done',
    `exec ${JSON.stringify(realGit)} "$@"`,
    '',
  ].join('\n'));
  fs.chmodSync(wrapper, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${wrapDir}:${oldPath || ''}`;
  try {
    const skip = mergedWaitSkipReason(dir, merge2, feat2Tip, '01MABSENT999XYZ');
    assert.strictEqual(skip, '', `a failed lookup must write the wait, got: ${skip}`);
  } finally {
    process.env.PATH = oldPath;
  }
});
test('emitStage merged writes one stage update and no release wait', () => {
  const dir = tmpDir();
  const logFile = path.join(dir, 'fleet-calls.log');
  const stub = makeFleetStub(logFile);
  const result = spawnSync(process.execPath, ['-e', `
    const result = require(process.argv[1]).emitStage({ taskId: 'TASK123', stage: 'merged', sha: 'abcdef123456', detail: 'abcdef123456' });
    if (!result.ok) process.exit(1);
  `, SE_PATH], { encoding: 'utf8', env: { ...process.env, FLEET_BIN: stub, AUTOPILOT_SESSION_MODE_DIR: dir, XDG_RUNTIME_DIR: '' } });
  assert.strictEqual(result.status, 0, result.stderr);
  const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0], /task update TASK123 \[stage:merged\]/);
  assert.doesNotMatch(calls[0], /--waiting-on/);
});
