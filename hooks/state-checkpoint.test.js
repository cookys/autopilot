/**
 * L1 unit tests for state-checkpoint-lib.js pure helpers.
 *
 * Run: node --test hooks/state-checkpoint.test.js
 *      (also runs as part of `bash hooks/tests/run.sh`)
 */

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  truncateUtf8Safe,
  renderContentBlocks,
  extractTurn,
  parseTranscriptText,
  buildTranscriptTail,
  emitFailure,
  selectFailureCounter,
  PER_TURN_BUDGET,
  THINKING_BLOCK_CAP,
  FAILURE_COUNTER_STALE_MS,
} = require('./state-checkpoint-lib.js');

// ──────────────── truncateUtf8Safe ────────────────

test('truncateUtf8Safe: no-op when input within budget', () => {
  const r = truncateUtf8Safe('hello', 10);
  assert.equal(r.text, 'hello');
  assert.equal(r.truncated, false);
  assert.equal(r.originalBytes, 5);
});

test('truncateUtf8Safe: cuts at UTF-8 codepoint boundary', () => {
  // 你=E4BDA0 (3B), 好=E5A5BD (3B), 世=E4B896 (3B), 界=E7958C (3B) → 12 bytes total
  // maxBytes=5 means we can fit only 你 (3 bytes); 好's 1st continuation byte at index 3 would overflow.
  const r = truncateUtf8Safe('你好世界', 5);
  assert.equal(r.text, '你');
  assert.equal(r.truncated, true);
  assert.equal(r.originalBytes, 12);
});

test('truncateUtf8Safe: legitimate U+FFFD survives (no replacement-char strip)', () => {
  const input = 'valid � text';   // U+FFFD is 3 bytes; total ~14B
  const r = truncateUtf8Safe(input, 100);
  assert.equal(r.text, input);
  assert.equal(r.truncated, false);
});

test('truncateUtf8Safe: handles ASCII-only fast path', () => {
  const r = truncateUtf8Safe('a'.repeat(100), 50);
  assert.equal(r.text.length, 50);
  assert.equal(r.truncated, true);
});

// ──────────────── renderContentBlocks ────────────────

test('renderContentBlocks: text block returns its text', () => {
  assert.equal(renderContentBlocks([{ type: 'text', text: 'hi' }]), 'hi');
});

test('renderContentBlocks: thinking block wrapped + capped at THINKING_BLOCK_CAP', () => {
  const big = 'X'.repeat(THINKING_BLOCK_CAP + 100);
  const out = renderContentBlocks([{ type: 'thinking', thinking: big }]);
  assert.match(out, /^<thinking>X{1,}\[\.\.\.thinking truncated\]<\/thinking>$/);
});

test('renderContentBlocks: tool_use surfaces name', () => {
  assert.equal(renderContentBlocks([{ type: 'tool_use', name: 'Bash' }]), '[tool_use: Bash(...)]');
});

test('renderContentBlocks: tool_result shows byte size for string content', () => {
  assert.equal(renderContentBlocks([{ type: 'tool_result', content: 'abc' }]), '[tool_result: 3B]');
});

test('renderContentBlocks: tool_result shows JSON size for array content', () => {
  const arr = [{ type: 'text', text: 'x' }];
  const expected = JSON.stringify(arr).length;
  assert.equal(renderContentBlocks([{ type: 'tool_result', content: arr }]), `[tool_result: ${expected}B]`);
});

test('renderContentBlocks: image block', () => {
  assert.equal(renderContentBlocks([{ type: 'image', source: { type: 'base64' } }]), '[image]');
});

test('renderContentBlocks: unknown block type still rendered (no throw)', () => {
  assert.equal(renderContentBlocks([{ type: 'future_thing' }]), '[future_thing]');
});

test('renderContentBlocks: null / non-object blocks are skipped', () => {
  assert.equal(renderContentBlocks([null, undefined, 'string', { type: 'text', text: 'kept' }]), 'kept');
});

// ──────────────── extractTurn ────────────────

test('extractTurn: string content turn', () => {
  const t = extractTurn({ type: 'user', timestamp: 'T1', message: { content: 'hello' } });
  assert.deepEqual(t, { role: 'user', text: 'hello', timestamp: 'T1' });
});

test('extractTurn: array content turn → renders via renderContentBlocks', () => {
  const t = extractTurn({
    type: 'assistant',
    timestamp: 'T2',
    message: { content: [{ type: 'text', text: 'a' }, { type: 'tool_use', name: 'Read' }] },
  });
  assert.equal(t.text, 'a\n[tool_use: Read(...)]');
});

test('extractTurn: returns null when message absent', () => {
  assert.equal(extractTurn({ type: 'user' }), null);
});

test('extractTurn: unknown content shape → JSON stub', () => {
  const t = extractTurn({ type: 'assistant', message: { content: { weird: true } } });
  assert.match(t.text, /\[non-standard content/);
});

// ──────────────── parseTranscriptText ────────────────

test('parseTranscriptText: filters non user/assistant records', () => {
  const text = [
    JSON.stringify({ type: 'permission-mode' }),
    JSON.stringify({ type: 'user', message: { content: 'a' } }),
    JSON.stringify({ type: 'file-history-snapshot' }),
    JSON.stringify({ type: 'assistant', message: { content: 'b' } }),
  ].join('\n');
  const r = parseTranscriptText(text);
  assert.equal(r.turns.length, 2);
  assert.equal(r.filteredOut, 2);
  assert.equal(r.errors, 0);
});

test('parseTranscriptText: CRLF tolerated', () => {
  const text = [
    JSON.stringify({ type: 'user', message: { content: 'a' } }),
    JSON.stringify({ type: 'user', message: { content: 'b' } }),
  ].join('\r\n');
  const r = parseTranscriptText(text);
  assert.equal(r.turns.length, 2);
});

test('parseTranscriptText: malformed JSON line counted in errors but parsing continues', () => {
  const text = [
    JSON.stringify({ type: 'user', message: { content: 'a' } }),
    '{not valid json',
    JSON.stringify({ type: 'user', message: { content: 'b' } }),
  ].join('\n');
  const r = parseTranscriptText(text);
  assert.equal(r.turns.length, 2);
  assert.equal(r.errors, 1);
});

test('parseTranscriptText: empty input → 0 turns', () => {
  const r = parseTranscriptText('');
  assert.equal(r.turns.length, 0);
  assert.equal(r.totalRecords, 0);
});

// ──────────────── buildTranscriptTail ────────────────

test('buildTranscriptTail: empty turns → empty body', () => {
  const r = buildTranscriptTail([]);
  assert.equal(r.body, '');
  assert.equal(r.metadata.kept, 0);
});

test('buildTranscriptTail: newest turn exempt from PER_TURN_BUDGET', () => {
  // Single big newest turn (3000 bytes) should be preserved verbatim, not truncated.
  const bigText = 'X'.repeat(3000);
  const turns = [{ role: 'user', text: bigText, timestamp: 'T' }];
  const r = buildTranscriptTail(turns, { tailN: 20, byteCap: 8192 });
  assert.ok(r.body.includes(bigText), 'newest turn body present verbatim');
  assert.ok(!r.body.includes('turn truncated'), 'no per-turn-truncate marker on newest');
});

test('buildTranscriptTail: older turn over PER_TURN_BUDGET gets truncated', () => {
  const big = 'Y'.repeat(PER_TURN_BUDGET + 500);
  const turns = [
    { role: 'user', text: big, timestamp: 'T1' },        // older — should be truncated
    { role: 'assistant', text: 'small', timestamp: 'T2' }, // newest
  ];
  const r = buildTranscriptTail(turns);
  assert.ok(r.body.includes('turn truncated'), 'older turn flagged truncated');
  assert.ok(r.body.includes('small'), 'newest still verbatim');
});

test('buildTranscriptTail: respects tailN slicing', () => {
  const turns = Array.from({ length: 50 }, (_, i) => ({
    role: 'user', text: `turn ${i}`, timestamp: `T${i}`,
  }));
  const r = buildTranscriptTail(turns, { tailN: 5, byteCap: 100000 });
  assert.equal(r.metadata.kept, 5);
  assert.ok(r.body.includes('turn 49'));
  assert.ok(!r.body.includes('turn 44'));
});

// ──────────────── emitFailure ────────────────

test('emitFailure: returns failure message with reason + lastStep', () => {
  const msg = emitFailure('test reason', 'unit step');
  assert.match(msg, /## Transcript Tail: FAILED/);
  assert.match(msg, /Reason: test reason/);
  assert.match(msg, /Last successful step: unit step/);
});

test('emitFailure: optional stderr-like sink receives diag line', () => {
  const captured = [];
  const sink = { write(s) { captured.push(s); } };
  emitFailure('r', 's', '', sink);
  assert.equal(captured.length, 1);
  assert.match(captured[0], /\[state-checkpoint\] r at "s"/);
});

test('emitFailure: extraDetail included when provided', () => {
  const msg = emitFailure('r', 's', 'extra info');
  assert.match(msg, /Detail: extra info/);
});

// ──────────────── selectFailureCounter ────────────────

const NOW = 1_700_000_000_000;

test('selectFailureCounter: empty list → current null, no stale', () => {
  const r = selectFailureCounter([], NOW);
  assert.equal(r.current, null);
  assert.deepEqual(r.stale, []);
});

test('selectFailureCounter: picks freshest among fresh files', () => {
  const files = [
    { name: '.failure_count_a', mtimeMs: NOW - 1000 },
    { name: '.failure_count_b', mtimeMs: NOW - 50 },   // freshest
    { name: '.failure_count_c', mtimeMs: NOW - 5000 },
  ];
  const r = selectFailureCounter(files, NOW);
  assert.equal(r.current, '.failure_count_b');
  assert.deepEqual(r.stale, []);
});

test('selectFailureCounter: files older than staleMs go to stale, not current', () => {
  const files = [
    { name: '.failure_count_old', mtimeMs: NOW - (FAILURE_COUNTER_STALE_MS + 1000) },
    { name: '.failure_count_fresh', mtimeMs: NOW - 1000 },
  ];
  const r = selectFailureCounter(files, NOW);
  assert.equal(r.current, '.failure_count_fresh');
  assert.deepEqual(r.stale, ['.failure_count_old']);
});

test('selectFailureCounter: all stale → current null, all listed stale', () => {
  const files = [
    { name: '.failure_count_x', mtimeMs: NOW - (FAILURE_COUNTER_STALE_MS + 1) },
    { name: '.failure_count_y', mtimeMs: NOW - (FAILURE_COUNTER_STALE_MS + 99999) },
  ];
  const r = selectFailureCounter(files, NOW);
  assert.equal(r.current, null);
  assert.equal(r.stale.length, 2);
});

test('selectFailureCounter: staleMs override honored', () => {
  const files = [{ name: '.failure_count_a', mtimeMs: NOW - 2000 }];
  // 2s age with a 1s stale window → orphan
  const r = selectFailureCounter(files, NOW, 1000);
  assert.equal(r.current, null);
  assert.deepEqual(r.stale, ['.failure_count_a']);
});

test('selectFailureCounter: boundary — exactly staleMs old counts as fresh', () => {
  // age == staleMs is NOT > staleMs, so it stays current
  const files = [{ name: '.failure_count_a', mtimeMs: NOW - FAILURE_COUNTER_STALE_MS }];
  const r = selectFailureCounter(files, NOW);
  assert.equal(r.current, '.failure_count_a');
  assert.deepEqual(r.stale, []);
});

test('streaming seven-byte chunks match the original whole-text parser', () => {
  const lib = require('./state-checkpoint-lib');
  const row = (type, content) => JSON.stringify({type, message: {content}});
  const source = [row('user', '你好世界'), '{bad', row('system', 'ignore'), row('assistant', [{type:'tool_use', name:'Bash'}]), row('user', 'x'.repeat(lib.MAX_LINE_BYTES + 1)), row('user', '終')].join('\r\n').replace('{bad\r\n', '{bad\r');
  for (const input of ['', source]) {
    const expected = { turns: [], totalRecords: 0, filteredOut: 0, oversizeSkipped: 0, errors: 0 };
    for (const line of input.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
      if (!line.trim()) continue;
      if (Buffer.byteLength(line) > lib.MAX_LINE_BYTES) { expected.oversizeSkipped++; continue; }
      expected.totalRecords++;
      let rec; try { rec = JSON.parse(line); } catch { expected.errors++; continue; }
      if (rec.type !== 'user' && rec.type !== 'assistant') { expected.filteredOut++; continue; }
      const turn = lib.extractTurn(rec); if (turn) expected.turns.push(turn);
    }
    const scanner = lib.createTranscriptScanner();
    const bytes = Buffer.from(input);
    for (let i = 0; i < bytes.length; i += 7) scanner.write(bytes.subarray(i, i + 7));
    const { totalTurns, inbound, ...actual } = scanner.finish();
    assert.deepStrictEqual(actual, expected);
    assert.deepStrictEqual(lib.parseTranscriptText(input), expected);
    assert.equal(totalTurns, expected.turns.length);
    assert.deepStrictEqual(inbound, lib.extractUnansweredChannels(input));
    const bounded = lib.createTranscriptScanner({tailN: 1});
    bounded.write(bytes);
    const selected = bounded.finish();
    assert.deepStrictEqual(lib.buildTranscriptTail(lib.dropToolNoise(selected.turns), {tailN: 1}), lib.buildTranscriptTail(lib.dropToolNoise(expected.turns), {tailN: 1}));
  }
});
