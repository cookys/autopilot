---
id: 01M933FZ96CY0757NHYJMSWZKY
kind: issue
created: 2026-12-05T12:40:04.134Z
---
- **Since**: 2026-12-05
- **Report**: 01M8TV9A8GR4C1HRP6M31NBPN9
- **Reply**: none
- **Problem**: scripts/lib/agent-event-emit.sh 與 hooks/lease-progress-emit.js 已有，codex、grok、kimi、agy、opencode 的包裝與子代理事件覆蓋缺口未盤點；先盤點再實作。
- **Impact**: 非 Claude runner 與子代理狀態變化沒有自動上報，fleet pm status 只能看到 Claude 席
- **Trigger**: fleet 單 01M8TV9A8G 的 S13 要做（排程）
- **Source**: 01M8TV9A8GR4C1HRP6M31NBPN9
- **Pointer**: none
