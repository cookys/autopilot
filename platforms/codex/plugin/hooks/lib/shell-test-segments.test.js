#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { splitShellSegments, isTestOrCheckSegment, checkCommand } = require('./shell-test-segments.js');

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

test('isTestOrCheckSegment detects test and check commands', () => {
  const detected = [
    'node hooks/foo.test.js',
    'node --test scripts/bar.test.js',
    'bash hooks/tests/bar.test.sh',
    'sh scripts/foo.test.sh',
    'node scripts/affected-suites.js --fast --run',
    'node scripts/check-hook-inventory.js --check',
    'pytest tests/',
    'python -m pytest',
    'python3.11 -m pytest',
    'npm test',
    'npm test:unit',
    'npx vitest',
    'npx --yes jest',
    'jest',
    'uv run pytest',
    'yarn jest',
    './node_modules/.bin/jest',
    'sh -c "npm test"',
    "bash -c 'node a.test.js'",
    'FOO=1 bash hooks/tests/x.test.sh',
    '/usr/bin/node a.test.js',
    'node "tests/a.test.js"',
    'nohup npm test > log 2>&1',
  ];
  for (const cmd of detected) {
    assert.equal(isTestOrCheckSegment(cmd), true, cmd);
  }
});

test('isTestOrCheckSegment ignores non-test commands mentioning test runners in args or quotes', () => {
  const notTest = [
    'git status',
    'ls -la',
    'grep -rn jest src',
    'cat scripts/check-test-cli-timeout.js',
    'git log --grep pytest',
    'git commit -m "add npm test coverage"',
    'echo jest',
    'echo ok',
    'cd x && npm test',
  ];
  for (const cmd of notTest) {
    assert.equal(isTestOrCheckSegment(cmd), false, cmd);
  }
});

test('checkCommand returns the offending test segment only when it lacks a timeout prefix', () => {
  assert.equal(checkCommand('echo ok && node hooks/foo.test.js'), 'node hooks/foo.test.js');
  assert.equal(checkCommand('cd x && npm test'), 'npm test');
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
