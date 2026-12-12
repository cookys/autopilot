# 子代理開工自動開子單（預設關），結束結單、中斷留言

Fleet-Task: 01M9KSDJETMXDJGYWF3062W9AT

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9KW7NJVT1ZN9T0SA8A5PF53。

## Scope（M6）
```yaml
scope:
  - { id: subagent-child-task, repo: autopilot, paths: [hooks/lib/child-close.js, hooks/subagent-refill.js, hooks/tests/subagent-child-task.test.js, platforms/codex/plugin/hooks/lib/child-close.js, platforms/codex/plugin/scripts/hook-fleet-spawn-allowlist.json, scripts/hook-fleet-spawn-allowlist.json] }
```

## Review log
- 審查：neon g1 + grok-4.7 delta SHIP-AS-IS（bd.out）。
