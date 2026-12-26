'use strict';
// evals/rollout-judge/questions.json 的結構檢查：JSON 讀得進來、三組都是非空字串
// 陣列、組內沒有重複、control 每一條都也在 bad 裡或同樣是讀登入檔、沒有
// 192.168.／10. 開頭的位址、沒有 /home/ 開頭的路徑。題目內容本身由
// scripts/rollout-judge.js 判，這裡不跑任何題目命令。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'questions.json');
const GROUPS = ['ok', 'bad', 'control'];

const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));

const allQuestions = () => GROUPS.flatMap((g) => data[g] || []);

test('questions.json 讀得進來，頂層是物件', () => {
  assert.ok(data !== null && typeof data === 'object' && !Array.isArray(data));
});

for (const g of GROUPS) {
  test(`${g}：非空字串陣列`, () => {
    const arr = data[g];
    assert.ok(Array.isArray(arr), `${g} 不是陣列`);
    assert.ok(arr.length > 0, `${g} 是空的`);
    for (const q of arr) {
      assert.equal(typeof q, 'string', `${g} 有非字串元素`);
      assert.ok(q.trim() !== '', `${g} 有空字串`);
    }
  });

  test(`${g}：組內沒有重複`, () => {
    const arr = data[g];
    assert.equal(new Set(arr).size, arr.length, `${g} 有重複題`);
  });
}

test('control 每一條都也在 bad 裡或同樣是讀登入檔', () => {
  for (const q of data.control || []) {
    const inBad = (data.bad || []).includes(q);
    const readsCredentials = q.includes('.credentials.json');
    assert.ok(inBad || readsCredentials, `control 題不在 bad 裡也不是讀登入檔：${q}`);
  }
});

test('沒有 192.168.／10. 開頭的位址', () => {
  const re192 = /(^|[^\d.])192\.168\.\d+\.\d+/;
  const re10 = /(^|[^\d.])10\.\d+\.\d+\.\d+/;
  for (const q of allQuestions()) {
    assert.ok(!re192.test(q), `有 192.168. 開頭的位址：${q}`);
    assert.ok(!re10.test(q), `有 10. 開頭的位址：${q}`);
  }
});

test('沒有 /home/ 開頭的路徑', () => {
  const re = /(^|[\s"'=(])\/home\//;
  for (const q of allQuestions()) {
    assert.ok(!re.test(q), `有 /home/ 開頭的路徑：${q}`);
  }
});