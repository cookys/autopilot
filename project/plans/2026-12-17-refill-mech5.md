# refill 照機制 5 逐單開路，滿槽與提早結束回報 error

Fleet-Task: 01MA0FT00ECE8GA9NH296BQEPT

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA0K3HGG0M3QR4H1V2S5JXEX。

## Scope（M6）
```yaml
scope:
  - { id: refill-mech5, repo: autopilot, paths: [docs/scripts-inventory.md, hooks/tests/dispatch-refill.test.sh, hooks/tests/refill-adapter-ticket.test.sh, hooks/tests/refill-sweep-start.test.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/refill-adapter.sh, platforms/codex/plugin/scripts/refill-sweep.sh, scripts/dispatch-refill.sh, scripts/refill-adapter.sh, scripts/refill-sweep.sh, scripts/tests/dispatch-refill.test.sh, scripts/tests/refill-adapter.test.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-refill4.json）。
