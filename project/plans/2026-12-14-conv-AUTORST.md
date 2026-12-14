# 席位自動換手：位址去 @sid（rc=2）、background-work 拼法收一

Fleet-Task: 01M97DSFKPQ7W0YRQ3JW7QJXF3

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9SM119P3RT8XCMP45NAF8KD。

## Scope（M6）
```yaml
scope:
  - { id: conv-AUTORST, repo: autopilot, paths: [hooks/context-land-gate.js, hooks/context-land-gate.test.js, hooks/lib/deferred-clear.js, hooks/lib/seat-auto-restart.js, hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/hooks/lib/deferred-clear.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.test.js] }
```

## Review log
- 審查：gpt-6.1-terra（rm-AUTORST-review.json）。
