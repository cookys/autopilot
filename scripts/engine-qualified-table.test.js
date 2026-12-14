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

test('imports evidence idempotently, preserving qualification state', t => {
  fs.mkdirSync(scratch, { recursive: true });
  const dir = fs.mkdtempSync(path.join(scratch, 'qualified-import-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = path.join(dir, 'scorecard.jsonl');
  const evidence = path.join(dir, 'evidence.jsonl');
  const identities = ['implementer', 'reviewer'].map((role, i) => {
    const file = path.join(dir, `seat-${i}.json`);
    fs.writeFileSync(file, JSON.stringify({ role, runner: `runner-${i}`, model: `model-${i}` }));
    return file;
  });
  fs.writeFileSync(evidence, ['degraded', 'degraded', 'qualified'].map((state, i) => JSON.stringify({ event_id: `event-${i}`, producer: 'test', transcript_hash: 'hash', evidence: { role: i < 2 ? 'implementer' : 'reviewer', state, observed_at: '2026-01-01T00:00:00Z' } })).join('\n') + '\n');
  const args = ['import', '--evidence', evidence, '--identity', identities[0], '--identity', identities[1], '--store', store];
  const dry = run(script, ...args);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(fs.existsSync(store), false);
  assert.equal(JSON.parse(dry.stdout).length, 3);
  const applied = run(script, ...args, '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  let rows = fs.readFileSync(store, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].admission_status, 'degraded');
  assert.equal(rows[1].admission_status, 'degraded');
  assert.equal(rows[2].admission_status, 'qualified');
  assert.equal(run(script, ...args, '--apply').status, 0);
  rows = fs.readFileSync(store, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 3);
  const table = run(script, '--store', store);
  assert.equal(table.status, 0, table.stderr);
  assert.equal(JSON.parse(table.stdout)[0].admission_status, 'degraded');
});
