'use strict';
// hook-cpu-window.sh 跨旋轉檔計數（Fleet-Task 01MA6CR59EE13MR5XBR6A7CWF4）：
// PM 在控制主機把 guard-stats.jsonl 連同 .1、.2 每十分鐘直接加總，三段口徑
// （--now 為該段結束、視窗 10 分鐘）分別為 1292/182.000、1625/217.000、646/85.000
// （proc 列數 / proc CPU 秒）。未修時腳本只讀 base 檔、prevT 不跨檔，
// .1/.2 的列與各檔開頭 at:null 的列整批漏算。本測試造三段假樹驗證跨檔讀取
// 與跨檔 prevT 繼承；各檔的 CPU 秒以毫秒整數分配，三檔加總恰等 PM 值。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hook-cpu-window.sh');

// 把 totalMs 毫秒整數均分到 count 列（餘數以 1ms 逐列補），回傳 cpu_s 秒數陣列。
function cpuSeconds(count, totalMs) {
  const base = Math.floor(totalMs / count);
  const rem = totalMs - base * count;
  return Array.from({ length: count }, (_, i) => (base + (i < rem ? 1 : 0)) / 1000);
}

// 造一個旋轉檔的 proc 列：首列 at:null（繼承前一檔最後時間戳）或帶時間戳，
// 其餘帶時間戳（落在 end-9min..end 視窗內，步進依列數壓縮，不越右界）；
// leadNulls = 首列之後連續 at:null 的列數（僅 .2 用：首列帶時間戳、其後跟 at:null）。
function makeFileRows(count, totalMs, endMs, { leadNull, leadNulls = 0 }) {
  const secs = cpuSeconds(count, totalMs);
  const rows = [];
  let t = endMs - 9 * 60000; // 視窗內起始時間，每個檔案各自從這裡起步
  const stepMs = Math.max(1, Math.floor(480000 / count)); // 全部時間戳留在 end-9min..end 之間
  for (let i = 0; i < count; i++) {
    const nullAt = leadNull ? i === 0 : i > 0 && i <= leadNulls;
    rows.push({
      kind: 'proc', hook: 'x', at: nullAt ? null : new Date(t).toISOString(),
      cpu_s: secs[i], child_cpu_s: i % 2 ? null : 0,
    });
    if (!nullAt) t += stepMs;
  }
  return rows;
}

function writeJsonl(file, rows) {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// 一段假樹：.2 最舊、.1 次之、base 最新；base 末尾另放 1 列視窗外 proc（不計）。
function buildSegment(dir, name, endIso, plan) {
  const endMs = Date.parse(endIso);
  const base = path.join(dir, name);
  writeJsonl(base + '.2', makeFileRows(plan['.2'].count, plan['.2'].ms, endMs, { leadNull: false, leadNulls: 2 }));
  writeJsonl(base + '.1', makeFileRows(plan['.1'].count, plan['.1'].ms, endMs, { leadNull: true }));
  const baseRows = makeFileRows(plan.base.count, plan.base.ms, endMs, { leadNull: true });
  baseRows.push({ kind: 'proc', hook: 'x', at: new Date(endMs - 11 * 60000).toISOString(), cpu_s: 999, child_cpu_s: 0 });
  writeJsonl(base, baseRows);
  return base;
}

function runWindow(base, endIso) {
  const dir = path.dirname(base);
  const home = path.join(dir, '.home');
  fs.mkdirSync(home, { recursive: true });
  const r = spawnSync('sh', [SCRIPT, base, '10', '--now', endIso],
    { encoding: 'utf8', env: { ...process.env, HOME: home, TMPDIR: '/tmp' } });
  assert.strictEqual(r.status, 0, r.stderr);
  const total = r.stdout.trim().split('\n').find((l) => l.startsWith('TOTAL\t'));
  assert.ok(total, `no TOTAL line in:\n${r.stdout}`);
  console.log(total); // 驗收輸出：三段讀回的 TOTAL 原文
  return total.split('\t');
}

const SEGMENTS = [
  { end: '2026-12-19T12:50:00Z', expect: ['1292', '182.000'],
    plan: { '.2': { count: 400, ms: 50000 }, '.1': { count: 500, ms: 70000 }, base: { count: 392, ms: 62000 } } },
  { end: '2026-12-19T13:30:00Z', expect: ['1625', '217.000'],
    plan: { '.2': { count: 600, ms: 90000 }, '.1': { count: 600, ms: 80000 }, base: { count: 425, ms: 47000 } } },
  { end: '2026-12-19T15:10:00Z', expect: ['646', '85.000'],
    plan: { '.2': { count: 200, ms: 30000 }, '.1': { count: 250, ms: 30000 }, base: { count: 196, ms: 25000 } } },
];

for (const seg of SEGMENTS) {
  test(`hook-cpu-window.sh: 跨 .2/.1/base 加總 ${seg.end} → proc ${seg.expect[0]}/${seg.expect[1]}`, () => {
    const dir = mkTestTmp('hook-cpu-window-', '/tmp');
    const base = buildSegment(dir, 'guard-stats.jsonl', seg.end, seg.plan);
    const cols = runWindow(base, seg.end);
    assert.strictEqual(cols[3], seg.expect[0], `proc rows (TOTAL 原文見上方輸出)`);
    assert.strictEqual(cols[4], seg.expect[1], `proc cpu_s (TOTAL 原文見上方輸出)`);
  });
}
