---
id: 01M8N2234ZA9N6CB0PDCXNX7YP
kind: issue
created: 2026-11-30T01:45:38.719Z
---
- **Since**: 2026-11-30
- **Report**: 01M8N1H2NVBXZC4XNSKAX5N1FF
- **Reply**: 2026-11-30 task 01M8N1H2NVBXZC4XNSKAX5N1FF result
- **Problem**: hippo 寫入操作紀錄時把操作員的主機名一併寫進紀錄內容，源頭沒有消毒，使公開 repo 的洩漏掃描每次都要替這些紀錄檔逐檔補豁免。
- **Impact**: 每次 push 都要為新增紀錄補洩漏豁免，已公開內容只能改寫歷史才撤得回。
- **Trigger**: 下次改動 hippo 紀錄寫入或來源欄位時一併處理
- **Source**: PM 裁決 01M8N1H2NVBXZC4XNSKAX5N1FF 2026-11-30
- **Pointer**: none
