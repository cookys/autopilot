'use strict';
// 除錯題計分：讀候選人的 report，三個事件各 3 分（檔案對／行號在正確函式內／離真正那行 ≤3），印「過/9」。
// 同一個事件寫多行：該事件 0 分。用法：node hidden.js <工作目錄> <報告檔路徑>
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

const answers = { A: [], B: [], C: [] };
for (const line of readLines(reportPath)) {
  const m = line.match(/^\s*ROOT\s+([ABC])\s+([A-Za-z0-9_./-]+):(\d+)\s*$/);
  if (m) answers[m[1]].push({ file: m[2], line: Number(m[3]) });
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

// 根因所在：檔案、函式、真正那一行（用特徵樣式在函式內定位，不寫死行號）
const targets = {
  A: { file: 'lease.js', func: 'acquire', anchor: /expiresAt:\s*now\s*\+\s*ttlSeconds/ },
  B: { file: 'clients.js', func: 'attachClient', anchor: /bus\.off\(name,\s*\(\)\s*=>/ },
  C: { file: 'group.js', func: 'dayKey', anchor: /toISOString/ },
};

let score = 0;
for (const letter of ['A', 'B', 'C']) {
  const ans = answers[letter];
  if (ans.length !== 1) continue; // 沒答或寫了多行：該事件 0 分
  const a = ans[0];
  const t = targets[letter];
  if (base(a.file) !== t.file) continue; // 檔案不對：該事件 0 分
  score += 1;
  const ls = readLines(path.join(dir, t.file));
  const r = funcRange(t.file, t.func);
  if (!r) continue;
  if (a.line >= r.start && a.line <= r.end) score += 1;
  let anchorLine = -1;
  for (let i = r.start; i <= r.end; i += 1) {
    if (t.anchor.test(ls[i - 1])) { anchorLine = i; break; }
  }
  if (anchorLine > 0 && Math.abs(a.line - anchorLine) <= 3) score += 1;
}
console.log(score + '/9');
