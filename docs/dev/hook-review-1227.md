# r12j：hooks.json 逐支查證（2026-12-27）

單號 01MASS4PA7WS9JVMVZZHWRRP2Q。對象：`hooks/hooks.json` 接上的每一支掛鉤，含 `post-tool-chain`、`opt-in-multiplexer`、`stop-aggregator` 三個總機裡再跑的每一支。同一支接多個事件合成一列。本次只查證與量測，**未改任何掛鉤**；本檔是唯一新增。

## 量法與環境

- 在本 worktree 的沙箱量（node v24.22.1、git 2.53.0、x86_64 Linux）。
- 每支都用暫存家目錄與暫存狀態目錄跑（scratch `HOME`／`XDG_STATE_HOME`／`XDG_CONFIG_HOME`／`XDG_RUNTIME_DIR`／`TMPDIR`，`AUTOPILOT_CONFIG_FILE` 指向空 `{}`），不讀真實家目錄，不讀任何行程的 environ。
- 每支用一筆固定的合理假輸入（PreToolUse Bash＝`git status --short`、Stop 帶 2 行假 transcript、PostToolUse 帶假 `tool_response` 等）連跑 10 次；表內 ms 是 10 筆排序後第 5 筆（下中位數，整數）。全部受測 57+13 支的每次執行都以 exit 0 或 2 收場，無一掛掉。
- 沙箱沒有 `fleet-hook`／`fleet-hookq`／`fleet` 執行檔：`fleet-hook-run.sh` 走它自己的 node fallback（無 fleet binary host 的實際路徑），涉 fleet 的支量到的是「fleet 查詢失敗→fail-open」的快速路徑，有 fleet 的 host 上還要加各支自帶的 1–3 s fleet 預算。
- 總機內成員以「單獨一支直接跑」量（post-tool-chain 對部分成員是同 process 執行，單獨量的數字偏上限）；chain 整體另有一行實測（見合計）。

## 主表

### 一、外殼與總機

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| fleet-hook-run.sh（PreToolUse＋PostToolUse 外殼） | 讀 stdin、查 gates-registry 決定成員跑不跑、優先交 hookq/fleet-hook binary、否則 fallback `node hooks/<stem>.js`；pre-chain 被砍且判定要擋時代回 deny | 會：chain 未跑完且必須有答案時輸出 deny（fleet-hook-run.sh:506）；其餘透傳成員結果 | 無（執行器；成員各自守界） | Claude Code hook 機制 | chain 整體實測 124 ms（pre）／142 ms（post） | 留 |
| post-tool-chain.js（PreToolUse `--pre`＋PostToolUse `--parallel` 總機） | 一個 node 行程依序跑 `--pre` 9 支／`--parallel` 8 支成員，各自 matcher＋timeout，輸出合併成一份 | 會：`--pre` 成員 exit 2 或 must-finish 未答完→合併 deny（post-tool-chain-lib.js:411,472）；遮罩成員沒跑完會補印遮罩（fleet-hook-run.sh:386-399） | 無（總機） | 同上 | 同上 | 留 |
| opt-in-multiplexer.js（PreToolUse＋PostToolUse chain 內；Stop 經 opt-in-multiplexer-stop.sh） | 按 EVENT_TABLE 挑出本事件已開啟的 opt-in 成員逐支 spawn（預設全關、只剩 askpm-log 開），合併 additionalContext／decision | 會：子程序 exit 2 原樣透傳（opt-in-multiplexer.js:167-172） | 無 | post-tool-chain-lib.js:538-543 讀它的 incomplete 標記 | Pre 46／Post 75 | 留 |
| opt-in-multiplexer-stop.sh（Stop 外殼） | 純 sh 判定「四個 Stop 成員都沒開、非 PM 席、無 console.json」就 exit 0 不啟 node；有疑慮才交 node | 不擋（透傳） | 無 | — | 90 | 留（90ms 就省掉整條 Stop node） |
| stop-aggregator-prefilter.sh（Stop 路由） | awk 一遍 payload＋transcript，把「證明沒事做」的成員從 argv 丟掉，全閒時不啟 node | 不擋（路由器） | 無 | — | 160（含 exec 進去的 stop-aggregator） | 留 |
| stop-aggregator.js（Stop 總機） | 逐支跑 7 個 Stop 成員，exit 2／`{"decision":"block"}` 合併輸出，每回合最多擋 2 次、同狀態只記一次帳（stop-aggregator-lib.js:472） | 會（合併成員 block，上限 2／回合） | 無（成員各自守） | Claude Code hook 機制 | 159 | 留 |
| per-turn-gate-subagent.sh（SubagentStop 路由） | 所有 live 目錄都沒有 `per-turn-gate/*.gate.json` 時不啟 node | 不擋 | 無 | — | 10 | 留 |
| operator-quote-source-guard.sh → operator-quote-source-guard.js（PreToolUse mcp__fleet__send\|reply\|dispatch\|task_comment） | sh 層先掃訊息有無「操作員/operator」，沒有就不啟 node；js 層對「轉述操作員卻沒附來源」的訊息加一行提醒補來源 | 不擋（明言 never sets permissionDecision，operator-quote-source-guard.js:45） | 操作員帳號：防冒充轉述操作員（operator-quote-source-guard.js:45） | 模型（提示） | 46（假輸入含「操作員」，即 js 實跑） | 留 |

### 二、PreToolUse（每次工具呼叫前）

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| bash-workdir-prefix（chain，Bash） | 設定 workdir 時把 `cd <workdir> &&` 前綴補進 Bash 指令（updatedInput）並說明一次 | 不擋（改寫） | 無 | 模型（提示） | 49 | 留（未設 workdir 近乎無作用） |
| cn-cli-outbound-guard（chain，Bash） | 指令要啟動中國雲端 CLI 時掃指令本體與它讀的檔，內部 IP／金鑰路徑／主機序號就拒絕且不回顯內容 | 會：exit 2（cn-cli-outbound-guard.js:276-281） | 資料外送＋憑證（cn-cli-outbound-guard.js:276-281） | 模型（stderr 理由） | 50 | 留 |
| depth0-delegate-gate（chain，Bash） | 跑 bash-launch-rules：Docker/env/設定檔傾印（secret-print）、預設 tmux server kill、兩種遞迴 rm 危形→deny | 會：permissionDecision deny（depth0-delegate-gate.js:132-134） | 憑證（secret-print 傾印）＋破壞指令（depth0-delegate-gate.js:132-134） | 模型（deny 理由） | 62 | 留 |
| claude-home-read-guard（chain，Read\|Grep\|Glob\|Bash\|Edit\|Write\|MultiEdit\|NotebookEdit） | 判定工具目標是否落進操作員的 Claude 設定／帳號目錄（含憑證檔），界內無卡片例外就拒 | 會：permissionDecision deny（claude-home-read-guard.js:4722） | 操作員帳號＋設定目錄（含憑證）（claude-home-read-guard.js:4722） | 模型（deny 理由） | 54 | 留 |
| seat-test-direct-log（chain，Bash） | build host（有 /etc/hangar/gate-exec-tools.tsv）上，seat 繞過閘直接跑 bats/cargo/npm/yarn test 時記一筆 jsonl | 不擋（audit-only） | 無 | repo 內查無程式讀者（`seat-test-direct.jsonl` 只有 README 與測試提到） | 31 | 要問：audit 檔目前無程式讀者，留誰讀、改發 fleet 事件、或刪，請 PM 決定 |
| session-poll-warn（chain，CronCreate\|ScheduleWakeup\|Bash） | 要建 session 內排程或 while+sleep 前景輪詢時，提醒改用 fleet watch 與 waiting_on | 不擋（additionalContext） | 無 | 模型（提示） | 32 | 留（prefilter 後極低頻） |
| fleet-task-now（chain，Bash） | 把裸 `fleet task show <id>` 改寫成 `--now`（只印當前狀態），省 context | 不擋（改寫） | 無（省 token） | 模型（輸出縮小） | 46 | 留 |
| lease-progress-emit（chain `.*`＋PostToolUse Bash＋PostToolUseFailure Bash＋SubagentStart） | 偵測到成功 `git commit`（sha16）或測試指令跑完時，向 `fleet event emit` 發一筆 autopilot.agent-event/1 進度事件 | 不擋（fail-open） | 無 | fleet 單頁／watch（外部） | 43 | 留 |
| ask-decision（PreToolUse AskUserQuestion\|EnterPlanMode\|ExitPlanMode；PostToolUse 腿由 audit-log host） | depth-0 開問題時寫進 decision 檔，答案或 session 結束時關檔 | 不擋（寫檔） | 無 | mods/live（decide.ts、model.ts、register.ts 等讀 decision 檔） | 89 | 留 |
| dispatch-model-guard（PreToolUse Task\|Agent\|mcp__fleet__dispatch） | 派遣到貴引擎（fable 等）時 deny 提醒改派或標 intentional；worker 沒寫 model 時改寫成 sonnet | 會：deny／ask（dispatch-model-guard.js:239-253），另 updatedInput 改寫 model | 花錢（dispatch-model-guard.js:239-253） | 模型（deny 理由） | 93 | 留 |
| subagent-budget（PreToolUse Task\|Agent＋PostToolUse TaskStop＋SubagentStop） | 從 subagent transcripts 現算 lane 花費，超提示額 10 倍或 runaway ceiling 就擋派遣；TaskStop／SubagentStop 結算 | 會：permissionDecision deny（subagent-budget.js:1556,1635） | 花錢（subagent-budget.js:1556,1635） | 模型（deny 理由） | 55 | 留 |
| subagent-refill（PreToolUse Task\|Agent＋SubagentStart＋SubagentStop） | 把 child start／end 排進 fleet 寫入 outbox，維持順序；opt-in 子柄 subagent-refill-hint 開了才算 refill 建議 | 不擋 | 無 | scripts/fleet-outbox-drain.js、scripts/lib/fleet-seat-write.js | 50 | 留 |
| pii-read-guard（PreToolUse Read\|Grep） | 讀檔／內容 grep 前先驗目標有無個資（身分證/手機/卡號），有就擋並指向 safe-inspect | 會：permissionDecision deny（pii-read-guard.js:76-77） | 資料外送（個資進對話；pii-read-guard.js:76-77） | 模型（deny 理由） | 57 | 留 |

### 三、PostToolUse（每次工具呼叫後）

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| audit-log（chain `.*`） | live-state 寫入者的 host：awaiting-owner 收尾、subagent last-tool 戳、ask-decision 關檔、merge-task-status 都在本 process 跑，本身不再記 command log | 不擋 | 無 | mods/live（activity 戳） | 51 | 留 |
| failure-escalation（chain `.*`） | 數連續 Bash 失敗，L1 起注入「換方法／調查步驟」要求，並寫 usage row | 不擋（additionalContext） | 無 | scripts/hook-usage-rollup.js:129（runs 統計）＋模型 | 44 | 留 |
| secret-output-redact（chain，Bash） | 把工具輸出裡的金鑰／token／個資遮掉（updatedToolOutput），遮不完全換封面文字 | 不擋（改寫輸出） | 憑證＋個資（secret-output-redact.js:35） | 模型（遮後輸出） | 48 | 留 |
| suggest-compact（chain，Write\|Edit） | 數 Write\|Edit 次，50 起每 25 次提示寫交接檔 | 不擋 | 無 | 模型（提示）；計數檔 /tmp/claude-tool-count-* 只有自己讀 | 32 | 併到 context-budget（同為「該收斂」提示，後者已有 per-session 狀態檔與提示管線） |
| pm-output-cap（chain，Bash\|mcp__.*） | PM 席輸出超 40 行就全文落檔、只留前 40 行加指路 | 不擋（截斷） | 無 | 人（全文檔）；opt-in＋PM gate，預設不跑 | 46 | 留 |
| context-budget（chain `.*`；另一支直接註冊在折疊時於 sh 層 exit 0 不啟 node） | 記每 session context 用量檔，到 T2/T3 門檻提示 compact／交接並記 landFire | 不擋（提示） | 無 | context-land-gate.js、task-boundary-clear.js、自身 | 67 | 留 |
| session-tasks（PostToolUse TaskCreate\|TaskUpdate\|TaskList＋TaskCreated＋TaskCompleted） | 維護 `<live>/tasks/<sid>.json`（狀態機＋counts） | 不擋 | 無 | mods/live（model.ts、register.ts） | 69 | 留 |
| native-msg-record（PostToolUse SendMessage＋Stop aggregator 成員） | 原生訊息寫 outbox 供 hub 讀；Stop 時掃 transcript，對「向同儕要憑證／授權」的敏感請求回 block 要求改走 hub | 會：decision block（native-msg-record.js:110-111） | 操作員帳號＋憑證：敏感授權必須由操作員在 hub 提（native-msg-record.js:110） | scripts/native-msg-outbox.js（drainer）；hub | 49（SendMessage 腿）／42（Stop 腿） | 留 |
| native-msg-flush（PostToolUse mcp__fleet__.*） | 本席身份列 in-process 送出後重啟 outbox drainer（R8 S3） | 不擋 | 無 | scripts/native-msg-outbox.js | 50 | 留 |
| plan-receipt（PostToolUse mcp__fleet__task_accept） | 接下帶 Plan/Phase 標記的單後找 evidence commit、跑 finish-triage 評估、以 fleet task comment 回收據 | 不擋 | 無 | fleet 單頁（comment，外部） | 48 | 留 |
| waiting-on-remind（PostToolUse task_progress\|task_result） | 單進 waiting 卻沒寫 typed waiting_on 時提醒一句 | 不擋 | 無 | 模型（提示） | 45 | 留 |
| task-boundary-clear（PostToolUse task_result＋Stop） | result done 先記 boundaryPending，Stop 若無在飛且 context≥門檻，向 courier 請 `fleet seat clear`（auto_restart 開了才動） | 不擋（發清除請求） | 無 | 自身狀態檔＋courier | 44 | 留 |
| agent-usage-close（PostToolUse／PostToolUseFailure Agent\|Task） | 補上該 run_id 的 dispatch_usage 收尾列 | 不擋 | 無 | scripts/dispatch-hetero.sh、scripts/seat-tps.js 等 usage 統計 | 47 | 留 |

### 四、Stop（每回合結束）

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| cost-tracker（Stop＋SubagentStop） | 從 transcript 增量（cursor 去重）算每 session token／成本寫進 costs jsonl | 不擋 | 無（花錢記帳） | scripts/cost-digest.js 等成本報表 | 51 | 留 |
| dirty-protected-paths.sh → .js（Stop） | git tree 的保護路徑有改動時 systemMessage 提醒；sh 層先把「乾淨 tree」等必靜默 case 擋掉 | 不擋 | 無 | 人（systemMessage） | 1471（本 repo `git status -uall` 的帳，與 tree 大小成正比） | 留；改成不同步跑或限縮 untracked 掃描（1.5 s 是本次量測最大單支） |
| unmerged-ship-advisory.sh → .js（Stop） | 15 分鐘節流掃已審未併（SHIP-AS-IS）分支並提醒 | 不擋 | 無 | 模型／人（提醒）；節流戳自己讀 | 11 | 留 |
| redo-on-reject（Stop aggregator 成員） | 掃 transcript 裡被否決的單，符合 open\|running\|queued、無在飛 dispatch、依賴皆 done 時，detached 重派 redo-dispatch.js | 不擋（重派後 exit 0） | 無 | state/redo-dispatch/*.log、redo-on-reject-audit.jsonl（自身＋審計） | 50 | 留 |
| askpm-remind（Stop aggregator 成員） | PM 席有未處置的 open ask 時，第一個 Stop 記 reminded 並 systemMessage 列三種處置，第二個 Stop 代寫回覆列 | 不擋（systemMessage） | 無 | askpm jsonl（PM／人） | 48 | 留 |
| context-land-gate（Stop aggregator 成員） | context-budget 記了 T2/T3 land fire 而交接檔沒更新時，每 tier 提醒一次寫交接 | 不擋（2026-12 起只 prompt，context-land-gate.js:80-84） | 無 | 模型（提示） | 92 | 留 |
| per-turn-gate（Stop aggregator 成員＋SubagentStop 經 per-turn-gate-subagent.sh） | opt-in；每回合跑專案 verifier，reportable 且未超上限就 block 一次 | 會：decision block（per-turn-gate.js:577） | 無（專案自訂規則） | 模型（block 理由） | 43 | 留（opt-in，預設關） |
| pm-p0-stop-gate（Stop aggregator 成員） | PM 席的 P0 單靜默 10 分／證據逾期時，把提示寫進 advisory queue | 不擋（reminder class） | 無 | advisory-relay.js（下輪 UserPromptSubmit 交出） | 39 | 留 |
| pm-backlog-stop-gate（Stop aggregator 成員） | PM 請的單卡 RED（stuck/overdue/result_reported）沒處理就給 block 理由，由 aggregator 合併執行 | 會（經 aggregator，stop-aggregator-lib.js:472） | 無（PM 流程） | 模型（block 理由） | 45 | 留 |
| awaiting-owner（SessionEnd＋Stop＋StopFailure＋SubagentStart＋SubagentStop＋PermissionRequest＋Notification；PostToolUse/UserPromptSubmit 腿由 audit-log／advisory-relay host） | 維護 `<live>/attention/<sid>.json`，記下 session 在等人的什麼事，等完收掉 | 不擋 | 無 | mods/live（model.ts、register.ts、metering.ts 等） | 76 | 留 |
| bg-quiet-sweep（Stop＋UserPromptSubmit） | 把 bg-quiet 收據 `.ok` 對應的 fleet watch 取消並改名 `.swept`；UserPromptSubmit 順帶把掃掉的收據列成 additionalContext | 不擋 | 無 | 自身收據目錄（收據由 scripts/bg-quiet.sh 寫） | 41 | 留 |

### 五、回合外事件

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| state-checkpoint（PreCompact＋PostCompact） | 壓縮前把 transcript 要點逐字寫 `compaction-state-<sid>.md`，壓縮後收尾 | 不擋 | 無 | hooks/session-start.js、scripts/lib/compaction-handoff.js | 2353（只在 Compact 時付） | 留 |
| session-start（SessionStart） | 組開場 context（任務／attention／交接／compaction 狀態注入） | 不擋 | 無 | 模型（context 注入） | 155 | 留 |
| version-drift-check（SessionStart） | dev clone 落後 upstream 時提醒一句（無網路） | 不擋 | 無 | 模型（提示） | 56 | 留 |
| runs-watch-autostart（SessionStart；PostToolUse 腿由 audit-log host） | opted-in repo 開場確保唯一專案 watcher 與 live pointer | 不擋 | 無 | live band（watcher） | 98 | 留 |
| session-handoff（SessionEnd） | 寫機器交接狀態（~/.autopilot），下次 SessionStart 注入後刪 | 不擋 | 無 | hooks/session-start.js:462 | 52 | 留（handoff_inject 開了才動） |
| session-mode-end（SessionEnd） | 刪 plain／過期 marker、把 l3–l6 marker 夾到 +20 min 等回罩 | 不擋 | 無 | session-mode marker 體系（session-start／refresh） | 74 | 留 |
| advisory-relay（UserPromptSubmit） | 把 cost-tracker／check-console／batch-format／PM 閘在 Stop 寫的提示佇列一次倒成一段 additionalContext，並 host awaiting-owner／runs-watch／askpm-log 的 prompt 腿 | 不擋 | 無 | 模型（context 注入） | 125 | 留 |
| rolling-input-record（UserPromptSubmit） | 把人類 prompt 附加到 seat rolling 檔 | 不擋 | 無 | context-land-gate.js、session-start.js、lib/deferred-clear.js | 47 | 留 |
| past-reference-recall（UserPromptSubmit） | prompt 提到「之前說的」時，從 hippo records 與本 session transcript 注入關鍵字命中 | 不擋 | 無 | 模型（context 注入） | 46 | 留 |
| session-mode-refresh（UserPromptSubmit） | /clear 後第一個 prompt 把未逾期夾過的 marker 續回 24 h | 不擋 | 無 | session-mode marker 體系 | 72 | 留 |
| subagent-fleet-task（SessionStart resume＋SessionEnd＋PostToolUse TaskStop＋SubagentStop） | 子代理結束時往它的 Fleet-Task 補一筆 `dispatch:<role> <status>` 進度列，並用 `fleet child end` 收 child registry | 不擋（fail-open） | 無 | fleet 單頁（外部）＋child registry | 81 | 留 |

### 六、opt-in 成員（總機內；預設關，開啟後實測）

| 檔名（接的事件） | 做什麼 | 會不會擋 | 守的界線（行號） | 輸出的讀者 | ms | 建議 |
|---|---|---|---|---|---|---|
| branch-protection（PreToolUse Bash） | force push 或在保護分支（main/master）直接 commit 時擋下 | 會：exit 2（branch-protection.js:69,85,94） | 無（repo 紀律） | 模型（block 理由） | 56 | 留 |
| exec-boundary（PreToolUse Bash） | 四層 K2 執行邊界規則，命中即拒 | 會：exit 2（exec-boundary.js:322） | 無（專案自訂邊界） | 模型（block 理由） | 49 | 留 |
| commit-secret-scan（PreToolUse Bash git commit） | 掃 staged 內容有無金鑰，有就擋 commit | 會：exit 2（commit-secret-scan.js:74） | 憑證（commit-secret-scan.js:74） | 模型（block 理由） | 55 | 留；目前 opt-in 預設關，要不要改預設開——要問 |
| accumulator（PostToolUse Write\|Edit） | 收集本 session 編輯過的 JS/TS 檔路徑清單 | 不擋 | 無 | batch-format.js（Stop 時消費） | 42 | 留 |
| test-runner（PostToolUse Write\|Edit） | 找編輯檔的兄弟測試檔並跑，失敗寫 stderr | 不擋 | 無 | 模型／人（stderr） | 42 | 留 |
| design-quality（PostToolUse Write\|Edit） | 前端編輯出現模板味時警告 | 不擋 | 無 | 模型（警告） | 42 | 留 |
| plan-gap-hint（PostToolUse Bash git commit） | commit 後跑 scripts/plan-gap-hint.js，把缺口提示成 additionalContext | 不擋 | 無 | 模型（提示） | 8090 | 留，但 8 秒是 opt-in 成員最貴；值得要問是否加 timeout 或改非同步 |
| work-order-adopt（PostToolUse Bash\|task_progress） | fleet task progress payload 與 live marker 不符（或 marker 無 stage）時跑 adopt | 不擋 | 無 | scripts/work-order-adopt.js（寫 marker） | 154 | 留 |
| reload-watch（PostToolUse `.*`） | plugin／設定檔 mtime 變了就提醒 /reload-plugins | 不擋 | 無 | 模型（提醒） | 41 | 留 |
| session-summary（Stop） | 寫 session 摘要 md（cwd、git status、近期 commit），多次 Stop 附加 | 不擋 | 無 | 人（~/.claude/sessions/*.md） | 747 | 留 |
| check-console（Stop） | 掃本 session 改過的 JS/TS 檔裡的 console.log | 不擋 | 無 | 模型（警告） | 918 | 留 |
| batch-format（Stop） | 把 accumulator 收的編輯檔批次 prettier＋tsc | 不擋 | 無 | 模型／人（stderr） | 45 | 留 |
| askpm-log（Stop，預設開；UserPromptSubmit 腿由 advisory-relay host） | PM 席把 operator prompt 與該回合回覆對齊寫進 askpm jsonl | 不擋 | 無 | askpm jsonl（PM／人） | 49 | 留 |

## 合計

- 每次工具呼叫前後（Bash 為例）：**前** 1 個註冊指令（fleet-hook-run.sh → post-tool-chain `--pre`）內跑 **9 支**成員，chain 整體實測 **124 ms**（成員單獨量中位數和 413 ms 是含各自 node 啟動的上限；chain 內同 process 執行把 startup 攤掉）；sh prefilter 會再按指令內容丟掉 seat-test-direct-log／session-poll-warn／fleet-task-now 三支，實際更少。**後** 1 個 chain 內跑 **7 支**成員（suggest-compact 只配 Write|Edit），chain 整體實測 **142 ms**（成員單獨量和 374 ms）；另兩支直接註冊（context-budget、lease-progress-emit 折疊殼）在 sh 層 exit 0 不啟 node。派遣 Task/Agent 另加 3 支（93＋55＋50 ms）、Read/Grep 另加 1 支（57 ms）、fleet 訊息另加 1 支（46 ms）、問答類另加 1 支（89 ms）。
- 每回合結束（Stop）：**8 支**註冊（opt-in-multiplexer-stop.sh、cost-tracker、dirty-protected-paths.sh、unmerged-ship-advisory.sh、stop-aggregator-prefilter.sh→7 成員、awaiting-owner、bg-quiet-sweep、task-boundary-clear），中位數和 **1944 ms**，其中 1471 ms 是 dirty-protected-paths 在本 repo 跑 `git status -uall` 的帳。
- 照建議之後：suggest-compact 併入 context-budget（後 7→6 支）、dirty-protected-paths 改非同步（Stop 實感 -1.5 s）、seat-test-direct-log 與 commit-secret-scan 預設兩件事要問；守憑證／花錢／資料外送／操作員帳號的 9 支（cn-cli-outbound-guard、depth0-delegate-gate、claude-home-read-guard、pii-read-guard、secret-output-redact、commit-secret-scan、subagent-budget、dispatch-model-guard、native-msg-record，外加 operator-quote-source-guard）全留。其餘全留：前 9→9 支、後 7→6 支、Stop 8 支不變。

## 查到的順帶事實

- hooks.json 共 16 個事件、58 條註冊；本次盤成 **69 列**，覆蓋 **72 個不重複的程式檔**（其中 3 列是一支 sh 外殼搭配它的 js，記在同一列）。README 口徑的「63 wired」是以 hook stem 計，與本表的檔案數不同量法。
- 兩個「總機前純 sh prefilter」（per-turn-gate-subagent.sh 10 ms、unmerged-ship-advisory.sh 11 ms）是全表最便宜的兩支，方向正確：把 node 擋在證明有必要之後。
- 最貴幾支：plan-gap-hint 8090 ms（opt-in，只在 git commit 後付）、state-checkpoint 2353 ms（只在 Compact 付）、dirty-protected-paths 1471 ms（與 repo 大小成正比）、check-console 918 ms、session-summary 747 ms（後兩者 opt-in／Stop 才付）。熱路徑（每次工具呼叫）上，chain 整體 124／142 ms，沒有任何單支超過 100 ms。
