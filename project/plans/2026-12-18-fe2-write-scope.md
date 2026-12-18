# write-scope 檢查涵蓋實作者自行提交的路徑；缺 Scope 記 scope=absent

Fleet-Task: 01MA4CKV1SKE1M9S2FGT6AP5FG

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: fe2-write-scope, repo: autopilot, paths: [docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/write-scope.js, scripts/dispatch-hetero-diff-secret-scan.test.js, scripts/dispatch-hetero.sh, scripts/lib/write-scope.js, scripts/lib/write-scope.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（fe2-review.out）。
