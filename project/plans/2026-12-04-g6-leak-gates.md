# Plan - G6 漏單防線：六種漏單各被一道關卡擋下

> Status: draft（待 hetero plan loop，再待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M8TVXAKD3HE2PT55Y5HK9S5X。上線日：2026-12-04（計畫定案）；實作與 live 換版另開子單，日期見 §4。
> 依據：PM 裁定 01M8YA7DR5Z4QH545QBH67XJGC（今天交計畫定案，逾期 20 小時）。Branch: plan/g6-leak-gates。logical_plan_id: g6-leak-gates。

## 1. Problem
PM 追丟單、漏單，靠人記不住。目標是漏單由機器擋：六種已知漏法各有一道關卡，缺口先補在既有關卡上，不新增信任機制（ADR-0001：一律用獨立重導驗證，不收「我已處理」的自述）。

## 2. 六種樣本對應關卡
既有關卡盤點（本 repo）：`hooks/pm-terminal-call-guard.js`（cancel/accept/reject 一次一筆、cancel 要「殘餘:」行、讀回憑據；預設惰性，需 `pm_terminal_guard`）、`scripts/lib/pm-readback.js`（`showTask` 取單）、`hooks/pm-backlog-stop-gate.js`（Stop，PM 名下 RED 單；`TYPED_WAIT`）、`hooks/askpm-log.js` + `hooks/askpm-remind.js` + `scripts/pm-ask.js`（操作員來話登記與處置；opt-in、預設關）、`hooks/operator-quote-source-guard.js`、`scripts/operator-stuck-no-card.js`。fleet 側已有 `fleet task done-when attach|check`、`task close`、`task relate`、`task progress waiting --waiting-on`。

| # | 漏法 | 擋下點（本 repo） | 重導驗證（不收自述） | fleet 側（開單給 fleet 線） |
|---|---|---|---|---|
| 1 | 操作員講了、PM 答了、沒派單 | 擴充 `pm-backlog-stop-gate` 增一個來源：askpm 登記中超過 30 分鐘仍無處置的 ask 算 RED，擋 PM 的 fleet 叫醒回合；擴充 `pm-ask.js progress --task` 驗證該單存在、requester 為 PM 席、建立時間不早於 ask；`askpm-log` 與 `askpm-remind` 改預設開（`askpm-log` 為前提） | 驗證讀 `fleet task show <id> --json`，比對 requester 與 created 時間；`close --evidence` 只收 sha、URL、存在的路徑，不收單號以外的自述 | hub 在 `fleet task origin` 帶 `operator_msg:` 時，30 分鐘內沒有子單即巡邏警示（既有 origin 機制的延伸） |
| 2 | 結案寫「建議／下一步」卻沒有子單或 successor（dangling_close） | 新 hook `hooks/close-dangling-guard.js`：PreToolUse 於 `mcp__fleet__task_result`（done/accepted）、Bash `fleet task result|close`；並接進 `pm-terminal-call-guard` 的 accept 路徑（同一份判斷函式 `scripts/lib/dangling-close.js`） | 結案文字含「建議／下一步／後續／follow-up／next step」時，要有獨立一行 `後續: task:<26碼>` 或 `後續: none:<理由>`；`task:` 的單號用 `fleet task show` 驗證存在、非終態、parent 為本單或與本單有 relate；本單自己有子單也算（show 的 children／list 的 parent_task_id 重導） | writer 在 commit 點驗同一規則（pm-terminal-call-guard 檔頭 SUNSET 已指向此） |
| 3 | 取消寫「併入 X」但 X 已終態或不存在 | 擴充 `pm-terminal-call-guard` cancel 路徑：note 中的 `併入 <id>`、`merge into <id>`、`殘餘: successor:<id>`、`--successor` 一律 `showTask` 驗證 | X 不存在（show 失敗且訊息為 not found）或 state 屬終態集合（done/accepted/cancelled/rejected/failed/declined）即擋；show 逾時則放行並寫稽核一列（fail-open，與現有一致） | writer 同上 |
| 4 | 只交一部分就 accept，done_when 還有項目沒有 ref | 擴充 `pm-terminal-call-guard` accept 路徑：`show` 的 `done_when_items` 每一項需 `checked` 或有 ref（`fleet task done-when attach <n> <ref>` 寫入），否則擋並列出缺 ref 的項目 | 直接讀 show 的項目欄位；ref 欄位名稱於 P0 探針用沙箱 fleet 確認，不猜 | accept 在 hub 端拒絕未 attach 的項目 |
| 5 | waiting 卻沒有 waiting_on 或 next_evidence_due | (a) `pm-backlog-stop-gate` 的 RED 增一類 `wait_untyped`：state waiting 且（waiting_on 空或不合 `TYPED_WAIT`，或 next_evidence_due 缺）；(b) assignee 側 PreToolUse hook `hooks/waiting-typed-guard.js`：Bash `fleet task progress <id> waiting` 缺 `--waiting-on`、或 MCP `task_status` 設 waiting 缺 waiting_on 即擋 | 讀 `fleet pm status --json` 的 waiting_on、next_evidence_due_ms；一個會自己觸發的事件 = typed waiting_on（`task:`/`card:`/`msg:`/`external:` 等）且有未來的 next_evidence_due | `fleet task progress waiting` 缺 typed 目標時 writer 直接拒絕 |
| 6 | 操作員給某 lane 的長期規則只寫在 PM memory，沒進該 lane 的 CLAUDE.md | 新 hook `hooks/lane-rule-landing-guard.js`：PM 席 PreToolUse(Write\|Edit) 寫到 `.../memory/*.md`，內容是 lane 長期規則（frontmatter type 為 feedback 或 project，且點名某 lane／席位，並含「一律／不得／必須／長期／以後」）時，要有獨立一行 `落地: <repo>@<sha7-40>` 或 `落地: task:<26碼>`；另提供 `scripts/lane-rule-landing-scan.js <memory目錄>` 掃既有檔 | `<repo>@<sha>` 用 `git -C <repo> show --name-only <sha>` 驗該提交動到 `CLAUDE.md`；`task:` 用 show 驗存在且未終態；`落地: pm-only:<理由>` 只給非 lane 規則 | 無 |

Hook 只讀工具輸入的路徑與內容，不讀不寫真 `~/.claude`；scan 腳本只掃呼叫者給的目錄，測試用沙箱目錄。

## 2.5 Global Constraints
- Node >= 20.10，只用內建模組；新腳本 stderr 輸出與退出碼，不新增 JSON-schema 腳本。
- 不新增信任機制（hash chain、事件帳本、attestation）；驗證一律獨立重導（ADR-0001）。
- 每道新增或修改的檢查附反向探針：先紅後綠（evidence-discipline §58）。
- 內部錯誤一律 fail-open（一行 stderr + 稽核列）；各 hook 有 `AUTOPILOT_<NAME>=off` 開關，跳過要稽核。
- 公開 repo 不放私有值；測試用沙箱 HOME、假 `FLEET_BIN`，不碰真 fleet 與真 `~/.claude`。
- 測試 `nice -n 19`、`--jobs 2`；重命令走 `heavy-run`（本機有時）。

## 2.6 Change-policy decisions
- Compatibility impact: 關卡預設開會讓舊流程被擋；`pm_terminal_guard`、`askpm-log`、`askpm-remind` 由預設惰性改預設開，列為本計畫唯一行為變更，換版前 canary 一席。其餘為新增 hook，皆可用環境變數關。
- Dependency decision: none（內建模組，無新套件）。

## 3. File-structure map（scope）
| 檔案 | 責任 |
|---|---|
| hooks/pm-terminal-call-guard.js（改） | 樣本 3、4 的 cancel／accept 檢查；樣本 2 accept 路徑接線 |
| scripts/lib/dangling-close.js（新）+ .test.js | 樣本 2 判斷函式（文字偵測 + 後續驗證） |
| hooks/close-dangling-guard.js（新）+ .test.js | 樣本 2 assignee 側結案 |
| hooks/pm-backlog-stop-gate.js（改）+ .test.js | 樣本 1（ask 逾 30 分）、樣本 5(a)（wait_untyped） |
| scripts/pm-ask.js（改）+ .test.js | 樣本 1 `progress --task` 驗證 |
| hooks/askpm-log.js、hooks/askpm-remind.js、hooks/README.md、hooks/gates.tsv、hooks/hooks.json、scripts/lib/config-keys.json | 預設開與註冊 |
| hooks/waiting-typed-guard.js（新）+ .test.js | 樣本 5(b) |
| hooks/lane-rule-landing-guard.js（新）+ .test.js | 樣本 6 |
| scripts/lane-rule-landing-scan.js（新）+ .test.js | 樣本 6 既有檔掃描 |
| scripts/g6-reverse-probe.sh（新） | 六反向 + 三正向沙箱讀回，一鍵跑，印「擋下」讀回 |
| scripts/CLAUDE.md、docs/scripts-inventory.md | 登錄新腳本（`check-claude-md-inventory.js` 會檢查）；hook 另登 hooks/README.md、hooks/gates.tsv |
| CHANGELOG.md | 一條 |

```yaml
scope:
  - { id: terminal, repo: autopilot, paths: [hooks/pm-terminal-call-guard.js, hooks/pm-terminal-call-guard.test.js, scripts/lib/dangling-close.js, scripts/lib/dangling-close.test.js, hooks/close-dangling-guard.js, hooks/close-dangling-guard.test.js] }
  - { id: ask-wait, repo: autopilot, paths: [hooks/pm-backlog-stop-gate.js, hooks/pm-backlog-stop-gate.test.js, scripts/pm-ask.js, scripts/pm-ask.test.js, hooks/askpm-log.js, hooks/askpm-remind.js, hooks/waiting-typed-guard.js, hooks/waiting-typed-guard.test.js] }
  - { id: lane-rule, repo: autopilot, paths: [hooks/lane-rule-landing-guard.js, hooks/lane-rule-landing-guard.test.js, scripts/lane-rule-landing-scan.js, scripts/lane-rule-landing-scan.test.js] }
  - { id: probe-reg, repo: autopilot, paths: [scripts/g6-reverse-probe.sh, hooks/hooks.json, hooks/gates.tsv, hooks/README.md, scripts/lib/config-keys.json, scripts/CLAUDE.md, docs/scripts-inventory.md, CHANGELOG.md] }
```

## 4. Phases
<!-- phases:v1 -->
| # | label | size | acceptance_cmd | 上線 |
|---|---|---|---|---|
| P0 | 探針：沙箱 fleet 確認 done_when_items 的 ref 欄位、show 的 children／終態名稱、`task_status` MCP 欄位 | XS | `timeout 120 node scripts/g6-reverse-probe.sh --probe-fields`（印欄位讀回） | 2026-12-05 |
| P1 | terminal：樣本 2（accept 側）、3、4 | M | `timeout 300 nice -n 19 node --test hooks/pm-terminal-call-guard.test.js scripts/lib/dangling-close.test.js` | 2026-12-05 |
| P2 | close-dangling-guard（樣本 2 assignee 側）+ waiting-typed-guard（樣本 5b） | S | `timeout 300 nice -n 19 node --test hooks/close-dangling-guard.test.js hooks/waiting-typed-guard.test.js` | 2026-12-05 |
| P3 | stop-gate 兩類 RED + pm-ask 驗證 + askpm 預設開（樣本 1、5a） | M | `timeout 300 nice -n 19 node --test hooks/pm-backlog-stop-gate.test.js scripts/pm-ask.test.js` | 2026-12-06 |
| P4 | lane-rule-landing-guard + scan（樣本 6） | S | `timeout 300 nice -n 19 node --test hooks/lane-rule-landing-guard.test.js scripts/lane-rule-landing-scan.test.js` | 2026-12-06 |
| P5 | 一鍵探針、登錄、affected 套件、PM 給 go 後 canary 一席再全面換 | S | `timeout 600 nice -n 19 bash scripts/g6-reverse-probe.sh`（六擋三過） | PM go 後 |
<!-- /phases -->
P1、P2、P3、P4 互不依賴，可同時派給便宜席（各一個 worktree）；P5 依賴 P1-P4，P0 先於 P1。

## 5. Test / validation（反向探針：沙箱讀回做法）
共同：`scripts/g6-reverse-probe.sh` 建暫存目錄當 `HOME`、`XDG_STATE_HOME`、`AUTOPILOT_STATE_DIR`，放一支假 `fleet`（`FLEET_BIN`；`show`／`pm status`／`task list` 回固定 JSON 夾具），把每個樣本以 hook 的 stdin JSON 餵入，讀回 exit code 與 stderr/stdout 的「BLOCKED」。每個樣本先在關卡關閉（`AUTOPILOT_..=off`）時跑一次，讀回「放行」（紅），再開啟讀回「擋下」（綠）；探針自己斷言，最後印六行「擋下」與三行「通過」。
1. 反向：askpm 夾具有一條 31 分鐘前的操作員 ask、無處置、假 fleet 無對應單 → stop-gate 擋。
2. 反向：`task_result done` 文字含「建議下一步另開單」、無 `後續:` 行、show 無子單 → 擋。
3. 反向：cancel note 含 `併入 <X>`，假 fleet 的 X 為 done，另一個 X 不存在 → 兩次皆擋。
4. 反向：accept，show 夾具 done_when_items 有一項無 ref → 擋並列該項。
5. 反向：`fleet task progress <id> waiting` 無 `--waiting-on`；以及 pm status 夾具一張 waiting 且缺 next_evidence_due → 擋／RED。
6. 反向：PM 寫 memory 檔，內容點名某 lane 並含「一律」，無 `落地:` 行 → 擋；`scan` 對同夾具目錄列出此檔。
正向（必須通過）：A 結案帶 `後續: task:<活單>`（show 回 running）；B cancel 併入活單；C accept 且每項皆有 ref 或已勾。另補：memory 寫入帶 `落地: <repo>@<sha>` 且該 sha 動到 CLAUDE.md 通過。
live 驗收（M6 後、PM go 後）：canary 一席換版，對該席在沙箱外用一次真結案與真 cancel（併入死單）各讀回一次「擋下」，再全面換。

## 6. Risks + inversion
- 誤擋把 PM 卡住：fail-open、`off` 開關、擋下訊息帶補法；canary 先行。
- 文字偵測抓不到換說法的「建議」：這是已知殘留，由 fleet 側 writer 與 `done_when` 項目補；不擴字詞表到猜。
- 預設改開影響所有 PM 席：只在 P5 canary 後全面換。
- ref 欄位名稱猜錯：P0 先探針，欄位未確認不寫 P1 樣本 4。
- hook 本身沒在跑（evidence-discipline 舊傷）：P5 的 live 反向探針就是為此，違反一次確認被擋。

## 7. Out of scope
fleet 側 writer 與 hub 巡邏（只開單，見 §8）；改 PM 的 memory 機制；任何 hash chain／帳本；hosted CI；實作本身（本階段只交計畫）。

## 8. fleet 線單（不在本 repo）
開一張給 fleet 線的單，含四項：結案寫 dangling 規則驗證（#2）、cancel successor 狀態驗證（#3）、accept 驗 done_when ref（#4）、`progress waiting` 缺 typed 目標拒絕（#5）；外加 origin 為 operator_msg 的單 30 分鐘無子單警示（#1）。單號待開，開了回填本節；本 repo 的關卡是在 writer 上線前的過渡，上線後移除重複（pm-terminal-call-guard 檔頭既有 SUNSET）。

## 9. Open questions
無需 Board 回答；P0 探針回來若欄位名稱與計畫不符，依探針修 P1，不另問。

## Review log
- R0: author sonnet（planner），2026-12-04。manifest 與 rubric 見 `project/plans/evidence/2026-12-04-g6-leak-gates/`。
