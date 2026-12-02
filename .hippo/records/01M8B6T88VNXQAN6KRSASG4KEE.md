---
id: 01M8B6T88VNXQAN6KRSASG4KEE
kind: issue
created: 2026-11-26T05:56:20.379Z
---
- **Since**: 2026-11-26
- **Report**: 01M8B5X08Z3VJ54SA8M536R0XG
- **Reply**: none
- **Problem**: dispatch-review.sh 判決 JSON 沒有 reviewed_sha／range，判決檔無法單獨證明審的是哪一版。建議加 reviewed_sha，可加 range 與 diff sha16；輸出讀者集合封閉（review-result schema），要一起改。
- **Impact**: 消費端做舉證時只能另外在附錄補寫基準 sha。
- **Trigger**: 下次改 dispatch-review 輸出欄位，或消費端要靠判決檔舉證時
- **Source**: PM 裁定 01M8B5SZ 記 BL；對方 BL-0096（develop 9e28791ce）
- **Pointer**: none
- **Context**: 已合併（6c159b6ac）：verdict JSON 記錄 diff_sha256 與可選的 --head-sha。剩餘：尚無呼叫端傳 --head-sha；尚未回覆回報者。
