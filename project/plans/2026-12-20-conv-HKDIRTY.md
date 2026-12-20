# dirty-protected-paths 純 sh 前置過濾加 index mtime 快取，無變動時不跑 git status

Fleet-Task: 01M9V94HT5PSXH5PH9X1P428SF

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA9JD8DSZNMJFWFXVHQEZQ2Q。

## Scope（M6）
```yaml
scope:
  - { id: conv-HKDIRTY, repo: autopilot, paths: [hooks/dirty-protected-paths.sh, hooks/hooks.json, hooks/matcher-reachability.test.js, hooks/tests/dirty-protected-paths-prefilter.test.sh, platforms/codex/plugin/profiles/baselines/claude-hooks.json, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/lib/config-keys.json] }
```

## Review log
- 審查：grok-4.7 (cursor) SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-dirtyprot-rv4/review.json）。
