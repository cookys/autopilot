---
id: 01M8PTF9R40H4DY8X330ZY8PES
kind: issue
created: 2026-11-30T18:11:31.716Z
---
- **Since**: 2026-11-30
- **Report**: 01M8PT994S6YR6DEJZPM5BPQXA
- **Reply**: 2026-12-01 01M8PT994S6YR6DEJZPM5BPQXA
- **Problem**: 額度池閒置通知只說去找標了 noncq-ok 的列，但 backlog 沒有這個欄位，也沒人標。每次都要人手動挑列、排進佇列。drain 另看 capacity 的 pace 檔，agyclaude 那列是 stale 不合格，通知卻說閒置 100%，判斷不一致。
- **Impact**: 閒置額度整週浪費，要 PM 親自點名才有人挑；挑列沒有統一標準，容易挑到私有線或需要 shell 的工作。
- **Trigger**: 下一次 noncq-empty 通知前：補一支腳本掃各 lane 的 backlog，挑出非私有、免 shell、只讀可完成的列寫進佇列並回報，並對齊 pace 判斷
- **Source**: PM 單 01M8PT994S（noncq-empty 通知 01M8PT70VW）
- **Pointer**: none
