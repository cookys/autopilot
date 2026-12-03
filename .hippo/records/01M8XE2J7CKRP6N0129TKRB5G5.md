---
id: 01M8XE2J7CKRP6N0129TKRB5G5
kind: issue
created: 2026-12-03T07:49:32.524Z
---
- **Since**: 2026-12-03
- **Problem**: 兩支測試寫死共享記憶體目錄，沒有該目錄的主機會失敗。
- **Impact**: 無共享記憶體目錄的主機上測試假紅
- **Trigger**: 下次改到這兩支測試時
- **Source**: 01M8XBZGNB447FWF4M59EDVHXT
- **Pointer**: none
- **Context**: hooks/dispatch-model-guard-mechanical-reroute.test.js:15、hooks/tests/event-attribution.test.sh:129。改 os.tmpdir 或無目錄時 skip；hooks 拒絕在系統暫存目錄快取。
