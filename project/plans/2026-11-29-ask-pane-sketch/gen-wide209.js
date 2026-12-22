#!/usr/bin/env node
'use strict';
// Build the proportional wide sketch (band = host columns, left ~29%): node gen-wide209.js [cols] [rows]   -> prints the fenced block text
const cols = Number(process.argv[2] || 209);
const rowsTotal = Number(process.argv[3] || 21);
const w1 = new Set(['✧', '✓', '▸', '●', '◉', '↓', '─', '│', '╭', '╮', '╰', '╯', '├', '┤', '┬', '┴', '·', '＞']);
const cw = (ch) => { const c = ch.codePointAt(0); if (c < 0x80) return 1; if (w1.has(ch) && ch !== '＞') return 1; if ((c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0x3000 && c <= 0x303f)) return 2; return 1; };
const dw = (s) => [...s].reduce((n, ch) => n + cw(ch), 0);
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - dw(s)));
const L = Math.round(cols * 0.29) - 1; // left content cells; the 36 -> ~59 at 209
const R = cols - 3 - L;
const body = rowsTotal - 5;
const cards = ['部署前是否先跑完整回歸測試？', '資料庫 migration 鎖表策略選擇：先鎖表還是線上變更', '第三方 API 逾時重試次數上限調整', '快取失效策略改為 write-through 並保留舊鍵一天', '日誌保留天數從 30 天調為 14 天', '啟用新版本認證中介軟體前的相容性檢查', '調整背景佇列併發數為 8', '移除舊版相容性路由與對應的測試', '更新容器映像基礎版本到最新的長期支援版', '切換預設遙測取樣率至 10%', '合併兩份設定檔為單一 schema', '調整日誌輪替週期', '外掛更新時機：本週還是下週', '預覽先拍幾欄', 'hippo 安裝 canary 範圍', 'memory-repo 匯入前先做快照', 'alfred 上線時間', 'lab gate 放行條件'];
const shown = cards.slice(0, body);
const remaining = cards.length - shown.length;
const left = shown.map((c, i) => { const num = String(i + 1).padStart(2, ' ') + '. '; let s = num + c; if (i === body - 1 && remaining > 0) { const more = `↓另 ${remaining} 張`; return ' ' + pad(s, L - 2 - dw(more)) + more + ' '; } return ' ' + pad(s, L - 1); });
const rule = (label, n) => { const p = '── ' + label + ' '; return pad(p + '─'.repeat(Math.max(0, n - dw(p))), n); };
const right = [
  ' ▸ 部署前是否先跑完整回歸測試？', '   來龍去脈：上週兩次回歸漏測導致線上回滾，這次改動涉及認證中介軟體', '   a: 先跑完整測試  ✧ 建議  確保零回歸，約多花 40 分鐘  ✓ 已選', '   b: 僅跑煙霧測試          加速上線，風險由值班者承擔', '   c: 暫緩部署              等待明日窗口，期間不再接新單',
  '   m 附註：已確認 staging 環境通過', '   a/b/c 選 · p/n 換張 · m 附註 · s 送出', '',
  rule('等你動手 (1)', R - 1), '   1. 檢查 staging 連線池狀態（按 g 複製網址）', '   2. 確認無殘留鎖定後再選 a', '',
  rule('我問 (2 未答)', R - 1), '   16:20 未答 部署腳本是否需要手動切換環境變數？ ＞ （尚無答案）', '   16:05 已答 舊版 API 預計何時下線？ ＞ 下週三維護窗口', '   15:40 已答 canary 要放幾台？ ＞ 先一台',
].slice(0, body).map((s) => ' ' + pad(s.replace(/^ /, ''), R - 1));
while (right.length < body) right.push(' '.repeat(R));
const out = [];
const t1 = '╭─ 2 待決 ', t2 = '┬─ 第 1 張 · 選項與確認 ';
out.push(t1 + '─'.repeat(L + 1 - dw(t1)) + t2 + '─'.repeat(R - dw(t2) + 1 - 4) + '[-]─╮');
for (let i = 0; i < body; i++) out.push('│' + left[i] + '│' + right[i] + '│');
out.push('├' + '─'.repeat(L) + '┴' + '─'.repeat(R) + '┤');
out.push('│' + pad(' ● 正常 · 艦隊 3 執行中 · 待決 14 · 等你動手 1 · 12 tok/s', cols - 2) + '│');
out.push('│' + pad(' 1 現況  [2 待決]  3 派工  4 審查  5 花費  6 殘留  7 艦隊  8 待辦  9 說明', cols - 2) + '│');
const hint = '╰─ a/b/c 選 · p/n 換張 · f 填建議 · m 附註 · s 送出 · Esc 回輸入框 ', tab = ' Tab 換頁 ─╯';
out.push(hint + '─'.repeat(cols - dw(hint) - dw(tab)) + tab);
console.log(`欄寬上限: ${cols}\n\`\`\`\n${out.join('\n')}\n\`\`\``);
