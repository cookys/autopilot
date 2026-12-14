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

test('the config backup keeps the source mode, never the umask-masked default', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seat-config-mode-'));
  const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seat-config-shim-'));
  try {
    const dir = path.join(home, '.autopilot');
    fs.mkdirSync(dir);
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, '{"seat":{"token":"secret"}}\n');
    fs.chmodSync(config, 0o600);
    // copyFileSync's reflink path happens to preserve the source mode on this filesystem, so
    // asserting the mode alone would pass with no fix at all. This shim is the filesystem where
    // reflink is unavailable: the copy degrades to read+write and lands on 0666 & ~umask = 0644.
    const shim = path.join(scratch, 'shim.cjs');
    fs.writeFileSync(shim, 'const fs=require("node:fs");\n'
      + 'fs.copyFileSync=(s,d)=>{fs.writeFileSync(d,fs.readFileSync(s));};\n');
    const result = spawnSync(process.execPath, ['--require', shim, script, '--set', 'seat.model="new"', '--apply'],
      { encoding: 'utf8', env: { ...process.env, HOME: home } });
    assert.equal(result.status, 0, result.stderr);
    const backup = result.stdout.match(/^backup=(.+)$/m)[1];
    // A 0600 seat-token config must not become a group/world-readable config.json.bak.
    assert.equal(fs.statSync(backup).mode & 0o777, 0o600,
      'backup leaked to ' + (fs.statSync(backup).mode & 0o777).toString(8));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
