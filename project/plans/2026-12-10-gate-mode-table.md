# Plan — 閘門模式表

> Status: 實作中。Fleet-Task: 01M9FTV8TJWMX8QZ8029FYDPEG。

```yaml
scope:
  - hooks/gate-modes.json
  - hooks/lib/gate-mode.js
  - hooks/gate-mode.test.js
  - hooks/depth0-delegate-gate.js
  - hooks/owner-question-guard.js
  - hooks/fleet-dispatch-class.js
  - hooks/promise-needs-id-guard.js
  - hooks/fleet-send-work-order-guard.js
  - hooks/dispatch-model-guard.js
  - hooks/foreman-guard.js
  - hooks/_shared/long-call.js
  - hooks/lib/tri-state.js
  - hooks/pm-terminal-call-guard.js
  - hooks/bash-launch-guard.test.js
  - hooks/foreman-guard.test.js
  - hooks/pm-terminal-call-guard.test.js
  - hooks/long-call.test.js
  - hooks/owner-question-guard.test.js
  - hooks/tests/promise-needs-id-guard.test.js
  - hooks/tests/fleet-dispatch-class.test.sh
  - hooks/tests/foreman-guard.test.sh
  - platforms/codex/plugin/hooks/gate-modes.json
  - platforms/codex/plugin/hooks/lib/gate-mode.js
  - platforms/codex/plugin/hooks/lib/tri-state.js
  - platforms/codex/plugin/hooks/owner-question-guard.js
  - platforms/codex/plugin/hooks/_shared/long-call.js
  - docs/gate-modes.md
  - project/plans/2026-12-10-gate-mode-table.md
  - project/projects/INDEX.md
```

A 類 `idle-subagent-gate` 在本倉庫沒有註冊，沒有檔可刪。`bash-launch-guard` 嵌在 depth0，表上 `off` 後不再擋；secret-print 仍擋。既有測試以 `AUTOPILOT_GATE_ASSUME_BLOCK=1` 維持 block 斷言。`hooks/gate-mode.test.js` 用預設表驗證 log / off / 反向 block。
