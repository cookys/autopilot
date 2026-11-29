#!/usr/bin/env node
// verify.js — 驗證 sketch.md 內所有 ``` 圍欄草圖的每列顯示寬度是否超過圍欄前宣告的欄寬上限。
// 無外部相依；內建 East Asian Width 判斷與 --selftest 負面對照。

const fs = require('fs');
const path = require('path');

/**
 * 判斷單一 Unicode code point 的終端機顯示寬度（1 或 2 欄）。
 * CJK 全形字、全形標點、全形 ASCII、假名、韓文等回傳 2；其餘（含 Box Drawing）回傳 1。
 */
function charWidth(cp) {
  if (cp === 0) return 0;
  // 控制字元
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  // 常見全形 / CJK 區段 (East Asian Width W / F)
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK Radicals, Kangxi, CJK Symbols & Punctuation
    (cp >= 0x3040 && cp <= 0x33ff) || // Hiragana, Katakana, Bopomofo, CJK Compatibility
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified Ideographs Extension A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified Ideographs, Yi
    (cp >= 0xa960 && cp <= 0xa97f) || // Hangul Jamo Extended-A
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xfe10 && cp <= 0xfe1f) || // Vertical forms
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK Compatibility Forms, Small Form Variants
    (cp >= 0xff00 && cp <= 0xff60) || // Fullwidth Forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth Symbol Variants
    (cp >= 0x1f300 && cp <= 0x1f9ff) || // Emoji
    (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Ext B-F
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(str) {
  let w = 0;
  for (const ch of str) {
    w += charWidth(ch.codePointAt(0));
  }
  return w;
}

function parseFences(markdown) {
  const lines = markdown.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].startsWith('```')) {
      const prevLine = i > 0 ? lines[i - 1] : '';
      const m = prevLine.match(/(?:欄寬上限|width)\s*[:：]\s*(\d+)/i);
      const maxCols = m ? parseInt(m[1], 10) : null;
      const startLine = i + 2; // 1-based line number of first content line
      const body = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) {
        body.push(lines[i]);
        i++;
      }
      blocks.push({ maxCols, startLine, body });
    }
    i++;
  }
  return blocks;
}

function checkBlocks(blocks) {
  let hasError = false;
  blocks.forEach((blk, idx) => {
    if (blk.maxCols === null) {
      console.error(`[Block #${idx + 1}] 缺少「欄寬上限: N」宣告`);
      hasError = true;
      return;
    }
    console.log(`\n=== 區塊 #${idx + 1}（欄寬上限: ${blk.maxCols}）===`);
    blk.body.forEach((line, rowIdx) => {
      const w = displayWidth(line);
      const ok = w <= blk.maxCols;
      const mark = ok ? 'OK  ' : 'FAIL';
      if (!ok) hasError = true;
      console.log(`  [${mark}] L${String(blk.startLine + rowIdx).padStart(3, ' ')} | 寬度 ${String(w).padStart(3, ' ')} / ${blk.maxCols}`);
    });
  });
  return !hasError;
}

function main() {
  const args = process.argv.slice(2);
  const sketchPath = path.join(__dirname, 'sketch.md');
  const content = fs.readFileSync(sketchPath, 'utf8');
  const blocks = parseFences(content);

  if (blocks.length === 0) {
    console.error('找不到任何 ``` 圍欄區塊');
    process.exit(1);
  }

  if (args.includes('--selftest')) {
    console.log('執行負面對照測試（故意將第 1 區塊第 1 列加長超過上限）：');
    const badBlocks = JSON.parse(JSON.stringify(blocks));
    badBlocks[0].body[0] = badBlocks[0].body[0] + '【故意超長測試】';
    const ok = checkBlocks(badBlocks);
    if (!ok) {
      console.error('\n負面對照如預期偵測到超寬並回傳 exit 1。');
      process.exit(1);
    } else {
      console.error('\n錯誤：負面對照未偵測到超寬！');
      process.exit(2);
    }
  }

  const ok = checkBlocks(blocks);
  if (!ok) {
    console.error('\n驗證失敗：有列超過欄寬上限。');
    process.exit(1);
  }
  console.log('\n驗證通過：所有列皆未超過欄寬上限。');
}

main();
