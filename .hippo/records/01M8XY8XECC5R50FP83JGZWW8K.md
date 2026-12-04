---
id: 01M8XY8XECC5R50FP83JGZWW8K
kind: issue
created: 2026-12-03T12:32:37.836Z
---
- **Since**: 2026-12-03
- **Problem**: family_guard_select 選到的備援 rung 與失敗端點相同時，端點相等條件會否決整個選擇，不會改試下一個合格 rung。
- **Impact**: 少一次雲端備援機會，結果是 no_verdict（失敗關閉），不會送錯端點或放寬守門。
- **Trigger**: 手動 cc-shim 呼叫指名到已設定的備援端點且該端點不可用時
- **Source**: 併 blr 批次的審查（codex/gpt-6.1-sol 2026-12-03）
- **Pointer**: none
