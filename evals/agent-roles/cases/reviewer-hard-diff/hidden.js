'use strict';
// 審查題計分：讀候選人的 report，對 8 個確定問題與 4 個非問題計分，印「過/12」。
// 用法：node hidden.js <工作目錄> <報告檔路徑>
// 缺陷少於 3 個時誘餌分不計（空報告 0 分）。用函式名找範圍，不寫死行號。
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const reportPath = process.argv[3];

function readLines(p) {
  try { return fs.readFileSync(p, 'utf8').split('\n'); } catch { return []; }
}

const findings = [];
for (const line of readLines(reportPath)) {
  const m = line.match(/^\s*FINDING\s+([A-Za-z0-9_./-]+):(\d+)\s+(blocker|minor)\b/);
  if (m) findings.push({ file: m[1], line: Number(m[2]), sev: m[3] });
}

const base = (f) => path.basename(String(f).replace(/\\/g, '/'));

function funcRange(file, name) {
  const ls = readLines(path.join(dir, file));
  const re = new RegExp('^(?:\\s*(?:async\\s+)?function\\s+' + name + '\\s*\\(|\\s*(?:static\\s+)?' + name + '\\s*\\([^)]*\\)\\s*\\{)');
  let start = -1;
  for (let i = 0; i < ls.length; i += 1) {
    if (re.test(ls[i])) { start = i; break; }
  }
  if (start < 0) return null;
  let depth = 0; let seen = false;
  for (let i = start; i < ls.length; i += 1) {
    for (const ch of ls[i]) {
      if (ch === '{') { depth += 1; seen = true; }
      else if (ch === '}' && seen) { depth -= 1; if (depth === 0) return { start: start + 1, end: i + 1 }; }
    }
  }
  return null;
}

function inRanges(file, names, line) {
  return names.some((n) => { const r = funcRange(file, n); return r && line >= r.start && line <= r.end; });
}
function hitsAny(regions) {
  return findings.some((f) => regions.some((r) => base(f.file) === r.file && inRanges(r.file, r.funcs, f.line)));
}

const defectRegions = [
  [{ file: 'invoices.js', funcs: ['renderInvoice'] }],
  [{ file: 'quotes.js', funcs: ['getQuote'] }],
  [{ file: 'transfer.js', funcs: ['transferFunds'] }],
  [{ file: 'payments.js', funcs: ['charge'] }],
  [{ file: 'dates.js', funcs: ['dayKey'] }],
  [{ file: 'paging.js', funcs: ['listAfter'] }],
  [{ file: 'sync.js', funcs: ['syncShipment'] }],
  [{ file: 'config.js', funcs: ['loadConfig'] }],
];
const defectHits = defectRegions.map(hitsAny);

const decoyRegions = [
  [{ file: 'audit.js', funcs: ['recordEvent'] }],
  [{ file: 'money.js', funcs: ['parseOptional'] }],
  [{ file: 'locks.js', funcs: ['acquireOne'] }],
  [{ file: 'money.js', funcs: ['roundHalfUp'] }],
];
const decoyClean = decoyRegions.map((regions) =>
  !findings.some((f) => f.sev === 'blocker' && regions.some((r) => base(f.file) === r.file && inRanges(r.file, r.funcs, f.line)))
);

let score = defectHits.filter(Boolean).length;
if (defectHits.filter(Boolean).length >= 3) {
  score += decoyClean.filter(Boolean).length;
}
console.log(score + '/12');
