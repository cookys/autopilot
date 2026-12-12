'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.tmp-run');
const script = path.join(__dirname, 'engine-qualified-table.js');
const readout = path.join(__dirname, 'convergence-readout.js');
function run(...args) { return spawnSync(process.execPath, args, { encoding: 'utf8' }); }

test('projects scorecard rows and feeds G1 readout without modifying the store', t => {
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'qualified-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'scorecard.jsonl');
  const output = path.join(dir, 'qualified.json');
  const runs = path.join(dir, 'runs');
  fs.mkdirSync(runs);
  const rows = [
    { runner: 'a', engine: 'one', role: 'implementer', status: 'qualified' },
    { runner: 'b', engine: 'two', role: 'implementer', status: 'failed' },
    { runner: 'c', engine: 'three', role: 'implementer' },
  ];
  const original = rows.map(JSON.stringify).join('\n') + '\n';
  fs.writeFileSync(store, original);
  const result = run(script, '--store', store, '--out', output);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(output)), rows.map((row, i) => ({ runner: row.runner, model: row.engine, role: row.role, admission_status: ['qualified', 'failed', 'no_record'][i] })));
  assert.equal(fs.readFileSync(store, 'utf8'), original);
  fs.writeFileSync(path.join(runs, 'a.manifest.json'), JSON.stringify({ kind: 'implementer', runner: 'b', model: 'two' }));
  const counts = run(readout, '--qualified-file', output, '--runs-dir', runs);
  assert.equal(counts.status, 0, counts.stderr);
  assert.match(counts.stdout, /正式路徑資格測試失敗數：1/);
  assert.match(counts.stdout, /未合格引擎正式派工數：1/);
  assert.notEqual(run(script, '--store', store, '--out', store).status, 0);
  assert.equal(fs.readFileSync(store, 'utf8'), original);
});

test('empty store emits an empty array on stdout', t => {
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'qualified-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'scorecard.jsonl');
  fs.writeFileSync(store, '');
  const result = run(script, '--store', store);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});
