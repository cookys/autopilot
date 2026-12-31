'use strict';
require('./test-tmp').isolateTmp('tt-');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { collect } = require('./transcript-truncation');

function makeConfig(lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trunc-test-'));
  const proj = path.join(root, 'projects', 'proj1');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return root;
}

const asst = (id, stop) => ({ type: 'assistant', message: { id, stop_reason: stop } });

test('no max_tokens turn => false, count 0', () => {
  const root = makeConfig([asst('m1', 'end_turn'), asst('m2', 'tool_use')]);
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: false, output_truncation_count: 0 });
});

test('one max_tokens turn => true, count 1', () => {
  const root = makeConfig([asst('m1', 'end_turn'), asst('m2', 'max_tokens')]);
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: true, output_truncation_count: 1 });
});

test('duplicate streaming rows for one message count once', () => {
  const root = makeConfig([asst('m1', 'max_tokens'), asst('m1', 'max_tokens'), asst('m2', 'end_turn')]);
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: true, output_truncation_count: 1 });
});

test('two distinct max_tokens messages => count 2', () => {
  const root = makeConfig([asst('m1', 'max_tokens'), asst('m2', 'max_tokens')]);
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: true, output_truncation_count: 2 });
});

test('missing transcript => null / null', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trunc-test-'));
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: null, output_truncation_count: null });
});

test('bad lines and non-assistant rows are skipped, not unreadable', () => {
  const root = makeConfig([{ type: 'user', message: { stop_reason: 'max_tokens' } }, asst('m1', 'end_turn')]);
  fs.appendFileSync(path.join(root, 'projects', 'proj1', 'sess1.jsonl'), 'not json\n');
  assert.deepEqual(collect(root, 'sess1'), { output_truncated: false, output_truncation_count: 0 });
});
