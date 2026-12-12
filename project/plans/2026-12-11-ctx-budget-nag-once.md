# context-budget 同一門檻層只提醒一次（交 handoff 後靜音、未交時每多兩萬 token 才一行）

Fleet-Task: 01M9JE4D3HH3G7XSRGPMBKBTCD

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JE4D3HH3G7XSRGPMBKBTCD。

## Scope（M6）
```yaml
scope:
  - { id: ctx-budget-nag-once, repo: autopilot, paths: [hooks/context-budget.js, hooks/context-budget.test.js, hooks/tests/context-budget-nag-once.test.sh] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/ctxnag/g2.rv）。
