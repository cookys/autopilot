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
  assert.match(r.stdout, /^segment: after_compact$/m);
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
  assert.match(r.stdout, /^segment: after_compact$/m);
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

test('no compact_boundary takes the first assistant call with usage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 'fresh.jsonl');
  fs.writeFileSync(file, [
    assistant('m1', 'early-model', '2026-12-30T00:01:00Z', 4, 5, 6),
    assistant('m1', 'early-model', '2026-12-30T00:01:00Z', 100, 100, 100),
    assistant('m2', 'later-model', '2026-12-30T00:02:00Z', 9, 9, 9),
    '',
  ].join('\n'));
  const r = run([file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^segment: session_start$/m);
  assert.match(r.stdout, /^model: early-model$/m);
  assert.match(r.stdout, /^timestamp: 2026-12-30T00:01:00Z$/m);
  assert.match(r.stdout, /^input_tokens: 4$/m);
  assert.match(r.stdout, /^cache_read_input_tokens: 5$/m);
  assert.match(r.stdout, /^cache_creation_input_tokens: 6$/m);
  assert.match(r.stdout, /^total_input_tokens: 15$/m);
  assert.match(r.stdout, /^handoff_calls: 算不出$/m);
  assert.ok(!r.stdout.includes(SENTINEL), 'content sentinel leaked');
});

test('no boundary with usage exits 0; no usage, boundary-without-call, flags and missing input exit 2 without printing content', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const noBoundary = path.join(dir, 'nb.jsonl');
  fs.writeFileSync(noBoundary, [
    assistant('a', 'first-model', '2026-12-30T00:01:00Z', 2, 3, 4),
    assistant('b', 'second-model', '2026-12-30T00:02:00Z', 8, 8, 8),
    '',
  ].join('\n'));
  const started = run([noBoundary]);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /^segment: session_start$/m);
  assert.match(started.stdout, /^model: first-model$/m);
  assert.match(started.stdout, /^total_input_tokens: 9$/m);
  assert.ok(!started.stdout.includes(SENTINEL));
  const noUsage = path.join(dir, 'nu.jsonl');
  fs.writeFileSync(noUsage, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: SENTINEL }] } }) + '\n');
  const bare = run([noUsage]);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /no assistant call with usage in /);
  assert.ok(!bare.stderr.includes(SENTINEL));
  assert.ok(!bare.stdout.includes(SENTINEL));
  const empty = path.join(dir, 'e.jsonl');
  fs.writeFileSync(empty, boundary('t') + '\n');
  const after = run([empty]);
  assert.equal(after.status, 2);
  assert.match(after.stderr, /no assistant call with usage after a compact_boundary in /);
  assert.equal(run(['--dump', noBoundary]).status, 2);
  assert.equal(run(['--text', noBoundary]).status, 2);
  assert.equal(run([]).status, 2);
  assert.equal(run([path.join(dir, 'missing.jsonl')]).status, 2);
});

test('a multi-byte character straddling the 1 MiB chunk boundary is decoded intact', () => {
  const CHUNK = 1024 * 1024;
  for (const firstByteOffset of [CHUNK - 1, CHUNK - 2]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
    const file = path.join(dir, 's.jsonl');
    const firstLine = boundary('2026-12-29T00:01:00Z');
    const hit = assistant('m1', '邊界模型', '2026-12-29T00:02:00Z', 10, 20, 30);
    const charAt = Buffer.from(hit, 'utf8').indexOf(Buffer.from('邊', 'utf8'));
    assert.ok(charAt > 0);
    // Absolute offset of the first byte of 邊: firstLine + \n + filler + \n + charAt.
    const fillerLen = firstByteOffset - Buffer.byteLength(firstLine) - 1 - 1 - charAt;
    assert.ok(fillerLen > 0, `filler length ${fillerLen} must be positive`);
    fs.writeFileSync(file, firstLine + '\n' + 'x'.repeat(fillerLen) + '\n' + hit + '\n');
    const r = run([file]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^segment: after_compact$/m);
    assert.match(r.stdout, /^model: 邊界模型$/m);
    assert.match(r.stdout, /^timestamp: 2026-12-29T00:02:00Z$/m);
    assert.match(r.stdout, /^total_input_tokens: 60$/m);
  }
});

test('a last line without a trailing newline is still processed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, boundary('2026-12-29T00:01:00Z') + '\n' + assistant('m1', 'tail-model', '2026-12-29T00:02:00Z', 10, 20, 30));
  const r = run([file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^segment: after_compact$/m);
  assert.match(r.stdout, /^model: tail-model$/m);
  assert.match(r.stdout, /^timestamp: 2026-12-29T00:02:00Z$/m);
  assert.match(r.stdout, /^total_input_tokens: 60$/m);
});

test('the file is read in chunks, never with fs.readFileSync', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, [
    boundary('2026-12-30T00:01:00Z'),
    assistant('m1', 'chunk-model', '2026-12-30T00:02:00Z', 4, 5, 6),
    '',
  ].join('\n'));
  const preload = path.join(dir, 'no-readfile-sync.js');
  // Throw only for the target file: Node's own module loader also uses
  // fs.readFileSync while loading the script, and must keep working.
  fs.writeFileSync(preload, [
    'const target = process.env.MEASURE_USAGE_TARGET;',
    'const orig = require("node:fs").readFileSync;',
    'require("node:fs").readFileSync = function (p, ...rest) {',
    '  if (p === target) throw new Error("readFileSync must not be called for this file");',
    '  return orig.call(this, p, ...rest);',
    '};',
    '',
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--require', preload, SCRIPT, file], {
    encoding: 'utf8',
    env: { ...process.env, MEASURE_USAGE_TARGET: file },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^segment: after_compact$/m);
  assert.match(r.stdout, /^model: chunk-model$/m);
  assert.match(r.stdout, /^total_input_tokens: 15$/m);
});

test('a missing file keeps the original error message and exit code', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const missing = path.join(dir, 'missing.jsonl');
  const r = run([missing]);
  assert.equal(r.status, 2);
  assert.ok(r.stderr.startsWith(`measure-session-usage: no such path: ${missing}\n`), r.stderr);
  assert.equal(r.stdout, '');
});

test('a read error after a successful open exits 2 with "cannot read", not a crash', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-usage-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, `${assistant('m1', 'x-model', '2026-12-30T00:02:00Z', 1, 2, 3)}\n`);
  const preload = path.join(dir, 'eio-readsync.js');
  // Simulate a mid-stream filesystem failure (EIO) only for the target file's fd.
  fs.writeFileSync(preload, [
    'const fs = require("node:fs");',
    'const target = process.env.MEASURE_USAGE_TARGET;',
    'const fds = new Set();',
    'const origOpen = fs.openSync;',
    'fs.openSync = function (p, ...rest) { const fd = origOpen.call(this, p, ...rest); if (p === target) fds.add(fd); return fd; };',
    'const origRead = fs.readSync;',
    'fs.readSync = function (fd, ...rest) {',
    '  if (fds.has(fd)) { const e = new Error("EIO: i/o error, read"); e.code = "EIO"; throw e; }',
    '  return origRead.call(this, fd, ...rest);',
    '};',
    '',
  ].join('\n'));
  const r = spawnSync(process.execPath, ['--require', preload, SCRIPT, file], {
    encoding: 'utf8',
    env: { ...process.env, MEASURE_USAGE_TARGET: file },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stderr, `measure-session-usage: cannot read ${file}: EIO\n`);
  assert.equal(r.stdout, '');
});
