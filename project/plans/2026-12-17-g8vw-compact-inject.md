# 壓縮後 SessionStart 注入瘦身（restored-state、pm resume、席位規則）

Fleet-Task: 01M9G8VWFXS9HMZE51VMNN6F2W

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA1DK8DC71QZEVEV6Y74HYNY。

## Scope（M6）
```yaml
scope:
  - { id: g8vw-compact-inject, repo: autopilot, paths: [hooks/lib/pm-resume.js, hooks/session-start.js, hooks/session-start.test.js, hooks/tests/pm-resume-reload-dedup.test.js, hooks/tests/session-start-compact-2400.test.js, hooks/tests/session-start-compact-inject.test.js, platforms/codex/plugin/hooks/lib/pm-resume.js, platforms/codex/plugin/scripts/lib/seat-rule-layers.js, scripts/lib/seat-rule-layers.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rv-g8vw.json）。
