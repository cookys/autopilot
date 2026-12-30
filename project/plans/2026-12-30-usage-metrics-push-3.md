# 送出端三點修正：過時備用計數、total 規則、推送上限

Fleet-Task: 01MB26XHHJMFTG0Q44YQ8AM1S9

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MB24PRQ1YX1SF10QCYGMB4X5。

## Scope（M6）
```yaml
scope:
  - { id: usage-metrics-push-3, repo: autopilot, paths: [platforms/codex/plugin/scripts/systemd/hook-usage-rollup.service, platforms/codex/plugin/scripts/usage-metrics-push.js, scripts/dispatch-usage-push.test.js, scripts/systemd/hook-usage-rollup.service, scripts/usage-metrics-push.js, scripts/usage-metrics-push.test.js] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（/tmp/review-usage-metrics-push-3.json）。
