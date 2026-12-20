# 各主機 courier 本機跑 gate-block-count，只交彙總 TSV

Fleet-Task: 01MA7R9VKDB3BBTVEJJW4R13CZ

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA7SFAHCG5N1M1SC34J5YYQW。

## Scope（M6）
```yaml
scope:
  - { id: gate-count-host, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/gate-count-host.sh, scripts/CLAUDE.md, scripts/gate-count-host.sh] }
```

## Review log
- 審查：grok SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-gcount-hostr1/review.json）。
