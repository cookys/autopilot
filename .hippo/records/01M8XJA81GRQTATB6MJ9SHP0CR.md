---
id: 01M8XJA81GRQTATB6MJ9SHP0CR
kind: issue
created: 2026-12-03T09:03:38.544Z
---
- **Since**: 2026-12-03
- **Report**: 01M8XFPQE1
- **Reply**: 2026-12-03 cd416b1f6 四個環境變數已登記，整合批併入
- **Problem**: config_docs_registry_check 回報 AUTOPILOT_BENCH_WINDOW_MAX_S、AUTOPILOT_BENCH_WINDOW_POLL_S、AUTOPILOT_REVIEW_RESOLVED_BASE_URL、AUTOPILOT_REVIEW_RESOLVED_TRANSPORT 被讀取但不在登記表；整合批 integ/1203-all 上仍紅（31 過 1 紅）
- **Impact**: 套件常紅，新的 gitconfig 隔離問題會被蓋住
- **Trigger**: 下次修改 dispatch-hetero 或設定登記表時
- **Source**: PM 01M8XFPQE1；盤點 reds.tsv
- **Pointer**: none
