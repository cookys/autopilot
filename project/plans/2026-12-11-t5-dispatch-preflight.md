# T5：dispatch-hetero 派工前查已合併、傘形單拒開新分支

Fleet-Task: 01M9F90060BS5RM71TAG5DTJRP（PM P0 01M9F8YMPK trio 裁定 T5；序列 PM 01M9GWXDSK）

## 問題
check-fleet-task-merged.js 已在 live，但派工流程沒呼叫，已合併的單照樣開 worktree 重做；傘形單也會被直接開分支。

## 做法
- dispatch-hetero.sh 建 worktree 前：有 --fleet-task 時呼叫 check-fleet-task-merged.js（--repo-root 的 origin/develop），已合併且未帶 --allow-merged → 輸出 refused/already_merged JSON、退出碼 3、不建 worktree。
- 用 fleet tasks --all --json（20 秒限時）找 parent_task_id 指向此單的子單；有就視為傘形單，未帶 --allow-umbrella → refused/umbrella_task、退出碼 3。
- fleet 路徑可由 AUTOPILOT_FLEET_BIN 覆寫；fleet 缺、逾時、輸出壞、check 腳本失敗或目標 ref 不存在 → fail-open，結果加 preflight_warning。
- codex 鏡像逐字相同。

## 不做
不改 Agent 派工 guard；不改 fleet 端。

## 驗收
dispatch-hetero 測試相較 develop 基準 0 新紅；T5 斷言修前 20 紅、修後全綠；live 派一張已合併單得到退出碼 3。

## Scope（M6）
```yaml
scope:
  - { id: t5-dispatch-preflight, repo: autopilot, paths: [scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/check-fleet-task-merged.js, platforms/codex/plugin/scripts/check-fleet-task-merged.js, hooks/tests/dispatch-hetero.test.sh, hooks/tests/lib/dispatch-hetero-prelude.sh, docs/scripts-inventory.md] }
```

## Review log
- neon g1（grok g2 交件）FIX-THEN-SHIP preflight-test-env-shadow；本席 XS 修；neon g3 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/f9006/g3.rv）。
