---
id: 01M8XY7GF02G7W6ZSM9AGBQX63
kind: issue
created: 2026-12-03T12:31:51.776Z
---
- **Since**: 2026-12-03
- **Problem**: fleet 發訊 guard 對 claude-home 路徑仍會擋只陳述事實的句子（gate-prune s2 併後）。例：send 內容「I opened ~/<claude 家目錄>/settings.json.」被 deny。預期：沒有要對方去讀或做事的事實句放行，「Please read …」才擋。
- **Impact**: 只有過度攔截（方向偏嚴），無漏放
- **Trigger**: next edit to hooks/fleet-send-work-order-guard.js
- **Source**: gate-prune s2 merge 025b2b18c review, 2026-12-03
- **Pointer**: none
- **Context**: 重現：沙箱 HOME 下以 stdin 餵 guard，payload 帶 hook_event_name=PreToolUse、tool_name=mcp__fleet__send、fyi=true；事實句 deny，預期 allow。
