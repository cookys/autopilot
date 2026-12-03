---
id: 01M8XABBS0FNA76XD1YQKTKK5C
kind: issue
created: 2026-12-03T06:44:26.528Z
---
- **Since**: 2026-12-03
- **Report**: 01M8X9QS2FEQX09AX8JVM93SM0
- **Reply**: 2026-12-03 已併 develop d93fbc9a4（回覆併入 fleet 單 01M8XE9KG5P4D36APHCGNJFEH0 的回報）
- **Problem**: mods/live 的快照在指標檔或 commonDir 讀不到時，把決策卡庫記為已讀且空，而不是未讀
- **Impact**: 只存在卡庫的卡片，其未送出草稿與游標可能在暫時讀取失敗後被丟掉
- **Trigger**: 下次修改 pane 狀態保留或快照讀取時
- **Source**: fleet 01M8X40MC2XH8XB2PMQ8NBDRP2；PM 01M8X9QS2FEQX09AX8JVM93SM0
- **Pointer**: none
- **Context**: owner codeforge。修法：讀不到要當未讀（storeRead=false），附反向測試（先紅後綠）
