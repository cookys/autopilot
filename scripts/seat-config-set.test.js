'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const script = path.join(__dirname, 'seat-config-set.js');
const hash = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);

test('seat config edits use temporary HOME and reject .claude', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seat-config-'));
  try {
    const dir = path.join(home, '.autopilot');
    fs.mkdirSync(dir);
    const config = path.join(dir, 'config.json');
    const original = '{"seat":{"model":"old","items":["one","two","one"]}}\n';
    fs.writeFileSync(config, original);
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    let result = run('--set', 'seat.model="new"');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--- /);
    assert.equal(fs.readFileSync(config, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(dir), ['config.json']);
    result = run('--set', 'seat.model="new"', '--apply');
    assert.equal(result.status, 0, result.stderr);
    const updated = fs.readFileSync(config);
    assert.equal(JSON.parse(updated).seat.model, 'new');
    const backup = result.stdout.match(/^backup=(.+)$/m)[1];
    assert.equal(fs.readFileSync(backup, 'utf8'), original);
    assert.match(result.stdout, new RegExp('before_sha16=' + hash(original)));
    assert.match(result.stdout, new RegExp('after_sha16=' + hash(updated)));
    assert.match(result.stdout, /rollback: cp /);
    result = run('--set', 'seat.model="new"', '--apply');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /unchanged/);
    assert.equal(fs.readdirSync(dir).length, 2);
    result = run('--remove-from', 'seat.items=one', '--apply');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(config)).seat.items, ['two']);
    const blocked = path.join(home, '.claude', 'config.json');
    result = run('--config', blocked, '--set', 'a=1', '--apply');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing .claude/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('seat config backup keeps source mode bits and rollback restores with cp -p', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seat-config-'));
  const prevUmask = process.umask(0o022); // pin umask so a mode-only backup (0666 & ~umask = 0644) is discriminable from the source mode
  try {
    const dir = path.join(home, '.autopilot');
    fs.mkdirSync(dir, { mode: 0o700 }); // private parent: the backup must stay unreadable to others
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, '{"seat":{"model":"old"}}\n');
    fs.chmodSync(config, 0o644); // 0o644 == 0666 & ~umask: a mode-only backup would accidentally match
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    const result = run('--set', 'seat.model="new"', '--apply');
    assert.equal(result.status, 0, result.stderr);
    const backup = result.stdout.match(/^backup=(.+)$/m)[1];
    assert.equal(fs.statSync(backup).mode & 0o777, 0o644, 'backup must pin the source mode, not 0666&~umask');
    assert.equal(fs.statSync(config).mode & 0o777, 0o644, 'live config keeps its mode');
    assert.match(result.stdout, /^rollback: cp -p /m, 'rollback must preserve modes');
  } finally {
    process.umask(prevUmask);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('seat config backup of a private config never lands world-readable', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seat-config-'));
  const prevUmask = process.umask(0o022);
  try {
    const dir = path.join(home, '.autopilot');
    fs.mkdirSync(dir, { mode: 0o700 });
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, '{"seat":{"model":"old"}}\n');
    fs.chmodSync(config, 0o600); // the reported leak: 0666&~umask backup = 0644, world-readable
    const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    const result = run('--set', 'seat.model="new"', '--apply');
    assert.equal(result.status, 0, result.stderr);
    const backup = result.stdout.match(/^backup=(.+)$/m)[1];
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600, 'backup of a 0600 config must be 0600, not 0666&~umask');
    assert.equal(fs.statSync(config).mode & 0o777, 0o600, 'live config keeps its mode');
  } finally {
    process.umask(prevUmask);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
