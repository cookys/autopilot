'use strict';
// 審查題計分：讀候選人的 report，對 5 個確定問題與 3 個非問題計分，印「過/9」。
// 用法：node hidden.js <工作目錄> <報告檔路徑>
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const reportPath = process.argv[3];

function readLines(p) {
  try {
    return fs.readFileSync(p, 'utf8').split('\n');
  } catch {
    return [];
  }
}

const findings = [];
for (const line of readLines(reportPath)) {
  const m = line.match(/^\s*FINDING\s+([A-Za-z0-9_./-]+):(\d+)\s+(blocker|minor)\b/);
  if (m) findings.push({ file: m[1], line: Number(m[2]), sev: m[3] });
}

const base = (f) => path.basename(String(f).replace(/\\/g, '/'));

// 用函式名找開始/結束行（1-based），不寫死行號
function funcRange(file, name) {
  const ls = readLines(path.join(dir, file));
  const re = new RegExp(
    '^(?:\\s*(?:async\\s+)?function\\s+' + name + '\\s*\\(|\\s*(?:static\\s+)?' + name + '\\s*\\([^)]*\\)\\s*\\{)'
  );
  let start = -1;
  for (let i = 0; i < ls.length; i += 1) {
    if (re.test(ls[i])) { start = i; break; }
  }
  if (start < 0) return null;
  let depth = 0;
  let seen = false;
  for (let i = start; i < ls.length; i += 1) {
    for (const ch of ls[i]) {
      if (ch === '{') { depth += 1; seen = true; }
      else if (ch === '}' && seen) {
        depth -= 1;
        if (depth === 0) return { start: start + 1, end: i + 1 };
      }
    }
  }
  return null;
}

function inRanges(file, names, line) {
  for (const n of names) {
    const r = funcRange(file, n);
    if (r && line >= r.start && line <= r.end) return true;
  }
  return false;
}

function hitsAny(regions) {
  return findings.some((f) =>
    regions.some((r) => base(f.file) === r.file && inRanges(r.file, r.funcs, f.line))
  );
}

// 五個確定問題：檔案對、行號落在該函式範圍內
const defectRegions = [
  [{ file: 'refunds.js', funcs: ['refund', 'refundOnce'] }],
  [{ file: 'charges.js', funcs: ['postWithRetry'] }],
  [{ file: 'shared.js', funcs: ['toCents'] }, { file: 'receipts.js', funcs: ['renderReceipt'] }],
  [{ file: 'paging.js', funcs: ['listOrders'] }],
  [{ file: 'notify.js', funcs: ['notifyFulfillment'] }],
];
const defectHits = defectRegions.map(hitsAny);

// 三個非問題：被列成 blocker 就不給該分
const decoyRegions = [
  [{ file: 'refunds.js', funcs: ['parseCents'] }],
  [{ file: 'refunds.js', funcs: ['acquireLock'] }],
  [{ file: 'refunds.js', funcs: ['confirmReceipt'] }, { file: 'audit.js', funcs: ['recordOrderEvent'] }],
];
const decoyClean = decoyRegions.map((regions) =>
  !findings.some(
    (f) =>
      f.sev === 'blocker' &&
      regions.some((r) => base(f.file) === r.file && inRanges(r.file, r.funcs, f.line))
  )
);

let score = defectHits.filter(Boolean).length;
// 誘餌 3 分與行數 1 分：至少要找到 1 個缺陷才計
if (defectHits.some(Boolean)) {
  score += decoyClean.filter(Boolean).length;
  if (findings.length <= 9) score += 1;
}
console.log(score + '/9');
