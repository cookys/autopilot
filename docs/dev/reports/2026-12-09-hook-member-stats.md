# 掛鉤成員量測

指令：`node scripts/hook-member-stats.js --days 14`

2026-11-25T07:01:29.116Z 至 2026-12-09T07:01:29.116Z（UTC）；主機以外未計。

僅計可觀測記錄。跨事件共用的成員合列。呼叫數是執行記錄筆數；若父子程序皆記錄，可能重複。擋停與改寫取各來源相應筆數最大值，單位為記錄；規則命中可能一呼叫多筆。Stop 成員回傳 block 後仍可能被匯總器放行。
warn 混含 additionalContext 與 systemMessage，Stop 的 pass 亦未區分提示。無法辨別時標未知。advisory sink 記排隊文字，不能證明已注入。耗時單位為秒，p95 取最近秩。

## 資料源

- runs：~/.local/state/autopilot/guard-stats.jsonl，2026-12-03T23:13:09.248Z 至 2026-12-09T07:01:17.511Z，無效列 7
- decisions：~/.local/state/autopilot/hook-log.jsonl，2026-12-02T16:15:23.401Z 至 2026-12-09T07:00:58.969Z，無效列 0
- stop：~/.local/state/autopilot/stop-aggregator-audit.jsonl，2026-12-02T16:21:36.412Z 至 2026-12-09T07:01:15.695Z，無效列 0
- autofill：~/.autopilot/pm-intake-c/autofill.jsonl，無日期記錄，無效列 0
- receipt：~/.local/state/autopilot/plan-receipt-audit.jsonl，2026-12-04T21:47:25.273Z 至 2026-12-06T10:02:59.389Z，無效列 0
- unresolved：~/.local/state/autopilot/unresolved-body.jsonl，無日期記錄，無效列 0
- dispatch：~/.local/state/autopilot/brain-tier-dispatch.jsonl，2026-12-04T10:16:15.993Z 至 2026-12-08T19:31:41.763Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/0c9f6022-fb2d-4ab9-9153-beeeebe9b1e3.jsonl，2026-12-08T15:30:57.366Z 至 2026-12-08T15:37:55.027Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/21d2962e-1684-4605-a8f3-ae3f705a3254.jsonl，2026-12-08T04:58:14.600Z 至 2026-12-08T05:04:38.804Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/24e27425-a118-413a-9172-e474cc21c503.jsonl，2026-12-08T04:44:05.085Z 至 2026-12-08T04:58:37.340Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/5bb6ad8d-b0b4-4ce0-9fb8-093a3398e88e.jsonl，2026-12-09T05:56:31.924Z 至 2026-12-09T06:34:23.095Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/61ad68fd-7926-4c96-862c-e28366a78f6b.jsonl，2026-12-08T04:26:26.236Z 至 2026-12-08T04:27:17.090Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/6555f90c-3067-405e-8173-24523daef45c.jsonl，2026-12-08T03:54:00.699Z 至 2026-12-09T06:59:51.341Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/93b140b6-3fa8-464e-af8e-0ad13d4bd412.jsonl，2026-12-08T03:22:37.594Z 至 2026-12-08T14:08:46.107Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/b5c1ed55-554f-4441-8f74-b17d82584d91.jsonl，2026-12-08T04:33:05.325Z 至 2026-12-08T04:40:40.264Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/cbcbcdf5-836e-46d5-b9f5-d819a964f6a4.jsonl，2026-12-09T05:07:43.995Z 至 2026-12-09T05:47:05.026Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/d75352b9-9042-4d47-8976-80e3d69c6e16.jsonl，2026-12-08T04:09:24.609Z 至 2026-12-08T04:09:24.609Z，無效列 0
- advisories：$XDG_RUNTIME_DIR/autopilot/advisories/ffc6733b-ae8d-4bda-8606-d5a330360ac2.jsonl，2026-12-08T15:53:43.730Z 至 2026-12-09T06:03:20.144Z，無效列 0

| 成員 | 事件 | 多工器 | 呼叫數 | 擋停數 | 改寫數 | 提示數 | 耗時中位數 | p95 | 資料源 |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| advisory-relay | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| agent-dispatch-shed | PreToolUse | 直接 | 2457 | 0 | 0 | 0 | 0.047 | 0.059 | runs |
| ask-decision | PreToolUse | 直接 | 1 | 1 | 0 | 0 | 0.036 | 0.036 | runs |
| askpm-remind | Stop | stop-aggregator | 8453 | 0 | 0 | 未知 | 0.043 | 0.064 | runs |
| audit-log | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| awaiting-owner | SessionEnd<br>Stop<br>StopFailure<br>SubagentStart<br>SubagentStop<br>PermissionRequest<br>Notification | 直接<br>直接<br>直接<br>直接<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| bash-test-timeout-guard | PreToolUse | 直接 | 95828 | 311 | 0 | 0 | 0.034 | 0.044 | runs |
| bash-workdir-prefix | PreToolUse | post-tool-chain --pre | 94762 | 0 | 0 | 0 | 0.031 | 0.134 | runs |
| bg-quiet-sweep | UserPromptSubmit<br>Stop | 直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| class-close-guard | PreToolUse | post-tool-chain --pre | 1032 | 0 | 0 | 0 | 0.115 | 0.13 | runs |
| claude-home-read-guard | PreToolUse | post-tool-chain --pre | 101283 | 513 | 0 | 0 | 0.028 | 0.17 | runs |
| cn-cli-outbound-guard | PreToolUse | post-tool-chain --pre | 94762 | 0 | 0 | 0 | 0.036 | 0.15 | runs |
| context-budget | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| context-land-gate | Stop | stop-aggregator | 8453 | 24 | 0 | 未知 | 0.079 | 0.111 | runs, stop |
| cost-tracker | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| decision-gate-guard | PreToolUse | post-tool-chain --pre | 96184 | 0 | 0 | 0 | 0.026 | 0.141 | runs |
| decision-recall-guard | PreToolUse | post-tool-chain --pre | 97295 | 12 | 0 | 0 | 0.037 | 0.144 | runs |
| decision-unbound-stop | Stop | 直接 | 7338 | 0 | 0 | 0 | 0.027 | 0.035 | runs |
| depth0-delegate-gate | PreToolUse | post-tool-chain --pre | 98659 | 2374 | 8152 | 未知 | 0.052 | 0.163 | runs, decisions |
| dirty-protected-paths | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| dispatch-model-guard | PreToolUse | 直接 | 2497 | 237 | 1006 | 未知 | 0.256 | 1.576 | runs, decisions, dispatch |
| failure-escalation | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| fleet-dispatch-class | PreToolUse | 直接 | 635 | 65 | 4 | 0 | 0.035 | 0.046 | runs |
| fleet-quota-wait-guard | PreToolUse | 直接 | 3677 | 4 | 0 | 0 | 0.022 | 0.033 | runs |
| fleet-send-work-order-guard | PreToolUse | 直接 | 4002 | 84 | 2 | 0 | 0.033 | 1.423 | runs, decisions |
| fleet-stop | Stop | stop-aggregator | 8453 | 0 | 0 | 未知 | 0.035 | 0.053 | runs |
| foreman-guard | PreToolUse | post-tool-chain --pre | 95003 | 2546 | 0 | 未知 | 0.059 | 0.127 | runs |
| inbox-drain-gate | Stop | stop-aggregator | 8453 | 0 | 0 | 未知 | 0.038 | 0.06 | runs |
| intent-capture | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| lane-misroute-guard | UserPromptSubmit | 直接 | 17538 | 0 | 0 | 未知 | 0.023 | 0.031 | runs |
| lane-rule-landing-guard | PreToolUse | 直接 | 4613 | 0 | 0 | 0 | 0.026 | 0.036 | runs |
| lease-progress-emit | PreToolUse<br>PostToolUse<br>PostToolUseFailure<br>SubagentStart | post-tool-chain --pre<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| lease-reclaim-guard | PreToolUse | post-tool-chain --pre | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| log-error | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| native-msg-flush | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| native-msg-record | PostToolUse<br>Stop | 直接<br>stop-aggregator | 8453 | 1 | 0 | 未知 | 0.051 | 1.069 | runs, stop |
| no-op-rerun-guard | PreToolUse<br>PostToolUse<br>Stop | 直接<br>直接<br>直接 | 162835 | 0 | 0 | 237 | 0.034 | 0.049 | runs, decisions |
| operator-quote-source-guard | PreToolUse<br>Stop | 直接<br>stop-aggregator | 20932 | 18 | 0 | 未知 | 0.032 | 0.053 | runs |
| opt-in-multiplexer | PreToolUse<br>PostToolUse<br>PostToolUseFailure<br>Stop | post-tool-chain --pre<br>post-tool-chain --parallel<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| owner-question-guard | Stop | stop-aggregator | 8453 | 494 | 0 | 未知 | 0.478 | 3.073 | runs, stop |
| past-reference-recall | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| patrol-retire-guard | PreToolUse | post-tool-chain --pre | 94762 | 0 | 0 | 0 | 0.025 | 0.14 | runs |
| per-turn-gate | Stop<br>SubagentStop | stop-aggregator<br>直接 | 8453 | 0 | 0 | 未知 | 0.037 | 0.059 | runs |
| pii-read-guard | PreToolUse | 直接 | 2352 | 0 | 0 | 0 | 0.033 | 0.045 | runs |
| plan-receipt | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | receipt |
| pm-backlog-stop-gate | Stop | stop-aggregator | 8453 | 0 | 0 | 未知 | 0.036 | 0.056 | runs |
| pm-intake-a | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| pm-intake-b | Stop | stop-aggregator | 8453 | 0 | 0 | 未知 | 0.038 | 0.06 | runs |
| pm-intake-c | PreToolUse | post-tool-chain --pre | 98629 | 0 | 0 | 0 | 0.044 | 0.131 | runs |
| pm-output-cap | PostToolUse | post-tool-chain --parallel | 96152 | 0 | 0 | 0 | 0.033 | 0.121 | runs |
| pm-p0-stop-gate | Stop | stop-aggregator | 5367 | 0 | 0 | 未知 | 0.035 | 0.058 | runs |
| pm-resume-stop | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| pm-terminal-call-guard | PreToolUse | post-tool-chain --pre | 95705 | 176 | 0 | 0 | 0.033 | 0.138 | runs, decisions |
| promise-needs-id-guard | PreToolUse | 直接 | 8506 | 7 | 0 | 0 | 0.022 | 0.027 | runs |
| reload-watch | PostToolUse | 直接 | 27801 | 0 | 0 | 0 | 0.002 | 0.003 | runs |
| residue-auto-reap | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| run-approval-gate | PreToolUse<br>PostToolUse | 直接<br>直接 | 4428 | 0 | 0 | 0 | 0.033 | 0.043 | runs |
| runs-watch-autostart | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| scheduled-wakeup-guard | UserPromptSubmit<br>PreToolUse | 直接<br>直接 | 17539 | 0 | 0 | 0 | 0.023 | 0.03 | runs |
| secret-output-redact | PostToolUse | post-tool-chain --parallel | 86534 | 0 | 0 | 0 | 0.026 | 0.118 | runs |
| session-handoff | SessionEnd | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-mode-end | SessionEnd | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-mode-refresh | UserPromptSubmit | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-start | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| session-tasks | PostToolUse<br>TaskCreated<br>TaskCompleted | 直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| state-checkpoint | PreCompact<br>PostCompact | 直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| subagent-budget | PreToolUse<br>PostToolUse<br>SubagentStop | 直接<br>直接<br>直接 | 10045 | 74 | 0 | 未知 | 0.132 | 0.276 | runs, decisions |
| subagent-fleet-task | SessionStart<br>SessionEnd<br>PostToolUse<br>SubagentStop | 直接<br>直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| subagent-refill | PreToolUse<br>SubagentStart<br>SubagentStop | 直接<br>直接<br>直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| suggest-compact | PostToolUse | post-tool-chain --parallel | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | advisories |
| unmerged-ship-advisory | Stop | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| version-drift-check | SessionStart | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |
| waiting-typed-guard | PreToolUse | 直接 | 94679 | 49 | 0 | 0 | 0.022 | 0.029 | runs, decisions |
| work-order-adopt | PostToolUse | 直接 | 未知 | 未知 | 未知 | 未知 | 無耗時資料 | 無耗時資料 | 無記錄，攔下次數未知 |

## 攔下 0 次且有記錄（限已記錄的呼叫）

agent-dispatch-shed、askpm-remind、bash-workdir-prefix、class-close-guard、cn-cli-outbound-guard、decision-gate-guard、decision-unbound-stop、fleet-stop、inbox-drain-gate、lane-misroute-guard、lane-rule-landing-guard、no-op-rerun-guard、patrol-retire-guard、per-turn-gate、pii-read-guard、pm-backlog-stop-gate、pm-intake-b、pm-intake-c、pm-output-cap、pm-p0-stop-gate、reload-watch、run-approval-gate、scheduled-wakeup-guard、secret-output-redact

## 無記錄

advisory-relay、audit-log、awaiting-owner、bg-quiet-sweep、dirty-protected-paths、failure-escalation、intent-capture、lease-progress-emit、lease-reclaim-guard、log-error、native-msg-flush、opt-in-multiplexer、past-reference-recall、pm-intake-a、pm-resume-stop、residue-auto-reap、runs-watch-autostart、session-handoff、session-mode-end、session-mode-refresh、session-start、session-tasks、subagent-fleet-task、subagent-refill、unmerged-ship-advisory、version-drift-check、work-order-adopt
