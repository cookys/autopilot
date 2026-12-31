#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const {
  DEFAULT_STDIN_MAX_BYTES,
  DEFAULT_FILE_MAX_BYTES,
  DEFAULT_INPUT_TOKEN_CEILING,
  stdinMaxBytes,
  fileMaxBytes,
  fileFallbackEnabled,
  inputTokenCeiling,
  encodeUserLine,
  preparePrompt,
} = require('./agy-stream-json');

const BIG_DIGITS = '9'.repeat(400);

test('stdinMaxBytes: default and positive-integer overrides', () => {
  assert.strictEqual(DEFAULT_STDIN_MAX_BYTES, 170000);
  assert.strictEqual(stdinMaxBytes({}), 170000);
  assert.strictEqual(stdinMaxBytes({ AUTOPILOT_AGY_STDIN_MAX_BYTES: '250000' }), 250000);
  assert.strictEqual(stdinMaxBytes({ AUTOPILOT_AGY_STDIN_MAX_BYTES: '42' }), 42);
  for (const bad of ['0', '-1', 'abc', '', '001', ' 1.5 ', BIG_DIGITS]) {
    assert.strictEqual(
      stdinMaxBytes({ AUTOPILOT_AGY_STDIN_MAX_BYTES: bad }),
      DEFAULT_STDIN_MAX_BYTES,
      `override ${JSON.stringify(bad)} should fall back to default`,
    );
  }
});

test('fileMaxBytes: default and positive-integer overrides', () => {
  assert.strictEqual(DEFAULT_FILE_MAX_BYTES, 2 * 1024 * 1024);
  assert.strictEqual(fileMaxBytes({}), DEFAULT_FILE_MAX_BYTES);
  assert.strictEqual(fileMaxBytes({ AUTOPILOT_AGY_FILE_MAX_BYTES: '12345' }), 12345);
  for (const bad of ['0', '-1', 'abc', '', '001', BIG_DIGITS]) {
    assert.strictEqual(
      fileMaxBytes({ AUTOPILOT_AGY_FILE_MAX_BYTES: bad }),
      DEFAULT_FILE_MAX_BYTES,
      `override ${JSON.stringify(bad)} should fall back to default`,
    );
  }
});

test('inputTokenCeiling: default and positive-integer overrides', () => {
  assert.strictEqual(DEFAULT_INPUT_TOKEN_CEILING, 95000);
  assert.strictEqual(inputTokenCeiling({}), 95000);
  assert.strictEqual(inputTokenCeiling({ AUTOPILOT_AGY_INPUT_TOKEN_CEILING: '120000' }), 120000);
  for (const bad of ['0', '-1', 'abc', '', '001', BIG_DIGITS]) {
    assert.strictEqual(
      inputTokenCeiling({ AUTOPILOT_AGY_INPUT_TOKEN_CEILING: bad }),
      DEFAULT_INPUT_TOKEN_CEILING,
      `override ${JSON.stringify(bad)} should fall back to default`,
    );
  }
});

test('fileFallbackEnabled: defaults on, recognized false values off', () => {
  assert.strictEqual(fileFallbackEnabled({}), true);
  for (const off of ['0', 'false', 'no', 'off', 'FALSE', ' Off ', '  NO  ', '0']) {
    assert.strictEqual(
      fileFallbackEnabled({ AUTOPILOT_AGY_FILE_FALLBACK: off }),
      false,
      `${JSON.stringify(off)} should disable fallback`,
    );
  }
  for (const on of ['1', 'true', 'yes', 'anything', '']) {
    assert.strictEqual(
      fileFallbackEnabled({ AUTOPILOT_AGY_FILE_FALLBACK: on }),
      true,
      `${JSON.stringify(on)} should keep fallback enabled`,
    );
  }
});

test('encodeUserLine: exact wire shape and JSON escaping', () => {
  const line = encodeUserLine('hello');
  assert.strictEqual(line, '{"event":"user","message":{"content":"hello"}}\n');

  const prompt = 'say "hi"\nnext line\tbackslash \\ slash /';
  const encoded = encodeUserLine(prompt);
  assert.ok(encoded.endsWith('\n'));
  assert.strictEqual(encoded.indexOf('\n'), encoded.length - 1, 'only the trailing newline is literal');
  const parsed = JSON.parse(encoded);
  assert.deepStrictEqual(parsed, { event: 'user', message: { content: prompt } });
  assert.strictEqual(parsed.message.content, prompt);
});

test('preparePrompt: short prompt stays inline', () => {
  const prep = preparePrompt('hello world', { env: {} });
  assert.strictEqual(prep.ok, true);
  assert.strictEqual(prep.mode, 'inline');
  assert.strictEqual(prep.filePath, null);
  assert.strictEqual(prep.line, encodeUserLine('hello world'));
});

test('preparePrompt: over stdin ceiling with fallback disabled is refused', () => {
  const prep = preparePrompt('x'.repeat(200), {
    env: { AUTOPILOT_AGY_STDIN_MAX_BYTES: '50', AUTOPILOT_AGY_FILE_FALLBACK: '0' },
  });
  assert.strictEqual(prep.ok, false);
  assert.strictEqual(prep.code, 3);
  assert.strictEqual(prep.reason, 'agy_stdin_ceiling');
});

test('preparePrompt: over stdin ceiling with fallback enabled writes file in cwd', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stream-json-test-'));
  try {
    const prompt = 'y'.repeat(200);
    const prep = preparePrompt(prompt, {
      cwd: dir,
      env: { AUTOPILOT_AGY_STDIN_MAX_BYTES: '50' },
    });
    assert.strictEqual(prep.ok, true);
    assert.strictEqual(prep.mode, 'file');
    assert.ok(prep.filePath);
    assert.strictEqual(path.dirname(prep.filePath), dir);
    assert.strictEqual(fs.readFileSync(prep.filePath, 'utf8'), prompt);
    assert.strictEqual(JSON.parse(prep.line).event, 'user');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preparePrompt: over file ceiling is refused with agy_file_ceiling', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stream-json-test-'));
  try {
    const prep = preparePrompt('z'.repeat(200), {
      cwd: dir,
      env: {
        AUTOPILOT_AGY_STDIN_MAX_BYTES: '50',
        AUTOPILOT_AGY_FILE_MAX_BYTES: '100',
      },
    });
    assert.strictEqual(prep.ok, false);
    assert.strictEqual(prep.code, 3);
    assert.strictEqual(prep.reason, 'agy_file_ceiling');
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
