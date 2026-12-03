---
id: 01M8XF07WNH62CA9VN64QRQXF7
kind: issue
created: 2026-12-03T08:05:44.981Z
---
- **Since**: 2026-12-03
- **Problem**: mods/live：HOME 取不到時仍標已讀；決策目錄超過 256 檔時截斷後仍標已讀；.git 目錄缺 HEAD 時往上走到父 repo。三者在 BL-0561 之前就存在，未實際重現
- **Impact**: 特定情況下只在卡庫的卡片，其未送出草稿可能被丟掉
- **Trigger**: 下次修改快照讀取時
- **Source**: fleet 01M8XE9KG5P4D36APHCGNJFEH0；codex gpt-6.1-terra 覆審
- **Pointer**: none
