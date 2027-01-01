'use strict';
require('./test-tmp').isolateTmp('prt-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const P = require('./per-request-tokens.js');

const SECRET = 'SECRET-PROMPT-XYZ';
const TOOL = 'TOOL-OUTPUT-SECRET-99';
const ASSIST = 'ASSISTANT-TEXT-SECRET-77';

function writeTranscript(dir, sessionId, lines) {
  const proj = path.join(dir, 'projects', 'proj-a');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, `${sessionId}.jsonl`), lines.join('\n') + '\n');
}

function asst(id, extra) {
  return JSON.stringify(Object.assign({
    type: 'assistant',
    timestamp: '2026-01-02T03:04:05.000Z',
    message: {
      id,
      model: 'claude-sonnet-5',
      content: [{ type: 'text', text: ASSIST }, { type: 'tool_result', output: TOOL }],
      usage: { input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 3 },
    },
  }, extra));
}

test('a duplicate message.id collapses to one row taking max of each count', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  const sid = 'sess-1';
  writeTranscript(dir, sid, [
    JSON.stringify({ type: 'user', message: { content: SECRET } }),
    asst('m1', { message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 10, cache_read_input_tokens: 1, output_tokens: 3 } } }),
    asst('m1', {
      timestamp: '2026-01-02T03:04:09.000Z',
      message: { id: 'm1', model: 'claude-sonnet-5', usage: { input_tokens: 8, cache_read_input_tokens: 6, output_tokens: 2 } },
    }),
  ]);
  const rows = P.collect(dir, sid);
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0], {
    model: 'claude-sonnet-5',
    ts: Date.parse('2026-01-02T03:04:09.000Z') / 1000,
    input_tokens: 10,
    cached_input_tokens: 6,
    output_tokens: 3,
    stream: true,
  });
});

test('b missing usage is null not zero; missing output_tokens is only that field', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  const sid = 'sess-b';
  writeTranscript(dir, sid, [
    JSON.stringify({ type: 'assistant', timestamp: '2026-01-02T00:00:00.000Z', message: { id: 'bare', model: 'm' } }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-02T00:00:01.000Z',
      message: { id: 'partial', model: 'm', usage: { input_tokens: 5, cache_read_input_tokens: 1 } },
    }),
  ]);
  const rows = P.collect(dir, sid);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].input_tokens, null);
  assert.strictEqual(rows[0].cached_input_tokens, null);
  assert.strictEqual(rows[0].output_tokens, null);
  assert.ok(!Object.values(rows[0]).includes(0));
  assert.deepStrictEqual(
    [rows[1].input_tokens, rows[1].cached_input_tokens, rows[1].output_tokens],
    [5, 1, null],
  );
});

test('c serialized output never contains prompt, tool, or assistant text and has six keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  const sid = 'sess-c';
  writeTranscript(dir, sid, [
    JSON.stringify({ type: 'user', message: { content: SECRET } }),
    asst('m9'),
  ]);
  const rows = P.collect(dir, sid);
  const dumped = JSON.stringify(rows);
  assert.ok(!dumped.includes(SECRET));
  assert.ok(!dumped.includes(TOOL));
  assert.ok(!dumped.includes(ASSIST));
  for (const row of rows) {
    assert.deepStrictEqual(Object.keys(row), P.KEYS);
  }
});

test('d illegal session id and missing file return null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  assert.strictEqual(P.collect(dir, '../etc/passwd'), null);
  assert.strictEqual(P.collect(dir, ''), null);
  assert.strictEqual(P.collect(dir, 'ok-session'), null);
  const cli = spawnSync(process.execPath, [
    path.join(__dirname, 'per-request-tokens.js'),
    '--config-dir', dir,
    '--session', 'nope/../../x',
  ], { encoding: 'utf8' });
  assert.strictEqual(cli.status, 0);
  assert.strictEqual(cli.stdout.trim(), 'null');
});

test('e synthetic model lines are skipped', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  const sid = 'sess-e';
  writeTranscript(dir, sid, [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-02T00:00:00.000Z',
      message: { id: 'syn', model: '<synthetic>', usage: { input_tokens: 9, output_tokens: 9, cache_read_input_tokens: 9 } },
    }),
    asst('real'),
  ]);
  const rows = P.collect(dir, sid);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].model, 'claude-sonnet-5');
  assert.ok(!JSON.stringify(rows).includes('synthetic'));
});

test('f illegal model string becomes null and the row is kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prt-'));
  const sid = 'sess-f';
  writeTranscript(dir, sid, [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-02T00:00:02.000Z',
      message: { id: 'badm', model: 'has space', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0 } },
    }),
  ]);
  const rows = P.collect(dir, sid);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].model, null);
  assert.strictEqual(rows[0].input_tokens, 1);
  assert.strictEqual(rows[0].stream, true);
});
