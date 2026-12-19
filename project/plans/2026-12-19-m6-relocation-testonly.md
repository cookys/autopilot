# M6：抽 lib／搬包裝、純測試檔改 log-only；合入上游只判自身 delta（PM 01MA60HG5T、01MA63E4GQ）

Fleet-Task: 01MA60K81XQQ7X8KBNSMV8788R

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA63E4GQJN62ETGVD7WQBGK2。

## Scope（M6）
```yaml
scope:
  - { id: m6-relocation-testonly, repo: autopilot, paths: [.githooks/pre-merge-commit, .gitignore, docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/lib/new-mechanism-gate.js, platforms/codex/plugin/scripts/m6-false-block.js, scripts/lib/new-mechanism-gate.js, scripts/lib/new-mechanism-gate.test.js, scripts/m6-false-block.js, scripts/m6-false-block.test.js] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（review-m6fp7.json）。
