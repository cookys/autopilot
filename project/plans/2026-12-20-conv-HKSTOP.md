# Stop 鏈 stop-aggregator 加純 sh 前置過濾，常見無事 Stop 不起 node

Fleet-Task: 01M9V94HT5PSXH5PH9X1P428SF

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA9JD8DSZNMJFWFXVHQEZQ2Q。

## Scope（M6）
```yaml
scope:
  - { id: conv-HKSTOP, repo: autopilot, paths: [hooks/hooks.json, hooks/stop-aggregator-needles.txt, hooks/stop-aggregator-prefilter.sh, hooks/stop-aggregator-whoami-once.test.js, hooks/stop-aggregator.test.js, hooks/tests/stop-aggregator-prefilter.test.sh, platforms/codex/plugin/profiles/baselines/claude-hooks.json, platforms/codex/plugin/scripts/check-hook-inventory.js, platforms/codex/plugin/scripts/lib/chain-command.js, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/check-hook-inventory.js, scripts/lib/chain-command.js, scripts/lib/config-keys.json] }
```

## Review log
- 審查：grok-4.7 (cursor) SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-stopagg-rv5/review.json）。
