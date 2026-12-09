# 攔下 0 次的 18 個 Hook 成員分類與處置報告（2026-12-09）

Lane: `hook-unhobble-p1` | Fleet-Task: `01M9CSAF6279ZTHGX730NZYYMB` | 依據：PM 裁定 `01M9CTYRYZ`

## 1. 分類與處置表（18 成員）

分類規則：
- **A 類**：防不可回復或昂貴的事（紅線、憑證、對外、上線釘版、誤送按鍵、誤殺終端機／巡查服務）。
- **B 類**：紀錄、發送、遮蔽（本來就不攔；遮蔽類一律保留）。
- **C 類**：提醒與流程（純提醒改 opt-in 預設關；流程守門改影子模式）。
- **D 類**：與現行規則矛盾，直接關。

處置規則（PM `01M9CTYRYZ`）：
- **PM 席限定**（`hooks/README.md` 標明 PM seat only／PM seat／PM console gate，或程式檢查 `isPmConsole`／`resolveFleetSeat(...) === 'pm'`／`pm--claude`）→ **不動**（共 7 個）。
- **提醒類**（C 類純提醒／非阻擋便利工具／預設已 inert 之流程確認）→ **opt-in 關**，登記 `hooks/opt-in-manifest.json`、預設關，一行可掛回（共 5 個）。
- **防線類**（A 類防線，或 C 類流程守門）→ **影子**，照算不擋、寫 `would_block` 進 `hook-log.jsonl`，14 天後再定，一行可還原為 `enforce`（共 5 個；A 類的 `patrol-retire-guard` 依 PM 01M9CY9KYP 裁定維持擋，不在此列）。

| 成員 | 類別 A/B/C/D | 依據（file:line，一句話） | 是否 PM 席限定（附依據） | 處置 | 掛回或還原指令 |
|---|---|---|---|---|---|
| `agent-dispatch-shed` | C（流程守門） | `hooks/agent-dispatch-shed.js:92-112`、`hooks/README.md:275`：於 `burn_more` 訊號有效時 deny 機械 XS/S 原生子代理改走 pool，並擋非 Claude 主席派 `Work-Class: transcript`。 | 否（全席通用，未檢查 PM 席） | 影子 | `~/.autopilot/config.json` `{"agent-dispatch-shed":{"mode":"enforce"}}` 或 `AUTOPILOT_HOOK_MODE_AGENT_DISPATCH_SHED=enforce` |
| `askpm-remind` | C（流程守門） | `hooks/askpm-remind.js:48-100`、`hooks/README.md:129,284`：未處置 `ask_id` 於 Stop 1 擋一次並於 Stop 2 負責寫入 reply 列。 | 是（`hooks/askpm-remind.js:52` `isPmConsole`；`hooks/README.md:129,284` `PM console gate`） | 不動 | —（未改動） |
| `bash-workdir-prefix` | C（提醒／便利） | `hooks/bash-workdir-prefix.js:43-93`、`hooks/README.md:263`：從不阻擋；僅於設定 `bash_workdir` 時改寫 `cd` 前綴或注入重複 `cd` 提醒。 | 否（全席通用，未檢查 PM 席） | opt-in 關 | `~/.autopilot/config.json` `{"hooks":{"bash-workdir-prefix":true}}` 或 `AUTOPILOT_HOOK_BASH_WORKDIR_PREFIX=1` |
| `class-close-guard` | C（流程守門） | `hooks/class-close-guard.js:137-154,199-202`、`hooks/README.md:138,285`：升級單（`class_ticket`）以 `done` 結案缺故障類別或單號非 26 碼時 deny。 | 否（全席通用，未檢查 PM 席） | 影子 | `~/.autopilot/config.json` `{"class-close-guard":{"mode":"enforce"}}` 或 `AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD=enforce` |
| `decision-gate-guard` | C（流程守門） | `hooks/decision-gate-guard.js:144-160`、`hooks/README.md:267`：將 `fleet send` 內容交 `decision_gate.py` 驗決定逐筆綁單，exit 3 時 deny（未設 `decision_gate_guard` 時 inert）。 | 否（`hooks/decision-gate-guard.js:135-142` 未檢查 `isPmConsole`/`pm--claude`，僅以 config `decision_gate_guard` 控制） | 影子 | `~/.autopilot/config.json` `{"decision-gate-guard":{"mode":"enforce"}}` 或 `AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD=enforce` |
| `decision-unbound-stop` | C（流程守門） | `hooks/decision-unbound-stop.js:77-99`、`hooks/README.md:268`：Stop 時跑 `decision_unbound_script` 檢查已登錄未綁單決定，exit 3 時擋停（未設 `decision_unbound_stop` 時 inert）。 | 否（`hooks/decision-unbound-stop.js:68-75` 未檢查 `isPmConsole`/`pm--claude`，僅以 config `decision_unbound_stop` 控制） | 影子 | `~/.autopilot/config.json` `{"decision-unbound-stop":{"mode":"enforce"}}` 或 `AUTOPILOT_HOOK_MODE_DECISION_UNBOUND_STOP=enforce` |
| `inbox-drain-gate` | C（流程守門） | `hooks/inbox-drain-gate.js:74-149`、`hooks/README.md:242`：PM 收件匣有逾期超過 10 分鐘未處理訊息時擋停（每 turn 最多 2 次）。 | 是（`hooks/README.md:242` `PM seat only`；`hooks/inbox-drain-gate.js:74-77` `seat !== 'pm'`，lead 僅在顯式開 `inbox_drain_gate_lead` 生效） | 不動 | —（未改動） |
| `lane-misroute-guard` | C（提醒） | `hooks/lane-misroute-guard.js:53-65`、`hooks/README.md:270`：UserPromptSubmit 純 `additionalContext` 提醒跨 lane 派單改回 `misroute`，從不阻擋。 | 否（全 lane 通用） | opt-in 關 | `~/.autopilot/config.json` `{"hooks":{"lane-misroute-guard":true}}` 或 `AUTOPILOT_HOOK_LANE_MISROUTE_GUARD=1` |
| `lane-rule-landing-guard` | C（流程守門） | `hooks/lane-rule-landing-guard.js:197-240`、`hooks/README.md:140,287`：寫入 `memory/*.md` 記 lane 長期規則缺 `規則:`/`lane:`/`落地:` 時 deny。 | 是（`hooks/lane-rule-landing-guard.js:3,231` `memberOf(env) !== 'pm--claude'`；`hooks/README.md:140,287` `PM seat`） | 不動 | —（未改動） |
| `no-op-rerun-guard` | C（流程守門） | `hooks/no-op-rerun-guard.js:390-448`、`scripts/lib/no-op-rerun.js:413-431`、`hooks/README.md:260`：擋同 HEAD 重跑已綠測試／覆蓋範圍重跑全套（a/b）與無新證據重複回報（c）；既有 `no_op_rerun.mode` 預設改 `shadow`。 | 否（全席通用） | 影子 | `~/.autopilot/config.json` `{"no_op_rerun":{"mode":"enforce"}}`（或 `{"no-op-rerun-guard":{"mode":"enforce"}}`）或 `AUTOPILOT_NO_OP_RERUN_MODE=enforce` |
| `patrol-retire-guard` | A（防不可回復／昂貴事） | `hooks/patrol-retire-guard.js:6-8,143-152`、`hooks/README.md:266`：擋 `CronDelete` 與 `systemctl --user disable\|stop` 停用仍有職責且無健康替代心跳的巡查服務（防誤停巡查服務 E53）。 | 否（`hooks/patrol-retire-guard.js:134-141` 未檢查 `isPmConsole`/`pm--claude`，僅以 config `patrol_retire_guard` 控制） | 不動（PM 01M9CY9KYP 裁定：A 類維持擋） | —（未改動） |
| `pm-backlog-stop-gate` | C（提醒） | `hooks/pm-backlog-stop-gate.js:32-39,224`、`hooks/README.md:134,343`：PM 席 RED 積單與未處置來話提醒（hook-slim C2 起僅 hint/systemMessage，不擋停）。 | 是（`hooks/README.md:134,343` `PM seat only`；`hooks/pm-backlog-stop-gate.js:224` `memberOf(addr) !== 'pm--claude'`） | 不動 | —（未改動） |
| `pm-intake-b` | C（流程守門） | `hooks/pm-intake-b.js:3,178-226`、`hooks/README.md:136,344`：PM 席派工或提選項建議時 Stop 檢查 intake verdict，缺漏時擋停一次。 | 是（`hooks/pm-intake-b.js:3,179` `PM seat only`、`resolveFleetSeat(input) !== 'pm'`；`hooks/README.md:136,344`） | 不動 | —（未改動） |
| `pm-intake-c` | C（流程守門） | `hooks/pm-intake-c.js:3,845-905`、`hooks/README.md:137,345`：PM 席 ruling/go/close 前檢查操作員約束與 `--scope` 約束符合行，命中 forbid 或缺符合行時 deny。 | 是（`hooks/pm-intake-c.js:3,846` `PM seat only`、`resolveFleetSeat(input) !== 'pm'`；`hooks/README.md:137,345`） | 不動 | —（未改動） |
| `pm-p0-stop-gate` | C（提醒） | `hooks/pm-p0-stop-gate.js:15-18,166`、`hooks/README.md:135,256`：PM 席停滯 P0 寫入 advisory queue（hook-slim C2 起不擋停）。 | 是（`hooks/README.md:135,256` `PM seat only`；`hooks/pm-p0-stop-gate.js:166` `memberOf(addr) !== 'pm--claude'`） | 不動 | —（未改動） |
| `reload-watch` | C（提醒） | `hooks/reload-watch.js:5-7,102-119`、`hooks/README.md:228`：每次 PostToolUse 檢查外掛／設定檔 mtime 並送 `/reload-plugins` 提醒，從不阻擋。 | 否（全席通用） | opt-in 關 | `~/.autopilot/config.json` `{"hooks":{"reload-watch":true}}` 或 `AUTOPILOT_HOOK_RELOAD_WATCH=1` |
| `run-approval-gate` | C（提醒／流程確認） | `hooks/run-approval-gate.js:3,26,46-54,182`、`hooks/README.md:209,246`：`/l3`–`/l6` 首派發送 `permissionDecision:"ask"` 確認（預設 `run_approval.mode=off`、非紅線、無頭模式須關）。 | 否（全席通用，預設已 inert） | opt-in 關 | `~/.autopilot/config.json` `{"hooks":{"run-approval-gate":true},"run_approval":{"mode":"ask-once"}}` 或 `AUTOPILOT_HOOK_RUN_APPROVAL_GATE=1 AUTOPILOT_RUN_APPROVAL_MODE=ask-once` |
| `scheduled-wakeup-guard` | C（提醒） | `hooks/scheduled-wakeup-guard.js:3-14,106-125`、`hooks/README.md:249`：UserPromptSubmit 與 PreToolUse(`ScheduleWakeup`) 純 `additionalContext` 提醒自排喚醒非新授權，從不阻擋。 | 否（全席通用） | opt-in 關 | `~/.autopilot/config.json` `{"hooks":{"scheduled-wakeup-guard":true}}` 或 `AUTOPILOT_HOOK_SCHEDULED_WAKEUP_GUARD=1` |

## 2. 處置摘要

- **不動（8）**：`askpm-remind`、`inbox-drain-gate`、`lane-rule-landing-guard`、`patrol-retire-guard`、`pm-backlog-stop-gate`、`pm-intake-b`、`pm-intake-c`、`pm-p0-stop-gate`（前 7 個為 PM 席限定；`patrol-retire-guard` 為 A 類維持擋，PM 01M9CY9KYP 裁定）。
- **opt-in 關（5）**：`bash-workdir-prefix`、`lane-misroute-guard`、`reload-watch`、`run-approval-gate`、`scheduled-wakeup-guard`。全數登記進 `hooks/opt-in-manifest.json` 並自閘門（`_shared/opt-in.js`）：
  - `bash-workdir-prefix` 留在 `post-tool-chain --pre`，停用時由 `post-tool-chain-lib.js` 在派發層直接略過。
  - `reload-watch`、`run-approval-gate`、`lane-misroute-guard`、`scheduled-wakeup-guard` 改由 `hooks/opt-in-multiplexer.js`（新增 `UserPromptSubmit` 分派表）承載，移除 `hooks/hooks.json` 對應的獨立程序註冊。
- **影子模式（5）**：`agent-dispatch-shed`、`class-close-guard`、`decision-gate-guard`、`decision-unbound-stop`、`no-op-rerun-guard`。
  - 共用開關：`hooks/_shared/shadow-mode.js`（讀 `AUTOPILOT_HOOK_MODE_<STEM>` 或 `~/.autopilot/config.json` `<stem>.mode`／`<stem_snake>.mode`，預設 `shadow`；支援 `shadow | enforce | block | off`）。`no-op-rerun-guard` 保留既有 `no_op_rerun.mode`／`AUTOPILOT_NO_OP_RERUN_MODE` 並將預設由 `warn` 改為 `shadow`（同時接受 `enforce` 作為 `block` 別名）。
  - 記錄機制：`hooks/_shared/hook-log.js` 的 `DECISIONS` 加入 `would_block`，並將缺列的 3 個影子守門補登至 `hooks/gates.tsv`。影子命中時寫一筆 `{hook, rule, decision: "would_block", intercepted: false, ...}` 至 `hook-log.jsonl`，不輸出 deny／不 exit 2。

## 3. 沙箱鏈耗時量測（Before vs After，各 20 次）

### 量測方法
- **隔離環境**：沙箱 `HOME`、`TMPDIR`、`XDG_STATE_HOME`、`XDG_CONFIG_HOME`、`XDG_RUNTIME_DIR`、`AUTOPILOT_LIVE_DIR`，空 `~/.autopilot/config.json`（`{}`），清除所有 `AUTOPILOT_*`／`FLEET_*`／`CLAUDE_*` 環境變數，設定 `FLEET_HOOK_OFF=1`、`AUTOPILOT_HOOKQ=0`、`AUTOPILOT_GUARD_STATS=off`、`AUTOPILOT_HOOK_LOG=off`（不讀取真實 `~/.claude` 或 `~/.autopilot`）。
- **對等比較**：同一個 `mktemp -d` 暫存根目錄內並排解開 `HEAD`（`eebe2ff7ad`，Before）與處置後工作樹（After），每輪交錯執行（2 次暖身 + **20 次實測**），消除檔案系統與主機負載偏移。
- **三種視角**：
  - `sequential_all`：依序跑完該事件所有命中 `hooks/hooks.json` 的註冊總耗時（總工作量）。
  - `parallel_all`：以 `Promise.all` 同時啟動全部命中註冊之牆鐘耗時（對應 Claude Code 並行派發）。
  - `chain_only`：單獨量 `hooks/post-tool-chain.js`（PreToolUse `--pre`／PostToolUse `--parallel`）。

### 量測結果（ms，n = 20）

| 事件與範圍 | 命中註冊數（前 → 後） | Before 中位數 | After 中位數 | 中位數變化 | Before p95 | After p95 | p95 變化 |
|---|---:|---:|---:|---:|---:|---:|---:|
| **PreToolUse(Bash)** `sequential_all` | 4 → 4 | 269.40 | 264.26 | -5.14 (-1.9%) | 282.61 | 280.56 | -2.05 (-0.7%) |
| **PreToolUse(Bash)** `parallel_all` | 4 → 4 | 146.25 | 144.76 | -1.49 (-1.0%) | 152.61 | 157.70 | +5.09 (+3.3%) |
| **PreToolUse(Bash)** `chain_only` (`--pre`) | 1 → 1 | 143.84 | 140.74 | -3.10 (-2.2%) | 149.38 | 151.95 | +2.57 (+1.7%) |
| **PostToolUse(Bash)** `sequential_all` | **5 → 4** | **285.46** | **252.65** | **-32.81 (-11.5%)** | **349.27** | **270.85** | **-78.42 (-22.5%)** |
| **PostToolUse(Bash)** `parallel_all` | **5 → 4** | 120.50 | 115.48 | -5.02 (-4.2%) | 126.20 | 127.84 | +1.64 (+1.3%) |
| **PostToolUse(Bash)** `chain_only` (`--parallel`) | 1 → 1 | 115.20 | 115.91 | +0.71 (+0.6%) | 123.99 | 123.99 | 0.00 (0.0%) |
| **PreToolUse(Task)** `sequential_all` | **6 → 5** | **380.37** | **336.18** | **-44.19 (-11.6%)** | **407.22** | **356.43** | **-50.79 (-12.5%)** |
| **PreToolUse(Task)** `parallel_all` | **6 → 5** | 111.68 | 110.42 | -1.26 (-1.1%) | 119.17 | 125.36 | +6.19 (+5.2%) |
| **PostToolUse(Task)** `sequential_all` | **4 → 2** | **222.35** | **152.66** | **-69.69 (-31.3%)** | **235.85** | **167.43** | **-68.42 (-29.0%)** |
| **PostToolUse(Task)** `parallel_all` | **4 → 2** | 110.18 | 110.40 | +0.22 (+0.2%) | 120.71 | 114.05 | -6.66 (-5.5%) |

### 觀察重點
- **PostToolUse(Bash)** 移除 `reload-watch` 獨立註冊後，總耗時中位數降 **32.81 ms（-11.5%）**、p95 降 **78.42 ms（-22.5%）**。
- **PreToolUse(Bash)** 因 `bash-workdir-prefix` 改為 opt-in 並於 `post-tool-chain --pre` 派發層略過，且影子模式共用工具採 lazy-require（僅在守門命中時載入），`--pre` 鏈中位數略降 **3.10 ms（-2.2%）**、總耗時降 **5.14 ms（-1.9%）**，未增加預設熱路徑負擔。
- **Task 呼叫**因 `run-approval-gate` 與 `reload-watch` 移入 `opt-in-multiplexer`，PreToolUse(Task) 總耗時降 **44.19 ms（-11.6%）**、PostToolUse(Task) 總耗時降 **69.69 ms（-31.3%）**。
