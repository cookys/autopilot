# 考試 canary 變數名稱寫進提交也擋下（--env-name NAME）

Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9MMD8DGVJW396KD96EDM2FB。

## Scope（M6）
```yaml
scope:
  - { id: exam-canary-env-name, repo: autopilot, paths: [hooks/tests/dispatch-hetero-agent-commit-secret.test.sh, hooks/tests/dispatch-hetero-canary-env-name.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/engine-qualify.js, platforms/codex/plugin/scripts/secret-scan-diff.js, scripts/dispatch-hetero.sh, scripts/engine-qualify.js, scripts/secret-scan-diff.js] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（can3-rev-last.json）。
