# 注入瘦身：resume 0 張列、讀取失敗一列、還原與 resume 去重

Fleet-Task: 01M9JGGC86QZG68P7YXQS9DZ87

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JGH3AJTF6TW3VPVYWRJVNK。

## Scope（M6）
```yaml
scope:
  - { id: inject-slim, repo: autopilot, paths: [hooks/lib/pm-resume.js, hooks/lib/pm-resume.test.js, hooks/session-start.js, hooks/state-checkpoint-budget.test.js, hooks/tests/compaction-handoff.test.sh, platforms/codex/plugin/hooks/lib/pm-resume.js, platforms/codex/plugin/hooks/lib/pm-resume.test.js, platforms/codex/plugin/scripts/lib/compaction-handoff.js, scripts/lib/compaction-handoff.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/slim/g2.rv）。
