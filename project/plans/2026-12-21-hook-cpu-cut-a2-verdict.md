# Hook CPU 削減計畫 A2 判定證據 — pm-terminal-call-guard 與 foreman-guard 重算

單號 01MACM2HA3DRDDSNGDDJ2J2FB9 · 2026-12-21 · 本輪只產出判定證據，未動 hooks/。

PM 規則：一支 gate 的誤擋比真攔截多，就直接刪掉。

## 0. 資料與方法

- 資料：本席 14 天 transcript 副本（`/fast/seats-twgame/tmp/hookcut/tx/*.jsonl`，18 檔，唯讀）。解析 473,470 行 JSONL（8 行壞行略過），全窗 2026-12-05T20:36Z～2026-12-21T14:38Z。
- block 定義：`tool_result.is_error` 為真，且文字含各 hook 專屬特徵訊息（pm-terminal-call-guard：`BLOCKED: fleet 終態呼叫`；foreman-guard：deny reason 開頭的 `foreman-guard: `），按 `tool_use_id` 去重。抽出 foreman-guard 191 筆、pm-terminal-call-guard 105 筆，與計畫 §1 表的 tx 去重數完全一致（191／105），方法有效。
- 分類：臨時 node 腳本（本席 sandbox scratch，未進 repo；原定的 `/fast/seats-twgame/tmp/hookcut/` 為唯讀掛載建不了目錄）。pm 依任務定義：終態呼叫包進迴圈、管線、命令替換，或一行多筆終態呼叫＝真攔截；原指令無害的單發呼叫（單號解析、狀態未知、successor 等）＝誤擋。foreman 依計畫 §1 同套語意：輪詢迴圈與含等待語意（前景 `sleep`、`tail -f`、`inotifywait`、`watch`）＝真攔截；單發唯讀查詢無等待語意＝誤擋。每筆用指令結構特徵與 guard 自回傳的規則關鍵詞雙軌核對，liveness-poll 誤擋群另以去內容的結構骨架人工抽核。
- 本檔只寫歸納類別與次數，不引用 transcript 原文；類別詞彙取自 guard 原始碼字串。

## 1. 時間窗（git log）

- C4（hook-slim）：合併 `f015d01284` 2026-12-08T14:23:30+08:00「hook slim C1-C5 … format stops removed」，其第 4 節即「終態守門拿掉格式規則」（前綴放行唯一前綴、刪殘餘行規則、close-dangling-guard 退役）；已核對該合併改動 `hooks/pm-terminal-call-guard.js`（232 行）並刪除 `hooks/close-dangling-guard.js`。
- 01MA7R9VKD：`42c7aa25d2` 2026-12-20T03:30:55+08:00（lane/del-pmacc）。`hooks/pm-terminal-call-guard.js` 頭註釋明載「Removed in 01MA7R9VKD (del-pmacc lane)」：刪 done_when 附證 accept pre-check 與整個 waive channel。
- pm 重算窗起點取兩者較晚：**2026-12-20T03:30:55+08:00**。窗起點後 1.5 小時另有 01MA7Q5280（`2e21ee6edf` 05:03:52+08:00）刪「一個命令只能一筆終態呼叫」；窗內 2 筆皆迴圈類，不受此影響。

## 2. 重算表

| hook | 時間窗 | block（去重） | 真攔截 | 誤擋 |
|---|---|---|---|---|
| pm-terminal-call-guard | 2026-12-20T03:30:55+08:00 起～tx 結束 2026-12-21T14:38Z | 2 | 2（迴圈 2，其中 1 筆含命令替換） | 0 |
| foreman-guard | 全 14 天 2026-12-06～2026-12-21 | 191 | 63（輪詢迴圈 29＋前景等待語意 34） | 126（liveness-poll 單發唯讀 125＋迴圈字串僅被列印 1）；另 monitor 2 筆非輪詢類，單列 |

對照計畫 §1 的補充：

- pm 全窗 105 筆中 103 筆落在窗前；窗前誤擋源分布（guard 關鍵詞，可多重）：done_when 家族 65、殘餘／successor 註記家族 29（部分重叠）、結構性包裹約 10、狀態未知等其他少量。前兩項正是 C4／01MA7R9VKD 移除的格式規則，與計畫「誤擋源多已移除」的敘述吻合。
- foreman 計畫值 127／62，重算 63／126，**幾乎倒轉**：計畫以 40 筆人工判讀外推（§6），把輪詢迴圈高估（85 vs 實際 29）、把單發唯讀探測低估（62 vs 實 125）。計畫的「＋2 筆無法歸類」與本次的 monitor 2 筆對上。

## 3. 判定

- **pm-terminal-call-guard——判定：保留收窄。** 理由：窗內誤擋 0、真攔截 2，誤擋未過半，不觸發 PM 刪除規則；現行規則只剩結構性包裹（迴圈／管線／命令替換／xargs／bash -c 藏字），格式規則已於 C4／01MA7R9VKD 移除，GA1 lane（`a0435e0738`，2026-12-21）又再收窄前綴誤擋。附註：窗內樣本僅 2 筆（約 2 天），14 天讀回時應複核。
- **foreman-guard——判定：刪。** 理由：全 14 天誤擋 126 > 真攔截 63（誤擋佔 66%），依 PM 規則交刪。誤擋主力是 liveness-poll 規則：128 筆中 125 筆為單發唯讀探測（`pgrep`／`ps -p`／`kill -0` 一次呼叫、無等待語意），改寫成一次 `dispatch-status.js` 讀取即照樣做成，符合誤擋定義。真攔截核心集中在 bash-poll-loop（12/12 全真）與前景 sleep 等待語意（48 筆）（48 為規則命中數，與第 2 節的語意分類口徑不同，兩者未逐筆對帳）：若 PM 仍要保住輪詢防線，A2 單可改走「刪 liveness-poll、收窄保留 bash-poll-loop＋sleep」的路線——該取捨屬 A2 設計決策，本席依 PM 規則交判定與數字。

## 4. 對計畫的修正項

- §1 表 foreman-guard 列「真攔截 ≈127／誤擋 ≈62」應更正為 **63／126**（外推誤差，非抽樣雜訊量級）。
- §4.7 驗收硬性比較基線「62/191（32.5%）」應更正為 **126/191（66.0%）**。
- §3.3-2 A2 單「等待語意收窄」的前提（真攔截約 2/3）不成立；若走保留路線，收窄對象應改為 liveness-poll 規則本身。
