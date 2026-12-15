# 注入瘦身：resume 重配去重（只審差異）

Fleet-Task: 01M9JGGC86QZG68P7YXQS9DZ87

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9JGGC86QZG68P7YXQS9DZ87。

## Scope（M6）
```yaml
scope:
  - { id: conv-INJCUT5, repo: autopilot, paths: [hooks/lib/rolling-input.js, hooks/session-start-slim-prefix.test.js, hooks/session-start.js, hooks/tests/fixtures/slim-prefix-off.golden, hooks/tests/hook-handlers.test.sh, hooks/tests/session-start-inject-cap.test.js, hooks/tests/session-start-token-discipline.test.sh, hooks/tests/session-start.test.sh, hooks/tests/slim-prefix.test.sh, platforms/codex/plugin/hooks/lib/rolling-input.js, platforms/codex/plugin/scripts/lib/compaction-handoff.js, platforms/codex/plugin/scripts/lib/seat-rule-layers.js, platforms/codex/plugin/src/hooks/handlers/session-start.js, scripts/lib/compaction-handoff.js, scripts/lib/seat-rule-layers.js, src/hooks/handlers/session-start.js] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-INJCUT5-review.json）。
