# disk-guard：清理類派工 --reclaim／Reclaim: disk 只要求 1GiB 可用

Fleet-Task: 01MA23GEBJB80Y5WMR4PRWKKKK

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA23GEBJB80Y5WMR4PRWKKKK。

## Scope（M6）
```yaml
scope:
  - { id: disk-guard-reclaim, repo: autopilot, paths: [docs/scripts-inventory.md, hooks/tests/dispatch-hetero-disk-guard.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/disk-guard.js, scripts/dispatch-hetero.sh, scripts/lib/disk-guard.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（dgr2-review.json）。
