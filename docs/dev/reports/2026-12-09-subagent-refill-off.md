# subagent-refill 關閉前

| 事件 | matcher | 原狀 |
|---|---|---|
| PreToolUse | `Task\|Agent\|mcp__fleet__dispatch` | 直接註冊，預設開 |
| SubagentStart | `""` | 直接註冊，預設開 |
| SubagentStop | `""` | 直接註冊，預設開 |

關閉前執行 `node scripts/hook-member-stats.js --days 14 --json`（腳本取自 feat/hook-member-stats）。呼叫數與擋停數均無記錄，耗時樣本 0 筆，中位數與 p95 無記錄。

2026-11-25T07:09:12.815Z 至 2026-12-09T07:09:12.815Z (UTC)
