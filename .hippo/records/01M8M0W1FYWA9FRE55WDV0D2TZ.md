---
id: 01M8M0W1FYWA9FRE55WDV0D2TZ
kind: issue
created: 2026-11-29T16:05:37.406Z
---
- **Since**: 2026-11-29
- **Problem**: 未登記的 lane 一律當 private（data-class-policy.js laneEntry），autopilot 不在 routing-table lanes 而被擋非 Claude 引擎；private 只有 308、mple2、thinksmart、alfred。同根因曾讓 impl-hardening 測試紅，已用 LANE_MODE=off 繞開。
- **Impact**: autopilot 派 grok 等非 Claude 引擎被誤擋，測試要關閘才綠。
- **Trigger**: ready
- **Source**: PM 裁示 2026-11-29，週池任務 01M8M0AY0P
- **Pointer**: none
