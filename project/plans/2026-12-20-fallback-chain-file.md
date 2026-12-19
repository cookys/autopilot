# fallback 引擎鏈外移到 ~/.autopilot/fallback-chain.json，讀不到用內建值

Fleet-Task: 01MA7T8XHFTMCRT8N3CN52JA2B

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA7WHNQC0WMYP08GV96EJ6V7。

## Scope（M6）
```yaml
scope:
  - { id: fallback-chain-file, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/guide/settings-reference.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-ticket.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/fallback-chain.js, platforms/codex/plugin/scripts/lib/route-fallback.js, platforms/codex/plugin/scripts/lib/seat-fallback.js, scripts/dispatch-ticket.sh, scripts/lib/config-keys.json, scripts/lib/fallback-chain.js, scripts/lib/fallback-chain.test.js, scripts/lib/route-fallback.js, scripts/lib/seat-fallback.js] }
```

## Review log
- 審查：astra SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-fbchainr3/review.json）。
