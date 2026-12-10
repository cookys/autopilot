# [fix] CN 閘補審四條必修

Fleet-Task: 01M9GX2R1WDN1G0G2GYBZWF721

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: cn-gate-posthoc-review, repo: autopilot, paths: [hooks/tests/cn-dispatch-friction.test.js, platforms/codex/plugin/scripts/lib/data-class-policy.js, platforms/codex/plugin/scripts/lib/dispatch-command.js, scripts/lib/data-class-policy.js, scripts/lib/dispatch-command.js, scripts/lib/dispatch-command.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/gx2r/g1.rv）。
