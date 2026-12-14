# 追單第一期 B：壓縮後還原區塊帶未結清單、followup-list

Fleet-Task: 01M9JHFRVH2Z3RQKEZKVPE9P39

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JHKYQFVKTJ8RBVAHS04RNJ。

## Scope（M6）
```yaml
scope:
  - { id: followup-b, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/state-checkpoint-budget.test.js, platforms/codex/plugin/scripts/followup-list.js, platforms/codex/plugin/scripts/lib/compaction-handoff.js, scripts/followup-list.js, scripts/followup-list.test.js, scripts/lib/compaction-handoff-followup.test.js, scripts/lib/compaction-handoff.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/followup/B-g2.rv2）。
