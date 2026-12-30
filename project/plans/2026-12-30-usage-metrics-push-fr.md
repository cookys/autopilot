# 每小時送守門擋下次數與技能用量（送出端搬到 fleet-release）

Fleet-Task: 01MB26XHHJMFTG0Q44YQ8AM1S9

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MB24PRQ1YX1SF10QCYGMB4X5。動到守門檔，只進私有分支 fleet-release。

## Scope（M6）
```yaml
scope:
  - { id: usage-metrics-push-fr, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/hook-usage-rollup.js, platforms/codex/plugin/scripts/systemd/hook-usage-rollup.service, platforms/codex/plugin/scripts/usage-metrics-push.js, scripts/dispatch-usage-push.test.js, scripts/hook-usage-rollup.js, scripts/systemd/hook-usage-rollup.service, scripts/usage-metrics-push.js, scripts/usage-metrics-push.test.js] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS。
