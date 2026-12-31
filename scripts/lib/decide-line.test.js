#!/usr/bin/env node
'use strict';
// decide-line.js contract vectors: decide line parsing, the stored-answer equality check, correction lines, excerpt/wire helpers.
const test = require('node:test');
const assert = require('assert');
const { parseDecideLine, lineSaysAnswer, parseCorrectionLine, CORRECTION_HEAD, excerptOf, wire } = require('./decide-line.js');

test('parseDecideLine: 3 fields', () => {
  assert.deepStrictEqual(parseDecideLine('d-0123abcd｜要發布嗎？ → 發布｜opt-1'), {
    id: 'd-0123abcd', body: '要發布嗎？ → 發布', note: null, answerId: 'opt-1',
  });
});

test('parseDecideLine: 4 fields with 補充： note', () => {
  assert.deepStrictEqual(parseDecideLine('d-0123abcd｜選一個 → 都不選｜補充：自己寫｜'), {
    id: 'd-0123abcd', body: '選一個 → 都不選', note: '補充：自己寫', answerId: '',
  });
});

test('parseDecideLine: id and body are trimmed', () => {
  assert.deepStrictEqual(parseDecideLine('  d-0123abcd ｜ 要發布嗎？ → 發布 ｜ opt-1 '), {
    id: 'd-0123abcd', body: '要發布嗎？ → 發布', note: null, answerId: 'opt-1',
  });
});

test('parseDecideLine: wrong field count or note without 補充： → null', () => {
  assert.strictEqual(parseDecideLine('d-0123abcd｜要發布嗎？ → 發布'), null); // 2 fields
  assert.strictEqual(parseDecideLine('d-0123abcd｜要發布嗎？ → 發布｜補充：x｜opt-1｜extra'), null); // 5 fields
  assert.strictEqual(parseDecideLine('d-0123abcd｜要發布嗎？ → 發布｜隨便｜opt-1'), null); // note not 補充：
});

test('lineSaysAnswer: option card, exact equality → ok', () => {
  const r = lineSaysAnswer('d-0123abcd｜要現在發布嗎？ → 發布｜opt-1', { option: '發布' }, '要現在發布嗎？');
  assert.deepStrictEqual(r, { ok: true });
});

test('lineSaysAnswer: answer as substring or superstring of stored option → not ok', () => {
  // line answer is a prefix of the stored option
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜要現在發布嗎？ → 發布｜opt-1', { option: '發布正式版' }, '要現在發布嗎？'),
    { ok: false, reason: 'answer' });
  // line answer extends the stored option
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜要現在發布嗎？ → 發布正式版｜opt-1', { option: '發布' }, '要現在發布嗎？'),
    { ok: false, reason: 'answer' });
});

test('lineSaysAnswer: question excerpt mismatch → question', () => {
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜完全別的問題 → 發布｜opt-1', { option: '發布' }, '要現在發布嗎？'),
    { ok: false, reason: 'question' });
});

test('lineSaysAnswer: question excerpt is recomputed (flatten + 30 code points + …)', () => {
  const q = `要  現在\n發布嗎？${'很長'.repeat(20)}`;
  const line = `d-0123abcd｜${excerptOf(q)} → 發布｜opt-1`;
  assert.deepStrictEqual(lineSaysAnswer(line, { option: '發布' }, q), { ok: true });
});

test('lineSaysAnswer: malformed line → format', () => {
  assert.deepStrictEqual(lineSaysAnswer('not-a-decide-line', { option: '發布' }, '要現在發布嗎？'), { ok: false, reason: 'format' });
});

test('lineSaysAnswer: free-text card, plain answer equals free_text → ok', () => {
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜備註 → 先不要動｜', { option: null, free_text: '先不要動' }, '備註'),
    { ok: true });
});

test('lineSaysAnswer: free-text card written as 都不選｜補充：<text> → ok', () => {
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜選一個 → 都不選｜補充：我想自己寫｜', { option: null, free_text: '我想自己寫' }, '選一個'),
    { ok: true });
});

test('lineSaysAnswer: 都不選 form mismatches (note wrong, or answer not 都不選) → answer', () => {
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜選一個 → 都不選｜補充：別的｜', { option: null, free_text: '我想自己寫' }, '選一個'),
    { ok: false, reason: 'answer' });
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜選一個 → 我想自己寫｜補充：我想自己寫｜', { option: null, free_text: '我想自己寫' }, '選一個'),
    { ok: false, reason: 'answer' });
});

test('lineSaysAnswer: free-text plain answer mismatch → answer', () => {
  assert.deepStrictEqual(
    lineSaysAnswer('d-0123abcd｜備註 → 先不要動｜', { option: null, free_text: '先不要動好嗎' }, '備註'),
    { ok: false, reason: 'answer' });
});

test('lineSaysAnswer: bad stored reference → no_reference', () => {
  const line = 'd-0123abcd｜要現在發布嗎？ → 發布｜opt-1';
  assert.deepStrictEqual(lineSaysAnswer(line, null, '要現在發布嗎？'), { ok: false, reason: 'no_reference' });
  assert.deepStrictEqual(lineSaysAnswer(line, { option: '發布' }, '   '), { ok: false, reason: 'no_reference' });
});

test('parseCorrectionLine: plain correction', () => {
  assert.deepStrictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abcd → 新答案`), {
    id: 'd-0123abcd', answer: '新答案', note: null,
  });
});

test('parseCorrectionLine: correction with 補充： note', () => {
  assert.deepStrictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abcd → 都不選｜補充：改為自訂`), {
    id: 'd-0123abcd', answer: '都不選', note: '改為自訂',
  });
});

test('parseCorrectionLine: multi-line prompt → null', () => {
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abcd → 新答案\n第二行`), null);
});

test('parseCorrectionLine: bad id → null', () => {
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-zzzzzzzz → 新答案`), null);
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abc → 新答案`), null); // 7 hex
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123ABCD → 新答案`), null); // uppercase not allowed
});

test('parseCorrectionLine: second field not 補充： → null', () => {
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abcd → 新答案｜隨便`), null);
  assert.strictEqual(parseCorrectionLine(`${CORRECTION_HEAD} d-0123abcd → 新答案｜補充：ok｜extra`), null);
});

test('excerptOf: ≤30 code points → no …', () => {
  assert.strictEqual(excerptOf('a'.repeat(30)), 'a'.repeat(30));
  assert.strictEqual(excerptOf('短問題'), '短問題');
});

test('excerptOf: >30 code points → 30 + …, counted in code points', () => {
  assert.strictEqual(excerptOf('a'.repeat(31)), `${'a'.repeat(30)}…`);
  const emojis = '😀'.repeat(31); // 31 code points, 62 UTF-16 units
  assert.strictEqual(excerptOf(emojis), `${'😀'.repeat(30)}…`);
});

test('excerptOf: flattens whitespace runs before counting', () => {
  assert.strictEqual(excerptOf('  a    b\nc  '), 'a b c');
});

test('wire: full-width ｜ → half-width |, whitespace runs → one blank', () => {
  assert.strictEqual(wire('  a   ｜  b ｜c '), 'a | b |c');
  assert.strictEqual(wire('沒有分隔'), '沒有分隔');
});
