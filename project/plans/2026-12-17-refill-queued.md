# refill-sweep 也收 queued 單

Fleet-Task: 01MA0FT00ECE8GA9NH296BQEPT

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA0PMT7K2845GMZC7GPR0FM9。

## Scope（M6）
```yaml
scope:
  - { id: refill-queued, repo: autopilot, paths: [platforms/codex/plugin/scripts/refill-sweep.sh, scripts/refill-sweep.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-queued.json）。
