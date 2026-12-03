---
id: 01M8W4AR6X848E22SGHWZP9KRQ
kind: issue
created: 2026-12-02T19:40:00.605Z
---
- **Since**: 2026-12-02
- **Problem**: 主機名稱遮罩只涵蓋經外掛自家寫入程式的寫入；直接用 hippo 指令寫入公開存放處仍未消毒。
- **Impact**: 直接 CLI 寫入公開存放處時，主機名稱不會被遮罩。
- **Trigger**: 下次變更 hippo 紀錄寫入時。
- **Source**: BL-0536 收尾 2026-12-03（585771ef5）
- **Pointer**: none
- **Context**: 有遮罩的寫入路徑是 scripts/lib/hippo.js；直接呼叫 hippo CLI 不經過它。
