# Agent 用量列補席位、呼叫關聯與結束列；日報加入口與收尾欄

Fleet-Task: 01M9J9DD2JRV2SR6NNF9FNSJ6N

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9J9KS47RAD4G82BK8BR590B。

## Scope（M6）
```yaml
scope:
  - { id: agent-usage-seat-close, repo: autopilot, paths: [.claude-plugin/marketplace.json, .claude-plugin/plugin.json, CLAUDE.md, README.md, README.zh-TW.md, docs/dev/hook-harness-matrix.md, hooks/README.md, hooks/agent-usage-close.js, hooks/agent-usage-close.test.js, hooks/dispatch-model-guard-agent-usage.test.js, hooks/dispatch-model-guard.js, hooks/hooks.json, platforms/codex/plugin/profiles/baselines/claude-hooks.json, platforms/codex/plugin/scripts/lib/dispatch-usage.js, platforms/codex/plugin/scripts/usage-count.js, platforms/codex/plugin/scripts/usage-daily-report.js, plugin.json, scripts/lib/dispatch-usage.js, scripts/usage-count.js, scripts/usage-count.test.js, scripts/usage-daily-report.js, scripts/usage-daily-report.test.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/closeout-fix/aus-g2.rv）。
