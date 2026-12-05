#!/usr/bin/env node
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LINT_PATH = path.resolve(__dirname, 'check-test-cli-timeout.js');

function makeSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-test-cli-timeout-'));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hooks', 'tests'), { recursive: true });
  return dir;
}

test('flags spawnSync without timeout (incident shape) as red', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'scripts', 'incident.test.js'),
      `const { spawnSync } = require('child_process');\n` +
      `spawnSync(process.execPath, ['scripts/rc-alarm.js','check','--label','a','--state-dir','/proc/x/y']);\n`,
      'utf8'
    );
    const res = spawnSync(process.execPath, [LINT_PATH, '--check', '--root', dir], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /scripts\/incident\.test\.js:2:spawnSync/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('passes when spawnSync has timeout and sh line has timeout prefix', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'scripts', 'ok.test.js'),
      `const { spawnSync } = require('child_process');\n` +
      `spawnSync(process.execPath, ['scripts/rc-alarm.js'], { timeout: 5000 });\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'hooks', 'tests', 'ok.test.sh'),
      `#!/usr/bin/env bash\ntimeout 30 node scripts/rc-alarm.js\n`,
      'utf8'
    );
    const res = spawnSync(process.execPath, [LINT_PATH, '--check', '--root', dir], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(res.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('write-baseline ratchets existing violations and reports disappeared entries', () => {
  const dir = makeSandbox();
  try {
    const testFile = path.join(dir, 'scripts', 'legacy.test.js');
    fs.writeFileSync(testFile, `execSync('echo hi');\n`, 'utf8');

    const writeRes = spawnSync(process.execPath, [LINT_PATH, '--write-baseline', '--root', dir], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(writeRes.status, 0);

    const checkRes = spawnSync(process.execPath, [LINT_PATH, '--check', '--root', dir], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(checkRes.status, 0);

    fs.writeFileSync(testFile, `execSync('echo hi', { timeout: 1000 });\n`, 'utf8');
    const cleanRes = spawnSync(process.execPath, [LINT_PATH, '--check', '--root', dir], {
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(cleanRes.status, 0);
    assert.match(cleanRes.stdout, /baseline entries disappeared/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runLint(dir) {
  return spawnSync(process.execPath, [LINT_PATH, '--check', '--root', dir], {
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('fleet production call missing timeout and maxBuffer is red', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'hooks', 'bare.js'),
      `const { spawnSync } = require('child_process');\n` +
      `function load() {\n` +
      `  const r = spawnSync(process.env.FLEET_BIN || 'fleet', ['version']);\n` +
      `  return r.stdout;\n` +
      `}\n`,
      'utf8'
    );
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/bare\.js:3:fleet-bounds/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet stderr ignore and /dev/null are red', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'hooks', 'quiet.js'),
      `const { execFileSync } = require('child_process');\n` +
      `function load() {\n` +
      `  return execFileSync('fleet', ['version'], { timeout: 1000, maxBuffer: 1024, stdio: 'ignore' });\n` +
      `}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'scripts', 'quiet.sh'),
      `#!/bin/bash\nfleet version 2>/dev/null\n`,
      'utf8'
    );
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/quiet\.js:3:fleet-stderr/);
    assert.match(res.stderr, /scripts\/quiet\.sh:2:fleet-stderr/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet catch that returns [] is red', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'scripts', 'swallow.js'),
      `const { execSync } = require('child_process');\n` +
      `function load() {\n` +
      `  try {\n` +
      `    return execSync('fleet version', { timeout: 1000, maxBuffer: 1024 });\n` +
      `  } catch (e) {\n` +
      `    return [];\n` +
      `  }\n` +
      `}\n`,
      'utf8'
    );
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /scripts\/swallow\.js:4:fleet-catch-empty/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet tasks read without complete or exit 3/4 is red', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'hooks', 'tasks.js'),
      `const { spawnSync } = require('child_process');\n` +
      `function load() {\n` +
      `  const r = spawnSync('fleet', ['tasks', '--all', '--json'], { timeout: 1000, maxBuffer: 1024 });\n` +
      `  if (r.status !== 0) return [];\n` +
      `  return JSON.parse(r.stdout);\n` +
      `}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'scripts', 'pyfleet'),
      `#!/usr/bin/env python3\nimport subprocess\ndef load():\n    return subprocess.run(['fleet', 'tasks', '--json'], timeout=5, stderr=subprocess.DEVNULL)\n`,
      'utf8'
    );
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/tasks\.js:3:fleet-tasks-check/);
    assert.match(res.stderr, /scripts\/pyfleet:4:fleet-tasks-check/);
    assert.match(res.stderr, /scripts\/pyfleet:4:fleet-stderr/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded fleet tasks read and non-fleet calls stay green', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'hooks', 'ok-fleet.js'),
      `const { spawnSync, execFileSync } = require('child_process');\n` +
      `function load() {\n` +
      `  const r = spawnSync(process.env.FLEET_BIN || 'fleet', ['tasks', '--all', '--json'], { timeout: 1000, maxBuffer: 1024 * 1024 });\n` +
      `  if (r.status === 3 || r.status === 4 || (r.stdout && r.stdout.includes('"complete":false'))) {\n` +
      `    throw new Error('fleet status unknown');\n` +
      `  }\n` +
      `  return JSON.parse(r.stdout);\n` +
      `}\n` +
      `function show(id) {\n` +
      `  return execFileSync('fleet', ['task', 'show', id, '--json'], { timeout: 1000, maxBuffer: 1024 });\n` +
      `}\n` +
      `function git() {\n` +
      `  spawnSync('git', ['status']);\n` +
      `  execFileSync('node', ['x'], { stdio: 'ignore' });\n` +
      `  try { execSync('true'); } catch (e) { return []; }\n` +
      `}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'scripts', 'ok-fleet.sh'),
      `#!/bin/bash\ntimeout 5 fleet tasks --all --json\nif [ "$?" -eq 3 ] || [ "$?" -eq 4 ]; then echo unknown; fi\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'hooks', 'sample.test.js'),
      `const { spawnSync } = require('child_process');\n` +
      `spawnSync('fleet', ['tasks'], { timeout: 1000 });\n`,
      'utf8'
    );
    fs.mkdirSync(path.join(dir, 'platforms', 'codex', 'plugin', 'hooks'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'platforms', 'codex', 'plugin', 'hooks', 'mirror.js'),
      `spawnSync('fleet', ['tasks']);\n`,
      'utf8'
    );
    const res = runLint(dir);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fleet violations are not waived by the timeout baseline', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(
      path.join(dir, 'hooks', 'waive.js'),
      `const { spawn } = require('child_process');\n` +
      `function load() {\n` +
      `  spawn('fleet', ['version']);\n` +
      `}\n`,
      'utf8'
    );
    const baseline = path.join(dir, 'scripts', 'check-test-cli-timeout.baseline.json');
    fs.writeFileSync(baseline, JSON.stringify({
      schema: 1,
      violations: ['hooks/waive.js:3:fleet-bounds'],
    }) + '\n');
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/waive\.js:3:fleet-bounds/);
    assert.match(res.stderr, /no baseline waiver/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// known limit; if fixed later, change this assertion and update the header table.
test('known-limit: (a) git argument named fleet is treated as a fleet call', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(path.join(dir, 'hooks', 'a.js'), `const { spawnSync } = require('child_process');\n` +
      `function f() {\n` +
      `  return spawnSync('git', ['show', 'fleet']);\n` +
      `}\n`, 'utf8');
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/a\.js:3:fleet-bounds/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// known limit; if fixed later, change this assertion and update the header table.
test('known-limit: (b) js comment and echo-quoted separator are scanned as calls', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(path.join(dir, 'hooks', 'b.js'), `// spawnSync('fleet', ['version']);\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'scripts', 'b.sh'), `echo "usage: x; fleet tasks --json"\n`, 'utf8');
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /hooks\/b\.js:1:fleet-bounds/);
    assert.match(res.stderr, /scripts\/b\.sh:1:fleet-tasks-check/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// known limit; if fixed later, change this assertion and update the header table.
test('known-limit: (c) timeout/maxBuffer text inside env value counts as the option', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(path.join(dir, 'hooks', 'c.js'), `const { spawnSync } = require('child_process');\n` +
      `function f() {\n` +
      `  return spawnSync('fleet', ['version'], { env: { NOTE: 'timeout: 5 maxBuffer: 9' } });\n` +
      `}\n`, 'utf8');
    const res = runLint(dir);
    assert.equal(res.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// known limit; if fixed later, change this assertion and update the header table.
test('known-limit: (d) shell scope: missed forms and cross-command 2>/dev/null', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(path.join(dir, 'scripts', 'd1.sh'), `if fleet version 2>/dev/null; then\n  echo ok\nfi\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'scripts', 'd2.sh'), `"$FLEET_BIN" tasks --json\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'scripts', 'd3.sh'), `fleet \\\n  tasks --json\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'scripts', 'd4.sh'), `git status 2>/dev/null; fleet version\n`, 'utf8');
    const res = runLint(dir);
    assert.equal(res.status, 1);
    assert.doesNotMatch(res.stderr, /d1\.sh|d2\.sh|d3\.sh/);
    assert.match(res.stderr, /scripts\/d4\.sh:1:fleet-stderr/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// known limit; if fixed later, change this assertion and update the header table.
test('known-limit: (e) any complete word or unrelated [3, 4] passes fleet-tasks-check', () => {
  const dir = makeSandbox();
  try {
    fs.writeFileSync(path.join(dir, 'hooks', 'e1.js'), `const { spawnSync } = require('child_process');\n` +
      `function f() {\n` +
      `  return (() => { const complete = 1; return spawnSync('fleet', ['tasks', '--json'], { timeout: 1000, maxBuffer: 1024 }); })();\n` +
      `}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'hooks', 'e2.js'), `const { spawnSync } = require('child_process');\n` +
      `function f() {\n` +
      `  return [3, 4].length + spawnSync('fleet', ['tasks', '--json'], { timeout: 1000, maxBuffer: 1024 }).status;\n` +
      `}\n`, 'utf8');
    const res = runLint(dir);
    assert.equal(res.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fleetFixtureTest(name, files, patterns) {
  test(name, () => {
    const dir = makeSandbox();
    try {
      for (const [d, n, c] of files) fs.writeFileSync(path.join(dir, d, n), c, 'utf8');
      const res = runLint(dir);
      assert.equal(res.status, 1);
      for (const p of patterns) assert.match(res.stderr, p);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

const BOUNDED = `{ timeout: 1000, maxBuffer: 1024 }`;
fleetFixtureTest('fleet-catch-empty accepts zero-whitespace return[] and return([]) in js and python', [
  ['hooks', 'z1.js', `const { spawnSync } = require('child_process');\nfunction f() {\n  try { return spawnSync('fleet', ['version'], ${BOUNDED}); }catch(e){return[];}\n}\n`],
  ['hooks', 'z2.js', `const { spawnSync } = require('child_process');\nfunction f() {\n  try { return spawnSync('fleet', ['version'], ${BOUNDED}); } catch (e) { return([]); }\n}\n`],
  ['scripts', 'z3.py', `import subprocess\ndef f():\n    try:\n        return subprocess.run(['fleet', 'version'], timeout=5)\n    except OSError:\n        return[]\n`],
  ['scripts', 'z4.py', `import subprocess\ndef f():\n    try:\n        return subprocess.run(['fleet', 'version'], timeout=5)\n    except OSError:\n        return([])\n`],
], [/hooks\/z1\.js:3:fleet-catch-empty/, /hooks\/z2\.js:3:fleet-catch-empty/, /scripts\/z3\.py:4:fleet-catch-empty/, /scripts\/z4\.py:4:fleet-catch-empty/]);

fleetFixtureTest('python fleet-catch-empty checks every except clause, not only the first', [
  ['scripts', 'multi.py', `import subprocess\ndef f():\n    try:\n        return subprocess.run(['fleet', 'version'], timeout=5)\n    except FileNotFoundError:\n        raise\n    except subprocess.CalledProcessError:\n        return []\n`],
], [/scripts\/multi\.py:4:fleet-catch-empty/]);

fleetFixtureTest('promisified fleet call with .catch(() => []) is fleet-catch-empty', [
  ['hooks', 'prom.js', `const { execFile } = require('util').promisify(require('child_process'));\nfunction f() {\n  return execFile('fleet', ['version'], ${BOUNDED}).catch(() => []);\n}\n`],
], [/hooks\/prom\.js:3:fleet-catch-empty/]);

fleetFixtureTest('fleet-stderr recognises python open(/dev/null) and js stdio array with openSync(/dev/null)', [
  ['scripts', 'dn.py', `import subprocess\ndef f():\n    return subprocess.run(['fleet', 'version'], timeout=5, stderr=open('/dev/null', 'w'))\n`],
  ['hooks', 'dn.js', `const { spawnSync } = require('child_process');\nfunction f() {\n  return spawnSync('fleet', ['version'], { timeout: 1000, maxBuffer: 1024, stdio: ['pipe', 'pipe', require('fs').openSync('/dev/null', 'w')] });\n}\n`],
], [/scripts\/dn\.py:3:fleet-stderr/, /hooks\/dn\.js:3:fleet-stderr/]);
