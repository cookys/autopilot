#!/usr/bin/env node
'use strict';
// notRunLine wording (Fleet-Task 01MBA0ZR5DFSPVVFC405NG7ATR): a nested bwrap refused by the
// kernel must read as "the test itself opened a second isolation layer and that layer was
// blocked", not as "the host cannot run bwrap at all". Every bwrap wording NOT_RUN_LINES knows
// as a namespace-permission refusal gets that note; a bwrap error that is not one does not.
const test = require('node:test');
const assert = require('assert');
const { notRunLine } = require('./tip-verify-verdict.js');

const PREFIX = 'bwrap 開不了隔離，多半是驗收已在隔離裡、測試自己又包一層，測試沒有跑；';

test('nested bwrap refusal: prefixed line keeps the original wording', () => {
  const out = 'bwrap: No permissions to create a new namespace: Operation not permitted';
  const got = notRunLine(out);
  assert.ok(got.includes('又包一層'), 'result says the test opened its own isolation layer');
  assert.ok(got.includes(out), 'result keeps the original bwrap line');
  assert.ok(got.startsWith(PREFIX), 'prefix comes first');
});

test('namespace refusal: Creating new namespace failed gets the same explanation', () => {
  const out = 'bwrap: Creating new namespace failed: Operation not permitted';
  const got = notRunLine(out);
  assert.ok(got.startsWith(PREFIX), 'prefix comes first');
  assert.ok(got.includes(out), 'result keeps the original bwrap line');
  assert.strictEqual(got, PREFIX + out, 'exactly the note plus the original line');
});

test('namespace refusal: setting up uid map gets the same explanation', () => {
  const out = 'bwrap: setting up uid map: Permission denied';
  const got = notRunLine(out);
  assert.ok(got.startsWith(PREFIX), 'prefix comes first');
  assert.ok(got.includes(out), 'result keeps the original bwrap line');
  assert.strictEqual(got, PREFIX + out, 'exactly the note plus the original line');
});

test('a bwrap error that is not a namespace refusal: no explanation', () => {
  const out = "bwrap: Can't open /nonexistent/file: No such file or directory";
  const got = notRunLine(out);
  assert.ok(!got.includes('又包一層'), 'no nested-isolation explanation for an unrelated bwrap error');
  assert.strictEqual(got, '', 'an unrelated bwrap error is not a not-run line at all');
});

test('a red test run: no not-run line', () => {
  assert.strictEqual(notRunLine('not ok 1 - it works\n  ---\n    failureType: testCode\n  ...\n1..1\n'), '');
});
