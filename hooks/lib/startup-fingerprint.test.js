'use strict';
// startup-fingerprint: hash plugin files, skip $HOME/.claude, never judge.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { compute } = require('./startup-fingerprint.js');

test('compute skips $HOME/.claude, records absent, and changes sha16 when content changes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-home-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-plugin-'));
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    const secret = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(secret), { recursive: true });
    fs.writeFileSync(secret, 'do-not-read');
    const pluginJson = path.join(root, '.claude-plugin', 'plugin.json');
    fs.mkdirSync(path.dirname(pluginJson), { recursive: true });
    fs.writeFileSync(pluginJson, '{"name":"x"}\n');
    const mcp = path.join(root, '.mcp.json');
    fs.writeFileSync(mcp, 'one');
    const extra = path.join(root, 'extra.txt');
    fs.writeFileSync(extra, 'v1');
    const hooksJson = path.join(root, 'hooks', 'hooks.json');
    const a = compute({ pluginRoot: root, extraFiles: [secret, extra] });
    assert.equal(Object.hasOwn(a.files, secret), false);
    assert.equal(a.files[hooksJson], 'absent');
    assert.equal(a.files[mcp], crypto.createHash('sha256').update('one').digest('hex').slice(0, 16));
    assert.equal(typeof a.at, 'string');
    fs.writeFileSync(mcp, 'two');
    const b = compute({ pluginRoot: root, extraFiles: [secret, extra] });
    assert.notEqual(b.files[mcp], a.files[mcp]);
    assert.equal(b.files[extra], a.files[extra]);
  } finally {
    process.env.HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
