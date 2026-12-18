# 直派 lane 持 digest 鎖、被殺放鎖

Fleet-Task: 01MA3KT48NYV9H48F120K2QM96

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: digest-lock-direct-lane, repo: autopilot, paths: [hooks/tests/dispatch-hetero-digest-lock.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（3k9-review.json）。
