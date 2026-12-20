# 補位執行器略過指名他席的單；a3b engine_unavailable 改 cursor grok 重試

Fleet-Task: 01MA8AQTAHF2576FVR06953AYX

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA8AQTAHF2576FVR06953AYX。

## Scope（M6）
```yaml
scope:
  - { id: refill-pinned-seat, repo: autopilot, paths: [platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/lib/dispatch-skip.js, platforms/codex/plugin/scripts/lib/routing-table.json, platforms/codex/plugin/scripts/refill-sweep.sh, scripts/dispatch-refill.sh, scripts/lib/dispatch-skip.js, scripts/lib/dispatch-skip.test.js, scripts/lib/routing-table.json, scripts/refill-sweep.sh, scripts/tests/dispatch-refill.test.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：astra SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-pinseat-fx2-rv/review.json）。
