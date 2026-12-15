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
  // No env group and no readable socket group: refuse, never guess. The message names the
  // socket path and both ways to name a group, and no group name is hard-coded into it.
  const groupError = (fn) => {
    try { fn(); } catch (err) { return err.message; }
    throw new Error('expected resolveBrokerGroup to throw');
  };
  const envMsg = groupError(() => resolveBrokerGroup('kimi', { AUTOPILOT_KIMI_BROKER_SOCK: '/srv/test/kimi.sock' }, ''));
  assert.match(envMsg, /kimi broker group unknown \(socket: \/srv\/test\/kimi\.sock\): set AUTOPILOT_KIMI_BROKER_GROUP/);
  assert.doesNotMatch(envMsg, /lanegit/);
  const defaultMsg = groupError(() => resolveBrokerGroup('kimi', {}, ''));
  assert.match(defaultMsg, /socket: \/srv\/kimi-broker-team\/sock/);
  assert.doesNotMatch(defaultMsg, /lanegit/);
  assert.match(groupError(() => resolveBrokerGroup('cursor', {}, '')), /set AUTOPILOT_CURSOR_BROKER_GROUP/);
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
    const lines = result.stderr.trimEnd().split('\n');
    assert.match(lines[lines.length - 1], /kimi broker git operation failed: git clone rc=\d+: fatal: repository .* does not exist/);
    // git's own stderr, verbatim, is printed to our stderr too.
    assert.ok(lines.some(line => /^fatal: repository .* does not exist$/.test(line)), 'git stderr line present verbatim');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('git failure prints git stderr verbatim on failure only', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-run-'));
  try {
    const bin = path.join(root, 'bin');
    const prompt = path.join(root, 'prompt');
    fs.mkdirSync(bin);
    fs.writeFileSync(prompt, 'task');
    // A fake git: non-zero exit plus one stderr line. That line must reach our stderr verbatim.
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "kimi-fake-git-failure-line" >&2\nexit 7\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [path.join(__dirname, 'cursor-broker-run.js'), path.join(root, 'worktree'), prompt, 'kimi-code/kimi-for-coding', '120', 'test-run', path.join(root, 'out'), 'kimi'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_KIMI_BROKER_WORK_ROOT: root, LC_ALL: 'C' },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^kimi-fake-git-failure-line$/m);
    assert.match(result.stderr, /kimi broker git operation failed: git clone rc=7: kimi-fake-git-failure-line/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
