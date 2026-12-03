'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');

const { stateDir } = require(path.join(__dirname, 'state-dir.js'));

test('returns AUTOPILOT_STATE_DIR unchanged when it is an absolute path', () => {
  const env = { AUTOPILOT_STATE_DIR: '/state/autopilot-override' };
  assert.strictEqual(stateDir(env), '/state/autopilot-override');
});

test('returns XDG_STATE_HOME joined with autopilot when it is absolute', () => {
  const env = { XDG_STATE_HOME: '/xdg/state' };
  assert.strictEqual(stateDir(env), path.join('/xdg/state', 'autopilot'));
});

test('uses absolute HOME with .local/state/autopilot when others are unset', () => {
  const env = { HOME: '/srv/fixture-home' };
  assert.strictEqual(stateDir(env), path.join('/srv/fixture-home', '.local', 'state', 'autopilot'));
});

test('prefers AUTOPILOT_STATE_DIR when all three variables are set', () => {
  const env = {
    AUTOPILOT_STATE_DIR: '/override/dir',
    XDG_STATE_HOME: '/xdg/state',
    HOME: '/srv/fixture-home'
  };
  assert.strictEqual(stateDir(env), '/override/dir');
});

test('ignores a relative AUTOPILOT_STATE_DIR and uses XDG_STATE_HOME', () => {
  const env = { AUTOPILOT_STATE_DIR: 'relative/dir', XDG_STATE_HOME: '/xdg/state' };
  assert.strictEqual(stateDir(env), path.join('/xdg/state', 'autopilot'));
});

test('ignores a relative XDG_STATE_HOME and uses HOME', () => {
  const env = { XDG_STATE_HOME: 'relative/xdg', HOME: '/srv/fixture-home' };
  assert.strictEqual(stateDir(env), path.join('/srv/fixture-home', '.local', 'state', 'autopilot'));
});

test('ignores a relative HOME and falls back to os.homedir()', () => {
  const env = { HOME: 'relative/home' };
  assert.strictEqual(stateDir(env), path.join(os.homedir(), '.local', 'state', 'autopilot'));
});

test('ignores empty string values and falls back to HOME', () => {
  const env = { AUTOPILOT_STATE_DIR: '', XDG_STATE_HOME: '', HOME: '/srv/fixture-home' };
  assert.strictEqual(stateDir(env), path.join('/srv/fixture-home', '.local', 'state', 'autopilot'));
});

test('ignores a non-string numeric value and uses XDG_STATE_HOME', () => {
  const env = { AUTOPILOT_STATE_DIR: 42, XDG_STATE_HOME: '/xdg/state' };
  assert.strictEqual(stateDir(env), path.join('/xdg/state', 'autopilot'));
});

test('falls back to os.homedir() when HOME is missing', () => {
  assert.strictEqual(stateDir({}), path.join(os.homedir(), '.local', 'state', 'autopilot'));
});

test('treats a null env argument as an empty object', () => {
  assert.strictEqual(stateDir(null), path.join(os.homedir(), '.local', 'state', 'autopilot'));
});

test('treats an undefined env argument as an empty object', () => {
  assert.strictEqual(stateDir(undefined), path.join(os.homedir(), '.local', 'state', 'autopilot'));
});
