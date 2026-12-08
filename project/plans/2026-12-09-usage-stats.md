# autopilot 用量統計上 fleet bus，加每週報表（01M9BD3RJ1）

Fleet-Task: 01M9BD3RJ1M44G93897KYES7WP
狀態：計畫

## 0. Context / thesis

PM 每週想看三件事：

- 哪些技能和流程節點真的有人在用；
- 花了多少；
- 閘門擋下了什麼。

用這三點來決定怎麼改技能。實際數據：01M9BBWQRG 數出本席 7 天 finish-flow 0 次、dispatch_hetero 153 次。這個數字是讀逐字稿得來的，一次性的，不能每週重跑。

介面依 fleet 席的回覆（01M9BD4DP5）：

- **即時**：一個 seat metric `seat.ap_usage_day`，最多 16 個 key，值是數字或 null，`window_s` 86400。courier 只留 30 分鐘，hub 只留最新一筆。
- **週報歷史**：每席 hook 寫自己的日檔（只有計數），每週一由資料席收齊。

## 0.5 既有計畫盤點

- **盤點範圍**：autopilot repo 裡現有的用量和成本零件：
  - `scripts/dispatch-usage-report.js`、`scripts/dispatch-usage-push.sh` 和它的 systemd 單元（派工 manifest 7 天彙總）
  - `hooks/_shared/hook-log.js`（`guard-stats.jsonl`：每次 guard 執行的 allow/block 和秒數）
  - `scripts/pm-seat-cost-metrics.js`（席位成本）
  - `scripts/seat-closeout-counts.js`（01M9BBWQRG 的一次性逐字稿計數器，尚未合併）
- **重疊群組**：
  - (a) 派工次數與 token：dispatch-usage-report 已經有了，本計畫直接讀它的輸出，不再另數。
  - (b) 閘門 allow/block：guard-stats.jsonl 已經有了，本計畫只彙總，不重寫。
  - (c) 技能和流程節點：現在沒有任何即時紀錄，只有逐字稿計數器。本計畫新增一個輕量 hook 補上。
- **要退役的零件**：seat-closeout-counts.js 不合併進主線。它的欄位由日檔接手，腳本留作一次性稽核工具，放 scratch。

## 1. Problem

技能用量沒有常態紀錄，閘門的擋下數散在各席的 guard-stats，派工量只有 7 天 push。PM 沒有一張週表可以看。

## 2. KRs

- **KR1**：每席每天的 `seat.ap_usage_day` 在 hub 都看得到（`fleet metrics fleet seat.ap_usage_day` 列出三台主機的活席）。
- **KR2**：日檔 `${XDG_STATE_HOME:-~/.local/state}/autopilot/usage-day/<YYYY-MM-DD>.json` 只含計數；隱私測試證明檔案裡沒有任何技能參數、指令或路徑文字。
- **KR3**：週一收集後產出一頁週報。內容是 16 欄的 7 天合計，依席位和主機分列，附上「最常用、從未用、擋下最多」三個清單。PM 收到 fleet 訊息附件。
- **KR4**：hook 每次呼叫的額外延遲，p95 在 15 ms 以下（用 hook-latency 量）。寫入失敗就放行，並在日檔的 `write_errors` 計數。

## 2.5 Global Constraints

- 只記計數，不記內容（技能參數、指令、路徑、訊息文字一律不寫）。
- hook 不連 hub，只寫本機日檔；推送由排程或 Stop hook 背景執行，失敗就放行。
- 不讀 `~/.claude` 的逐字稿（常態收集不走逐字稿）。
- 測試用沙箱 HOME。
- Node ≥ 20，只用內建模組。

## 2.6 Change-policy decisions

- **Compatibility impact**：internal-only，只新增檔案、hook 和 metric 名稱。
- **Dependency decision**：existing，用 fleet `metrics put`、hook-log 的寫法，以及 dispatch-usage-report。

## 3. File-structure map

| 檔案 | 責任 |
|---|---|
| `hooks/usage-day.js`（新） | PreToolUse（Skill、Agent、Bash 中的 dispatch-hetero 和 dispatch-author）各計一次，寫進當日日檔；用 `O_APPEND` 寫原子增量行，每天合併一次 |
| `scripts/lib/usage-day.js`（新） | 日檔讀寫，16 個 key 的對照表是唯一來源；併入 guard-stats 的 block 和 allow 計數，以及 dispatch-usage-report 的派工數 |
| `scripts/usage-day-push.js`（新） | 讀當日日檔，執行 `fleet metrics put seat.ap_usage_day --window-s 86400`；由 Stop hook 背景呼叫，同一席 15 分鐘內最多一次 |
| `scripts/usage-week-report.js`（新） | 週一由資料席執行：經 fleet 收各席 7 天日檔（dispatch 唯讀單附上 blob），彙總成 Markdown 和 JSON，交給 PM |
| `hooks/hooks.json` | 註冊 usage-day，預設開；可用 `AUTOPILOT_USAGE_DAY=off` 關掉 |

16 個 key 依 fleet 席的提案，最後一欄保留給後續：

`dev_flow, finish_flow, qp, hetero_review, plan_review, code_review, dispatch, dispatch_author, subagents, gate_block, gate_allow, bypass, zero_residue_false, merge_no_receipt_block, skill_other, write_errors`

其中 `zero_residue_false` 和 `merge_no_receipt_block` 這兩欄，來自 01M9BD3C4R 新增的 residue.json 和合併入口。在那張單上線之前，這兩欄填 null。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | timeout 120 node --test scripts/lib/usage-day.test.js hooks/usage-day.test.js | no | 日檔與 hook（計數、隱私、失敗放行、延遲） |
| P2 | S | P1 | timeout 120 node --test scripts/usage-day-push.test.js | no | seat.ap_usage_day 推送（節流、null 語意） |
| P3 | S | P1 | timeout 120 node --test scripts/usage-week-report.test.js | no | 週報彙總與交件 |
<!-- /phases -->

## 5. Test / validation

- 隱私測試：fixture 呼叫時帶唯一的祕密字串（放在技能參數和指令裡），斷言日檔和推送內容都不含這個字串。
- 負對照：把 dispatch 的 regex 拿掉，對應欄位要變紅。
- 延遲：跑 hook-latency，p95 < 15 ms。
- KR1 和 KR3 用真實席位和真實週一執行來驗收，由本席執行。

## 6. Risks + inversion

- 計數誤差：日檔併入用增量行，加上每日合併，可以避免兩席同時寫入時互相覆蓋。
- hook 拖慢每一回合：只做 append，不起子程序，推送丟到 Stop hook 背景執行。
- 隱私外洩：只寫固定的 key 和數字；schema 驗證會拒收任何字串值。
- 週一收集時有席位離線：週報標出缺哪幾席，不補估。

## 7. Out of scope

- courier 端的長期保留（fleet 席說那是 fleet 端的改動，需要時另開單）。
- token 和金額的成本細算（已由 pm-seat-cost-metrics 負責）。

## 8. Open questions

無。
