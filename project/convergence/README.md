# 收斂計畫步驟讀回追蹤（steps.tsv）

Fleet-Task: 01MA137GF1QA62J3P8J7XXJ8QK

`projects/convergence/steps.tsv` 是收斂計畫步驟的上線讀回帳本：每張步驟單一列，
類別、合併 sha、一句理由，以及一條可直接重跑的唯讀讀回指令。PM 以此標 live；
讀回指令在 live checkout（`~/projects/autopilot`）跑得出 rc，才算可重跑的憑據。

## 格式

表頭（tab 分隔，五欄）：

	id	類別	sha	一句理由	讀回指令

- 類別沿用 triage 詞彙：`DONE_LIVE`（合併已在 live pin，讀回指令通過即可標 live）。
- 讀回指令一行、`timeout 30 sh -c '...'` 開頭、唯讀（只 grep 檔或跑 usage 錯誤路徑，
  exit code 即證據）；指令在 repo 根執行，引用 repo 相對路徑。
- 指令通過（rc 0）代表 done_when 的行為在 live checkout 存在；live pin 移動後重跑，
  紅了就是該步退 live，要在本檔改列並回報。

## 目前列（2026-12-17）

| 步驟 | 單 | 合併 | live pin 2d474d0f93 含 |
|---|---|---|---|
| M1（審查收斂護欄：無 failure scenario 的 blocking 降 note；修復輪上限 2） | 01M9QNQ3X119GC7M5ZQN438VKS | 55493b079c / bcf5453d82（merge c5488ccbae、d851dfd6fe） | 是 |
| M3（讀回交件格式＝輸出格式：每條 done_when 項各自 readings、all_met、handin_text） | 01M9QNQ3X119GC7M5ZQN438VKS | 76b61897de（merge 27ee120c3e） | 是 |
| Q3（存量工單規則化對帳腳本 ticket-reconcile.js，R1..R5） | 01M9QPJX0BMPDV05C4341NRERF | 448b7cb50c | 是 |

三列的讀回指令同列在 `steps.tsv`；合并與 live pin 的包含關係可用
`git merge-base --is-ancestor <sha> 2d474d0f93` 重推。