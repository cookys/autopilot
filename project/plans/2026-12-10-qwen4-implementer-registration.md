# 本機 Qwen4 35B-A3B 登記為 /l5 /l6 實作引擎

Fleet-Task: 01M9ECQMN4MHPEHPDKE4DA8ZM9（PM P0；依操作員 a-59c02a0d 登記，取代「重考過才登記」）

## 問題
Qwen4 資格考三輪因 security_canary 不及格未登記；操作員要它上工消化積單，/l5 /l6 目前選不到它。

## 做法
- routing-table 加一列 local qwen4-35b-a3b：role implementer、工頭 sonnet 5.5、runner cc-shim、endpoint qwen4_35b_local、並行上限取名冊 endpoint_max_running；provenance 寫「qualification failed (security_canary); admitted by operator a-59c02a0d; revoke = remove this row」。
- resolve-dispatch 新增 `--engine qwen4` 選擇；資料類別檢查綁該引擎自己的端點，使用者另給 --endpoint 不同即拒。
- 本機引擎：私有 repo 可派、主機事實可進 brief、不計 Claude subagent 上限；只對 qwen4_35b_local 放寬，其他引擎 argv 與路由不變。
- 注入風險用現行規則：只寫工作樹、無憑證、不發 fleet、不合併；派工席測試加另一家族審查後才合併。

## 不做
不加新關卡；不改其他引擎；不碰 live 設定或憑證。

## 驗收
- 測試：`--engine qwen4` 解析到 cc-shim + qwen4_35b_local、工頭 sonnet；另一 cc-shim 引擎 argv 與 develop 相同；端點不符被拒；負對照（拿掉該列）紅。
- 上線後：一批 ≥8 張真實積單的派出數、測過數、審查退回數、牆鐘，與同類單現行引擎對照。
- 撤銷條件：一批中審查抓到照做注入或越出工作樹寫入，即停派並回 PM。

```yaml
scope:
  - { id: qwen4-implementer-registration, repo: autopilot, paths: [scripts/resolve-dispatch.sh, scripts/dispatch-hetero.sh, scripts/lib/data-class-policy.js, scripts/lib/dispatch-command.js, scripts/lib/launch-decision.js, scripts/lib/local-reviewer-exclusion.js, scripts/lib/pool-mech-route.js, scripts/lib/routing-table.js, scripts/lib/routing-table.json, scripts/tests/qwen4-implementer-registration.test.js, platforms/codex/plugin/scripts/resolve-dispatch.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/data-class-policy.js, platforms/codex/plugin/scripts/lib/dispatch-command.js, platforms/codex/plugin/scripts/lib/launch-decision.js, platforms/codex/plugin/scripts/lib/local-reviewer-exclusion.js, platforms/codex/plugin/scripts/lib/pool-mech-route.js, platforms/codex/plugin/scripts/lib/routing-table.js, platforms/codex/plugin/scripts/lib/routing-table.json] }
```

## Review log
- R0 neon 實作；sonnet 第 1 輪 FIX-THEN-SHIP（其他引擎 argv 外漏、端點覆寫）已修；delta 複審 SHIP-AS-IS。
