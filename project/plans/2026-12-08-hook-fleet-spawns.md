# 收斂每回合 hook 起的 fleet CLI

Fleet-Task: 01M9AMDHCERWP357JBFNM39VVY · 來源：PM 裁定 01M9ADEV4VWYW5CRZ1GGS9XTQS（fleet 席派工，准額度重置前做）

## hook-fleet-spawns

問題：每席每回合的 Stop／UserPromptSubmit hook 會起 fleet CLI，在控制主機上累積成大量程序與負載。

機制：
1. 量測：新增 `scripts/hook-fleet-spawn-count.js`。以假 fleet（FLEET_BIN＋PATH 前置）記錄每次呼叫，沙箱 HOME 跑 Stop 聚合 hook 與 UserPromptSubmit 的 hook，分 PM 席與一般席，輸出每事件 spawns 數。只讀、只用假 fleet，不碰 live hub。
2. inbox-drain-gate 的 `inbox-cli list` 走 `fleet-read-cache` 的 short-TTL single-flight；被擋後重試的 Stop（stop_hook_active）讀即時，避免清完仍被擋。
3. past-reference-recall 的 `fleet task show` 也走同一快取（TTL 同 task-show-cache）；讀失敗仍回「狀態未知」。
4. pm-p0-stop-gate、pm-backlog-stop-gate、bg-quiet-sweep 已在 develop 做到「非 PM 席／沒有完成回執不起程序」，只補回歸測試。
5. fleet-stop：fleet 端 `hook stop` 仍會擋「宣稱完成卻沒交 task_result」，保留 opt-in，檔頭寫明理由。

驗收：量測工具改前改後對照；各項回歸測試與負控制；換版後讀回控制主機的 fleet 程序數與 load。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: hook-fleet-spawns, repo: autopilot, paths: [scripts/hook-fleet-spawn-count.js, scripts/lib/pm-inbox-adapter.js, scripts/hook-fleet-spawn-allowlist.json, hooks/inbox-drain-gate.js, hooks/past-reference-recall.js, hooks/fleet-stop.js, hooks/README.md, scripts/CLAUDE.md, docs/scripts-inventory.md, skills/profiling/SKILL.md, scripts/lib/fleet-read-cache.js, scripts/lib/config-keys.json] }
```

Codex 鏡像（platforms/codex/plugin/ 下同名檔）隨之同步。
