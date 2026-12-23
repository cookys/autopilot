# 閘門模式表

模式定義在 `hooks/gate-modes.json`。`hooks/lib/gate-mode.js` 的 `gateMode(id)` 讀這張表。表裡沒有的 id 預設 `block`。`log` 把原本會擋的事件追加到 `$AUTOPILOT_GATE_MODE_LOG`（未設則 `$XDG_STATE_HOME/autopilot/gate-mode.jsonl`）後放行。`off` 不擋也不記。仍然擋下的訊息，最後一行是 `會過的那一行指令：…`（測試用 `AUTOPILOT_GATE_ASSUME_BLOCK=1` 時不加這一行，以免舊斷言改字）。

7 天擋次只有本單點名的兩個數字；其餘見控制主機 `gate-block-count`。

| id | 檔案 | 模式 | 7 天擋次 |
|---|---|---|---|
| subagent-refill | Stop 路徑已移除 | off | 2168 |
| bash-launch-guard | `hooks/depth0-delegate-gate.js`（不是獨立註冊；2026-12-23 起只剩秘密輸出、tmux 預設 server、遞迴 rm 三類規則，rm 規則不看這張表。三類在 gates-registry.tsv 各有一列：`depth0-secret-print`、`depth0-tmux-server`、`depth0-recursive-delete`，各自算 14 天到期與停用；`depth0-delegate-gate` 本列只是 hard_exempt 載體，讓執行器照常叫起 hook） | off | 見 gate-block-count |
| owner-question-guard | `hooks/owner-question-guard.js` | log | 1309 |
| size-m-plan | `hooks/fleet-send-work-order-guard.js` | log | 見 gate-block-count |
| bash-footgun-guard | `hooks/depth0-delegate-gate.js`（zsh 規則已於 2026-12-23 刪除，id 保留在 RETIRED_LOG_IDS） | log | 見 gate-block-count |
| tmux-server-guard | `hooks/lib/gate-mode.js` `judgeTmux`，由 depth0 呼叫（depth0 現在唯一使用此表的規則） | block | 見 gate-block-count |
| pm-terminal-call-guard | `hooks/pm-terminal-call-guard.js`（只放寬 hub 狀態未知與管線寫法） | log | 見 gate-block-count |
| hub-state-unknown | `hooks/lib/tri-state.js`（Stop 本來就放行，現在多記一行） | log | 見 gate-block-count |
| claude-home-read-guard | `hooks/claude-home-read-guard.js`（只登記，模式維持 block；E 類紅線守門，不提供 log/off 路徑） | block | 見 gate-block-count |
| claude-worker-agent-block | `hooks/dispatch-model-guard.js`（做工角色 deny 已刪除——操作員 2026-12-19 裁示，fleet 01MA7R9VKDB3BBTVEJJW4R13CZ；id 保留僅供 executor 條件閘的 deny 訊息引用：`Role: executor` 需單一有效 Fleet-Task、單一 host Lane、`Do not modify repository files.` 與註冊 go approval 才放行） | block | 見 gate-block-count |

E 類不動：secret-print-guard、send-needs-dispatch、oplog-guard、沙箱、密鑰掃描。`claude-home-read-guard` 只登記模式，行為不動。
