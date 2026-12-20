# Checks earn their place：hook 與 gate 盤點（2026-12-06）

Fleet-Task: 01M8XFDC44ZM2Q405EXSPRGWT1。依 CLAUDE.md「每個檢查要說出它防止的具體失敗，否則刪」。

## 資料與限制（先讀）

- 來源：本機 `~/.local/state/autopilot/guard-stats.jsonl`（串流讀，只取 hook/result/seconds/at；at 在 2026-11-22 之後）。block/warn 算擋下。另讀 `stop-aggregator-audit.jsonl`（Stop 成員逐筆）。
- 「真問題」欄：stats 沒有「這次擋是否真的擋到錯」的標記，也沒有擋下事件與修正 commit 的連結。所以本表用代理量：近 14 天以該 hook 名為題的 `[fix]` commit 數。這數字是**誤報／缺陷修正**，不是真擋下。**真擋下數無法機械得出**；要得到需在 block 事件寫 reason 與 task id（建議另開單）。
- 本機是非 PM 席（seats-twgame）。PM 專用 hook（pm-*）在這裡全是早退放行，0 擋不代表 PM 席也 0。要刪 PM 專用項，須先取 PM 席的 guard-stats。
- Stop 彙整器本機只有 owner-question-guard 49 擋、context-land-gate 15 擋；pm-backlog-stop-gate 在本機 0 擋（非 PM 席不受閘）。
- 14 天 git 共 2786 個 commit，其中 60 個 `[fix]`。

## A. 全部 hook（依總耗時排序）

| hook | 14天次數 | 擋(block) | warn | 平均秒 | 總秒 | 近14天以該名為題的 [fix] commit | 建議 |
|---|---|---|---|---|---|---|---|
| no-op-rerun-guard | 79657 | 0 | 70 | 0.121 | 9655 | 3 | 改只跑受影響範圍：只 warn 不擋，卻是最貴（2.7 小時 CPU/14 天），3 個修正都是它自己的讀 transcript 效能；增量讀已合，先量新值再決定刪 |
| owner-question-guard | 3320 | 38 | 0 | 1.397 | 4639 | 5 | 改正誤報：49 擋、5 個 [fix] 全是誤報（「操作員」當動詞等）；真擋下的未逐筆驗證；avg 1.4 秒最慢，先壓延遲 |
| foreman-guard | 55611 | 1505 | 1283 | 0.060 | 3320 | 0 | 留：1505 擋 + 1283 warn 是最常擋的（政策類，尚無修正 commit，視為有效） |
| depth0-delegate-gate | 57748 | 965 | 3 | 0.052 | 2976 | 0 | 留：965 擋，0 個誤報修正；17 次異動多為功能擴充 |
| pm-intake-c | 57507 | 0 | 0 | 0.044 | 2525 | 0 | 改只跑受影響範圍：非 PM 席一律早退卻仍花 2525 秒；移到 PM 席才註冊，或先判身份再 require |
| decision-recall-guard | 56851 | 3 | 0 | 0.038 | 2139 | 0 | 留 |
| pm-terminal-call-guard | 56062 | 75 | 0 | 0.036 | 2022 | 1 | 留 |
| native-msg-record | 3320 | 0 | 0 | 0.608 | 2020 | 0 | 改只跑受影響範圍：不是閘，只記錄；0.6 秒／次，改批次寫入或節流 |
| bash-test-timeout-guard | 55619 | 96 | 0 | 0.036 | 2006 | 0 | 留：96 擋，擋下的是會卡死的測試命令（真問題類） |
| cn-cli-outbound-guard | 55611 | 0 | 0 | 0.036 | 1998 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| pm-output-cap | 54640 | 0 | 0 | 0.032 | 1741 | 0 | 同上：PM 專用，非 PM 席空轉 |
| claude-home-read-guard | 59973 | 219 | 0 | 0.028 | 1678 | 0 | 留：219 擋，紅線防護 |
| bash-workdir-prefix | 55611 | 0 | 0 | 0.029 | 1597 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| close-dangling-guard | 51855 | 25 | 0 | 0.027 | 1418 | 1 | 留 |
| decision-gate-guard | 56253 | 0 | 0 | 0.025 | 1392 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| patrol-retire-guard | 55611 | 0 | 0 | 0.024 | 1341 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| waiting-typed-guard | 52581 | 11 | 0 | 0.024 | 1268 | 1 | 留 |
| secret-output-redact | 50031 | 0 | 0 | 0.025 | 1265 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| subagent-budget | 4714 | 70 | 1139 | 0.142 | 669 | 0 | 留，但 1139 warn 噪音大：warn 降為每 session 一次 |
| fleet-send-work-order-guard | 1968 | 23 | 0 | 0.249 | 489 | 0 | 留 |
| dispatch-model-guard | 1210 | 96 | 211 | 0.367 | 444 | 0 | 留：96 擋 + 211 warn，機制擋錯誤派工 |
| operator-quote-source-guard | 8608 | 2 | 0 | 0.030 | 254 | 0 | 留 |
| lane-misroute-guard | 7557 | 0 | 0 | 0.024 | 185 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| context-land-gate | 3320 | 3 | 0 | 0.055 | 183 | 1 | 留 |
| scheduled-wakeup-guard | 7557 | 0 | 0 | 0.024 | 180 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| askpm-remind | 3320 | 0 | 0 | 0.043 | 142 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| per-turn-gate | 3320 | 0 | 0 | 0.038 | 126 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| promise-needs-id-guard | 5272 | 7 | 0 | 0.023 | 121 | 0 | 留 |
| inbox-drain-gate | 3320 | 0 | 0 | 0.035 | 116 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| pm-intake-b | 3320 | 0 | 0 | 0.034 | 114 | 1 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| pm-backlog-stop-gate | 3320 | 0 | 0 | 0.034 | 114 | 0 | 改正誤報：本席無擋；「驗收積壓」把 hub 已 done 的單當待驗收。已修（見第二段） |
| fleet-stop | 3320 | 0 | 0 | 0.033 | 108 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| lane-rule-landing-guard | 3260 | 0 | 0 | 0.026 | 83 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| run-approval-gate | 2255 | 0 | 0 | 0.035 | 80 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| agent-dispatch-shed | 1210 | 0 | 0 | 0.057 | 69 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| git-pre-commit | 6 | 1 | 0 | 10.274 | 62 | 0 | 見下方：avg 10 秒，14 秒那批是 codex 鏡像漂移檢查，改只在碰 skills/ 時跑 |
| decision-unbound-stop | 2205 | 0 | 0 | 0.024 | 54 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| fleet-quota-wait-guard | 1796 | 4 | 0 | 0.025 | 45 | 0 | 留 |
| pii-read-guard | 886 | 0 | 0 | 0.037 | 33 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| git-pre-push | 7 | 4 | 0 | 4.019 | 28 | 0 | 見下方 pre-push 逐項表 |
| fleet-dispatch-class | 321 | 11 | 0 | 0.036 | 12 | 0 | 留 |
| pm-p0-stop-gate | 234 | 0 | 0 | 0.041 | 10 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |
| git-pre-merge-commit | 2 | 0 | 0 | 0.460 | 1 | 0 | 留（暫）：本機 0 擋，但這台非 PM 席，無法證明其他席也 0；要刪須先取 PM/lane 席 guard-stats |

總計約 3.4 萬秒（9.5 小時）CPU／14 天，其中 no-op-rerun-guard 一支約 27%。

## B. 指定項目逐項判斷

### B1. PM Stop hook「驗收積壓」（pm-backlog-stop-gate）

- 擋下：本機 0（非 PM 席）；每次 0.034 秒。
- 問題：status 列 state=result_reported 的單，hub 上其實已 done／accepted，閘仍把它列成待驗收（hub 同步落差）。原本只有超過 5 張時 pm-accept-drain.sh 才濾掉並印 `sync_drift`；5 張以下照列、照擋。
- 建議：**改正誤報**。以 `task show` 的即時 state 為準，已非 result_reported 的不列。**已做**，見 D1。

### B2. 合併前完整套件

- 現況：`skills/quality-pipeline/references/test-policy.md` 已規定合併前只跑 `affected-suites --fast`（5 分鐘上限），完整的移到合併後 `scripts/post-merge-suite.sh` 背景跑（PM 11-21 裁定）。這段是腳本不是 hook，guard-stats 沒有記錄，無次數與秒數。
- 剩下的擋點：fast tier 的 5 分鐘仍擋合併；`hooks.json`、套件檔等判不出的變更回 `mode: full`。
- 建議：**改只跑受影響範圍（已是）**。再進一步：`mode: full` 改為不擋、轉背景，只在 release 前跑 `run.sh --release`。會改合併閘，需 PM 裁定，本次不動。

### B3. pre-push 的 10 項（`.githooks/pre-push`）

本機 14 天：7 次，4 擋，平均 4.0 秒。12-05 22:16 一次（0.04 秒）；12-06 01:45–01:48 連續 4 擋（每次約 7.5 秒）後第 5 次放行，樣態像「修好再推」，但沒有 reason 記錄，無法指認是哪一項。

| # | 項目 | 防止的失敗 | 成本 | 建議 |
|---|---|---|---|---|
| 1 | test-identity gate | 假身分 commit 被推出去 | 毫秒 | 留 |
| 2 | leak-guard 範圍掃描 | 個資進公開 repo | 每個新 commit 一次 node | 留（紅線；近期多個 fix 都是它自己的缺陷） |
| 3 | leak-guard tree 掃描 | 同上，整棵樹 | 整棵樹，推測是 7.5 秒主因（待計時） | 改只跑受影響範圍：只在範圍碰到 host 類路徑時全樹掃 |
| 4 | evidence-guard | 新增 `evidence/` 檔 | diff 一次 | 留；evidence 退場完成後刪 |
| 5 | layout-lint | 檔案放錯層 | 只在新增／改名路徑時整樹掃 | 留（已是受影響範圍式） |
| 6 | backlog gate: peer_report_lost | 同儕回報遺失 | 只在碰 backlog 時 | 留 |
| 7 | backlog gate: 其餘 finding | block 模式也只擋第 6 項，其餘只印字 | 同上 | 刪：只印字不擋，沒有防住任何失敗 |
| 8 | M6 new-mechanism gate | 新機制無計畫與收據 | 120 秒上限 | 留（合併閘 5 次 pass，無擋） |
| 9 | qc-gate 受保護路徑須帶 QC-Verdict | 未審先推 | 毫秒 | 留 |
| 10 | pre-push test re-run stage | 抽樣重跑測試 | 預算 600 秒；`.claude/qc-gate-config.md` 為 warn（owner 10-19 決定） | 只 warn 不擋卻可能花 600 秒：改為只在 `outcome: block` 時跑。這是 owner 決定的設定，需 PM 同意，本次不動 |

#3、#10 的耗時是推測，需在 pre-push 內加分段計時才能確證，列為後續。

### B4. BL-0558「develop 基準紅燈 45 支套件」

- 現況：BL-0558（open，Effort L）寫「45 支套件，未逐支查因」。repo 內沒有這 45 支的清單檔；能查到的只有 `project/backlog/four-suites-red-on-develop-base.md`（BL-0366）列的 5 支（runs-watch-git-stable、review-rail-no-session-reuse、runs-watch-render、status-cli、runs-watch-task-log），以及 dispatch-hetero（pi runner 缺 --model）。
- 判斷規則：(a) 失敗原因是環境／負載／時間相依的（例：GIT_DIR 空字串、日期目錄計數為 0）→ quarantine（移出 `run.sh` 預設集，帶單號與到期日，過期即刪）；(b) 測的行為已被別的守門覆蓋 → 刪；(c) 其餘真紅且檢查有效 → 修。
- 動作：先用 `affected-suites.js --attribute` 在 develop 基準機械產出 45 支名單與原因，再套規則。**本次不動**，沒有名單就沒有依據；列為下一步，需另開單。
- 整體建議：**quarantine + 刪**，不逐支修；紅燈蓋住新紅燈、每次合併要人工扣除，比這些測試值錢的程度高。

## C. 摘要建議

| 建議 | 項目 |
|---|---|
| 刪 | pre-push #7 只印字的 finding；只測提示文字的 qc-hint 測試（已刪，見 D2） |
| 改正誤報 | pm-backlog-stop-gate（已修）、owner-question-guard（5 個 fix 都是誤報）、subagent-budget 的 1139 筆 warn 噪音 |
| 改只跑受影響範圍 | no-op-rerun-guard、pm-intake-c／pm-output-cap（非 PM 席空轉）、leak-guard tree、pre-push test re-run stage、合併前 mode:full |
| 留 | foreman-guard、depth0-delegate-gate、claude-home-read-guard、bash-test-timeout-guard、dispatch-model-guard、qc-gate、M6、leak-guard 範圍掃描 |

## D. 第二段（本分支已做）

1. **pm-backlog-stop-gate 驗收積壓誤報**（`hooks/pm-backlog-stop-gate.js`）：status 列 result_reported 但 task show 已是別的 state 的單，不再列為待驗收、不再擋 Stop。測試：5 張以下的 hub 落差單不列；全部落差則靜默；負控制：拿掉過濾，已 done 的單又被列出（測試轉紅）。
2. **刪 `hooks/tests/pre-push-qc-hint.test.sh`**：只對 pre-push 的提示字串做 grep，不驗行為；防不到任何失敗。無其他檔引用。
3. 其餘候選（no-op-rerun-guard 退場、PM 專用 hook 的註冊範圍、pre-push #7／#10）都牽涉 hooks.json 登記、profiles 基準、codex 鏡像或 owner／PM 決定，且本機無 PM 席資料可證明零真問題，**不在本次動**，留作下一批。
