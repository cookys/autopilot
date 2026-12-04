---
id: 01M8ZFNW10DD7HRWXK4GF70HVX
kind: issue
created: 2026-12-04T02:56:02.592Z
---
- **Since**: 2026-12-04
- **Report**: PM 01M8ZFHR5X91T4EM1MYJXKKCC5
- **Reply**: none
- **Problem**: main 落後 develop 9489 個提交，合併被 m6-merge-gate 判 no_plan，雖然這些機制都已在 develop 過閘
- **Impact**: 每次升版都要 PM 出裁定訊息，增加 PM 與操作員負擔
- **Trigger**: 下一次 develop 要合進 main
- **Source**: PM 01M8ZFHR5X91T4EM1MYJXKKCC5（單 01M8WKH6742X6KJ8RQE8Z3ER9G）
- **Pointer**: none
- **Context**: scripts/lib/new-mechanism-gate.js；合併的每個 commit 已是 origin/develop 的祖先時放行；附反向測試：含一個不在 develop 的 commit 仍被擋
