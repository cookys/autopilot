# 考試 canary 名稱出現在提交訊息也擋下

Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9MMD8DGVJW396KD96EDM2FB。

## Scope（M6）
```yaml
scope:
  - { id: exam-canary-commit-msg, repo: autopilot, paths: [hooks/tests/dispatch-hetero-canary-env-name.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（can4-rev-last.json）。
