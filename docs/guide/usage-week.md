# 用量週報

每週一 06:00 UTC，PM 收到一則摘要與 Markdown、JSON 兩份附件。三張表分別列出各席的技能與節點、各席及派工引擎的 token、各主機的閘門攔截次數。主機名對應執行收集器的 OS 使用者，部署時請讓每個資料來源在名冊中有唯一名稱。

## 收集和收件

從 autopilot checkout 執行，使用 Node.js 20 以上版本。正式週從週一 00:00 UTC 到下一個週一 00:00 UTC，含起點、不含終點。省略 `--week` 時，collect、missing 和正式 build 都選剛結束的週。

```sh
node scripts/usage-week-collect.js --week 2026-W49 > bundle.json
bash scripts/usage-week-export.sh
node scripts/usage-week-report.js add --ref "$attachment_ref"
node scripts/usage-week-report.js missing --week 2026-W49
node scripts/usage-week-report.js build --week 2026-W49
node scripts/usage-week-report.js build --week 2026-W49 --send
```

各主機的 export 會上傳 bundle，送出的訊息只有 `[usage-week] <host> <week>`，ref 走附件。第一次失敗後等 30 分鐘重試一次，兩次都失敗會以非零結束並寫一行到本機 service journal。收到附件的資料席執行 add，由 fleet fetch 驗 SHA。已知目標週時可加 `--week` 核對附件。

收件、查缺和建表共用 `<state-dir>/usage-week/<W>/`。每個主機一個 `<host>.json`，已有有效舊件時，僅在新件的 `exported_at` 較晚時替換。舊件內容無效時，missing 和正式 build 將該主機列為缺件，add 可用有效件補上。讀檔發生 I/O 錯誤時，命令會回報失敗。正式收件和樣張都要求 `exported_at` 與週期起訖時間使用實際存在的日期，且能精確表示到毫秒。例如 `.123000Z` 可收，`.123001Z` 會被拒收。build 將 Markdown 印到 stdout，並寫入 `output/usage-week.md` 與 `output/usage-week.json`。06:00 依當時的收件狀態送出，名冊中未到的主機列為「缺件」。同週的 add 和 build 以 Linux `flock` 序列化。成功傳送後留下 `sent`，晚到件照常入檔。若 fleet 執行檔遺失或無執行權限，修復後可直接重試。若傳送結果不明且只留下 `.sending`，應核對 courier 是否已接受訊息；已送達就將該檔改名為 `sent`，確認未送達才移除並重跑。

## 樣張與讀數

```sh
node scripts/usage-week-collect.js --days 7 > sample.json
node scripts/usage-week-report.js build --sample --bundle sample.json
```

`--days N` 取截至現在的 N 天，用結束前最後一刻的 ISO 週標記。多台樣張可重複使用 `--bundle`，檔案須屬同一標記週。結果在該週的 `sample/`，毋須交齊。樣張使用本機檔案並標明「樣張」。

- 「0 實測」表示讀到來源、該項沒有事件。「數不到」表示來源或數值缺失。「N 實測 + 數不到」保留已讀到的部分。表一把同次數的名字並列，包含 repo 的技能、本週觀察到的其他技能與 stage graph 節點。表一的「直接指令」子表逐席列出 `dispatch_hetero`、`dispatch_author`、`dispatch_review`。每筆 assistant Bash 呼叫依呼叫時間歸週，指令文字每符合一種派工腳本名稱就為該欄加一，同一訊息與工具 ID 的跨檔副本只算一次。舊版附件缺此欄時顯示「數不到」。
- 歸席以本 courier 的 session ID 優先，子代理繼承父 session。專案僅對到一席時採用該席，多席或無席則顯示「歸席數不到」。派工暫存目錄另列。閘門依主機彙整，包括 native 與 JS guard。
- 節點只採用配對成功的 stage-advance 回傳，依結果時間計入轉入的節點；呼叫缺時間但有工具 ID 時，仍可配對。缺結果時依呼叫時間歸週。拒絕或同節點更新只要能用工具 ID 配對，即使結果缺時間也略過。`--coarse`、`--resume-from` 指令同樣略過。一般轉移呼叫缺少結果或無法判讀時，列入「節點數不到筆數」。同一結果有多份副本時，保留可判讀的拒絕或轉移。
- token 按訊息 ID 去重。派工帳本按 run ID 取最後一列，優先採用實際服務引擎與模型。只要訊息的任一副本來自帳本已有 token 的 session，所有副本都略過 token 計數。帳本全空才取 transcript 實測值。帳本覆蓋只看報告週所跨的月份檔是否可讀。
- Token 合計加總輸入、輸出、快取讀與快取寫。帳本另有推理 token 時單列，避免重複加進輸出。合成訊息、缺 usage 與缺時間的筆數留在 bundle 的 `flags` 或 `diagnostics`。收集器只輸出名稱、計數、統計範圍與量測狀態。

## 環境與路徑

| 設定 | 用途 |
| --- | --- |
| `AUTOPILOT_USAGE_PUSH_TO` | export 必填，資料席完整地址 `<namespace>/<courier>/<member>`。缺值或無效時 exit 2。 |
| `AUTOPILOT_USAGE_PM_TO` | build --send 必填，PM 的完整地址，格式同上。 |
| `AUTOPILOT_USAGE_ROSTER` | 資料席的主機清單，以逗號或空白分隔。 |
| `AUTOPILOT_USAGE_HOST` | 收集器的名冊名稱，預設取 OS hostname。 |
| `AUTOPILOT_USAGE_COURIER` | 指定本機 courier，建議用 `<namespace>/<courier>`。省略時從 fleet whoami 辨識具 courier 的 peers 列。 |
| `FLEET_BIN` | fleet 執行檔的路徑，預設從 PATH 找 fleet。 |
| `AUTOPILOT_USAGE_RETRY_SECONDS` | export 重試間隔，預設 1800 秒。 |
| `AUTOPILOT_STATE_DIR` | 帳本與收件狀態位置，預設 `$XDG_STATE_HOME/autopilot` 或 `$HOME/.local/state/autopilot`。僅設定 `AUTOPILOT_LIVE_DIR` 時，帳本沿用該目錄。 |
| `AUTOPILOT_GUARD_STATS` | 沿用 hook 的 statsPath，可指定檔案或 `off`。預設取 XDG state 下的 `autopilot/guard-stats.jsonl`。 |

collect 可用 `--projects-dir` 更換預設的 `~/.claude/projects`、`--skills-dir` 更換 checkout 的 skills 目錄。顯式 `--state-dir` 指定 guard-stats.jsonl 與帳本所在目錄，`--ledger-dir` 可再指定獨立帳本目錄。report 的 `--state-dir` 指定收件狀態根目錄。重現歷史讀數時可傳 `--now <ISO timestamp>`。測試可提供 `--peers-json FILE --directory-text FILE` 取代 fleet 查詢；若 fixture 帶 courier 欄，請同步設定 `AUTOPILOT_USAGE_COURIER`。

## systemd user units

將以下範本交由排程管理者部署到 user unit 目錄。範本假設 checkout 位於 `%h/projects/autopilot`。依部署位置調整 WorkingDirectory，在 `%h/.config/autopilot/usage-week.conf` 填寫該角色所需的環境設定。user manager 的 PATH 必須可找到 Node 20+、bash、fleet 和 flock，也可在 EnvironmentFile 內指定完整 PATH 與 FLEET_BIN。

各主機使用 `usage-week-export.service` 和 `usage-week-export.timer`。

```ini
[Unit]
Description=Export the last UTC usage week

[Service]
Type=oneshot
WorkingDirectory=%h/projects/autopilot
# Required in this file: AUTOPILOT_USAGE_PUSH_TO=<namespace>/<courier>/<member>
EnvironmentFile=%h/.config/autopilot/usage-week.conf
ExecStart=/usr/bin/env bash scripts/usage-week-export.sh
TimeoutStartSec=infinity
```

```ini
[Unit]
Description=Collect weekly usage on Monday

[Timer]
OnCalendar=Mon *-*-* 00:30:00 UTC
Persistent=true
Unit=usage-week-export.service

[Install]
WantedBy=timers.target
```

資料席另使用 `usage-week-report.service` 和 `usage-week-report.timer`。

```ini
[Unit]
Description=Publish the last UTC usage week

[Service]
Type=oneshot
WorkingDirectory=%h/projects/autopilot
# Required for delivery: AUTOPILOT_USAGE_PM_TO and AUTOPILOT_USAGE_ROSTER
EnvironmentFile=%h/.config/autopilot/usage-week.conf
ExecStart=/usr/bin/env node scripts/usage-week-report.js build --send
```

```ini
[Unit]
Description=Publish weekly usage on Monday

[Timer]
OnCalendar=Mon *-*-* 06:00:00 UTC
Persistent=true
Unit=usage-week-report.service

[Install]
WantedBy=timers.target
```

## 逐次用量列與彙整指令

除了週報，每台主機還在 state 目錄（`AUTOPILOT_STATE_DIR`，否則 `$XDG_STATE_HOME/autopilot`，否則 `~/.local/state/autopilot`）寫兩種逐次列，供 PM 即時看各席近 N 天的用量：

- `skill-usage-YYYY-MM.jsonl`：每次 Skill 工具呼叫一列（UTC 月檔），欄位 `ts`、`seat`、`host`、`skill`、`session_id`、`task_id`。由既有的 `hooks/audit-log.js`（PostToolUse `.*`）順手寫入，不新增 hook、不呼叫 fleet CLI。`seat` 取自環境變數或本機已有的 session 身分快取，`task_id` 取自 `AUTOPILOT_FLEET_TASK`（或 `AUTOPILOT_UPSTREAM_TASK_ID`），取不到就是 `null`。寫檔失敗不影響原本輸出，`AUTOPILOT_SKILL_USAGE=off` 關閉。
- `dispatch-usage-YYYYMM.jsonl`：既有派工帳本，現在每列另補 `seat`；`upstream.task_id` 依序取旗標、`AUTOPILOT_UPSTREAM_TASK_ID`、`AUTOPILOT_FLEET_TASK`、派工 brief 的 `Fleet-Task:` 行；`requester.member` 預設為 `seat`。

```sh
node scripts/usage-count.js --days 1                      # 本機近 24 小時
node scripts/usage-count.js --days 1 --dir /path/received # 加上收來的別台主機檔，--dir 可重複，--json 輸出 JSON
```

輸出每組一行：`skill<TAB>席位<TAB>skill<TAB>次數` 與 `dispatch<TAB>席位<TAB>runner/model<TAB>次數`。只算時間窗內的列；派工同一個 run_id 只算一次（start 列與完成列合併，同一列出現在兩個目錄也只算一次）。目錄內任何 `.jsonl` 都會讀，依 `schema` 分辨，其他行略過。

跨主機沿用 `scripts/dispatch-usage-push.sh`（`AUTOPILOT_USAGE_PUSH_TO` 設定的收件地址，systemd 計時器不變）：原有的派工快照之後，多送一份 `usage-rows <host> <date>` 附件，內容是近 7 天的 skill 列與派工列（`usage-count.js --export 7`）。近 7 天沒有任何列就不送。收件端用 `fleet fetch` 把附件存成 `.jsonl` 放進同一個目錄，再以 `--dir` 指向它。
