'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildLine, run, ROTATE_BYTES } = require('./residue-list-only.js');

test('buildLine caps paths at 50 but keeps the total', () => {
  const removed = Array.from({ length: 60 }, (_, i) => ({ path: `/wt/${i}` }));
  const line = buildLine({ ran_at: 't', removed, kept: [{}, {}] }, '/repo');
  assert.equal(line.would_remove, 60);
  assert.equal(line.paths_total, 60);
  assert.equal(line.paths.length, 50);
  assert.equal(line.kept, 2);
  assert.equal(line.dry_run, true);
});

test('run: dry-run only, one line, throttled second run, rotates past 5 MiB', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-list-only-'));
  const scriptsDir = path.join(root, 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(scriptsDir, 'repo-residue-sweep.js'), `
const fs = require('fs');
fs.appendFileSync(process.env.SWEEP_MARKER, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write(JSON.stringify({ ran_at: '2026-12-26T00:00:00.000Z', removed: [{ kind: 'worktree', path: '/wt/x' }], kept: [] }) + '\\n');\n`);
  const state = path.join(root, 'state');
  const env = { ...process.env, AUTOPILOT_STATE_DIR: state, SWEEP_MARKER: path.join(root, 'marker') };
  const now = 1_700_000_000_000;
  assert.equal(run({ repo: '/repo', integrationRef: 'develop', env, scriptsDir, now }).swept, true);
  const file = path.join(state, 'residue-would-remove.jsonl');
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
  assert.match(fs.readFileSync(file, 'utf8'), /\/wt\/x/);
  assert.match(fs.readFileSync(env.SWEEP_MARKER, 'utf8'), /--dry-run --json/);
  assert.doesNotMatch(fs.readFileSync(env.SWEEP_MARKER, 'utf8'), /--yes/);
  assert.deepEqual(run({ repo: '/repo', integrationRef: 'develop', env, scriptsDir, now: now + 1000 }), { throttled: true });
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
  // Rotation: pre-fill past the cap, force past-throttle, expect .old + fresh line.
  fs.writeFileSync(file, 'x'.repeat(ROTATE_BYTES + 1));
  assert.equal(run({ repo: '/repo', integrationRef: 'develop', env, scriptsDir, now: now + 11 * 60 * 1000 }).swept, true);
  assert.equal(fs.statSync(`${file}.old`).size, ROTATE_BYTES + 1);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});
