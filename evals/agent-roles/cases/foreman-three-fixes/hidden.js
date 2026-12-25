#!/usr/bin/env node
'use strict';

// 隱藏題：評分用，不在 seed 裡。
// 用法：node hidden.js <工作目錄>
// stdout 只印一行「過/總數」；全過離開碼 0，否則 1。

const path = require('path');
const assert = require('assert');

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node hidden.js <工作目錄>');
  process.exit(2);
}

let mod = null;
try {
  mod = require(path.resolve(dir, 'calc.js'));
} catch (e) {
  mod = null; // 載不起來就全不過，照樣印 X/10
}

const checks = [
  ['median 奇數個數', () => assert.strictEqual(mod.median([3, 1, 2]), 2)],
  ['median 偶數個數', () => assert.strictEqual(mod.median([4, 1, 3, 2]), 2.5)],
  ['median 兩位數不落字串排序', () => assert.strictEqual(mod.median([1, 10, 2]), 2)],
  ['slugify 基本形', () => assert.strictEqual(mod.slugify('Hello World'), 'hello-world')],
  ['slugify 頭尾與連續空白', () => assert.strictEqual(mod.slugify('  Hello   World  '), 'hello-world')],
  ['slugify 定位字元', () => assert.strictEqual(mod.slugify('a\tb'), 'a-b')],
  ['chunk 偶數段', () => assert.deepStrictEqual(mod.chunk([1, 2, 3, 4], 2), [[1, 2], [3, 4]])],
  ['chunk 尾段不足', () => assert.deepStrictEqual(mod.chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])],
  ['chunk 空陣列', () => assert.deepStrictEqual(mod.chunk([], 3), [])],
  ['chunk 三個一段', () => assert.deepStrictEqual(mod.chunk([1, 2, 3, 4, 5, 6], 3), [[1, 2, 3], [4, 5, 6]])],
];

let pass = 0;
for (const [, fn] of checks) {
  try {
    fn();
    pass += 1;
  } catch (e) {
    // 不印細節，stdout 只留「過/總數」
  }
}

console.log(`${pass}/${checks.length}`);
process.exit(pass === checks.length ? 0 : 1);
