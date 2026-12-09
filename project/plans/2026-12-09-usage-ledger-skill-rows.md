# 逐次用量列：Skill 呼叫寫列、派工列補欄、usage-count 彙整

Fleet-Task: 01M9BD3C4R8MSM7APD6ZWPYW6W · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）

## usage-ledger-skill-rows

問題：只有派工有用量列，Skill 呼叫沒有逐次紀錄，無法統計各席用了哪些入口。

機制：
1. `hooks/audit-log.js` 掛內嵌段，Skill 工具呼叫寫一列 `skill_usage/1`；不新增 hook、失敗靜默、`AUTOPILOT_SKILL_USAGE=off` 關閉。
2. 派工列補 seat 與 upstream.task_id（`scripts/lib/dispatch-usage.js`、`dispatch-hetero.sh`）。
3. `scripts/usage-count.js` 彙整；`dispatch-usage-push.sh` 多送一份 usage-rows 附件。

驗收：skill-usage、usage-count、dispatch-usage、dispatch-usage-push 測試先紅後綠；sonnet 審查 SHIP-AS-IS。上線讀回一次真實 Skill 呼叫寫出的列。

回滾：`AUTOPILOT_SKILL_USAGE=off`，或 revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: usage-ledger-skill-rows, repo: autopilot, paths: [hooks/audit-log.js, scripts/dispatch-hetero.sh, scripts/dispatch-usage-push.sh, scripts/lib/config-keys.json, scripts/lib/dispatch-usage.js, scripts/lib/skill-usage.js, scripts/tmp-residue-allowlist.json, scripts/usage-count.js] }
```
