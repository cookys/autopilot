'use strict';
// A card opened under a non-default CLAUDE_CONFIG_DIR (profile seat, real HOME) must reach the watcher start, not be refused as
// "isolated". Only a HOME that is not the real home stays isolated. The watcher launcher and live pointer are stubbed: no real watcher,
// no write to the real live dir or ~/.claude.
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'status');
const realHome = os.userInfo().homedir;

function stubbed(env) {
  const calls = [];
  const rw = require(path.join(SRC, 'runs-watch'));
  const lp = require(path.join(SRC, 'live-pointer'));
  const saved = [rw.startWatcherDetached, lp.writeLivePointer];
  rw.startWatcherDetached = (opts) => { calls.push(opts); return { status: 'started' }; };
  lp.writeLivePointer = () => {};
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  try {
    const r = require(path.join(SRC, 'card-visibility')).ensureCardVisible({ cwd: repo, env: { ...env, TMPDIR: os.tmpdir() } });
    return { r, calls };
  } finally {
    [rw.startWatcherDetached, lp.writeLivePointer] = saved;
    fs.rmSync(repo, { recursive: true, force: true });
  }
}
const base = { PATH: process.env.PATH };

test('real HOME + foreign CLAUDE_CONFIG_DIR: card visibility is not refused as isolated', () => {
  const { r, calls } = stubbed({ ...base, HOME: realHome, CLAUDE_CONFIG_DIR: path.join(realHome, '.claude-profiles', 'x') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.length, 1);
});

test('negative control: HOME that is not the real home stays isolated, no watcher start', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-home-'));
  try {
    const { r, calls } = stubbed({ ...base, HOME: fake, CLAUDE_CONFIG_DIR: path.join(fake, '.claude') });
    assert.equal(r.ok, false);
    assert.match(r.reason, /isolated/);
    assert.equal(calls.length, 0);
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('isolatedEnv homeOnly ignores CLAUDE_CONFIG_DIR; the publisher form still honours it', () => {
  const { isolatedEnv } = require(path.join(SRC, 'load-source'));
  const env = { HOME: realHome, CLAUDE_CONFIG_DIR: '/somewhere/else' };
  assert.equal(isolatedEnv(env, { homeOnly: true }).reason, null);
  assert.match(isolatedEnv(env).reason, /CLAUDE_CONFIG_DIR/);
});
