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

test('tmpBase uses bigTmpRoot when TMPDIR is unset or /tmp', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmp-bigroot-'));
  try {
    const code = `const { tmpBase } = require(${JSON.stringify(HELPER)});console.log(tmpBase());`;
    for (const variant of [undefined, '/tmp']) {
      const env = { ...process.env, AUTOPILOT_BIG_TMP: base };
      if (variant === undefined) delete env.TMPDIR; else env.TMPDIR = variant;
      const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), base, `TMPDIR=${variant}`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('tmpBase keeps a caller-set TMPDIR that is not /tmp', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'test-tmp-keep-'));
  try {
    const code = `const { tmpBase } = require(${JSON.stringify(HELPER)});console.log(tmpBase());`;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, TMPDIR: base } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('isolateTmp re-points child os.tmpdir at the dir and removes it on exit', async () => {
  const code =
    `const { isolateTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=isolateTmp('test-tmp-iso-');console.log(d);"
    + "console.log(require('node:child_process').spawnSync(process.execPath,['-e','console.log(require(\"node:os\").tmpdir())'],{encoding:'utf8'}).stdout.trim());"
    + "console.log(isolateTmp('other-')===d?'same':'diff');";
  const child = spawn(process.execPath, ['-e', code], { encoding: 'utf8' });
  let out = '';
  let exitCode;
  const exited = new Promise((resolve) => child.on('exit', (c) => { exitCode = c; resolve(); }));
  const firstLine = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child did not print its dir (helper missing?)')), 10000);
    child.stdout.on('data', (c) => {
      out += c;
      const i = out.indexOf('\n');
      if (i !== -1) { clearTimeout(timer); resolve(out.slice(0, i)); }
    });
    child.on('error', reject);
  });
  const dir = await firstLine;
  assert.ok(fs.existsSync(dir), 'dir exists while the child runs');
  await exited;
  assert.equal(exitCode, 0, out);
  const [d, childTmpdir, again] = out.trim().split('\n');
  assert.equal(childTmpdir, d, 'the spawned child sees the isolated dir as os.tmpdir()');
  assert.equal(again, 'same', 'a second isolateTmp call returns the same dir');
  assert.equal(fs.existsSync(dir), false, 'dir removed after exit');
});

test('isolateTmp removes the directory when the child throws', () => {
  const code =
    `const { isolateTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=isolateTmp('test-tmp-iso-throw-');console.log(d);throw new Error('boom');";
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(r.stdout.trim()), false, 'dir removed after throw');
});

test('isolateTmp removes the directory on SIGTERM', async () => {
  const code =
    `const { isolateTmp } = require(${JSON.stringify(HELPER)});`
    + "const d=isolateTmp('test-tmp-iso-term-');console.log(d);setInterval(()=>{},1000);";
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
