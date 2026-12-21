#!/usr/bin/env node
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const HOOK_PATH = path.resolve(__dirname, 'bash-test-timeout-guard.js');
const { splitShellSegments, checkCommand } = require(HOOK_PATH);

function runHook(command, extraEnv = {}, toolInput = {}) {
  const payload = JSON.stringify({
    tool_name: 'Bash',
    tool_input: { command, ...toolInput },
  });
  return spawnSync(process.execPath, [HOOK_PATH], {
    input: payload,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, AUTOPILOT_BASH_TEST_TIMEOUT_NOW: '2026-11-25T00:00:00+08:00', ...extraEnv },
  });
}

test('splitShellSegments splits on &&, ||, ;, |, and newlines outside quotes', () => {
  const segs = splitShellSegments('echo "a && b" && node foo.test.js; pytest || npm test\nbash a.test.sh');
  assert.deepEqual(segs, [
    'echo "a && b"',
    'node foo.test.js',
    'pytest',
    'npm test',
    'bash a.test.sh',
  ]);
});

test('allows test commands prefixed with timeout <n> or <n>s|m', () => {
  assert.equal(checkCommand('timeout 120 node hooks/foo.test.js'), null);
  assert.equal(checkCommand('timeout 120s node --test scripts/bar.test.js'), null);
  assert.equal(checkCommand('timeout 5m bash hooks/tests/bar.test.sh'), null);
  assert.equal(checkCommand('FOO=1 timeout 600 node scripts/affected-suites.js --fast --run'), null);
  assert.equal(checkCommand('timeout 60 pytest'), null);
  assert.equal(checkCommand('timeout 120 python -m pytest'), null);
  assert.equal(checkCommand('timeout 120 npm test'), null);
  assert.equal(checkCommand('timeout 120 npx vitest run'), null);
  assert.equal(checkCommand('timeout 120 jest'), null);
  assert.equal(checkCommand('timeout 60 bash scripts/check-foo.sh'), null);
});

test('allows foreground test/check commands without timeout prefix', () => {
  const previouslyBlocked = [
    'node hooks/foo.test.js',
    'node --test scripts/bar.test.js',
    'bash hooks/tests/bar.test.sh',
    'sh scripts/foo.test.sh',
    'node scripts/affected-suites.js --fast --run',
    'node scripts/check-hook-inventory.js --check',
    'pytest tests/',
    'python -m pytest',
    'npm test',
    'npx vitest',
    'jest',
    'echo ok && node hooks/foo.test.js',
  ];
  for (const cmd of previouslyBlocked) {
    const res = runHook(cmd);
    assert.equal(res.status, 0, `expected exit 0 for foreground: ${cmd}`);
  }
});

test('blocks background test/check commands without timeout prefix', () => {
  const bad = [
    'node hooks/foo.test.js',
    'node --test scripts/bar.test.js',
    'bash hooks/tests/bar.test.sh',
    'sh scripts/foo.test.sh',
    'node scripts/affected-suites.js --fast --run',
    'node scripts/check-hook-inventory.js --check',
    'pytest tests/',
    'python -m pytest',
    'npm test',
    'npx vitest',
    'jest',
    'echo ok && node hooks/foo.test.js',
  ];
  for (const cmd of bad) {
    const res = runHook(cmd, {}, { run_in_background: true });
    assert.equal(res.status, 2, `expected exit 2 for: ${cmd}`);
    assert.match(res.stderr, /timeout 120/);
  }
});

test('allows non-test commands', () => {
  const res = runHook('git status && ls -la');
  assert.equal(res.status, 0);
});

test('allows non-test commands mentioning test runners in args or quotes (false-positive regression)', () => {
  const ok = [
    'grep -rn jest src',
    'cat scripts/check-test-cli-timeout.js',
    'git log --grep pytest',
    'git commit -m "add npm test coverage"',
    'echo jest',
    'timeout 1h node x.test.js',
  ];
  for (const cmd of ok) {
    const res = runHook(cmd, { AUTOPILOT_BASH_TEST_TIMEOUT_NOW: '2026-11-26T00:00:00+08:00' });
    assert.equal(res.status, 0, `expected exit 0 for: ${cmd}`);
  }
});

test('blocks bare background test runner invocations at cutoff', () => {
  const bad = [
    'node a.test.js',
    'FOO=1 bash hooks/tests/x.test.sh',
  ];
  for (const cmd of bad) {
    const res = runHook(cmd, { AUTOPILOT_BASH_TEST_TIMEOUT_NOW: '2026-11-26T00:00:00+08:00' }, { run_in_background: true });
    assert.equal(res.status, 2, `expected exit 2 for: ${cmd}`);
  }
});

test('command-start regression cases', () => {
  const cases = [
    [2, 'nohup npm test > log 2>&1 &'],
    [0, 'sh -c "npm test"'],
    [0, "bash -c 'node a.test.js'"],
    [0, 'echo $(node a.test.js)'],
    [0, 'x=$(npm test)'],
    [0, '(cd pkg && npm test)'],
    [0, '{ npm test; }'],
    [0, 'node "tests/a.test.js"'],
    [0, 'node --test-name-pattern foo'],
    [0, './node_modules/.bin/jest'],
    [0, 'uv run pytest'],
    [0, 'yarn jest'],
    [0, 'npx --yes jest'],
    [0, 'python3.11 -m pytest'],
    [0, '/usr/bin/node a.test.js'],
    [0, 'npm test:unit'],
    [0, './scripts/affected-suites.js --fast --run'],
    [0, 'node a.test.js'],
    [0, 'FOO=1 bash hooks/tests/x.test.sh'],
    [0, 'cd x && npm test'],
    [0, 'grep -rn jest src'],
    [0, 'cat scripts/check-test-cli-timeout.js'],
    [0, 'git log --grep pytest'],
    [0, 'git commit -m "add npm test coverage"'],
    [0, 'echo jest'],
    [0, 'timeout 1h node x.test.js'],
    [0, `git commit -m "$(cat <<'EOF'
npm test
EOF
)"`],
    [0, 'nohup timeout 30m npm test &'],
    [0, "bash -c 'timeout 5m npm test'"],
  ];
  for (const [expected, command] of cases) {
    assert.equal(runHook(command).status, expected, command);
  }
  const backgroundStillBlocked = [
    'sh -c "npm test"',
    "bash -c 'node a.test.js'",
    'npm test',
    'node a.test.js',
  ];
  for (const command of backgroundStillBlocked) {
    assert.equal(runHook(command, {}, { run_in_background: true }).status, 2, `background: ${command}`);
  }
});

test('AUTOPILOT_BASH_TEST_TIMEOUT=0 disables the guard', () => {
  const res = runHook('node hooks/foo.test.js', { AUTOPILOT_BASH_TEST_TIMEOUT: '0' }, { run_in_background: true });
  assert.equal(res.status, 0);
});

test('warns before cutoff and blocks at cutoff', () => {
  const bg = { run_in_background: true };
  const before = runHook('node hooks/foo.test.js', { AUTOPILOT_BASH_TEST_TIMEOUT_NOW: '2026-11-24T23:59:59+08:00' }, bg);
  assert.equal(before.status, 0);
  assert.match(JSON.parse(before.stdout).hookSpecificOutput.additionalContext, /warn \(blocking from 2026-11-25T00:00:00\+08:00\)/);
  const at = runHook('node hooks/foo.test.js', {}, bg);
  assert.equal(at.status, 2);
});

test('foreground test command without timeout is allowed', () => {
  const res = runHook('npm test');
  assert.equal(res.status, 0, res.stderr);
});

test('run_in_background test command without timeout is blocked', () => {
  const res = runHook('npm test', {}, { run_in_background: true });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /timeout 120/);
});

test('background test command with timeout is allowed', () => {
  const flagged = runHook('timeout 120 npm test', {}, { run_in_background: true });
  assert.equal(flagged.status, 0, flagged.stderr);
  const trailing = runHook('timeout 120 npm test &');
  assert.equal(trailing.status, 0, trailing.stderr);
});

test('command ending with & and no timeout is blocked', () => {
  const res = runHook('npm test &');
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /timeout 120/);
});

test('negative control: dropping the background check makes foreground allow fail', () => {
  const src = fs.readFileSync(HOOK_PATH, 'utf8');
  const needle = 'if (!isBackgroundInvocation(input.tool_input, command)) process.exit(0);';
  assert.ok(src.includes(needle), 'background gate missing from hook source');
  const mutated = src.replace(needle, '/* background gate removed: old always-block behaviour */');
  assert.notEqual(mutated, src);
  const mutPath = path.join(__dirname, 'bash-test-timeout-guard.negctl.js');
  fs.writeFileSync(mutPath, mutated);
  try {
    const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' } });
    const blocked = spawnSync(process.execPath, [mutPath], {
      input: payload,
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AUTOPILOT_BASH_TEST_TIMEOUT_NOW: '2026-11-25T00:00:00+08:00', AUTOPILOT_GATE_ASSUME_BLOCK: '1' },
    });
    assert.equal(blocked.status, 2, `old behaviour must block foreground untimed tests: ${blocked.stderr}`);
    const allowed = runHook('npm test');
    assert.equal(allowed.status, 0, allowed.stderr);
  } finally {
    fs.rmSync(mutPath, { force: true });
  }
});
