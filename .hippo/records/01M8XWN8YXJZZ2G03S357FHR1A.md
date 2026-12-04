---
id: 01M8XWN8YXJZZ2G03S357FHR1A
kind: issue
created: 2026-12-03T12:04:25.693Z
---
- **Since**: 2026-12-03
- **Problem**: cost.turn 只由 hooks/cost-tracker.js 寫本機 costs.jsonl，再由 src/status/events/sources/cost.js 唯讀轉成事件；沒有任何發送點把它送進 fleet 訊息或 hub。
- **Impact**: member 欄位（23b20a598）為跨機歸屬而設，資料卻到不了 fleet，他機 capacity 只能讀各機檔案。
- **Trigger**: 做跨機花費歸屬時
- **Source**: fleet task 01M8XQSRQJN9VYJ8NE2Y71QSWZ 探針；建議：Stop hook 寫列後以 fleet fyi 事件送 member、task、model、token、cost_usd
- **Origin**: peer
- **Reporter**: cost-attr-b
- **Report**: 2026-12-03 fleet
- **Reply**: none
- **Pointer**: none
