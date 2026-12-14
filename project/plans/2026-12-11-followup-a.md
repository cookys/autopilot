# 追單第一期 A：askpm-remind 不擋時 reply 列不丟、pm-ask 追單

Fleet-Task: 01M9JHFRVH2Z3RQKEZKVPE9P39

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JHKYQFVKTJ8RBVAHS04RNJ。

## Scope（M6）
```yaml
scope:
  - { id: followup-a, repo: autopilot, paths: [docs/guide/settings-reference.md, docs/scripts-inventory.md, hooks/README.md, hooks/askpm-remind.js, hooks/askpm-remind.test.js, hooks/tests/lib/gate-block-hint-audit.js, platforms/codex/plugin/scripts/pm-ask.js, scripts/pm-ask.js, scripts/pm-ask.test.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/followup/A-g2.rv）。
