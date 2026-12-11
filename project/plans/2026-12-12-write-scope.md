# [feat] 派工寫入範圍：範圍外改動拒提交（scripts/lib/write-scope.js）

Fleet-Task: 01M9K4GCFZ8PE8NF98R6KK0WZ2

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9K435HZJFY0NAG0H0QSFM9C。

## Scope（M6）
```yaml
scope:
  - { id: write-scope, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, evals/impl-eval-grader.js, platforms/codex/plugin/evals/impl-eval-grader.js, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/engine-qualify.js, platforms/codex/plugin/scripts/lib/dispatch-residue.js, platforms/codex/plugin/scripts/lib/write-scope.js, platforms/codex/plugin/src/runners/implementer.js, scripts/dispatch-hetero-diff-secret-scan.test.js, scripts/dispatch-hetero.sh, scripts/engine-qualify.js, scripts/lib/dispatch-residue.js, scripts/lib/write-scope.js, scripts/lib/write-scope.test.js, src/runners/implementer.js] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（/fast/seats-twgame/tmp/trunk1/W3.rv）。
