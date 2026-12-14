'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolveBrokerGroup } = require('./cursor-broker-client');

test('broker group precedence', () => {
  assert.equal(resolveBrokerGroup('kimi', { AUTOPILOT_KIMI_BROKER_GROUP: 'chosen' }, 'socket-group'), 'chosen');
  assert.equal(resolveBrokerGroup('cursor', { AUTOPILOT_CURSOR_BROKER_GROUP: 'chosen' }, 'socket-group'), 'chosen');
  assert.equal(resolveBrokerGroup('kimi', {}, 'socket-group'), 'socket-group');
  assert.equal(resolveBrokerGroup('kimi', {}, ''), 'lanegit');
});

test('git failure reports status and first stderr line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-run-'));
  try {
    const prompt = path.join(root, 'prompt');
    const missing = path.join(root, 'missing');
    fs.writeFileSync(prompt, 'task');
    const result = spawnSync(process.execPath, [path.join(__dirname, 'cursor-broker-run.js'), missing, prompt, 'kimi-code/kimi-for-coding', '120', 'test-run', path.join(root, 'out'), 'kimi'], {
      encoding: 'utf8', env: { ...process.env, AUTOPILOT_KIMI_BROKER_WORK_ROOT: root, LC_ALL: 'C' },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /kimi broker git operation failed: git clone rc=\d+: fatal: repository .* does not exist/);
    assert.equal(result.stderr.trimEnd().split('\n').length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
