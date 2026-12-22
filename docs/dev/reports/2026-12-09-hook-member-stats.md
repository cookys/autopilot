# 掛鉤成員量測

指令：`node scripts/hook-member-stats.js --days 14 --probe-injection`

## 這台主機有哪些席的記錄

Session 數：24。席名：autopilot--claude、usage-repo--claude、fleet--claude、lab--claude、sps-canary--claude。

2026-11-25T07:19:30.812Z 至 2026-12-09T07:19:30.812Z（UTC）；主機以外未計。

僅計可觀測記錄。跨事件共用的成員合列。呼叫數是執行記錄筆數；若父子程序皆記錄，可能重複。擋停與改寫取各來源相應筆數最大值，單位為記錄；規則命中可能一呼叫多筆。Stop 成員回傳 block 後仍可能被匯總器放行。
warn 混含 additionalContext 與 systemMessage，Stop 的 pass 亦未區分提示。無法辨別時標未知。advisory sink 記排隊文字，不能證明已注入。耗時單位為秒，p95 取最近秩。

## 資料源

- runs：~/.local/state/autopilot/guard-stats.jsonl，2026-12-03T23:13:09.248Z 至 2026-12-09T07:19:23.114Z，無效列 7
- decisions：~/.local/state/autopilot/hook-log.jsonl，2026-12-02T16:15:23.401Z 至 2026-12-09T07:18:13.822Z，無效列 0
- stop：~/.local/state/autopilot/stop-aggregator-audit.jsonl，2026-12-02T16:21:36.412Z 至 2026-12-09T07:18:50.552Z，無效列 0
- autofill：~/.autopilot/pm-intake-c/autofill.jsonl，無日期記錄，無效列 0
- receipt：~/.local/state/autopilot/plan-receipt-audit.jsonl，2026-12-04T21:47:25.273Z 至 2026-12-06T10:02:59.389Z，無效列 0
- unresolved：~/.local/state/autopilot/unresolved-body.jsonl，無日期記錄，無效列 0
- dispatch：~/.local/state/autopilot/brain-tier-dispatch.jsonl，2026-12-04T10:16:15.993Z 至 2026-12-08T19:31:41.763Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/0c9f6022-fb2d-4ab9-9153-beeeebe9b1e3.jsonl，2026-12-08T15:30:57.366Z 至 2026-12-08T15:37:55.027Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/21d2962e-1684-4605-a8f3-ae3f705a3254.jsonl，2026-12-08T04:58:14.600Z 至 2026-12-08T05:04:38.804Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/24e27425-a118-413a-9172-e474cc21c503.jsonl，2026-12-08T04:44:05.085Z 至 2026-12-08T04:58:37.340Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/5bb6ad8d-b0b4-4ce0-9fb8-093a3398e88e.jsonl，2026-12-09T05:56:31.924Z 至 2026-12-09T06:34:23.095Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/61ad68fd-7926-4c96-862c-e28366a78f6b.jsonl，2026-12-08T04:26:26.236Z 至 2026-12-08T04:27:17.090Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/6555f90c-3067-405e-8173-24523daef45c.jsonl，2026-12-08T03:54:00.699Z 至 2026-12-09T07:17:51.318Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/93b140b6-3fa8-464e-af8e-0ad13d4bd412.jsonl，2026-12-08T03:22:37.594Z 至 2026-12-08T14:08:46.107Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/b5c1ed55-554f-4441-8f74-b17d82584d91.jsonl，2026-12-08T04:33:05.325Z 至 2026-12-08T04:40:40.264Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/cbcbcdf5-836e-46d5-b9f5-d819a964f6a4.jsonl，2026-12-09T05:07:43.995Z 至 2026-12-09T05:47:05.026Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/d75352b9-9042-4d47-8976-80e3d69c6e16.jsonl，2026-12-08T04:09:24.609Z 至 2026-12-08T04:09:24.609Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/ffc6733b-ae8d-4bda-8606-d5a330360ac2.jsonl，2026-12-08T15:53:43.730Z 至 2026-12-09T06:03:20.144Z，無效列 0

| 成員 | 啟用狀態 | 事件 | 多工器 | 呼叫數 | 擋停數 | 改寫數 | 提示數 | 耗時中位數 | p95 | 資料源 |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---|
| accumulator | opt-in 未開 | PostToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| advisory-relay | 預設開 | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| agent-dispatch-shed | 預設開 | PreToolUse | 直接 | 2461 | 0 | 0 | 0 | 0.047 | 0.059 | runs |
| ask-decision | 預設開 | PreToolUse | 直接 | 1 | 1 | 0 | 0 | 0.036 | 0.036 | runs |
| askpm-log | 預設開 | Stop | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| askpm-remind | 預設開 | Stop | stop-aggregator | 8481 | 0 | 0 | 未知 | 0.043 | 0.064 | runs |
| audit-log | 預設開 | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| awaiting-owner | 預設開 | SessionEnd<br>Stop<br>StopFailure<br>SubagentStart<br>SubagentStop<br>PermissionRequest<br>Notification | 直接<br>直接<br>直接<br>直接<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| bash-test-timeout-guard | 預設開 | PreToolUse | 直接 | 95903 | 311 | 0 | 0 | 0.034 | 0.044 | runs |
| bash-workdir-prefix | 預設開 | PreToolUse | post-tool-chain --pre | 94837 | 0 | 0 | 0 | 0.031 | 0.134 | runs |
| batch-format | opt-in 未開 | Stop | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| bg-quiet-sweep | 預設開 | UserPromptSubmit<br>Stop | 直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| branch-protection | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| check-console | opt-in 未開 | Stop | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| class-close-guard | 預設開 | PreToolUse | post-tool-chain --pre | 1115 | 0 | 0 | 0 | 0.115 | 0.13 | runs |
| claude-home-read-guard | 預設開 | PreToolUse | post-tool-chain --pre | 101362 | 513 | 0 | 0 | 0.028 | 0.17 | runs |
| cn-cli-outbound-guard | 預設開 | PreToolUse | post-tool-chain --pre | 94837 | 0 | 0 | 0 | 0.036 | 0.15 | runs |
| commit-secret-scan | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| config-protection | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| context-budget | 預設開 | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| context-land-gate | 預設開 | Stop | stop-aggregator | 8481 | 24 | 0 | 未知 | 0.079 | 0.111 | runs, stop |
| cost-tracker | 預設開 | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| decision-gate-guard | 預設開 | PreToolUse | post-tool-chain --pre | 96268 | 0 | 0 | 0 | 0.026 | 0.141 | runs |
| decision-recall-guard | 預設開 | PreToolUse | post-tool-chain --pre | 97384 | 12 | 0 | 0 | 0.037 | 0.144 | runs |
| decision-unbound-stop | 預設開 | Stop | 直接 | 7366 | 0 | 0 | 0 | 0.027 | 0.035 | runs |
| depth0-delegate-gate | 預設開 | PreToolUse | post-tool-chain --pre | 98735 | 2376 | 8152 | 未知 | 0.052 | 0.163 | runs, decisions |
| design-quality | opt-in 未開 | PostToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| dirty-protected-paths | 預設開 | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| dispatch-model-guard | 預設開 | PreToolUse | 直接 | 2501 | 237 | 1006 | 未知 | 0.256 | 1.576 | runs, decisions, dispatch |
| exec-boundary | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| failure-escalation | 預設開 | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| fleet-dispatch-class | 預設開 | PreToolUse | 直接 | 638 | 66 | 4 | 0 | 0.035 | 0.046 | runs |
| fleet-quota-wait-guard | 預設開 | PreToolUse | 直接 | 3698 | 4 | 0 | 0 | 0.022 | 0.033 | runs |
| fleet-send-work-order-guard | 預設開 | PreToolUse | 直接 | 4023 | 85 | 2 | 0 | 0.033 | 1.422 | runs, decisions |
| fleet-stop | opt-in 未開 | Stop | stop-aggregator | 8481 | 0 | 0 | 未知 | 0.035 | 0.053 | runs |
| foreman-guard | 預設開 | PreToolUse | post-tool-chain --pre | 95078 | 2547 | 0 | 未知 | 0.059 | 0.127 | runs |
| inbox-drain-gate | 預設開 | Stop | stop-aggregator | 8481 | 0 | 0 | 未知 | 0.038 | 0.06 | runs |
| intent-capture | 預設開 | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| lane-misroute-guard | 預設開 | UserPromptSubmit | 直接 | 17592 | 0 | 0 | 未知 | 0.023 | 0.031 | runs |
| lane-rule-landing-guard | 預設開 | PreToolUse | 直接 | 4617 | 0 | 0 | 0 | 0.026 | 0.036 | runs |
| large-file-warner | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| lease-progress-emit | 預設開 | PreToolUse<br>PostToolUse<br>PostToolUseFailure<br>SubagentStart | post-tool-chain --pre<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| lease-reclaim-guard | 預設開 | PreToolUse | post-tool-chain --pre | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| log-error | 預設開 | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| mcp-health | opt-in 未開 | PreToolUse<br>PostToolUseFailure | opt-in-multiplexer<br>opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| native-msg-flush | 預設開 | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| native-msg-record | 預設開 | PostToolUse<br>Stop | 直接<br>stop-aggregator | 8481 | 1 | 0 | 未知 | 0.051 | 1.066 | runs, stop |
| no-op-rerun-guard | 預設開 | PreToolUse<br>PostToolUse<br>Stop | 直接<br>直接<br>直接 | 163025 | 0 | 0 | 239 | 0.034 | 0.049 | runs, decisions |
| operator-quote-source-guard | 預設開 | PreToolUse<br>Stop | 直接<br>stop-aggregator | 21009 | 18 | 0 | 未知 | 0.032 | 0.053 | runs |
| opt-in-multiplexer | 預設開 | PreToolUse<br>PostToolUse<br>PostToolUseFailure<br>Stop | post-tool-chain --pre<br>post-tool-chain --parallel<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| orchestrator-edit-gate | opt-in 未開 | PreToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| owner-question-guard | 預設開 | Stop | stop-aggregator | 8481 | 494 | 0 | 未知 | 0.469 | 3.073 | runs, stop |
| past-reference-recall | 預設開 | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| patrol-retire-guard | 預設開 | PreToolUse | post-tool-chain --pre | 94837 | 0 | 0 | 0 | 0.025 | 0.14 | runs |
| per-turn-gate | opt-in 未開 | Stop<br>SubagentStop | stop-aggregator<br>直接 | 8481 | 0 | 0 | 未知 | 0.037 | 0.059 | runs |
| pii-read-guard | 預設開 | PreToolUse | 直接 | 2352 | 0 | 0 | 0 | 0.033 | 0.045 | runs |
| plan-gap-hint | opt-in 未開 | PostToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| plan-receipt | 預設開 | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | receipt |
| pm-backlog-stop-gate | 預設開 | Stop | stop-aggregator | 8481 | 0 | 0 | 未知 | 0.036 | 0.056 | runs |
| pm-intake-a | 預設開 | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| pm-intake-b | 預設開 | Stop | stop-aggregator | 8481 | 0 | 0 | 未知 | 0.038 | 0.06 | runs |
| pm-intake-c | 預設開 | PreToolUse | post-tool-chain --pre | 98725 | 0 | 0 | 0 | 0.044 | 0.131 | runs |
| pm-output-cap | opt-in 未開 | PostToolUse | post-tool-chain --parallel | 96268 | 0 | 0 | 0 | 0.033 | 0.121 | runs |
| pm-p0-stop-gate | 預設開 | Stop | stop-aggregator | 5395 | 0 | 0 | 未知 | 0.035 | 0.058 | runs |
| pm-resume-stop | 預設開 | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| pm-terminal-call-guard | 預設開 | PreToolUse | post-tool-chain --pre | 95780 | 176 | 0 | 0 | 0.033 | 0.138 | runs, decisions |
| promise-needs-id-guard | 預設開 | PreToolUse | 直接 | 8531 | 7 | 0 | 0 | 0.022 | 0.027 | runs |
| reload-watch | 預設開 | PostToolUse | 直接 | 27922 | 0 | 0 | 0 | 0.002 | 0.003 | runs |
| residue-auto-reap | 預設開 | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| run-approval-gate | 預設開 | PreToolUse<br>PostToolUse | 直接<br>直接 | 4433 | 0 | 0 | 0 | 0.033 | 0.043 | runs |
| runs-watch-autostart | 預設開 | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| scheduled-wakeup-guard | 預設開 | UserPromptSubmit<br>PreToolUse | 直接<br>直接 | 17593 | 0 | 0 | 0 | 0.023 | 0.03 | runs |
| secret-output-redact | 預設開 | PostToolUse | post-tool-chain --parallel | 86607 | 0 | 0 | 0 | 0.026 | 0.118 | runs |
| session-handoff | 預設開 | SessionEnd | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-mode-end | 預設開 | SessionEnd | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-mode-refresh | 預設開 | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-start | 預設開 | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-summary | opt-in 未開 | Stop | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-tasks | 預設開 | PostToolUse<br>TaskCreated<br>TaskCompleted | 直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| state-checkpoint | 預設開 | PreCompact<br>PostCompact | 直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| subagent-budget | 預設開 | PreToolUse<br>PostToolUse<br>SubagentStop | 直接<br>直接<br>直接 | 10051 | 74 | 0 | 未知 | 0.131 | 0.276 | runs, decisions |
| subagent-fleet-task | 預設開 | SessionStart<br>SessionEnd<br>PostToolUse<br>SubagentStop | 直接<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| subagent-refill | 預設開 | PreToolUse<br>SubagentStart<br>SubagentStop | 直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| suggest-compact | 預設開 | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| test-runner | opt-in 未開 | PostToolUse | opt-in-multiplexer | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| unmerged-ship-advisory | 預設開 | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| version-drift-check | 預設開 | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| waiting-typed-guard | 預設開 | PreToolUse | 直接 | 94778 | 49 | 0 | 0 | 0.022 | 0.029 | runs, decisions |
| work-order-adopt | opt-in 已開 | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |

## 攔下 0 次且有記錄（限已記錄的呼叫）

opt-in 未開（目前設定，有 0 攔下記錄）：fleet-stop、per-turn-gate、pm-output-cap
opt-in 未開（目前設定，無執行記錄）：accumulator、batch-format、branch-protection、check-console、commit-secret-scan、config-protection、design-quality、exec-boundary、large-file-warner、mcp-health、orchestrator-edit-gate、plan-gap-hint、session-summary、test-runner
低頻防線（pii-read-guard（hooks/README.md 防個資讀取）、secret-output-redact（hooks/README.md 防機密與個資外流）、commit-secret-scan（hooks/README.md 防提交機密）、cn-cli-outbound-guard（hooks/README.md 防外送內網/金鑰給中國雲端 CLI）、claude-home-read-guard（hooks/README.md 防未授權存取 ~/.claude 紅線）、exec-boundary（hooks/README.md 防強推/遞迴 rm/DROP/sudo rm 不可逆邊界）、branch-protection（hooks/README.md 防受保護分支直接提交/強推）、tmux-server-guard（依名稱判定：不可逆/紅線 tmux server 防護）、sendkeys-guard（依名稱判定：不可逆/紅線 send-keys 防護））：cn-cli-outbound-guard、pii-read-guard、secret-output-redact
其餘：agent-dispatch-shed、askpm-remind、bash-workdir-prefix、class-close-guard、decision-gate-guard、decision-unbound-stop、inbox-drain-gate、lane-misroute-guard、lane-rule-landing-guard、no-op-rerun-guard、patrol-retire-guard、pm-backlog-stop-gate、pm-intake-b、pm-intake-c、pm-p0-stop-gate、reload-watch、run-approval-gate、scheduled-wakeup-guard

## 無記錄

accumulator、advisory-relay、askpm-log、audit-log、awaiting-owner、batch-format、bg-quiet-sweep、branch-protection、check-console、commit-secret-scan、config-protection、design-quality、dirty-protected-paths、exec-boundary、failure-escalation、intent-capture、large-file-warner、lease-progress-emit、lease-reclaim-guard、log-error、mcp-health、native-msg-flush、opt-in-multiplexer、orchestrator-edit-gate、past-reference-recall、plan-gap-hint、pm-intake-a、pm-resume-stop、residue-auto-reap、runs-watch-autostart、session-handoff、session-mode-end、session-mode-refresh、session-start、session-summary、session-tasks、subagent-fleet-task、subagent-refill、test-runner、unmerged-ship-advisory、version-drift-check、work-order-adopt

## 限制與重試近似

以同一 session、同工具且輸入摘要相同作為近似相同的保守條件。每次放行只配對最近 60 秒內的一次 block；此比例不能判定真正的誤擋率。digest 指輸入摘要。

- ask-decision：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- bash-test-timeout-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- claude-home-read-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- context-land-gate：無法估計：記錄缺配對欄位（缺 tool、digest）
- decision-recall-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- depth0-delegate-gate：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- dispatch-model-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- fleet-dispatch-class：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- fleet-quota-wait-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- fleet-send-work-order-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- foreman-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- native-msg-record：無法估計：記錄缺配對欄位（缺 tool、digest）
- operator-quote-source-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- owner-question-guard：無法估計：記錄缺配對欄位（缺 tool、digest）
- pm-terminal-call-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- promise-needs-id-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- subagent-budget：無法估計：記錄缺配對欄位（缺 session、tool、digest）
- waiting-typed-guard：無法估計：記錄缺配對欄位（缺 session、tool、digest）

## 每席每小時擋停（UTC 有 Stop 記錄的小時，含零）

| 席 | gate | 中位數 | 最大值 |
|---|---|---:|---:|
| 4bfea6ee | 合計（同次 Stop 合併） | 1 | 1 |
| 4bfea6ee | owner-question-guard | 1 | 1 |
| 56df636d | 合計（同次 Stop 合併） | 0 | 0 |
| 663a1a83 | 合計（同次 Stop 合併） | 0 | 3 |
| 663a1a83 | context-land-gate | 0 | 1 |
| 663a1a83 | owner-question-guard | 0 | 2 |
| 66ac1b6f | 合計（同次 Stop 合併） | 2 | 2 |
| 66ac1b6f | context-land-gate | 1.5 | 2 |
| 66ac1b6f | owner-question-guard | 0.5 | 1 |
| 72d69205 | 合計（同次 Stop 合併） | 0 | 0 |
| 814cb325 | 合計（同次 Stop 合併） | 0 | 0 |
| a996fe67 | 合計（同次 Stop 合併） | 0 | 2 |
| a996fe67 | owner-question-guard | 0 | 2 |
| autopilot--claude | 合計（同次 Stop 合併） | 0 | 2 |
| autopilot--claude | owner-question-guard | 0 | 2 |
| b50544fc | 合計（同次 Stop 合併） | 0 | 0 |
| b9f7e381 | 合計（同次 Stop 合併） | 0 | 0 |
| c89edf87 | 合計（同次 Stop 合併） | 0 | 137 |
| c89edf87 | context-land-gate | 0 | 5 |
| c89edf87 | native-msg-record | 0 | 1 |
| c89edf87 | owner-question-guard | 0 | 137 |
| usage-repo--claude | 合計（同次 Stop 合併） | 1 | 3 |
| usage-repo--claude | owner-question-guard | 1 | 3 |
| d64eb955 | 合計（同次 Stop 合併） | 0 | 0 |
| e1315d0d | 合計（同次 Stop 合併） | 0 | 2 |
| e1315d0d | context-land-gate | 0 | 1 |
| e1315d0d | owner-question-guard | 0 | 2 |
| e87affb6 | 合計（同次 Stop 合併） | 0 | 1 |
| e87affb6 | context-land-gate | 0 | 1 |
| e87affb6 | owner-question-guard | 0 | 1 |
| f93a90fd | 合計（同次 Stop 合併） | 1 | 1 |
| f93a90fd | context-land-gate | 1 | 1 |
| fleet--claude | 合計（同次 Stop 合併） | 1 | 5 |
| fleet--claude | owner-question-guard | 1 | 5 |
| lab--claude | 合計（同次 Stop 合併） | 0 | 0 |
| sps-canary--claude | 合計（同次 Stop 合併） | 0 | 0 |

## 注入量（UTF-8 bytes）

| 事件或回合 | 中位數 | p95 |
|---|---:|---:|
| SessionStart | 無記錄 | 無記錄 |
| UserPromptSubmit | 無記錄 | 無記錄 |
| PostCompact | 無記錄 | 無記錄 |
| 每回合合計（可配對記錄） | 無記錄 | 無記錄 |

合成輸入，逐成員獨立空白 HOME；不代表實際每回合用量。

| 事件 | 成員 | additionalContext bytes | systemMessage bytes |
|---|---|---:|---:|
| SessionStart | subagent-fleet-task | 0 | 0 |
| SessionStart | session-start | 1405 | 0 |
| SessionStart | version-drift-check | 0 | 0 |
| SessionStart | runs-watch-autostart | 0 | 0 |
| SessionStart | residue-auto-reap | 0 | 0 |
| UserPromptSubmit | advisory-relay | 0 | 0 |
| UserPromptSubmit | past-reference-recall | 0 | 0 |
| UserPromptSubmit | scheduled-wakeup-guard | 0 | 0 |
| UserPromptSubmit | lane-misroute-guard | 0 | 0 |
| UserPromptSubmit | bg-quiet-sweep | 0 | 0 |
| UserPromptSubmit | pm-intake-a | 0 | 0 |
| UserPromptSubmit | session-mode-refresh | 0 | 0 |
| PostCompact | state-checkpoint | 0 | 0 |
