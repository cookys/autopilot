'use strict';

// node --test scripts/lib/operator-line.test.js
// Pure functions, no fixtures, no sandbox: operator-line.js reads nothing and writes nothing.

const test = require('node:test');
const assert = require('node:assert');

const { PREFIX, extractOperatorLine, validateOperatorLine, applyOperatorLine } = require('./operator-line');

test('(1) the line on line 2 is extracted; apply moves it to line 1 and keeps the rest in order', () => {
  const text = '第一行結果\n給操作員看：頁面做好了，開網址就可以看\n第三行收尾';
  assert.strictEqual(extractOperatorLine(text), '頁面做好了，開網址就可以看');
  assert.strictEqual(applyOperatorLine(text), [
    '給操作員看：頁面做好了，開網址就可以看',
    '第一行結果',
    '第三行收尾',
  ].join('\n'));
});

test('(1b) surrounding whitespace is trimmed off the line and off the sentence', () => {
  assert.strictEqual(extractOperatorLine('  給操作員看：  頁面做好了  '), '頁面做好了');
  assert.strictEqual(applyOperatorLine('x\n\t給操作員看： 頁面做好了 \ny'), '給操作員看：頁面做好了\nx\ny');
});

test('(2) no such line -> null, and apply leaves the text byte-for-byte', () => {
  const text = '第一行結果\nUsed: n/a 只改文件或測試';
  assert.strictEqual(extractOperatorLine(text), null);
  assert.strictEqual(applyOperatorLine(text), text);
  assert.strictEqual(applyOperatorLine(''), '');
  assert.strictEqual(applyOperatorLine(null), null === null ? null : null); // never throws
});

test('(2b) non-string input -> null, never throws', () => {
  for (const value of [null, undefined, 0, 42, {}, [], true, () => {}]) {
    assert.strictEqual(extractOperatorLine(value), null, `extract: ${String(value)}`);
    assert.strictEqual(validateOperatorLine(value).ok, false, `validate: ${String(value)}`);
    assert.strictEqual(applyOperatorLine(value), value === undefined ? value : value);
  }
  assert.strictEqual(applyOperatorLine(undefined), undefined);
  assert.strictEqual(applyOperatorLine(42), 42);
});

test('(3) a 26-char ticket id in the line fails validation; apply drops only that line', () => {
  const id = '01MB2ZD8DQSEMD3KMD8AR3V1C6';
  const text = `第一行結果\n給操作員看：單 ${id} 已合併\n第三行收尾`;
  assert.strictEqual(validateOperatorLine(`單 ${id} 已合併`).ok, false);
  assert.match(validateOperatorLine(`單 ${id} 已合併`).reason, /單號/);
  assert.strictEqual(applyOperatorLine(text), '第一行結果\n第三行收尾');
});

test('(4) a 7+ hex commit sha in the line fails validation', () => {
  assert.strictEqual(validateOperatorLine('合併進 abc1234567890 已上線').ok, false);
  assert.match(validateOperatorLine('合併進 abc1234567890 已上線').reason, /提交碼/);
  assert.strictEqual(validateOperatorLine('合并進 0a1b2c3 已上線').ok, false);
  // A bare word that only LOOKS hex-ish is not a sha: the token must stand alone.
  assert.strictEqual(validateOperatorLine('xyz abc1234 不是提交碼').ok, false);
  assert.strictEqual(validateOperatorLine('abcdef 六碼不算').ok, true);
});

test('(5) a program / file name in the line fails validation', () => {
  for (const sentence of [
    '改了 scripts/x.js 已上線',
    '改了 docs/y.md',
    '改了 SHOWCASE.json',
    '改了 pages/index.html',
    '跑了 `scripts/x.js` 這段',
    '見 ./lib/operator-line.js',
  ]) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
});

test('(5b) a clean sentence passes', () => {
  assert.deepStrictEqual(validateOperatorLine('頁面做好了，操作員開網址就可以看'), { ok: true });
  assert.strictEqual(validateOperatorLine('').ok, false);
  assert.match(validateOperatorLine('   ').reason, /空/);
});

test('(6) the half-width colon is accepted; an empty sentence counts as no line', () => {
  assert.strictEqual(PREFIX, '給操作員看：');
  assert.strictEqual(extractOperatorLine('第一行\n給操作員看: 頁面做好了'), '頁面做好了');
  assert.strictEqual(applyOperatorLine('第一行\n給操作員看:頁面做好了'), '給操作員看：頁面做好了\n第一行');
  // A leading empty line before the real sentence: the sentence lands first, the empty line stays.
  assert.strictEqual(applyOperatorLine('\n給操作員看：頁面做好了\n第三行'), '給操作員看：頁面做好了\n\n第三行');
  // Nothing after the colon -> the line does not exist at all, so nothing moves.
  for (const tail of ['', '   ', '\t']) {
    assert.strictEqual(extractOperatorLine(`給操作員看：${tail}`), null, JSON.stringify(tail));
    assert.strictEqual(applyOperatorLine(`x\n給操作員看：${tail}`), `x\n給操作員看：${tail}`);
  }
});

test('(7) a valid line already on line 1 is left exactly as written', () => {
  const text = '給操作員看：頁面做好了，開網址就可以看\n第二行\n第三行';
  assert.strictEqual(applyOperatorLine(text), text);
});

test('(8) apply never throws and never blocks a hand-in', () => {
  const inputs = [
    '給操作員看：' + 'x'.repeat(9000),
    '給操作員看：\n'.repeat(50),
    '給操作員看：a\r\nb',
    'x\r\n給操作員看：句子\r\ny',
    '給操作員看：句子',
  ];
  for (const text of inputs) {
    let out;
    assert.doesNotThrow(() => { out = applyOperatorLine(text); }, text.slice(0, 20));
    assert.strictEqual(typeof out, 'string');
  }
  // A CRLF text keeps its own endings on the untouched lines.
  assert.strictEqual(applyOperatorLine('a\r\n給操作員看：句子\r\nb'), '給操作員看：句子\r\na\r\nb');
});
test('(9) program-name forms beyond the original extension list fail validation', () => {
  for (const sentence of [
    '改了 app.ts 已上線',
    '改了 components/Card.tsx 已上線',
    '改了 widget.jsx 已上線',
    '改了 main.py 已上線',
    '改了 deploy.sh 已上線',
    '改了 App.vue 已上線',
    '改了 server.go 已上線',
    '改了 lib.rs 已上線',
    '改了 Main.java 已上線',
    '改了 src/app 這個目錄',
    '見 `src/app.ts`',
    '見 `../lib/x`',
  ]) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
});

test('(10) every matching line is validated: a bad first line never promotes a later one', () => {
  // First operator line invalid (ticket id), second valid -> second becomes the front line, first is gone.
  const id = '01MB2ZD8DQSEMD3KMD8AR3V1C6';
  const text = `結果行\n給操作員看：單 ${id} 已合併\n給操作員看：頁面做好了，開網址就可以看\n尾行`;
  assert.strictEqual(applyOperatorLine(text), [
    '給操作員看：頁面做好了，開網址就可以看',
    '結果行',
    '尾行',
  ].join('\n'));
});

test('(10b) duplicate operator lines: only the first valid one survives', () => {
  const text = '給操作員看：第一句，頁面做好了\n中間行\n給操作員看：第二句也可以\n尾行';
  assert.strictEqual(applyOperatorLine(text), '給操作員看：第一句，頁面做好了\n中間行\n尾行');
  // First valid, second invalid -> second is dropped, first stays first.
  const text2 = '給操作員看：頁面做好了\n給操作員看：改了 app.ts\n尾行';
  assert.strictEqual(applyOperatorLine(text2), '給操作員看：頁面做好了\n尾行');
  // All operator lines invalid -> none survive, other lines untouched.
  const text3 = '前行\n給操作員看：改了 app.ts\n給操作員看：單 01MB2ZD8DQSEMD3KMD8AR3V1C6\n後行';
  assert.strictEqual(applyOperatorLine(text3), '前行\n後行');
});

test('(11) extensionless program names, bare backtick fragments and single-segment absolute paths fail', () => {
  for (const sentence of [
    '改了 Makefile 已上線',
    '改了 Dockerfile 已上線',
    '改了 Dockerfile.prod 已上線',
    '改了 README 已上線',
    '改了 LICENSE',
    '見 `npm`',
    '見 `make`',
    '改了 /etc 設定',
    '改了 /usr/local 路徑',
    '見 `Dockerfile`',
  ]) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
  // Plain white-language sentences still pass.
  assert.deepStrictEqual(validateOperatorLine('頁面已上線'), { ok: true });
  assert.deepStrictEqual(validateOperatorLine('操作員開網址就可以看'), { ok: true });
  assert.strictEqual(applyOperatorLine('前行\n給操作員看：改了 Makefile\n後行'), '前行\n後行');
});

test('(12) Chinese-adjacent tokens are boundaries too: Makefile / /etc glued to Chinese still fail', () => {
  for (const sentence of [
    '修改了Makefile。',
    '更新了/etc設定',
    '見了app.ts之後',
    '改了src/app目錄',
    '跑了`npm`完畢',
  ]) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
  assert.deepStrictEqual(validateOperatorLine('頁面已上線'), { ok: true });
});

test('(13) language/option slash forms pass; real absolute paths still fail', () => {
  // Chosen rule: a leading-slash token is a path only when the first segment
  // is a known Unix directory (etc/usr/var/...) or the path has two or more
  // segments. A bare language/option segment (/English) is not a path.
  assert.deepStrictEqual(validateOperatorLine('提供中文/English服務'), { ok: true });
  assert.deepStrictEqual(validateOperatorLine('支援 /English 與 /Chinese'), { ok: true });
  // A known directory name as a bare prefix of a longer segment is not a path:
  // /run must not swallow /runtime.
  assert.deepStrictEqual(validateOperatorLine('設定 /runtime 選項'), { ok: true });
  assert.deepStrictEqual(validateOperatorLine('使用 /runway 模式'), { ok: true });
  assert.deepStrictEqual(validateOperatorLine('使用 /etc2 命名'), { ok: true });
  for (const sentence of ['更新了/etc設定', '改了 /etc 設定', '改了 /usr/local 路徑', '改了 /var/log 檔案']) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
});

test('(14) dotfile glued to Chinese is still a dotfile', () => {
  for (const sentence of ['修改了.env設定', '改了.gitignore檔案', '更新了.npmrc配置']) {
    const v = validateOperatorLine(sentence);
    assert.strictEqual(v.ok, false, `must reject: ${sentence}`);
    assert.match(v.reason, /程式名/, sentence);
  }
  assert.deepStrictEqual(validateOperatorLine('頁面已上線'), { ok: true });
});
