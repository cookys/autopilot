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
| 2 | 結案寫「建議／下一步」卻沒有子單或 successor（dangling_close） | 新 hook `hooks/close-dangling-guard.js`：PreToolUse 於 `mcp__fleet__task_result`（done/accepted）、Bash `fleet task result|close`；並接進 `pm-terminal-call-guard` 的 accept 路徑（同一份判斷函式 `scripts/lib/dangling-close.js`） | 結案文字含「建議／下一步／後續／follow-up／next step」時，要有 show 的 children 中一個活單，或獨立一行 `後續: task:<26碼>`；沒有 `none:<理由>` 這種自述出口，真的無後續就不要寫「建議／下一步」；`task:` 的單號用 `fleet task show` 驗證存在、非終態、parent 為本單或與本單有 relate；本單自己有活子單也算，此時不必寫 `後續:` 行（show 的 children／list 的 parent_task_id 重導） | writer 在 commit 點驗同一規則（pm-terminal-call-guard 檔頭 SUNSET 已指向此） |
| 3 | 取消寫「併入 X」但 X 已終態或不存在 | 擴充 `pm-terminal-call-guard` cancel 路徑：note 中的 `併入 <id>`、`merge into <id>`、`殘餘: successor:<id>`、`--successor` 一律 `showTask` 驗證 | X 不存在（show 失敗且訊息為 not found）或 state 屬終態集合（done/accepted/cancelled/rejected/failed/declined）即擋；show 逾時則放行並寫稽核一列（fail-open，與現有一致） | writer 同上 |
| 4 | 只交一部分就 accept，done_when 還有項目沒有 ref | 擴充 `pm-terminal-call-guard` accept 路徑：`show` 的 `done_when_items` 每一項都需有非空 ref（`fleet task done-when attach <n> <ref>` 寫入），只勾 `checked` 沒有 ref 也擋，並列出缺 ref 的項目 | 直接讀 show 的項目欄位；ref 欄位名稱於 P0 探針用沙箱 fleet 確認，不猜 | accept 在 hub 端拒絕未 attach 的項目 |
| 5 | waiting 卻沒有 waiting_on 或 next_evidence_due | (a) `pm-backlog-stop-gate` 的 RED 增一類 `wait_untyped`：state waiting 且（waiting_on 空或不合 `TYPED_WAIT`，或 next_evidence_due 缺）；(b) assignee 側 PreToolUse hook `hooks/waiting-typed-guard.js`：Bash `fleet task progress <id> waiting` 缺 `--waiting-on`、或 MCP `mcp__fleet__task_progress`（state 為 waiting）缺 waiting_on 即擋，並涵蓋 `mcp__fleet__task_result` 的 progress 型寫入與 Bash `fleet task waiting-on <id> none`；工具名與欄位以 P0 探針結果為準 | 讀 `fleet pm status --json` 的 waiting_on、next_evidence_due_ms；一個會自己觸發的事件 = typed waiting_on（`task:`/`card:`/`msg:`/`external:` 等）且有未來的 next_evidence_due | `fleet task progress waiting` 缺 typed 目標時 writer 直接拒絕 |
| 6 | 操作員給某 lane 的長期規則只寫在 PM memory，沒進該 lane 的 CLAUDE.md | 新 hook `hooks/lane-rule-landing-guard.js`：PM 席 PreToolUse(Write\|Edit) 寫到 `.../memory/*.md`，內容是 lane 長期規則（frontmatter type 為 feedback 或 project，且點名某 lane／席位，並含「一律／不得／必須／長期／以後」）時，要有 `規則: <一句關鍵短語>`、`lane: <lane 名>` 與獨立一行 `落地: <repo>@<sha7-40>` 或 `落地: task:<26碼>`（綁定見重導欄）；另提供 `scripts/lane-rule-landing-scan.js <memory目錄>` 掃既有檔 | 規則與 lane 綁定證據：`<repo>@<sha>` 要 `git -C <repo> show <sha>` 的新增行含 `規則:` 短語，且動到的是該 lane 的 CLAUDE.md（路徑含 lane 名或該 repo 即該 lane 的 repo）；`task:` 用 show 驗未終態、assignee 為該 lane，且標題／done_when 文字含 `規則:` 短語；`落地: pm-only:<理由>` 只給非 lane 規則。反向另含：無關 lane 的 CLAUDE.md 提交、無關的活單，皆擋 | 無 |

三支新 PreToolUse hook 重用 `pm-terminal-call-guard` 的 lexer（抽到 `hooks/lib` 供共用，不複製）與 `stop-aggregator-lib` 的稽核函式；之所以不併入 pm-terminal-call-guard：它掛的是 PM 的終態呼叫，而結案、waiting、memory 寫入的工具與席位不同（assignee 側、Write/Edit），併入會讓一個 hook 混多種輸入。

樣本 6 的 `<repo>` 與 lane 名不寫死：由 `AUTOPILOT_LANE_REPO_MAP`（指向一個 JSON：lane 名到本機 repo 路徑；沙箱測試指向夾具）解析；`lane:` 必須是該 map 的鍵，不在 map 內的名稱即擋並提示補 map。Edit 類寫入由 hook 讀目標檔現況加上 new_string 合成新內容後再判斷，不只看片段。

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
| scripts/lib/dangling-close.js（新，P0）+ .test.js | 樣本 2 判斷函式（文字偵測 + 後續驗證） |
| scripts/lib/g6-fleet-fields.js（新，P0） | 欄位探針結果與夾具產生器，所有測試共用 |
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
  - { id: base, repo: autopilot, paths: [scripts/lib/dangling-close.js, scripts/lib/dangling-close.test.js, scripts/lib/g6-fleet-fields.js, scripts/g6-fleet-probe.js, scripts/g6-fleet-probe.test.js, hooks/lib/bash-lexer.js, hooks/lib/bash-lexer.test.js, hooks/pm-terminal-call-guard.js, scripts/CLAUDE.md, docs/scripts-inventory.md] }
  - { id: terminal, repo: autopilot, paths: [hooks/pm-terminal-call-guard.js, hooks/pm-terminal-call-guard.test.js] }
  - { id: close-wait, repo: autopilot, paths: [hooks/close-dangling-guard.js, hooks/close-dangling-guard.test.js, hooks/waiting-typed-guard.js, hooks/waiting-typed-guard.test.js, scripts/lib/config-keys.json] }
  - { id: ask-wait, repo: autopilot, paths: [hooks/pm-backlog-stop-gate.js, hooks/pm-backlog-stop-gate.test.js, scripts/pm-ask.js, scripts/pm-ask.test.js, hooks/askpm-log.js, hooks/askpm-log.test.js, hooks/askpm-remind.js, hooks/askpm-remind.test.js] }
  - { id: lane-rule, repo: autopilot, paths: [hooks/lane-rule-landing-guard.js, hooks/lane-rule-landing-guard.test.js, scripts/lane-rule-landing-scan.js, scripts/lane-rule-landing-scan.test.js, scripts/lib/config-keys.json, scripts/CLAUDE.md] }
  - { id: probe-reg, repo: autopilot, paths: [scripts/g6-reverse-probe.sh, hooks/hooks.json, hooks/gates.tsv, hooks/README.md, hooks/advisory-relay.js, hooks/opt-in-multiplexer.js, hooks/opt-in-manifest.json, scripts/lib/config-keys.json, scripts/CLAUDE.md, docs/scripts-inventory.md, CHANGELOG.md] }
```

## 4. Phases
<!-- phases:v1 -->
| # | label | size | acceptance_cmd | 上線 |
|---|---|---|---|---|
| P0 | 共用底座：(a) 欄位探針，權威來源取 fleet 對唯讀 `fleet task show --json` 的實際輸出與 fleet 線文件，把確認的欄位（done_when_items 的 ref、children、終態名稱、`task_status` 欄位）寫成 `scripts/lib/g6-fleet-fields.js`，夾具由它產生，不手編；(b) `scripts/lib/dangling-close.js`（文字偵測與後續驗證）；(c) `scripts/g6-fleet-probe.js`（P0 自有，印欄位讀回與夾具）；(d) 把 pm-terminal-call-guard 的 Bash lexer 抽到 `hooks/lib/bash-lexer.js` 供新 hook 共用 | S | `timeout 120 node scripts/g6-fleet-probe.js --probe-fields` 與 `timeout 120 nice -n 19 node --test scripts/lib/dangling-close.test.js scripts/g6-fleet-probe.test.js` | 2026-12-05 |
| P1 | terminal：樣本 2（accept 側）、3、4 | M | `timeout 300 nice -n 19 node --test hooks/pm-terminal-call-guard.test.js` | 2026-12-05 |
| P2 | close-dangling-guard（樣本 2 assignee 側）+ waiting-typed-guard（樣本 5b；各自獨立檔，可再拆兩席） | S | `timeout 300 nice -n 19 node --test hooks/close-dangling-guard.test.js hooks/waiting-typed-guard.test.js` | 2026-12-05 |
| P3 | stop-gate 兩類 RED + pm-ask 驗證 + askpm 預設開（樣本 1、5a） | M | `timeout 300 nice -n 19 node --test hooks/pm-backlog-stop-gate.test.js scripts/pm-ask.test.js hooks/askpm-log.test.js hooks/askpm-remind.test.js` | 2026-12-06 |
| P4 | lane-rule-landing-guard + scan（樣本 6） | S | `timeout 300 nice -n 19 node --test hooks/lane-rule-landing-guard.test.js scripts/lane-rule-landing-scan.test.js` | 2026-12-06 |
| P5 | 一鍵探針、登錄、affected 套件、PM 給 go 後 canary 一席再全面換 | S | `timeout 600 nice -n 19 bash scripts/g6-reverse-probe.sh`（六擋三過） | PM go 後 |
<!-- /phases -->
P0 先做並合進 integ 分支；P1、P2、P3、P4 都依賴 P0 的共用底座（P0 先做 fleet 欄位探針，欄位未確認 P1-P4 不開工），P0 合入後彼此檔案互不重疊（見 §3 scope，與各 phase 一對一：base=P0、terminal=P1、close/waiting=P2、ask-wait=P3、lane-rule=P4、probe-reg=P5），可同時派給便宜席（各一個 worktree，從含 P0 的分支開）；P5 依賴 P1-P4。P2 只 import P0 的 `dangling-close.js`，不自寫。

## 5. Test / validation（反向探針：沙箱讀回做法）
共同：`scripts/g6-reverse-probe.sh`（bash 外殼，內部呼叫 node 探針；驗收一律以 `bash` 執行）建暫存目錄當 `HOME`、`XDG_STATE_HOME`、`AUTOPILOT_STATE_DIR`，放一支假 `fleet`（`FLEET_BIN`；`show`／`pm status`／`task list` 回固定 JSON 夾具），把每個樣本以 hook 的 stdin JSON 餵入，讀回結果依各 hook 協定判讀：PreToolUse 看 exit 2 與 stderr 的 BLOCKED；Stop 成員看 stdout 的 `{"decision":"block"}`，且夾具要帶 fleet 叫醒回合的輸入（`pm-backlog-stop-gate` 只擋叫醒回合，見其 `isFleetWake`）。cancel／accept 夾具必須先滿足既有規則（單筆字面 26 碼、cancel 有 `殘餘:` 行、讀回憑據或關閉 `pm_readback_required`），使紅燈只可能來自新檢查；每個反向樣本另附「只改一處即通過」的對照，證明擋下的原因是新檢查。探針在清乾淨的環境下執行（清除 CLAUDE_CONFIG_DIR、XDG_CONFIG_HOME、FLEET_ADDRESS 與所有 AUTOPILOT_* 後再逐項設定），防止讀到真設定。所有新 hook 與改動的既有 hook 一律支援 `=off|0|false|no`（跳過寫稽核列）；`pm-terminal-call-guard` 的 cancel／accept 的 show 驗證不依賴 `readbackEnabled`，探針以 `AUTOPILOT_PM_TERMINAL_GUARD=1` 開啟。每個樣本先在關卡關閉（`AUTOPILOT_..=off`）時跑一次，讀回「放行」（紅），再開啟讀回「擋下」（綠）；探針自己斷言，最後印六行「擋下」與三行「通過」。
1. 反向：askpm 夾具有一條 31 分鐘前的操作員 ask、無處置、假 fleet 無對應單 → stop-gate 擋。
2. 反向：`task_result done` 文字含「建議下一步另開單」、無 `後續:` 行、show 無子單 → 擋。
3. 反向：cancel note 含 `併入 <X>`，假 fleet 的 X 為 done，另一個 X 不存在 → 兩次皆擋。
4. 反向：accept，show 夾具 done_when_items 有一項無 ref → 擋並列該項。
5. 反向：`fleet task progress <id> waiting` 無 `--waiting-on`；以及 pm status 夾具一張 waiting 且缺 next_evidence_due → 擋／RED。
6. 反向：PM 寫 memory 檔，內容點名某 lane 並含「一律」，無 `落地:` 行 → 擋；帶 `落地:` 但指向別的 lane 的舊 CLAUDE.md 提交、或指向無關活單 → 各擋一次；`scan` 對同夾具目錄列出此檔。
正向（必須通過）：A1 結案提到後續、無 `後續:` 行但 show 有活子單；A2 結案帶 `後續: task:<活單>`（show 回 running 且 parent 或 relate 為本單）；B cancel 帶 `殘餘: successor:<活單>`（note 與 `併入` 一致、successor 與被取消單不同）；C accept 且每項皆有非空 ref。另補：memory 寫入帶（短語、lane 皆吻合） `落地: <repo>@<sha>` 且該 sha 動到 CLAUDE.md 通過。
live 驗收（M6 後、PM go 後）：canary 一席換版，對該席在沙箱外用一次真結案與真 cancel（併入死單）各讀回一次「擋下」，再全面換。

## 6. Risks + inversion
- 誤擋把 PM 卡住：fail-open、`off` 開關、擋下訊息帶補法；canary 先行。
- 文字偵測抓不到換說法的「建議」：這是已知殘留，由 fleet 側 writer 與 `done_when` 項目補；不擴字詞表到猜。
- 預設改開影響所有 PM 席：只在 P5 canary 後全面換；`pm_terminal_guard` 與 askpm 預設開由 P3、P1 各自改設定預設值，P5 canary 一席後才隨 pin 全面換。
- ref 欄位名稱猜錯：P0 先探針，欄位未確認不寫 P1 樣本 4。
- hook 本身沒在跑（evidence-discipline 舊傷）：P5 的 live 反向探針就是為此，違反一次確認被擋。

## 6.5 第 2 輪審查後補充（寫入實作 brief，逐字傳給各席）
- 樣本 2：`close-dangling-guard` 只在結案態 done 觸發（accepted 與 progress 不觸發）；MCP 欄位先正規化 `result ?? status`、`content ?? text`；Bash 要看 heredoc 本文，本文由變數或命令替換組成時視為讀不到而擋並提示改字面；先剝掉否定句（無後續、無需後續、沒有下一步、no follow-up、no next step）再比對關鍵字；`accept` 路徑讀被 accept 單的結案文字（show），同一判斷。
- 樣本 3：cancel 的任何處置去向（successor、done_elsewhere、obsolete）若 note 另含 `併入 <id>`，該 id 一律驗證；`併入` 比對限定在 `併入 <26 碼>` 與 `merge into <26 碼>`，不吃一般 git merge 用語。
- 樣本 1：`pm-ask.js close --evidence` 的證據要有「晚於 ask 時間」的可重導成品：`<repo>@<sha>`（`git -C <repo> show` 的提交時間不早於 ask）或 fleet 單／訊息（show 的建立時間不早於 ask）；路徑與 URL 只在與 ask 時間可比對時收。§5 增一條反向：以早於 ask 的舊 sha 關閉 → 擋。
- 樣本 6：`落地: pm-only:<理由>` 只在 `lane:` 欄位缺席（非 lane 規則）時收；有 `lane:` 的規則不收此出口。
- 樣本 5：waiting 的合法觸發源 = typed waiting_on 指向會自己觸發的事件（`task:`／`card:`／`msg:`）或有未來的 next_evidence_due；`external:`／`resource:` 這類必須有 next_evidence_due；`wait_untyped` 在欄位滿足不變式或離開 waiting 前持續 RED，既有的處置（延長、換手）不得單獨放行；P3 附兩次呼叫的回歸（缺 due → 補 typed 但仍缺 due → 仍擋）。
- 誤擋面：dispatch 回執、單純 `git merge` 敘述、操作員或資源等待，皆需正向夾具證明放行。
- 探針：on-pass 不設 `AUTOPILOT_<GATE>`、不設 config 選擇（證明預設開，含 pm-terminal-call-guard、askpm-log、askpm-remind）；off-pass 設 `=off` 並讀回稽核列；清環境後需補設沙箱 PM 身分與 `AUTOPILOT_LANE_REPO_MAP`；`g6-fleet-probe.js` 以假 `FLEET_BIN` 執行。
- 補漏：§3 檔表加入 `scripts/g6-fleet-probe.js`、`scripts/g6-fleet-probe.test.js`、`hooks/lib/bash-lexer.js`、`hooks/lib/bash-lexer.test.js`；P1 含把 pm-terminal-call-guard 內嵌 lexer 換成共用檔；所有 `node --test` 加 `--test-concurrency=2`；P5 驗收加 `check-claude-md-inventory.js`；`lane_repo_map` 登記 config-keys.json 並在 canary 於 PM 席配置、做一次 live 樣本 6 探針。
- §8 移除條件修正：fleet 的 origin 巡邏只涵蓋有單的 ask；沒有對應單的操作員來話仍由本 repo 的 ask 逾時來源擋，該來源保留到 fleet 端獨立消費 ask 並通過同一反向探針才移除；`close-dangling-guard` 隨 #2 writer 驗證上線一併移除。

## 7. Out of scope
fleet 側 writer 與 hub 巡邏（只開單，見 §8）；改 PM 的 memory 機制；任何 hash chain／帳本；hosted CI；實作本身（本階段只交計畫）。

## 8. fleet 線單（不在本 repo）
開一張給 fleet 線的單，含五項（#1 origin 巡邏、#2、#3、#4、#5 writer 驗證）：結案寫 dangling 規則驗證（#2）、cancel successor 狀態驗證（#3）、accept 驗 done_when ref（#4）、`progress waiting` 缺 typed 目標拒絕（#5）；外加 origin 為 operator_msg 的單 30 分鐘無子單警示（#1）。單號待 PM 轉開（本席是 assignee，不能替 PM 對 fleet 線開單；2026-12-04 計畫定案時把本節交 PM），回填期限 2026-12-05 12:00Z；每項 writer 驗證上線後，移除對應的本 repo 過渡檢查（#2-#4 移除 pm-terminal-call-guard 內的對應段；#5 移除 waiting-typed-guard；#1 移除 stop-gate 的 ask 逾時來源）；本 repo 的關卡是在 writer 上線前的過渡，上線後移除重複（pm-terminal-call-guard 檔頭既有 SUNSET）。

## 9. Open questions
無需 Board 回答；P0 探針回來若欄位名稱與計畫不符，依探針修 P1，不另問。

## Review log
- G1（2026-12-04）CONDITIONAL，10 條候選阻擋，全採納並修正（0d4cd3dd6）。
- G2 CONDITIONAL，終態 generation_cap_requires_depth_0_adjudication：astra 3 條非阻擋；carbon 4 條候選阻擋（R1 樣本 2/3 通道、R2 樣本 1/6 自述出口、R5 誤擋面、R4 探針預設開與環境），內容已寫入 §6.5，未跑 repair-recheck，待 PM 裁定。
- R0: author sonnet（planner），2026-12-04。manifest 與 rubric 見 `project/plans/evidence/2026-12-04-g6-leak-gates/`。
