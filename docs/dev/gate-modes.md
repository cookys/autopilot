# 閘門模式表

模式定義在 `hooks/gate-modes.json`。`hooks/lib/gate-mode.js` 的 `gateMode(id)` 讀這張表。表裡沒有的 id 預設 `block`。`log` 把原本會擋的事件追加到 `$AUTOPILOT_GATE_MODE_LOG`（未設則 `$XDG_STATE_HOME/autopilot/gate-mode.jsonl`）後放行。`off` 不擋也不記。仍然擋下的訊息，最後一行是 `會過的那一行指令：…`（測試用 `AUTOPILOT_GATE_ASSUME_BLOCK=1` 時不加這一行，以免舊斷言改字）。

7 天擋次只有本單點名的兩個數字；其餘見控制主機 `gate-block-count`。

| id | 檔案 | 模式 | 7 天擋次 |
|---|---|---|---|
| subagent-refill | Stop 路徑已移除 | off | 2168 |
| bash-launch-guard | `hooks/depth0-delegate-gate.js`（不是獨立註冊） | off | 見 gate-block-count |
| owner-question-guard | `hooks/owner-question-guard.js` | log | 1309 |
| fleet-dispatch-role | `hooks/fleet-dispatch-class.js`（缺 Role 時預設 class `subagent`） | log | 見 gate-block-count |
| commit-needs-object-id | `hooks/promise-needs-id-guard.js` | log | 見 gate-block-count |
| size-m-plan | `hooks/fleet-send-work-order-guard.js` | log | 見 gate-block-count |
| fleet-task-precondition | `hooks/dispatch-model-guard.js` | log | 見 gate-block-count |
| foreman-sleep | `hooks/foreman-guard.js` | block | 見 gate-block-count |
| foreman-liveness-poll | `hooks/foreman-guard.js` | block | 見 gate-block-count |
| bash-poll-loop | `hooks/foreman-guard.js`（主線、子代理、foreman 的 Bash 都算；until/while/for 本體含 sleep 才擋；單一 sleep 仍只走 foreman-sleep） | block | 見 gate-block-count |
| foreground-wait-60s | `hooks/_shared/long-call.js` | log | 見 gate-block-count |
| bash-footgun-guard | `hooks/depth0-delegate-gate.js`（zsh-only-syntax：能改寫就 `updatedInput`，否則警告後放行） | log | 見 gate-block-count |
| tmux-server-guard | `hooks/lib/gate-mode.js` `judgeTmux`，由 depth0 呼叫 | block | 見 gate-block-count |
| pm-terminal-call-guard | `hooks/pm-terminal-call-guard.js`（只放寬 hub 狀態未知與管線寫法） | log | 見 gate-block-count |
| hub-state-unknown | `hooks/lib/tri-state.js`（Stop 本來就放行，現在多記一行） | log | 見 gate-block-count |
| claude-home-read-guard | `hooks/claude-home-read-guard.js`（只登記，模式維持 block；E 類紅線守門，不提供 log/off 路徑） | block | 見 gate-block-count |
| claude-worker-agent-block | `hooks/dispatch-model-guard.js`（Agent/Task 做工角色 deny，事故 01M9G8HYGK5QMZEYGHQC4Q681A；放行角色含唯讀角色；`case-owner` 追件監督只認 `subagent_type: autopilot:case-owner`，只給 Role 不放行——可派工不改檔：Bash 限 `dispatch-hetero.sh`、`fleet dispatch/send/watch/task comment`，合併發車歸主線，見 `agents/case-owner.md`） | block | 見 gate-block-count |

E 類不動：secret-print-guard、send-needs-dispatch、oplog-guard、沙箱、密鑰掃描。`claude-home-read-guard` 只登記模式，行為不動。
