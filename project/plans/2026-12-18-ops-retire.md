# 退役 ops／ops-2／capacity 席移出 INFRA_SEAT_MEMBERS

Fleet-Task: 01MA44YBFS78SCAK7WP9DCXVHX

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: ops-retire, repo: autopilot, paths: [hooks/subagent-budget.js, hooks/tests/subagent-budget.test.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（ops-review.out）。
