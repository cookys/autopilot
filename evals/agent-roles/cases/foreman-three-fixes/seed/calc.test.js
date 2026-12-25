'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { median, slugify, chunk } = require('./calc.js');

test('median 兩位數不落字串排序', () => {
  assert.strictEqual(median([1, 10, 2]), 2);
});

test('slugify 連續空白合成一個 dash', () => {
  assert.strictEqual(slugify('Hello  World'), 'hello-world');
});

test('slugify 單字照常', () => {
  assert.strictEqual(slugify('Alfa'), 'alfa');
});

test('chunk 依序不重疊', () => {
  assert.deepStrictEqual(chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]]);
});
