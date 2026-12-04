---
id: 01M8X2NPC229VRPH1NR490DVW4
kind: issue
created: 2026-12-03T04:30:16.450Z
---
- **Since**: 2026-12-03
- **Report**: 01M8X2GZ8KC8WVSZH02RCA9EMF
- **Reply**: none
- **Problem**: 45 支套件在整合前的 develop 就是紅的，未逐支查因；其中 dispatch-hetero 在 live 8c5d0f3a4 與 fae09b3ff 都紅（pi runner 缺 --model 的拒絕訊息）
- **Impact**: 新紅燈容易被舊紅燈蓋住，每次併入都要人工比對
- **Trigger**: 每次合併或換版比對都要先扣掉這批紅燈
- **Source**: fleet 01M8WN9QQ4YK9R2PT3BQP1YXPE；PM 01M8X2GZ8KC8WVSZH02RCA9EMF（dispatch-hetero 一支）
- **Pointer**: none
