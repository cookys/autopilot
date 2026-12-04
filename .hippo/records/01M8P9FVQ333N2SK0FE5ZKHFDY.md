---
id: 01M8P9FVQ333N2SK0FE5ZKHFDY
kind: issue
created: 2026-11-30T13:14:44.323Z
---
- **Since**: 2026-11-30
- **Report**: 01M8P934Q3SWCYT6K4WYP6MD4J
- **Reply**: none
- **Problem**: origin/main 停在 2.34.9，落後 develop 約 8576 個 commit（develop 為 3.0.0-alpha.14）。無已知讀者：GitHub 預設分支是 develop，live 釘 develop sha。PM 裁定現在不合 main。cd 前綴 hook 的 24 小時量測不依賴 main，688ac522 已在 live，今天起量。
- **Impact**: main 與 live 脫節；目前沒有已知讀者，合併不會改變任何人用到的東西。
- **Trigger**: 下一次發版前完整套件跑完、拿到真實紅清單後由 PM 提；不等 cd 次數量測
- **Source**: PM 裁定 01M8P934Q3（取代 BL-0538）
- **Pointer**: none
