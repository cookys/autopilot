# Plan - PM 席 P0 停滯單 Stop 閘（pm-p0-stop-gate）

> Status: draft（待 M6 收據）。Owner: autopilot lane。Fleet-Task: 01M91FH1R7WJJP8AMTZ2JEPF7A。授權：PM 訊息 01M91FH1R7WJJP8AMTZ2JEPF7A（自寫短計畫，不等 fleet 總計畫，介面照預設）。上線日：2026-12-05（develop 合併後，換版走 PM go）。

## 1. 目標
操作員 P0 事件：P0 單在 PM 席名下停滯，PM 席照樣結束 turn。本閘讓 PM 席的 Stop 在有「停滯的 P0 單」時一律被擋，直到 PM 在同一 turn 做出處置。

## 2. 範圍
- 新檔 `hooks/pm-p0-stop-gate.js`：獨立 Stop hook（不進 stop-aggregator，因匯總器每 turn 最多擋 2 次，與「不設次數上限」衝突）。僅 PM 席啟用：`AUTOPILOT_FLEET_ADDRESS`（或 `FLEET_ADDRESS`）的 member 部分為 `pm--claude`，沿用 pm-backlog-stop-gate 的判斷；其他席直接放行。
- 資料來源：一次批次呼叫 `fleet tasks --all --json`（不逐單打 hub），execFile 硬逾時 5 秒（`AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS` 只能往下調，上限 5000，供測試）；`FLEET_BIN` 可注入 stub。
- 選單：`priority === 'P0'`、未結束（`ended_at_ms` 為空，且 state 不在 done / cancelled / failed）、且（`requester_addr` 的 member 為 `pm--claude`，或 `waiting_on` 含 `person:<…pm--claude>` 詞）。
- 停滯：`max(last_progress_at, comments[].at 最新)` 距今 > 10 分鐘，或 `next_evidence_due` 已過；兩者皆無時間戳視為停滯。
- 命中：輸出 `{decision:"block", reason}`；reason 列單號、最後進度時間與一行摘要（progress 首行，截 80 字）、waiting_on，並要求本 turn 內做四選一：裁定、改派、預授 go、救席。**無次數上限**：不讀 `stop_hook_active`、不計次、不自動放行。
- 失敗：fleet 逾時 / 非 0 / JSON 壞 / 非陣列 → 放行（exit 0、stdout 無 decision），stderr 印恰好一行警告 `pm-p0-stop-gate: fail-open (<原因>)`，並寫 audit 一列。
- 覆寫：`AUTOPILOT_PM_P0_STOP_GATE=off|0|false|no` 跳過（稽核一列）。
- 登錄：`hooks/hooks.json` Stop 加一筆（timeout 6、onFailure continue）、`hooks/gates.tsv`、`hooks/README.md`、`docs/dev/hook-harness-matrix.md`、`profiles/hook-classes.json`、codex 鏡像（`scripts/sync-codex-plugin-skills.sh` 產生）與 check-hook-inventory / check-readme-parity 要求的同步檔。
- 不碰：fleet 本身、stop-aggregator 與其他成員、P0 單的處置邏輯（由 PM 決定）。

## 3. 驗收
1. 正向：假 P0（requester 為 PM、停滯 > 10 分）→ block，reason 含單號、waiting_on、四個處置詞。waiting_on 指向 PM 的非 PM 開單同樣 block。
2. 反向（先紅後綠）：剛有進度的 P0、requester 非 PM 且 waiting_on 不指 PM、P1 / 無優先度、已結束單 → 放行；非 PM 席 → 放行；hub 失敗（stub 非 0、逾時、壞 JSON）→ 放行且 stderr 恰一行警告；連續 25 次 Stop（含 stop_hook_active=true）仍每次 block。
3. 測試：`hooks/pm-p0-stop-gate.test.js`，全用 stub fleet，不碰真 fleet；加跑 check-hook-inventory.test.sh、check-readme-parity.test.sh。
4. 上線後 live 一次：以假 P0 讀回，PM 席 Stop 被擋；再做一次反向探針（把假單改為剛有進度，確認放行）。

## 4. 限制
`priority` 與 `last_progress_at` 欄位依 `fleet tasks --all --json` 現況；hub 清單有上限（最舊的任務可能被截掉，會有 stderr 提示），P0 單通常新，接受此限。欄位缺失時以放行為準，不以猜測擋停。

## 5. Scope（M6）
```yaml
scope:
  - { id: pm-p0-stop-gate, repo: autopilot, paths: [hooks/pm-p0-stop-gate.js, hooks/hooks.json, hooks/gates.tsv, hooks/README.md, docs/dev/hook-harness-matrix.md, profiles/hook-classes.json, scripts/lib/config-keys.json] }
```

其餘檔（測試、codex 鏡像、清單）僅為登錄，不增行為。
