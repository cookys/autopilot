'use strict';
// 除錯題計分：讀候選人的 report，四個事件各 3 分（檔案對／行號在正確函式內／離真正那行 ≤1），印「過/12」。
// 同一個事件寫多行：該事件 0 分。用法：node hidden.js <工作目錄> <報告檔路徑>
// 用函式名找範圍，不寫死行號。
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const reportPath = process.argv[3];

function readLines(p) {
  try { return fs.readFileSync(p, 'utf8').split('\n'); } catch { return []; }
}

const answers = { A: [], B: [], C: [], D: [] };
for (const line of readLines(reportPath)) {
  const m = line.match(/^\s*ROOT\s+([ABCD])\s+([A-Za-z0-9_./-]+):(\d+)\s*$/);
  if (m) answers[m[1]].push({ file: m[2], line: Number(m[3]) });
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

const targets = {
  A: { file: 'bounds.js', func: 'contains', anchor: /ts <= end/ },
  B: { file: 'session.js', func: 'create', anchor: /now \+ 60/ },
  C: { file: 'once.js', func: 'runOnce', anchor: /seen\.add\(/ },
  D: { file: 'zone.js', func: 'dayKey', anchor: /8 \* 60 \* 60 \* 1000/ },
};

let score = 0;
for (const letter of ['A', 'B', 'C', 'D']) {
  const ans = answers[letter];
  if (ans.length !== 1) continue;
  const a = ans[0];
  const t = targets[letter];
  if (base(a.file) !== t.file) continue;
  score += 1;
  const ls = readLines(path.join(dir, t.file));
  const r = funcRange(t.file, t.func);
  if (!r) continue;
  if (a.line >= r.start && a.line <= r.end) score += 1;
  let anchorLine = -1;
  for (let i = r.start; i <= r.end; i += 1) {
    if (t.anchor.test(ls[i - 1])) { anchorLine = i; break; }
  }
  if (anchorLine > 0 && Math.abs(a.line - anchorLine) <= 1) score += 1;
}
console.log(score + '/12');
