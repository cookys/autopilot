# [feat] land-branch 合併後把結果寫回單與 land-records，finish-flow 改讀

Fleet-Task: 01M9GB2AN9A20M8P01Z64NRXK9

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JXBZATSK3B6A7MS8Z1YFCP。

## Scope（M6）
```yaml
scope:
  - { id: trunk1-land-writeback, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/land-branch.js, platforms/codex/plugin/skills/dev-flow/references/hetero-loops.md, platforms/codex/plugin/skills/finish-flow/SKILL.md, scripts/land-branch.js, scripts/land-branch.test.js, skills/dev-flow/references/hetero-loops.md, skills/finish-flow/SKILL.md] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/trunk1/B2.rv）。
