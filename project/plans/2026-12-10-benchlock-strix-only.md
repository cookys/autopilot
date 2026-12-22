# 量測鎖只擋 host-s、本機優先派工（g3 + A3 + B3 整合）

Fleet-Task: 01M9FN8RNCS1G86JVQXT54X2QB（g3）· 01M9FJKVD9B8ZT8DAR7DMARCKK（整合）

## benchlock-strix-only

問題：

1. 量測鎖（strix-bench-window）目前對 local 和 auto 派工一律生效，建置主機自己的本機模型也被擋。量測鎖只該擋會用到 host-s 的派工。
2. 本機優先派工：不指定 runner 時應先走本機端點；本機不可達才退雲端，不因量測鎖誤擋。

做法：

1. g3（f8c5c19177）：量測鎖改成名冊制。只有 `scripts/lib/local-sandbox-endpoints.json` 的 `bench_window_endpoints` 陣列列出的端點才等；沒列、檔案讀不到、key 不是陣列都不等。等滿上限就排除該端點、用 resolve-dispatch 換下一個引擎重跑，沒有下一個引擎回 75。
2. A3（b574adb651）：本機預探測、端點 id、尾端 /v1 等相關檢查整理，並補測試。
3. B3（c3732ff3b6）：本機預設與 shed 行為、resolve-dispatch 角色預設值。
4. 合併衝突依 lg-integrate 預演：bench-window 的 wait / applies / `--wait-bench-window` 保留 g3 版，A3 的 note_first_gateway_request 保留，hooks/tests/run.sh 還原成 g3 版。

測試：

- hooks/tests/bench-window-yield.test.sh（未列名冊、列名冊、名冊讀不到、到上限換引擎；各有反向斷言）。
- A3、B3 各自的測試檔，加 dispatch-hetero.test.sh、codex-plugin-package.test.sh。
- 負控制：各分支審查前已先紅後綠。
- 已知既有紅：bench-window-yield 的 codex 兩項（develop 即有）。

回滾：revert 各合併 commit（三個獨立 --no-ff 合併）。

## 範圍

```yaml
scope:
  - { id: benchlock-strix-only, repo: autopilot, paths: [hooks/tests/bench-window-yield.test.sh, hooks/tests/check-backlog-entries.test.sh, hooks/tests/dispatch-hetero-local-default.test.sh, hooks/tests/dispatch-hetero-sandbox.test.sh, hooks/tests/dispatch-hetero-shed.test.sh, hooks/tests/endpoint-preprobe.test.sh, hooks/tests/explicit-model-preprobe.test.sh, hooks/tests/hetero-endpoint-fallback.test.sh, hooks/tests/hetero-endpoint-v1-suffix.test.sh, hooks/tests/run.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, platforms/codex/plugin/scripts/lib/data-class-policy.js, platforms/codex/plugin/scripts/lib/dispatch-command.js, platforms/codex/plugin/scripts/lib/endpoint-probe.js, platforms/codex/plugin/scripts/lib/endpoint-probe.sh, platforms/codex/plugin/scripts/lib/launch-decision.js, platforms/codex/plugin/scripts/lib/local-sandbox-endpoint.sh, platforms/codex/plugin/scripts/lib/local-sandbox-endpoints.json, platforms/codex/plugin/scripts/lib/local-sandbox-roster.js, platforms/codex/plugin/scripts/lib/routing-table.js, platforms/codex/plugin/scripts/resolve-dispatch.sh, platforms/codex/plugin/src/engine/autopilot-engine.js, project/plans/2026-12-10-benchlock-strix-only.md, scripts/cn-model-dispatch-gate.test.js, scripts/dispatch-hetero.sh, scripts/lib/cn-model-dispatch-gate.js, scripts/lib/data-class-policy.js, scripts/lib/dispatch-command.js, scripts/lib/endpoint-probe.js, scripts/lib/endpoint-probe.sh, scripts/lib/launch-decision.js, scripts/lib/local-sandbox-endpoint.sh, scripts/lib/local-sandbox-endpoints.json, scripts/lib/local-sandbox-roster.js, scripts/lib/routing-table.js, scripts/pace-select.test.js, scripts/resolve-dispatch.sh, scripts/tests/resolve-dispatch-role-defaults.test.js, src/engine/autopilot-engine.js] }
```
