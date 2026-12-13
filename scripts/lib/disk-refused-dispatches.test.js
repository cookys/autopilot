'use strict';

// disk-refused-dispatches.js: record / clear / list against a sandbox runs dir.
// Every fixture lives under a mktemp TMPDIR with AUTOPILOT_DISPATCH_RUNS_DIR pointed at it;
// nothing here touches the real dispatch-runs directory.
// Run: node --test scripts/lib/disk-refused-dispatches.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CLI = path.join(__dirname, 'disk-refused-dispatches.js');
const A = '01M9PJ17S9AGZKT9KGARFA7MSH';
const B = '01M9PJ17S9AGZKT9KGARFA7MSH'.split('').reverse().join(''); // different 26-char id
assert.notEqual(A, B);

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'disk-refused-test-'));
  return {
    dir,
    runs: path.join(dir, 'runs'),
    env: { ...process.env, TMPDIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs') },
  };
}

function run(sbx, args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000, env: sbx.env });
  assert.equal(r.status, 0, `expected exit 0 for: ${args.join(' ')}\nstderr: ${r.stderr}`);
  return r;
}

function record(sbx, over = {}) {
  const args = ['record', '--branch', 'feat/x', '--prompt-file', '/tmp/brief.md',
    '--reason', 'disk-guard: refused: free 5.0% < min 20%', '--rerun', 'dispatch-hetero.sh --branch feat/x'];
  for (const [k, v] of Object.entries(over)) {
    if (v === null) {
      const i = args.indexOf(k);
      if (i !== -1) { args.splice(i, 2); continue; }
      continue;
    }
    args.push(k, String(v));
  }
  return run(sbx, args);
}

function rowsFile(sbx) { return path.join(sbx.runs, 'disk-refused.jsonl'); }

test.after(() => { /* mktemp dirs are removed per-test in finally blocks */ });

test('record appends one JSON row with at/ISO time; list prints task and rerun', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A, '--label': 'lane-1' });
    assert.ok(fs.existsSync(rowsFile(sbx)), 'disk-refused.jsonl created');
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].task, A);
    assert.equal(rows[0].branch, 'feat/x');
    assert.equal(rows[0].label, 'lane-1');
    assert.equal(rows[0].kind, 'refused');
    assert.equal(rows[0].reason, 'disk-guard: refused: free 5.0% < min 20%');
    assert.equal(rows[0].rerun, 'dispatch-hetero.sh --branch feat/x');
    assert.ok(!Number.isNaN(Date.parse(rows[0].at)), 'at is an ISO timestamp');
    const out = run(sbx, ['list']).stdout;
    assert.ok(out.includes(A), 'list shows the task id');
    assert.ok(out.includes('dispatch-hetero.sh --branch feat/x'), 'list shows the rerun command');
    assert.ok(out.includes('feat/x'), 'list shows the branch');
    assert.ok(out.includes('/tmp/brief.md'), 'list shows the brief path');
    assert.ok(out.includes('free 5.0%'), 'list shows the reason');
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('clear removes only the named task; other tasks stay', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A });
    record(sbx, { '--task': B });
    run(sbx, ['clear', '--task', A]);
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].task, B, 'the other task survives the clear');
    const out = run(sbx, ['list']).stdout;
    assert.ok(out.includes(B));
    assert.ok(!out.includes(A));
    // Clearing an unknown task and an empty task are no-ops, not errors.
    run(sbx, ['clear', '--task', '01M0000000000000000000000']);
    run(sbx, ['clear', '--task', '']);
    assert.equal(fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').length, 1);
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('clear of the only task leaves list printing the empty line', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A });
    run(sbx, ['clear', '--task', A]);
    const r = run(sbx, ['list']);
    assert.equal(r.stdout.trim(), '無未產出提交的派工');
    assert.equal(r.status, 0);
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('list is read-only: mtime and bytes unchanged', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A });
    const before = fs.statSync(rowsFile(sbx));
    const bytesBefore = fs.readFileSync(rowsFile(sbx));
    run(sbx, ['list']);
    run(sbx, ['list', '--json']);
    const after = fs.statSync(rowsFile(sbx));
    assert.equal(after.mtimeMs, before.mtimeMs, 'mtime unchanged');
    assert.deepEqual(fs.readFileSync(rowsFile(sbx)), bytesBefore, 'bytes unchanged');
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('list on an empty dir prints the empty line and exits 0; --json prints []', () => {
  const sbx = sandbox();
  try {
    const r = run(sbx, ['list']);
    assert.equal(r.stdout.trim(), '無未產出提交的派工');
    assert.equal(r.status, 0);
    const j = run(sbx, ['list', '--json']);
    assert.deepEqual(JSON.parse(j.stdout), []);
    assert.ok(!fs.existsSync(rowsFile(sbx)), 'list never creates the file');
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('guard_unreadable kind is recorded and listed like a refusal', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A, '--kind': 'guard_unreadable' });
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows[0].kind, 'guard_unreadable');
    assert.ok(run(sbx, ['list']).stdout.includes(A));
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('any snake_case kind records and lists (precondition_failed)', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A, '--kind': 'precondition_failed', '--reason': 'requires --sandbox bwrap' });
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows[0].kind, 'precondition_failed');
    const out = run(sbx, ['list']).stdout;
    assert.ok(out.includes(A), 'list shows the task id');
    assert.ok(out.includes('precondition_failed'), 'list shows the kind');
    assert.ok(out.includes('requires --sandbox bwrap'), 'list shows the reason');
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('a kind outside ^[a-z_]+$ is a usage error (exit 2, no row)', () => {
  const sbx = sandbox();
  try {
    const r = spawnSync(process.execPath, [CLI, 'record', '--branch', 'feat/x', '--task', A,
      '--reason', 'why', '--rerun', 'cmd', '--kind', 'Bad-Kind'], { encoding: 'utf8', timeout: 15000, env: sbx.env });
    assert.notEqual(r.status, 0, `expected a non-zero exit for --kind Bad-Kind\nstdout: ${r.stdout}`);
    assert.ok(!fs.existsSync(rowsFile(sbx)), 'no row was appended');
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('--prompt-file is optional: the row stores an empty prompt_file', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': A, '--prompt-file': null });
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows[0].prompt_file, '');
    const out = run(sbx, ['list']).stdout;
    assert.ok(out.includes(A));
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});

test('empty task and label are allowed; corrupt lines never block list', () => {
  const sbx = sandbox();
  try {
    record(sbx, { '--task': '', '--label': '' });
    const rows = fs.readFileSync(rowsFile(sbx), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows[0].task, '');
    assert.equal(rows[0].label, '');
    // A corrupt line is skipped, the good ones still list.
    fs.appendFileSync(rowsFile(sbx), '{not json\n');
    const out = run(sbx, ['list']).stdout;
    assert.ok(out.includes('(no task)'));
  } finally {
    fs.rmSync(sbx.dir, { recursive: true, force: true });
  }
});