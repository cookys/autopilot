# Hook 盤點表（2026-12-29，本機 14 天量測）

資料：本機 14 天 hook-log／proc-row 量測。墓碑是刻意保留給未重載席位的，刪除日起滿 14 天才可刪（hooks/hook-tombstone.test.js）；本單只刪滿期的 close-dangling-guard（12-08）、pm-waive-receipt（12-09）。

| 檔名 | 接線 | 14 天紀錄筆數（含放行，非擋下次數） | 中位毫秒 | 建議 | 防什麼事故 |
|---|---|---|---|---|---|
| session-start.js | hooks.json | 6 | 5668 | 留 | 查不到（SessionStart 注入席位 context；v2.7.2 sh→Node） |
| failure-escalation.js | chain | 488 | 1 | 留 | Bash 連續失敗依次數升級要求（L0 審計→L4 結構化報告），防「同法重試不改路徑」 |
| pm-intake-a.js（+.sh） | hooks.json | 150 | 46 | 留 | 查不到（PM 席 prompt 過 pm-intake，## hits ≤10 行注入 context） |
| per-turn-gate.js | chain | 0 | - | 留 | 專案注入 verifier 每輪尾驗證，違規一次擋 stop 叫模型當輪修（BL-0055 phase 2，預設 OFF） |
| session-poll-warn.js | chain | 0 | - | 留 | 席位把長命輪詢／排程留在 session 記憶（/clear 即失）→ 導向 fleet watch 與 waiting_on |
| operator-quote-source-guard.js（+.sh） | hooks.json | 5 | 51 | 留 | gpu-lead 11-29：模型捏造操作員原話（「對調好了，等會開機」）被轉述，操作員被傳沒說過的話 |
| commit-secret-scan.js | opt-in | 0 | - | 留 | 防 secret 進 commit（git commit 時硬擋，共用 secret-patterns） |
| bash-workdir-prefix.js | chain | 0 | - | 留 | AR finding c01：Bash 每次呼叫後 cwd 重置，席位每條都重打 cd；hook 自己前置 |
| unmerged-ship-advisory.js（+.sh） | hooks.json | 6 | 1883 | 留 | SHIP-AS-IS 分支等批次數小時未合、無人注意到（跑 check-unmerged-ship.js --notify） |
| claude-home-read-guard.js | chain | 14624 | 23 | 留 | 跨席位讀寫彼此的 ~/.claude 設定與憑證（card 例外；registry 事故 01M7YMZ06ZQRH4QAQF30XCMTNZ） |
| state-checkpoint.js | hooks.json | 8 | 8678 | 留 | v2.7.1 靠 Claude Edit-append context、高負載常整段丟；v2.7.2 自解析 transcript 寫 verbatim |
| native-msg-record.js | hooks.json | 1391 | 46 | 留 | 查不到（敏感請求——憑證/金鑰/scope/核准——登記出箱供追溯） |
| context-land-gate.js | chain | 37 | 142 | 留 | 2026-12 前只為一句 handoff 提醒擋 stop 3757 次（ctl 席全機隊最多）；改 prompt-only（01MA7R9VKDB3BBTVEJJW4R13CZ） |
| seat-test-direct-log.js | chain | 0 | - | 留 | build host：審計席位繞過 gate 直接在 Bash 跑測試 suite（只記不擋） |
| past-reference-recall.js | hooks.json | 150 | 45 | 留 | 操作員引用過去時注入真實記錄，讓回答對得上「實際說過的」，防誤記/捏造前情 |
| subagent-budget.js | hooks.json | 910 | 140 | 留 | 2026-10-16/17：104 個 sonnet 子代理、8758 輪、約 $715，lane 重派 ~10 次繞過既有預算 |
| rolling-input-record.js | hooks.json | 150 | 46 | 留 | 查不到（操作員 prompt 靜默滾動記錄，供 recall/分析） |
| dirty-protected-paths.js（+.sh） | hooks.json | 36 | 119 | 留 | 2026-09-07：308 消費 repo 帶著 ~7800 行未提交變更跨一週 Codex session |
| cost-tracker.js | hooks.json | 59 | 1054 | 留 | 查不到（per-session token/成本寫 costs jsonl；Stop payload 無 usage，自 transcript 加總） |
| subagent-refill.js | hooks.json | 44 | 61 | 留 | 查不到（SubagentStart/Stop 依序 queue fleet child start/end；PM 裁定 01M99DS50K 瘦身註冊） |
| test-runner.js | opt-in | 0 | - | 留 | opt-in：JS/TS 編輯後找相鄰測試檔執行（非阻擋） |
| secret-output-redact.js | chain | 496 | 3 | 留 | Bash stdout/stderr 的 secret 進模型 context（2026-11-17 實測可重寫 tool output） |
| branch-protection.js | opt-in | 0 | - | 留 | 防 protected 分支（main/master）force-push 與直接 commit（registry 事故 01MAKP7V4X40WFAHKSXPHECZT1） |
| context-budget.js | hooks.json | 14 | 1 | 留 | 2026-07-14 transcript 研究：96%+ token 是無限長 depth-0 的 cache_read（單 session 1.12B 最差）；量真實 context 尺寸促分割 |
| audit-log.js | chain | 303 | 1 | 留 | 查不到（host PostToolUse legs：awaiting-owner 結束訊號＋subagent stamp；舊 bash-commands.log 2026-12-25 移除） |
| design-quality.js | opt-in | 0 | - | 留 | opt-in：前端編輯出現 generic template UI 跡象時警告（非阻擋） |
| version-drift-check.js | hooks.json | 6 | 58 | 留 | 2026-06-26：session 載入 2.13.1 而來源 clone 已在 2.25.8、無任何更新訊號 |
| advisory-relay.js | hooks.json | 150 | 130 | 留 | 查不到（把本 session group-S advisory queue 匯成一段 additionalContext） |
| askpm-log.js | 無 | 0 | - | 留 | 查不到（PM 席：操作員 ask 與回覆首兩行記錄，一問一答） |
| bg-quiet-sweep.js | hooks.json | 187 | 39 | 留 | 查不到（Stop/UserPromptSubmit 掃 bg-quiet receipts：取消 fleet watch、.ok→.ok.swept） |
| waiting-on-remind.js | hooks.json | 14 | 40 | 留 | 任務進 waiting 卻無帶型別 waiting_on：等待目標只存在對話記憶（clear 即失） |
| pii-read-guard.js | hooks.json | 484 | 43 | 留 | 防 PII（國籍 ID/手機/EMAIL/卡號）進 context：Read/Grep 無重寫通道，執行前擋 |
| dispatch-model-guard.js | hooks.json | 97 | 81 | 留 | 防誤派昂貴引擎：fable 派發 remind-deny，改派便宜模型或標 (intentional)（owner 2026-09-06：ask dialog 會卡死 session） |
| depth0-delegate-gate.js | chain | 13553 | 19 | 留 | BL-0019 Bash 發射守門：secret 轉儲（14 天 deny 221）、預設 tmux server、範圍外遞迴 rm（deny 30）、live checkout（deny 3） |
| task-boundary-clear.js | hooks.json | 44 | 54 | 留 | context lifecycle slice 3：自然斷點只標記（task done），絕不切斷進行中的工作 |
| subagent-fleet-task.js | hooks.json | 30 | 91 | 留 | 查不到（向子代理 brief 的 Fleet-Task 寫 [dispatch:role] 進度行；TaskStop/SessionEnd 關 registry 列） |
| lease-progress-emit.js | hooks.json | 462 | 4 | 留 | lease 計畫 L3：成功 commit／測試完成等可驗證進度發 agent-event(stage) |
| suggest-compact.js | chain | 20 | 1 | 留 | 50 次 Write/Edit 起（每 25 次）提醒寫 handoff 備份（v2.8.1 重啟） |
| session-tasks.js | hooks.json | 0 | - | 留 | 查不到（維護 <live>/tasks/<sid>.json 供 live mod 讀） |
| redo-on-reject.js | chain | 37 | 72 | 留 | 查不到（檔頭無事故記錄；掃 transcript tail） |
| askpm-remind.js | chain | 37 | 64 | 留 | PM 席：未處置 ask 上 Stop 時提醒三種處置（bind/answer/duplicate；G6 P3，非阻擋） |
| cn-cli-outbound-guard.js | chain | 45 | 1 | 留 | 防 host facts（指令全文＋引用檔案內容）隨 CN 雲端 CLI（kimi/qwen/…）外洩 |
| runs-watch-autostart.js | hooks.json | 6 | 98 | 留 | 查不到（opt-in git repo 的 session 確保單一 watcher 與 live pointer；mods P1W W1c） |
| fleet-task-now.js | chain | 40 | 120 | 留 | 裸 `fleet task show <id>` 把整單（含長 comment）倒進 context → 改寫 --now 先給一行 |
| session-mode-end.js | hooks.json | 2 | 75 | 留 | l3–l6 marker 隨 session 死亡（plan §5.A，01M7YVR04S7M46JNCTRGR68C47） |
| ask-decision.js | hooks.json | 0 | - | 留 | 防「要 owner 決定的問題只活在 chat 被捲走」：AskUserQuestion 寫 decision/2 條目（skill-text 版 eval 0/10） |
| agent-usage-close.js | hooks.json | 3 | 54 | 留 | 查不到（PostToolUse Agent/Task 補同一 run_id 的 dispatch_usage 結尾行） |
| native-msg-flush.js | hooks.json | 93 | 97 | 留 | 查不到（mcp__fleet__* 時把 native 訊息出箱 flush 掉） |
| session-handoff.js | hooks.json | 2 | 57 | 留 | 查不到（SessionEnd 寫 machine handoff state 到 ~/.autopilot，不寫 repo） |
| plan-receipt.js | hooks.json | 2 | 44 | 留 | 查不到（task_accept 後對含 Plan/Phase 行的單找最新證據寫收據） |
| session-mode-refresh.js | hooks.json | 150 | 80 | 留 | /clear 會發 SessionEnd 但不保證重發 SessionStart → UserPromptSubmit fallback 刷新（01M7YVR04S7M46JNCTRGR68C47） |
| awaiting-owner.js | hooks.json | 81 | 70 | 留 | 查不到（Claude Code 等人類期間維護 <live>/attention/<sid>.json，僅 pending 時存在） |
| accumulator.js | opt-in | 0 | - | 留 | opt-in：累計編輯過的 JS/TS 路徑供 batch-format |
| batch-format.js | opt-in | 0 | - | 留 | opt-in：Stop 時對本 session 編輯檔批量 Prettier＋tsc |
| check-console.js | opt-in | 0 | - | 留 | opt-in：掃描修改過的 JS/TS 的 console.log（只警告） |
| exec-boundary.js | opt-in | 0 | - | 留 | Replit 事故「freeze 只活在指令文字裡」：自然語言約束非執行機制；非 LLM deny 閘（01MAKP7V4X40WFAHKSXPHECZT1） |
| owner-question-guard.js | 無（disabled） | 0 | - | 留 | 防「要 owner 決定的問題只活在 chat 被捲走」：強制走 card（d-+8hex）機制 |
| plan-gap-hint.js | opt-in | 0 | - | 留 | opt-in：git commit（非 dry-run）時顯示 plan gap hint |
| reload-watch.js | opt-in | 0 | - | 留 | 防「盤上 plugin/config 已變、session 仍用啟動時快照」：mtime 變動 → /reload-plugins 提醒 |
| session-summary.js | opt-in | 0 | - | 留 | 查不到（Stop 寫 session summary：cwd/git status/近期 commit） |
| work-order-adopt.js | opt-in | 0 | - | 留 | 查不到（task_progress／`fleet task progress` 時跑 work-order-adopt.js --task） |
| pm-output-cap.js | chain | 0 | - | 留 | 查不到（PM 席 Bash/mcp__* 輸出截斷；opt-in stem＋PM gate 雙過） |
| pm-terminal-call-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | PM 終態呼叫（cancel/accept）目標狀態與讀回憑據檢查（hook-slim C4 拆，2026-12-25） |
| class-close-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 升級單（class_ticket）結案需 fault class（C4 自 close-dangling-guard 移出；would_block 21） |
| patrol-retire-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | E53：防誤停仍有職責且無健康替代心跳的巡查服務（CronDelete／systemctl stop；A 類） |
| decision-gate-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | fleet send 內容交 decision_gate.py 驗決定逐筆綁單，exit 3 時 deny（shadow 期無阻擋紀錄） |
| decision-recall-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 決定 card 讀取守門（C6 對 ruling point 2）；檔頭事故查不到 |
| lease-reclaim-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | lease reclaim 紀錄存在時拒該次呼叫（reclaim-guard.jsonl 審計列） |
| no-op-rerun-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 擋同 HEAD 重跑已綠測試／同範圍重跑全套、無新證據重複回報（shadow 期 log:warn 521） |
| agent-dispatch-shed.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | burn_more 訊號有效時擋機械 XS/S 原生子代理（改走 pool）、擋非 Claude 主席派 Work-Class: transcript（shadow） |
| lane-rule-landing-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 操作員給 lane 的長期規則只寫進 PM memory、未落地 lane CLAUDE.md／活單（g6-leak-gates #6；lib 留給 scan 用） |
| run-approval-gate.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 每 /l3-/l6 run 一次確認、之後自主到底（v2.36.17 opt-in；batch-E 拆空 UserPromptSubmit 表） |
| lane-misroute-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 跨 lane 派單應改回 misroute（純 additionalContext 提醒，opt-in） |
| scheduled-wakeup-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 自排喚醒不構成新授權（純提醒，opt-in） |
| orchestrator-edit-gate.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | depth-0 inline-edit gate（/l4-/l6，Tier B opt-in；C6 移除，lib＋codex pre-effect 保留） |
| fleet-send-work-order-guard.js | 無 | 0 | - | 留（墓碑，未滿 14 天，2027-01-08 起可刪） | 拒無 marker 宣稱 Size M+ 的 mcp__fleet__dispatch（pm-token-split 計畫；14 天 log:block:claude-home-path 12） |
| （其餘墓碑：inbox-drain-gate、lead-judge-prefilter、waiting-typed-guard、promise-needs-id-guard、pm-own-fault-gate、config-protection、pm-p0-stop-gate、pm-intake-b、residue-auto-reap、fleet-stop、foreman-guard、pm-resume-stop、decision-unbound-stop、fleet-dispatch-class、mcp-health、log-error、pm-intake-c、bash-test-timeout-guard、fleet-quota-wait-guard、subagent-self-cap、intent-capture、pm-backlog-stop-gate） | 無 | 0（pm-p0-stop-gate、pm-backlog-stop-gate 在 Stop chain 期間各 37 次墓碑過，後於 01MAKR2MQWD241R4T6S3KGD50Q 移出，aggregator 對舊名靜默跳過） | - | 留 | 未重載席位仍會 exec 舊 hooks.json 命令：drain stdin、exit 0、不報錯；wrapper 無其 case，node 墓碑必須留 |

- 同名 sh/js 併為一行：pm-intake-a、dirty-protected-paths、unmerged-ship-advisory、operator-quote-source-guard（sh 為純 shell 預濾，必要才起 node，非重複件）。
- 8 個接線基礎件非 hook 行：fleet-hook-run.sh、post-tool-chain.js、opt-in-multiplexer.js、opt-in-multiplexer-stop.sh、stop-aggregator.js、stop-aggregator-prefilter.sh、per-turn-gate-subagent.sh、capture-payload.js。
- 接線欄依量測資料 wired=：hooks.json 直登／`*:chain`；未接線但在 opt-in-manifest 記 opt-in；皆無記「無」。中位「-」= 無 node 啟動。
- 其他 gate id 資料（depth0-secret-print deny 221、depth0-recursive-delete 30、depth0-live-checkout 3、git-pre-commit 19、git-pre-push allow 3/block 2、git-pre-merge-commit 1）屬 depth0-delegate-gate／git hooks 子計數，不另列。
- 建議欄：活 hook 一律「留」（改準／併需 PM 裁定，非本單範圍）。
