'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'measure-session-usage.js');
const SENTINEL = 'SECRET-SENTINEL-9f27-do-not-print';

function assistant(id, model, ts, input, cacheRead, cacheCreate) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    message: {
      id, model,
      usage: { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheCreate, output_tokens: 7 },
      content: [{ type: 'text', text: SENTINEL }],
    },
  });
}
const boundary = (ts) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: ts });

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

test('first usage call after the last compact_boundary, deduped by message id, content never printed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    assistant('m0', 'old-model', '2026-12-29T00:00:00Z', 999, 999, 999),
    boundary('2026-12-29T00:01:00Z'),
    assistant('m1', 'post-model', '2026-12-29T00:02:00Z', 10, 20, 30),
    // same message id streamed again with different numbers: must not replace the first
    assistant('m1', 'post-model', '2026-12-29T00:02:00Z', 111, 222, 333),
    assistant('m2', 'post-model', '2026-12-29T00:03:00Z', 1, 1, 1),
    '',
  ].join('\n'));
  const r = run([file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^model: post-model$/m);
  assert.match(r.stdout, /^timestamp: 2026-12-29T00:02:00Z$/m);
  assert.match(r.stdout, /^input_tokens: 10$/m);
  assert.match(r.stdout, /^cache_read_input_tokens: 20$/m);
  assert.match(r.stdout, /^cache_creation_input_tokens: 30$/m);
  assert.match(r.stdout, /^total_input_tokens: 60$/m);
  assert.match(r.stdout, /^handoff_calls: 算不出$/m);
  assert.ok(!r.stdout.includes(SENTINEL), 'content sentinel leaked');
  assert.ok(!r.stdout.includes('output_tokens'));
});

test('a later boundary resets the search', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    boundary('2026-12-29T00:01:00Z'),
    assistant('a', 'first-boundary-model', '2026-12-29T00:02:00Z', 5, 5, 5),
    boundary('2026-12-29T00:05:00Z'),
    assistant('b', 'second-boundary-model', '2026-12-29T00:06:00Z', 40, 50, 60),
    '',
  ].join('\n'));
  const r = run([file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^model: second-boundary-model$/m);
  assert.match(r.stdout, /^total_input_tokens: 150$/m);
});

test('directory argument picks the newest top-level jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const old = path.join(dir, 'old.jsonl');
  const fresh = path.join(dir, 'fresh.jsonl');
  fs.writeFileSync(old, [boundary('t'), assistant('o', 'old', 't', 1, 2, 3), ''].join('\n'));
  fs.writeFileSync(fresh, [boundary('t'), assistant('n', 'new', 't', 7, 8, 9), ''].join('\n'));
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(old, past, past);
  const r = run([dir]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^model: new$/m);
  assert.match(r.stdout, /^total_input_tokens: 24$/m);
});

test('no boundary, no usage, flags and missing input all exit 2 without printing content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const noBoundary = path.join(dir, 'nb.jsonl');
  fs.writeFileSync(noBoundary, assistant('x', 'm', 't', 1, 1, 1) + '\n');
  assert.equal(run([noBoundary]).status, 2);
  const empty = path.join(dir, 'e.jsonl');
  fs.writeFileSync(empty, boundary('t') + '\n');
  assert.equal(run([empty]).status, 2);
  assert.equal(run(['--dump', noBoundary]).status, 2);
  assert.equal(run(['--text', noBoundary]).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run([path.join(dir, 'missing.jsonl')]).status, 2);
});
