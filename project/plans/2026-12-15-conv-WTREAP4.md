# 自動收尾：manifest 非阻塞開檔與關檔錯誤邊界（只審差異）

Fleet-Task: 01M9WDS16WZ3Y39S6JA05JB6V0

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9WDS16WZ3Y39S6JA05JB6V0。

## Scope（M6）
```yaml
scope:
  - { id: conv-WTREAP4, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/README.md, hooks/no-env-serialisation.test.js, hooks/residue-auto-reap-lib.js, hooks/residue-auto-reap.js, hooks/residue-auto-reap.test.js, platforms/codex/plugin/scripts/dispatch-closeout-table.js, platforms/codex/plugin/scripts/lib/dispatch-runs-manifests.js, scripts/dispatch-closeout-table.js, scripts/lib/dispatch-runs-manifests.js] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-WTREAP4-review.json）。
