# 實作者與 foreman 不再用 Claude：路由預設與 Agent 工具守門

Fleet-Task: 01M9G8JNCT3QD587VH07MRY6XX（PM P0；操作員 ask a-f4a8705d；PM 裁定 01M9G97VV6）

## 問題
今天有 213 個 sonnet 子代理（fleet 162、autopilot 51）是用 Agent 工具開的，池在五小時內燒掉兩成（事故 01M9G8HYGK5QMZEYGHQC4Q681A）。目前路由預設的 foreman 是 sonnet，而 dispatch-model-guard 不攔 Agent 工具。

## 做法
- 路由預設：foreman 改用 grok-4.7 low；implementer 用本機 Qwen4-35B-A3B，次選 27b；reviewer 用非 Claude 家族。scripts 與 codex 鏡像同步改。
- dispatch-model-guard 新增規則 claude-worker-agent-block：Agent/Task 呼叫的 Role 是做工角色或沒寫 Role 時擋下；唯讀角色放行，包括 debugger。擋下訊息印出 dispatch-hetero 的 grok foreman 與本機實作者指令。依 PM 裁定，模式表直接登記 block，不先走只記錄。
- skills、references、hooks/README 裡「sonnet foreman」「用 Agent 開 foreman」的字樣全部改掉。

## 驗收
resolve-dispatch 與 dispatch-model-guard 的測試全綠，含反向對照；tip 的受影響測試除了既有紅之外沒有新紅。

## Scope（M6）
```yaml
scope:
  - { id: no-claude-worker-routing, repo: autopilot, paths: [docs/dev/gate-modes.md, hooks/README.md, hooks/dispatch-model-guard-report-cap.test.js, hooks/dispatch-model-guard.js, hooks/gate-modes.json, hooks/tests/dispatch-model-guard-claude-role-reroute.test.js, hooks/tests/dispatch-model-guard-implementer-route.test.js, hooks/tests/dispatch-model-guard.test.sh, hooks/tests/resolve-dispatch.test.sh, platforms/codex/plugin/references/model-routing.md, platforms/codex/plugin/scripts/lib/routing-table.js, platforms/codex/plugin/scripts/lib/routing-table.json, platforms/codex/plugin/scripts/resolve-dispatch.sh, platforms/codex/plugin/skills/ceo-agent/references/level-front-door.md, platforms/codex/plugin/skills/dev-flow/references/model-routing.md, platforms/codex/plugin/skills/l4/SKILL.md, platforms/codex/plugin/skills/l5/SKILL.md, platforms/codex/plugin/skills/l5/references/hetero-impl-loop.md, platforms/codex/plugin/skills/l6/SKILL.md, platforms/codex/plugin/skills/quality-pipeline/references/model-routing.md, platforms/codex/plugin/skills/survey/references/model-routing.md, platforms/codex/plugin/skills/think-tank/references/model-routing.md, references/model-routing.md, scripts/lib/routing-table.js, scripts/lib/routing-table.json, scripts/resolve-dispatch.sh, scripts/tests/qwen4-implementer-registration.test.js, scripts/tests/resolve-dispatch-role-defaults.test.js, skills/ceo-agent/references/level-front-door.md, skills/dev-flow/references/model-routing.md, skills/l4/SKILL.md, skills/l5/SKILL.md, skills/l5/references/hetero-impl-loop.md, skills/l6/SKILL.md, skills/quality-pipeline/references/model-routing.md, skills/survey/references/model-routing.md, skills/think-tank/references/model-routing.md] }
```

## Review log
grok-4.7 low 實作六輪；grok-4.7 medium 審查：g1 到 g5 都判 FIX-THEN-SHIP，g6 只審修正段，判 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/p0nc/b6-rv.out）。
