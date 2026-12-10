# Plan — 閘門模式表

> Status: 實作中。Fleet-Task: 01M9FTV8TJWMX8QZ8029FYDPEG。

```yaml
scope:
  - docs/gate-modes.md
  - hooks/_shared/long-call.js
  - hooks/b1-preflight.test.js
  - hooks/bash-launch-guard.test.js
  - hooks/bash-test-timeout-guard.test.js
  - hooks/depth0-delegate-gate.js
  - hooks/depth0-delegate-gate.test.js
  - hooks/dispatch-model-guard-agent-model.test.js
  - hooks/dispatch-model-guard-mechanical-reroute.test.js
  - hooks/dispatch-model-guard-report-cap.test.js
  - hooks/dispatch-model-guard.js
  - hooks/fleet-dispatch-class.js
  - hooks/fleet-send-work-order-guard.js
  - hooks/fleet-send-work-order-guard.test.js
  - hooks/foreman-guard.js
  - hooks/foreman-guard.test.js
  - hooks/gate-mode.test.js
  - hooks/gate-modes.json
  - hooks/lib/gate-mode.js
  - hooks/lib/tri-state.js
  - hooks/long-call.test.js
  - hooks/owner-question-guard-hung-fleet.test.js
  - hooks/owner-question-guard-patterns.test.js
  - hooks/owner-question-guard.js
  - hooks/owner-question-guard.test.js
  - hooks/owner-question-rules-false-block.test.js
  - hooks/pm-dispatch-plan-guard.test.js
  - hooks/pm-terminal-call-guard.js
  - hooks/pm-terminal-call-guard.test.js
  - hooks/promise-needs-id-guard.js
  - hooks/stop-aggregator.test.js
  - hooks/subagent-refill.js
  - hooks/tests/dispatch-model-guard-cp-routing.test.sh
  - hooks/tests/dispatch-model-guard-default-enforce.test.js
  - hooks/tests/dispatch-model-guard-implementer-route.test.js
  - hooks/tests/dispatch-model-guard-opus-impl-block.test.js
  - hooks/tests/dispatch-model-guard-overload.test.js
  - hooks/tests/dispatch-model-guard-readonly.test.js
  - hooks/tests/dispatch-model-guard.test.js
  - hooks/tests/dispatch-model-guard.test.sh
  - hooks/tests/fleet-dispatch-class.test.sh
  - hooks/tests/fleet-send-work-order-guard.test.js
  - hooks/tests/foreman-guard-all-subagents.test.sh
  - hooks/tests/foreman-guard-bash-cap.test.sh
  - hooks/tests/foreman-guard-roles.test.sh
  - hooks/tests/foreman-guard.test.sh
  - hooks/tests/owner-question-guard.test.sh
  - hooks/tests/promise-needs-id-guard.test.js
  - hooks/tests/worker-mount-containment.test.sh
  - platforms/codex/plugin/hooks/_shared/long-call.js
  - platforms/codex/plugin/hooks/gate-modes.json
  - platforms/codex/plugin/hooks/lib/gate-mode.js
  - platforms/codex/plugin/hooks/lib/tri-state.js
  - platforms/codex/plugin/hooks/owner-question-guard.js
  - platforms/codex/plugin/scripts/dispatch-author.sh
  - project/plans/2026-12-10-gate-mode-table.md
  - project/projects/INDEX.md
  - scripts/dispatch-author.sh
  - scripts/replay-stop-guard.test.js
  - hooks/r8-stop-caps.test.js
  - scripts/hook-fleet-spawn-allowlist.json
  - platforms/codex/plugin/scripts/hook-fleet-spawn-allowlist.json
```

A 類 `idle-subagent-gate` 實為 `hooks/subagent-refill.js`（PM 01M9FWHVGD）：已拆掉 Stop 路徑（onStopFill 與「本席可開工」訊息），表中移除該列；codex 鏡像無此 hook。rm 安全規則（rm-var、subagent-rm、rm-wrapped、shared-rm）為 E 類，不讀表，bash-launch-guard=off 仍擋。`bash-launch-guard` 嵌在 depth0，表上 `off` 後不再擋；secret-print 仍擋。既有測試以 `AUTOPILOT_GATE_ASSUME_BLOCK=1` 維持 block 斷言。`hooks/gate-mode.test.js` 用預設表驗證 log / off / 反向 block。
