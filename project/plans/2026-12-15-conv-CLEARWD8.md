# 看門狗第二次重試也走拿鎖迴圈

Fleet-Task: 01M9W60WKKTE6NMTWYGE2QWKK9

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9W60WKKTE6NMTWYGE2QWKK9。

## Scope（M6）
```yaml
scope:
  - { id: conv-CLEARWD8, repo: autopilot, paths: [hooks/lib/seat-auto-restart.js, hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/scripts/lib/handoff-clear-watchdog.js, scripts/lib/handoff-clear-watchdog.js, scripts/lib/handoff-clear-watchdog.test.js] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-CLEARWD8-review.json）。
