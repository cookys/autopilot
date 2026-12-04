---
id: 01M8XDCTKHP3YSGVJ4400DHAHB
kind: issue
created: 2026-12-03T07:37:40.209Z
---
- **Since**: 2026-12-03
- **Problem**: 沒有指定 Claude 執行檔、系統路徑上也找不到時，模組測試只回失敗碼，沒有說明缺的是什麼。
- **Impact**: 看不出是環境缺 claude 還是 timeout 或包裝壞掉，要人工追查。
- **Trigger**: ready
- **Source**: autopilot lane 2026-12-03
- **Pointer**: none
- **Context**: mods/lib/real-claude-env.sh 退出碼 127。BL-0458 已加缺 claude 的訊息，本列很可能可結案。
