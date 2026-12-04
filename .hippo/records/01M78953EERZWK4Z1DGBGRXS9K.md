---
id: 01M78953EERZWK4Z1DGBGRXS9K
kind: issue
created: 2026-11-05T00:00:00.000Z
---
- **Since**: 2026-11-05
- **Report**: rrint1 g1 review, 2026-11-05
- **Reply**: 2026-12-03 commit 2600dd56d
- **Problem**: 審查迴圈有幾個小缺口：Range 的值大小寫不一致會被當成無法辨識、單獨的 --expect-range 被默默忽略、重新定稿路徑不提醒未解決項，另有兩個測試不夠嚴。
- **Impact**: 都是小缺口，不修不會壞，但審查範圍檢查偶爾會誤判或漏報。
- **Trigger**: 下次改 hetero-review-loop.js 時
- **Source**: rrint1 g1 deferred Suggestions
- **Pointer**: project/backlog/rrint1-review-follow-ups.md
