# [feat] Muse Ember 1.1 所有席位排考

Fleet-Task: 01M9FM36FCZNQ3D2TN5HBVSE8B

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: muse-all-roles, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/engine-qualify.js, platforms/codex/plugin/scripts/qualification-exam-plan.js, platforms/codex/plugin/skills/engine-onboarding/SKILL.md, scripts/engine-qualify.js, scripts/qualification-exam-plan.js, scripts/qualification-exam-plan.test.js, skills/engine-onboarding/SKILL.md] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/fm36.rv）。
