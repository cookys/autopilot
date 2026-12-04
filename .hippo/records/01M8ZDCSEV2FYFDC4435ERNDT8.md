---
id: 01M8ZDCSEV2FYFDC4435ERNDT8
kind: issue
created: 2026-12-04T02:16:07.899Z
---
- **Since**: 2026-12-04
- **Report**: 01M8ZD1S5B4XZGB5RETMFTND5M
- **Reply**: none
- **Problem**: hooks/tests/benchmark-hook-latency.test.js 在乾淨 develop 上失敗，原因未查。
- **Impact**: 完整套件多一支紅，合併時要與既有紅清單比對；可能是主機負載造成。
- **Trigger**: 下次跑完整套件或改動 hooks 效能基準時
- **Source**: 本席 2026-12-04 在乾淨 develop 觀察（單 01M8YNB1YX14JNJ9N6VC7FMNH3）
- **Pointer**: none
- **Context**: 先在無負載主機重跑確認是否環境因素。
