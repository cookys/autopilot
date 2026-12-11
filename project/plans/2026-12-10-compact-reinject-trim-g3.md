# [feat] 壓縮後 hook 灌回量量測與削減（realistic 2553→1336 tokens，−48%）

Fleet-Task: 01M98G60E72XVZ4HCC6CVQ6AFV

## 做法
本機引擎或 grok 實作（grok 4.7 low g1–g3，本席 g4），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: compact-reinject-trim-g3, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/lib/pm-resume.js, hooks/lib/pm-resume.test.js, hooks/session-start.js, hooks/state-checkpoint-budget.test.js, hooks/state-checkpoint-inbound.test.js, hooks/state-checkpoint.js, hooks/tests/checkpoint-fleet-state.test.sh, platforms/codex/plugin/hooks/lib/pm-resume.js, platforms/codex/plugin/hooks/lib/pm-resume.test.js, platforms/codex/plugin/scripts/compact-reinject-measure.js, platforms/codex/plugin/scripts/lib/compact-reinject-baseline.json, platforms/codex/plugin/scripts/lib/compaction-handoff.js, platforms/codex/plugin/src/hooks/handlers/session-start.js, scripts/compact-reinject-measure.js, scripts/compact-reinject-measure.test.js, scripts/lib/compact-reinject-baseline.json, scripts/lib/compaction-handoff.js, scripts/lib/compaction-handoff.test.js, src/hooks/handlers/session-start.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/g60e7/1.rv）。
