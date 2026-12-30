'use strict';
// scripts/lib/test-tmp.test.js — mkTestTmp must remove its directory on every
// exit path (normal, assertion throw, SIGINT, SIGTERM); the old raw
// fs.mkdtempSync sites leaked one directory per run (knowledge-attach-*,
// odfk-*, cn-limit-repo-*, seat-close-*, seat-fb-origin-*).
// Run: node --test scripts/lib/test-tmp.test.js < /dev/null
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, 'test-tmp.js');

function childCode(body) {
  return `'use strict';const fs=require('node:fs'),os=require('node:os'),path=require('node:path');\n${body}`;
}

test('old raw mkdtempSync leaves the directory behind (base-red)', () => {
  const code = childCode(
    "const d=fs.mkdtempSync(path.join(os.tmpdir(),'test-tmp-base-red-'));"
    + "fs.writeFileSync(path.join(d,'x'),'x');console.log(d);",
  );
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const dir = r.stdout.trim();
  assert.ok(fs.existsSync(dir), 'raw mkdtempSync dir survives child exit (the leak)');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mkTestTmp removes the directory on normal exit', () => {
  const code = childCode(
    `const { mkTestTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=mkTestTmp('test-tmp-ok-');"
    + "fs.writeFileSync(path.join(d,'x'),'x');console.log(d);",
  );
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(r.stdout.trim()), false, 'dir removed after exit');
});

test('mkTestTmp removes the directory when the child throws', () => {
  const code = childCode(
    `const { mkTestTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=mkTestTmp('test-tmp-throw-');console.log(d);throw new Error('boom');",
  );
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(r.stdout.trim()), false, 'dir removed after throw');
});

test('mkTestTmp removes the directory on SIGTERM', async () => {
  const code = childCode(
    `const { mkTestTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=mkTestTmp('test-tmp-term-');console.log(d);setInterval(()=>{},1000);",
  );
  const child = spawn(process.execPath, ['-e', code], { encoding: 'utf8' });
  const dir = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not print its dir (helper missing?)')), 10000);
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
      if (out.trim()) { clearTimeout(timer); resolve(out.trim()); }
    });
    child.on('error', reject);
    child.on('exit', () => { clearTimeout(timer); reject(new Error('child exited before printing dir')); });
  });
  assert.ok(fs.existsSync(dir), 'dir exists while child runs');
  child.kill('SIGTERM');
  await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(fs.existsSync(dir), false, 'dir removed after SIGTERM');
});

test('mkTestTmp honours an explicit base and returns a unique existing dir', () => {
  const { mkTestTmp, cleanupTestTmp } = require('./test-tmp');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmp-base-'));
  try {
    const a = mkTestTmp('test-tmp-uniq-', base);
    const b = mkTestTmp('test-tmp-uniq-', base);
    assert.notEqual(a, b);
    assert.ok(a.startsWith(base + path.sep) && fs.statSync(a).isDirectory());
    cleanupTestTmp();
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.existsSync(b), false);
    cleanupTestTmp(); // idempotent: second call must not throw
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
