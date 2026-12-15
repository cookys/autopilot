# handoff-clear 暫停：清除失敗一律 resume、紀錄目錄失敗不擋 resume

Fleet-Task: 01M9W0MJTADAPF4XTWAB2TGX93

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9W0MJTADAPF4XTWAB2TGX93。

## Scope（M6）
```yaml
scope:
  - { id: conv-PAUSELEAK2, repo: autopilot, paths: [hooks/context-land-gate.test.js, hooks/lib/pm-resume.js, hooks/lib/seat-auto-restart.js, hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/hooks/lib/pm-resume.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.test.js] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-PAUSELEAK2-review.json）。
