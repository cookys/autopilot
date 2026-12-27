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

// route5c point 4: an unavailable kimi names WHY. Never set up (no paths file, no env
// override, no default socket) is kimi_broker_not_configured — 「Kimi 路徑沒設定」;
// set up but unreachable (a paths file with a kimi entry, an env override, or a live
// default socket that cannot be reached) stays kimi_broker_unreachable. Hermetic: fake
// paths files in a temp dir and an injected socket probe — the host's real /srv
// sockets and real ~/.config are never read.
{
  const { kimiBrokerUnavailableReason } = require('./cursor-broker-client');
  const reasonRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-reason-test-'));
  const noSocket = () => { const err = new Error('missing'); err.code = 'ENOENT'; throw err; };
  const yesSocket = () => ({ isSocket: () => true });
  try {
    // A paths file that exists but does not name kimi: not configured when the default
    // socket is absent too; configured when the default socket is deployed.
    const bare = (extra = {}) => ({ HOME: reasonRoot, AUTOPILOT_BROKER_PATHS_FILE: path.join(reasonRoot, 'missing-broker-paths.json'), ...extra });
    assert.deepEqual(
      kimiBrokerUnavailableReason(bare(), { socketExists: noSocket }),
      { reason: 'kimi_broker_not_configured', message: 'Kimi 路徑沒設定' },
      'no paths file, no override, no default socket: never set up',
    );
    assert.deepEqual(
      kimiBrokerUnavailableReason(bare(), { socketExists: yesSocket }),
      { reason: 'kimi_broker_unreachable', message: 'kimi broker socket unreachable' },
      'a deployed default socket that cannot be reached is unreachable, not unconfigured',
    );
    // A paths file that names kimi (even pointing at a dead socket) means set up.
    const configuredFile = path.join(reasonRoot, 'kimi-broker-paths.json');
    fs.writeFileSync(configuredFile, JSON.stringify({ kimi: { socket: '/fixture/dead.sock', workRoot: '/fixture/kimi-work' } }));
    assert.deepEqual(
      kimiBrokerUnavailableReason({ HOME: reasonRoot, AUTOPILOT_BROKER_PATHS_FILE: configuredFile }, { socketExists: noSocket }),
      { reason: 'kimi_broker_unreachable', message: 'kimi broker socket unreachable' },
      'a paths file naming kimi is set up: unreachable, not unconfigured',
    );
    // An env override is an explicit configuration too.
    assert.deepEqual(
      kimiBrokerUnavailableReason(bare({ AUTOPILOT_KIMI_BROKER_SOCK: '/fixture/override.sock' }), { socketExists: noSocket }),
      { reason: 'kimi_broker_unreachable', message: 'kimi broker socket unreachable' },
      'an env override names a socket: unreachable, not unconfigured',
    );
    // A present-but-broken paths file was set up by someone: unreachable.
    fs.writeFileSync(configuredFile, '{ broken');
    assert.equal(
      kimiBrokerUnavailableReason({ HOME: reasonRoot, AUTOPILOT_BROKER_PATHS_FILE: configuredFile }, { socketExists: noSocket }).reason,
      'kimi_broker_unreachable',
      'an unreadable paths file still counts as set up',
    );
    // The kimi entry wins over the default socket probe: a named-kimi file is configured
    // even when the default socket exists.
    fs.writeFileSync(configuredFile, JSON.stringify({ kimi: { socket: '/fixture/dead.sock' } }));
    assert.equal(
      kimiBrokerUnavailableReason({ HOME: reasonRoot, AUTOPILOT_BROKER_PATHS_FILE: configuredFile }, { socketExists: yesSocket }).reason,
      'kimi_broker_unreachable',
    );
  } finally {
    fs.rmSync(reasonRoot, { recursive: true, force: true });
  }
}
