'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { brokerConfig } = require('./cursor-broker-client');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-paths-test-'));
try {
  const file = path.join(root, 'broker-paths.json');
  const env = { HOME: root, AUTOPILOT_BROKER_PATHS_FILE: file };
  const paths = {
    cursor: { socket: '/fixture/cursor.sock', workRoot: '/fixture/cursor-work' },
    kimi: { socket: '/fixture/kimi.sock', workRoot: '/fixture/kimi-work' },
  };
  fs.writeFileSync(file, JSON.stringify(paths));
  for (const runner of ['cursor', 'kimi']) {
    const prefix = runner === 'cursor' ? 'CURSOR' : 'KIMI';
    const workKey = runner === 'cursor' ? 'AUTOPILOT_CURSOR_WORK_ROOT' : 'AUTOPILOT_KIMI_BROKER_WORK_ROOT';
    const overrides = { ...env, [`AUTOPILOT_${prefix}_BROKER_SOCK`]: '/override/socket', [workKey]: '/override/work' };
    assert.equal(brokerConfig(runner, overrides).socket, '/override/socket');
    assert.equal(brokerConfig(runner, overrides).workRoot, '/override/work');
    assert.equal(brokerConfig(runner, env).socket, paths[runner].socket);
    assert.equal(brokerConfig(runner, env).workRoot, paths[runner].workRoot);
  }
  fs.unlinkSync(file);
  assert.equal(brokerConfig('cursor', env).socket, '/srv/cursor-broker/sock');
  assert.equal(brokerConfig('cursor', env).workRoot, '/srv/cursor-work');
  assert.equal(brokerConfig('kimi', env).socket, '/srv/kimi-broker-team/sock');
  assert.equal(brokerConfig('kimi', env).workRoot, '/srv/kimi-work');
  fs.writeFileSync(file, '{');
  assert.throws(() => brokerConfig('kimi', env), err => err.message.includes(file));
  fs.writeFileSync(file, JSON.stringify({ cursor: { socket: 'relative' } }));
  assert.throws(() => brokerConfig('cursor', env), err => err.message.includes(file));
  assert.equal(brokerConfig('kimi', env, () => JSON.stringify(paths)).socket, paths.kimi.socket);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
