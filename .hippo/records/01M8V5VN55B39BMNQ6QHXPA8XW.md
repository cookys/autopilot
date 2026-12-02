---
id: 01M8V5VN55B39BMNQ6QHXPA8XW
kind: issue
created: 2026-12-02T10:47:28.677Z
---
- **Since**: 2026-12-02
- **Report**: 01M8V5RJ1HYW0NP8RXBM9Q7VEZ
- **Reply**: 2026-12-03 task 01M8W2BFYA8AY1PVEC1SDV4W9N comment
- **Problem**: open-decision.js 不認 --help：印出 usage 但 rc=2，換版讀回條件若寫 rc=0 會誤判失敗。
- **Impact**: 以 rc 判定腳本可用性的檢查會誤判。
- **Trigger**: 下次改 open-decision.js 參數解析時
- **Source**: PM 01M8V5RJ1H
- **Pointer**: none
