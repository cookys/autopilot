# 席位代辦（seat chores）框架與首批三件（01M9DVCVWD）

Fleet-Task: 01M9DVCVWDHGWM5M08A253SEWN

> 狀態：R0 計畫，待 trio 審查。Owner：autopilot 席。分支：`docs/seat-chores-plan`。
> Frame：PM P0 單 01M9DVCVWD 的方向（登記／執行／結果去向／權限）；本計畫照方向做，推翻處在 §0.2 寫理由。
> 共用：本席另一張單 01M9DV1DPSK0MBYCGXGJ3HC87B（為閘門補做的記帳改由機器記）用同一個執行器，見 §3.6。

## 0. Context / thesis

### 0.1 為什麼現在做

PM 席與各席把大量回合花在「機器就能做」的例行事上：

- PM 席每輪（約每小時）由模型手動跑 PM repo 的 `scripts/backlog-drain-check.sh`，讀表、判 STALL、再逐席手打催單；這支腳本沒有任何 timer 或 cron 引用（PM repo 內只有計畫 `knowledge/plans/2026-12-04-seat-stall-fix.md` 寫「每輪」），STALL 也沒有催單範本。
- 收件批次標已讀（`inbox-cli mark`）：PM 席 24 小時內 54 次。
- 派單後收件判定（`scripts/pm-intake-verdict.sh`）：PM 席 24 小時內 183 次。
- 本席自己的量測（`bookkeeping-census.js`，/fast/seats-twgame/tmp/gates/census/autopilot.md）：4121 次呼叫裡 324 次是記帳（7.9%）。

每件單看都小，但每次都是一個模型回合或一次工具呼叫，而且全都在最貴的席上。

### 0.2 對 PM 方向的調整（各附理由）

| PM 方向 | 本計畫 | 理由 |
|---|---|---|
| 清單三欄：觸發、腳本、結果處理 | 保留三欄，另加兩個必填欄 `id`、`timeout_s`，以及選填 `mode`（`shadow`/`live`） | 稽核一行要能指名是哪件（`id`）；「每件要有逾時」需要每件自己的數字；`shadow` 讓新的一件先只記不做一輪，跟舊流程對帳後再開。 |
| 「結果處理」寫在清單裡 | 清單欄位寫的是**允許的去向與範本**（如 `["log","send:stall-nudge","wake"]`）；每次實際走哪一種由腳本當次輸出決定，執行器只准清單允許的 | 同一件代辦每輪結果不同（沒 STALL 就 a、有 STALL 就 b、連兩輪就 c），寫死一種去向做不到 PM 要的分流。 |
| 腳本「用該席身分簽名」去做事 | 腳本**不直接做事**：只讀、算、輸出一行意圖 JSON；真正送訊息、叫醒、標已讀都由執行器照固定動詞表執行 | 權限邊界放在一個地方（執行器的動詞表），新增一件代辦不可能順手多出核准／驗收的能力；腳本寫錯最多是輸出被拒，不會誤發。 |
| 派單後收件判定改由機器做 | 判定本身**不交給機器**；改成判定寫在派單內文的一行（`判定：…`），hook 從同一回合的派單內文認這一行，機器只負責記帳 | 收件判定是「這件事是否已經有」的裁量，PM 方向第 4 點寫明「不能裁定」。能拿掉的是那一次額外的工具呼叫，不是判斷。 |
| 用該席身分簽名 | 需要 fleet 補一條「本機代辦身分」：courier 對同 uid、該席登記過的執行器所送的訊息，證實 `from` 為該席並加 `meta.via=chore:<id>` | 現況（fleet `courier/crates/cli/src/session.rs`、`docs/messaging.md`）：不在 Claude session、也不在已登記 tmux pane 的行程，`fleet send` 只能用 `--as-cli` 簽成 `…/fleet-cli`，回覆落到沒人讀的主機收件匣。冒用 `TMUX_PANE` 走 pane socket 可以簽成席位，但那是借殼，不採用。 |
| 事件來源：courier | 事件來源放在 fleet 的 claude 插件（MCP 橋）寫本機事件檔，**不改 courierd** | courierd 目前沒有通用事件流（`TaskEvent` 標明 courier-internal、never on the wire）；派單、回覆、批次喚醒都經過插件，插件那邊加一行 append 不碰 hub、courierd、CLI 熱路徑。courierd 既有的 `[[sweep]]` 排程器不採用，理由見 §0.3。 |

### 0.3 為什麼不用 courierd 既有的 `[[sweep]]`

fleet 已有 `courierd/src/sweep.rs`：讀 `hub.toml` 的 `[[sweep]]` 列，按 `every`／`at` 執行 argv，結果合約 `fleet.sweep-result/1`，driver 把 finding 轉成給 owner 的單。不採用的原因：

1. 跑在 courierd 行程裡，PM 方向第 2 點明說不進 courier 主迴圈。
2. 列寫在每台主機的 `hub.toml`（hangar 產生），不是「每席自己的 repo」，新增一件要改主機設定。
3. 只有排程，沒有事件觸發；結果只會變成單，沒有「照範本發訊息」和「叫醒該席只送摘要」。

可以借用的部分照借：argv 不經 shell、`timeout_s` 範圍 1..3600、壞列發警報而不是靜默丟掉（validator alarm, never drop）。

## 1. Problem

讓每席能把「固定規則就能處理」的例行事交給機器，條件是：

- 新增一件只要在該席 repo 加一列、加一支腳本，不改 courier，也不改執行器。
- 機器只做該席本來就能做的事，用該席身分；永遠不能核准、驗收結單、裁定、碰憑證。
- 只有真的需要判斷時才叫醒模型，而且只送摘要。

## 2. OKR / KRs

- **KR1（done_when 1）**：PM 席連續 3 小時沒有因積單檢查被叫醒；同 3 小時內執行器稽核檔有 `pm-backlog` 3 輪紀錄，其中至少 1 則 `send` 動作（範本催單）。
- **KR2（done_when 2）**：同一個 3 小時窗內，PM 席 transcript 的 `inbox-mark` 與 `pm-intake-verdict` 兩類呼叫次數皆為 0（量法見 §5.2）。
- **KR3（框架）**：代辦壞一件（逾時、非零退出、輸出不合約）只在稽核檔留一行並只停那一件；其他件照跑。由 §5.1 的負向測例證明。
- KR 只量測，不擋上線（repo 規則）。

## 2.5 Global Constraints（逐字帶進每份派工與審查）

- 執行器不在 courierd 行程內，也不在任何 Claude Code hook 內；hook 不開 hub 連線。
- 執行器的動詞表是封閉的：`log`、`send`、`wake`、`inbox-mark`、`intake-record`（另一張單 01M9DV1DPSK0MBYCGXGJ3HC87B 加 `task-progress`、`task-evidence`，限該席自己是 assignee 的單）。新增動詞要改執行器並過審；新增代辦不能新增動詞。
- 永遠不在動詞表裡的動作：`fleet approve`、`task accept`／`task_accept`、`task cancel`、`task reassign`、`task amend`、`decision` 回答、`seat-*`、任何讀寫憑證或 `~/.claude` 的動作。
- 腳本只讀不寫：腳本拿到的 `fleet` 是唯讀 shim（只放行 `pm status`、`task show`、`tasks`、`recent`、`receipt`、`inbox-cli list|packet|timeline`），其他子指令退出 77 並記一行。這是防手誤的護欄，不是安全邊界（同一個 uid）；真正的邊界是動詞表加上清單在該席 repo 的審查。
- 每件代辦一定有 `timeout_s`（1..3600）；逾時先 SIGTERM，5 秒後 SIGKILL，整個 process group 一起收。
- 每次執行恰好寫一行稽核（JSONL，append-only，不改寫舊行）。
- `send` 只能用清單列裡宣告過的範本；範本變數只能是腳本輸出的欄位，送出前去掉換行以外的控制字元、每個變數上限 200 字、整則上限 1500 字。
- `wake` 的內容是固定範本加摘要，上限 1500 tokens（沿用 `inbox-cli wake` 的上限）；別席寫的文字（單標題等）只能以引號資料形式出現，前面標明是資料。
- Node ≥ 20.10，只用內建模組；不加新相依。
- 測試一律用沙箱 HOME 與暫存目錄，不碰 live 的 fleet 狀態與憑證。

## 2.6 Change-policy decisions

- **Compatibility impact**：`internal-only`。新增執行器與清單格式，沒有既有使用者；`pm-intake-b` 是放寬一種通過方式（多認一個地方的判定行），既有的腳本紀錄與回覆內判定行照舊有效；插件事件檔是新增檔案，不改既有 ledger 格式。
- **Dependency decision**：`existing`。排程用 systemd user timer/service（repo 已有 `install-quota-mirror.js` 的安裝模式）；事件讀取用 Node `fs.watch` 加輪詢備援；送訊息與叫醒用既有 `fleet` CLI 與 `inbox-cli wake`。courierd `[[sweep]]` 不採用，理由見 §0.3。

## 3. 設計

### 3.1 登記：每席 repo 一份清單

檔案：`<seat repo>/chores/chores.jsonl`，一行一件（JSONL：一列就是一件，argv 不必處理空白跳脫）。範例（PM 席）：

```json
{"id":"pm-backlog","on":"every:1h","run":["scripts/chores/pm-backlog.js"],"timeout_s":120,"out":["log","send:stall-nudge","wake"],"mode":"shadow"}
{"id":"intake-record","on":"event:dispatch_sent","run":["@autopilot/scripts/chores/intake-record.js"],"timeout_s":15,"out":["log","intake-record","wake"]}
{"id":"inbox-close","on":"event:reply_sent,event:batch_delivered","run":["@autopilot/scripts/chores/inbox-close.js"],"timeout_s":20,"out":["log","inbox-mark"]}
```

欄位：

| 欄 | 必填 | 意思 |
|---|---|---|
| `id` | 是 | `[a-z0-9-]{1,40}`，同一份清單內唯一 |
| `on` | 是 | 觸發，逗號分隔：`every:<5m..24h>`、`at:HH:MM`（本機時間）、`event:<kind>`；kind 見 §3.3 |
| `run` | 是 | argv 陣列，不經 shell。`argv[0]` 是相對於清單所在 repo 的路徑，或 `@autopilot/` 開頭（解析到 hangar pin 住的 autopilot 主 checkout）；其他路徑一律拒絕 |
| `timeout_s` | 是 | 1..3600 |
| `out` | 是 | 允許的去向：`log` 一定在；`send:<範本名>` 指向 `<seat repo>/chores/templates/<範本名>.md`；其餘為動詞名 |
| `mode` | 否 | `shadow`（預設，只記意圖不執行）或 `live` |
| `enabled` | 否 | `false` 時跳過並在載入時記一行 |

清單載入規則（照 sweep 的「警報不丟」）：壞的一列不載入，記一行 `config_invalid` 並 `wake` 該席一次（同一個錯 24 小時內只一次）；其他列照常。清單檔變更時（mtime 變）重新載入。

### 3.2 執行器：`scripts/chore-runner.js`

- 每席一個 systemd user service：`autopilot-chores@<member>.service`，`Restart=on-failure`，由 `scripts/install-chores.js install --member <m> --registry <path>` 安裝（照 `install-quota-mirror.js`：不呼叫 systemctl、檔案帶 marker、冪等、uninstall 只刪帶 marker 的檔）。
- 執行器是長駐的 Node 行程，自己算排程、讀事件檔；**不連 hub**，所有 fleet 互動都透過子行程呼叫 `fleet`／`inbox-cli`。
- 每件代辦一次執行 = 一個子行程（新 process group），env 只留 `PATH`（唯讀 shim 在最前）、`HOME`、`LANG`、`TMPDIR`、`CHORE_ID`、`CHORE_STATE_DIR`（`~/.local/state/autopilot/chores/<member>/<id>/`，腳本自己的狀態檔放這）、`CHORE_EVENT_FILE`（事件觸發時，該事件一行的暫存檔）。
- 同一件代辦不重疊：上一次還在跑，這次記 `overlap_skip` 一行。全執行器同時最多 2 個子行程。
- 連續 3 次失敗（逾時／非零／輸出不合約）→ 該件斷路：停跑、記 `circuit_open`、`wake` 該席一次；清單該列內容改變（sha 變）才重置。
- 腳本 stdout 最後一行必須是一個 JSON 物件（合約 `autopilot.chore-result/1`）：

```json
{"v":1,"acts":[{"do":"send","tpl":"stall-nudge","to":"ns/courier/member","vars":{"task":"01M…","age_h":"5"}},{"do":"wake","summary":["…"]}],"note":"3 stall, 1 second-round"}
```

  `acts` 為空就是 (a)。執行器逐一檢查每個動作的 `do` 是否在該列 `out` 允許內、是否在動詞表內，不合的整個動作拒絕並記 `act_refused`；合的照 `mode` 執行或只記。
- **稽核**：每次執行寫一行到 `~/.local/state/autopilot/chores/<member>/audit.jsonl`：`{ts, id, trigger, event_id?, mode, exit, dur_ms, outcome:"log|send|wake|mixed|refused|timeout|error|overlap_skip", acts:[{do,to?,tpl?,ok}], registry_sha}`。不記腳本輸出的自由文字。
- 主機重開或執行器重啟：`every` 類代辦若已逾期，啟動後第一個 tick 補跑一次（不補跑多次）；事件檔從上次處理到的位移繼續。

### 3.3 事件來源：fleet claude 插件寫本機事件檔

需要的事件 kind（首批）：

| kind | 何時寫 | 欄位 |
|---|---|---|
| `dispatch_sent` | MCP `dispatch` 或 shell `fleet dispatch` 成功拿到 message_id 之後 | `message_id, to, task_id, origin, body_sha256, intake_line?`（派單內文若有 `判定：` 行，原樣帶出那一行，別的內文不帶） |
| `reply_sent` | `reply`／`send`／`task_result`／`task_comment` 成功之後，且有 `reply_to` 或綁到某單 | `message_id, reply_to?, task_id?` |
| `batch_delivered` | `inbox-cli wake` 的批次 packet 送進 session，且 receipt 升到 `in_context` 之後 | `batch_id, ids[]` |
| `operator_message`、`result_reported`、`accepted` | 本批不用，事件檔格式先預留 | — |

檔案：`${FLEET_PLUGIN_STATE_DIR:-~/.local/state/fleet/plugins/claude}/events/<member>.jsonl`，每行 `{v:1, ts, kind, event_id, …}`。寫法：工具結果已回給 session **之後**才 append；append 失敗只記一行 stderr，不影響工具結果；檔案超過 16 MiB 輪替成 `.1`（執行器認 inode 變更）。`merge` 事件不是 courier/插件看得到的事，本批不做，留給之後用 git hook 寫同一個事件檔。

這一部分是 fleet repo 的改動，開子單給 fleet 席（§3.9）。

### 3.4 結果去向

- (a) **log**：只有稽核那一行。
- (b) **send**：執行器讀範本 `<seat repo>/chores/templates/<tpl>.md`，代入 `vars`（只代入範本裡出現的 `{{名稱}}`），以該席身分送出（§3.5）。同一件代辦對同一收件人 50 分鐘內最多 1 則；一輪最多 10 則，超過的併成一則 `wake` 摘要給該席自己。
- (c) **wake**：執行器用固定範本組 packet（第一行 `[chore:<id>] 需要你判斷`，接摘要條列，最後一行是稽核檔路徑與 event_id），呼叫 `inbox-cli wake --member <m> --packet-file <f>`。同一件代辦 30 分鐘內最多叫醒一次，多的併進下一次。

### 3.5 權限與身分

- 執行器以該席所屬 OS 使用者執行。現況下它送出的訊息會簽成 `…/fleet-cli`（見 §0.2），所以 fleet 子單（§3.9）要補「本機代辦身分」：
  - courier 只對同 uid、從本機 socket 來、且帶該席登記檔（`~/.config/fleet/chores/<member>.allow`，由該席自己的安裝步驟寫入）的請求，證實 `from` 為該席；
  - 每則加 `meta.via=chore:<id>`，收件方與稽核看得出是機器送的；
  - 這條路只開放 `send`、`task comment`、`task progress`、`task evidence`；`accept`、`cancel`、`reassign`、`amend`、`approve`、`decision` 一律拒絕（courier 端再擋一次，不只靠執行器）。
- 這是 fleet 內部 courier 的身分機制，依 d-ac4c4709 例外屬 PM 可決；本計畫列為 §8 待 PM 確認。這條路上線前，`send` 只能跑 `shadow`，件 1 的 live 也跟著等。
- 叫醒走 `inbox-cli wake`（本機插件通道，不經 courier 簽名），不受這個限制。
- 動詞表（封閉）：

| 動詞 | 做什麼 | 限制 |
|---|---|---|
| `log` | 無 | — |
| `send` | `fleet send --expects-reply`（避免被併入 CLI digest）| 只用登記的範本；收件人必須是完整位址；頻率限制見 §3.4 |
| `wake` | `inbox-cli wake` 給自己 | 只能叫醒該席自己 |
| `inbox-mark` | `inbox-cli mark --disposition done --ref <id>` 或 `no_action --reason "chore:<id> <理由碼>"` | 只能標該席自己的收件；不能標 `pending_decision`；safe-ask 類訊息一律跳過（沿用 inbox-cli 批次規則） |
| `intake-record` | 呼叫 `scripts/pm-intake-verdict.sh`（沿用它的參數檢查與主機名掃描），記 `source:"chore"` | 只接受從事件 `intake_line` 解析出的判定；腳本不能自己產生判定字 |

- 催單是 (b)，記帳是 `inbox-mark`／`intake-record`，都在 PM 方向第 4 點「可以催單、可以記帳」內；核准、驗收、裁定不在表上，也無法由新增代辦取得。

### 3.6 與 01M9DV1DPSK0MBYCGXGJ3HC87B 共用

- 共用的是：執行器（`scripts/chore-runner.js`）、清單格式、結果合約、稽核檔、事件檔、安裝器。
- 那張單只新增：動詞 `task-progress`、`task-evidence`（限該席是 assignee、單未結；理由碼寫進 note），以及 autopilot 席自己 repo 裡的清單列（如 `patrol-clear-waiting-on`，觸發 `event:reply_sent`）。需要的事件 kind 若不在 §3.3，由那張單補進 fleet 子單的同一個事件檔。
- 順序：本計畫 P1（執行器核心）是兩張單共同的前置；那張單的動詞擴充排在 P1 合併之後，不與 P1 同一個 PR。兩張單都用 `bookkeeping-census.js` 與同一份 `bookkeeping-rules.json` 量前後差。

### 3.7 首批三件

**件 1：PM 積單檢查（`pm-backlog`，觸發 `every:1h`）**

- 腳本放 PM repo `scripts/chores/pm-backlog.js`，包住現有的 `scripts/backlog-drain-check.sh`（不重寫判準）：設 `BD_FULL=1`、`BD_NO_TRIGGER=1` 執行，解析每席一行的輸出。現行判準（`backlog-drain-check.sh` 約 95–106 行）：`open>0 且 closed_6h==0 且 net_6h>=0` 為 STALL；`fleet tasks --all --json` 拿不到時走退路，退路只出 GROW/UNK/DRAIN、**不出 STALL**——退路那輪記 (a) 加 `note:"fallback_no_stall"`，不當成「沒有 STALL」計入連續輪數。
- 原本接在最後一行的 `trigger-unwaited.sh`（已經是機器發的範本留言）改由清單另一列 `pm-unwaited`（`every:1h`）呼叫，`out:["log","send:unwaited"]`，範本照抄現有文字；這樣「每輪」的全部內容都在執行器裡。
- 狀態檔記每席連續 STALL 輪數（現有 `log/backlog-drain.tsv` 只比上一輪和 6 小時前，沒有連續計數）。輸出：
  - 沒有 STALL、沒有等 PM 的單 → (a)。
  - 有 STALL 的席，連續第 1 輪 → (b) 範本 `stall-nudge` 送到該席位址（席名、open 數、6 小時內關單 0、請回報卡在哪或改期）。
  - 同一席連續第 2 輪起，或有單在等 PM（PM 是 requester 且 state `result_reported`；或 `waiting_on` 為 `person:<pm 位址> msg:…`；或 `askpm.jsonl` 有超過 30 分鐘未處置的問題，判法沿用 `hooks/pm-backlog-stop-gate.js`）→ (c) 叫醒 PM，摘要只列這些席與單號。
- 上線順序：`shadow` 一輪（只記意圖，與 PM 當輪手動跑的結果對帳，名單要一致）→ `live`，同一步 PM 席停掉自己每輪手動跑 `backlog-drain-check.sh` 的指令（P0 先問清楚這個「每輪」是 `/loop`、排程提示還是 CLAUDE.md 規則，由 PM 席自己改）。回滾 = PM 恢復手動那一步、清單列設 `enabled:false`。
- 與 `pm-patrol.timer`（每 10 分鐘，`patrol-notify.sh` 有發現就叫醒 PM）無關，那條不搬、不關；讀數時分開計。

**件 2：派單後收件判定（`intake-record`，觸發 `event:dispatch_sent`）**

- autopilot `hooks/pm-intake-b.js`：除了既有的腳本紀錄與回覆內 `判定：` 行，再認「本回合 `mcp__fleet__dispatch` 的 `task` 內文或 `fleet dispatch` 指令裡的 `判定：` 行」，規則與既有回覆內判定完全相同（證據、`待確認`、`擁有 lane`、主機名掃描）。這一步讓模型不必再多叫一次腳本，而且不依賴事件檔的時序（hook 直接讀 transcript，同步）。
- 執行器的 `intake-record` 只做記帳：事件帶 `intake_line` 就記一筆 `source:"chore"`（統計與事後稽核用）；沒帶 `intake_line` 的派單只記 (a)，不替模型判定。
- PM 席的派單習慣要改成「判定寫進派單內文」：在 PM 的派單範本加一行，由 PM 席改自己的範本。

**件 3：收件標已讀（`inbox-close`，觸發 `event:reply_sent`、`event:batch_delivered`）**

- 規則（只做確定的記帳）：
  1. `reply_sent` 帶 `reply_to=X`，且 X 在該席收件 ledger 是 `unread` → `inbox-mark X done --ref <回覆的 message_id>`。
  2. `batch_delivered` 的 packet 裡，屬於「不需回應」類的條目（寄件方標 FYI、`progress`／`fyi` 標籤的單評論、自動 digest）→ `no_action --reason "chore:inbox-close delivered:<batch_id>"`。需要回應的（question、result、pending_decision、safe-ask）一律不動。
- P0 先用 `bookkeeping-census` 拆 PM 這 54 次的形態（`--id … done --ref`、`--ids … no_action`、`--task …`），確認上面兩條規則蓋得到；蓋不到的那一類列為殘餘並照實回報，不硬湊規則。

## 3.8 File-structure map

| repo | 檔案 | 責任 |
|---|---|---|
| autopilot | `scripts/chore-runner.js` | 長駐執行器：清單載入、排程、事件讀取、子行程、逾時、斷路、稽核 |
| autopilot | `scripts/lib/chore-registry.js` | 清單解析與驗證（壞列警報不丟） |
| autopilot | `scripts/lib/chore-verbs.js` | 封閉動詞表與每個動詞的限制、頻率限制 |
| autopilot | `scripts/lib/chore-fleet-shim.sh` | 腳本用的唯讀 `fleet` shim |
| autopilot | `scripts/install-chores.js`、`docs/guide/examples/autopilot-chores@.service` | systemd user unit 安裝器與範本 |
| autopilot | `scripts/chores/intake-record.js`、`scripts/chores/inbox-close.js` | 件 2、件 3 的通用腳本 |
| autopilot | `hooks/pm-intake-b.js`、`hooks/pm-intake-hooks.test.js` | 認派單內文的判定行 |
| autopilot | `hooks/tests/chore-runner.test.sh` | 執行器的正向與負向測例 |
| fleet | `plugins/claude/src/` 事件檔寫入點與其測試 | §3.3 事件檔（fleet 子單） |
| pm | `chores/chores.jsonl`、`chores/templates/stall-nudge.md`、`scripts/chores/pm-backlog.js` | PM 席的清單、範本、件 1 腳本（PM 席自己的 repo） |

M6 scope：

```yaml
scope:
  - { id: chore-runner, repo: autopilot, paths: [scripts/chore-runner.js, scripts/lib/chore-registry.js, scripts/lib/chore-verbs.js, scripts/lib/chore-fleet-shim.sh, scripts/install-chores.js, docs/guide/examples/autopilot-chores@.service, hooks/tests/chore-runner.test.sh, docs/scripts-inventory.md] }
  - { id: chore-scripts, repo: autopilot, paths: [scripts/chores/intake-record.js, scripts/chores/inbox-close.js, hooks/tests/chore-scripts.test.sh] }
  - { id: intake-inline, repo: autopilot, paths: [hooks/pm-intake-b.js, hooks/pm-intake-hooks.test.js, hooks/README.md] }
  - { id: chore-events, repo: fleet, paths: [plugins/claude/src] }
  - { id: chore-identity, repo: fleet, paths: [courier/crates/courierd/src, courier/crates/cli/src, docs/messaging.md] }
  - { id: pm-chores, repo: pm, paths: [chores/chores.jsonl, chores/templates/stall-nudge.md, chores/templates/unwaited.md, scripts/chores/pm-backlog.js, scripts/chores/pm-unwaited.js] }
```

Codex 鏡像（`platforms/codex/plugin/scripts/` 下同名檔）隨同步腳本跟上。

### 3.9 開給 fleet 席的子單

兩張，各自一個 worktree，照 fleet `CLAUDE.md` 熱路徑發版規則（260–267 行）。

**子單 A：claude 插件寫本機事件檔（P3）**
- 內容：§3.3 三種事件，寫在工具結果回給 session 之後；append 失敗只記 stderr；16 MiB 輪替；`FLEET_CHORE=1` 或 `meta.via=chore:*` 的送出不寫事件（防迴圈）。
- 不碰 hub、courierd、CLI。插件不在熱路徑清單內，但仍附 A/B：同一組 MCP 工具呼叫，前後 p95 不變差。
- 驗收：插件測試涵蓋三種事件的欄位；寫入失敗（目錄唯讀）時工具結果不變；`batch_delivered` 只在 receipt 升到 `in_context` 後才寫。

**子單 B：本機代辦身分（P3b，courier 端，屬熱路徑）**
- 內容：§3.5 的三點——同 uid 本機 socket＋該席登記檔才證實為該席；每則加 `meta.via=chore:<id>`；只開放 `send`、`task comment`、`task progress`、`task evidence`，其餘子指令在 courier 端拒絕並記一行。
- 實作前先過 fleet 的三人計畫審查；出貨要 hetero-review 收據、qc-gate 綠、load harness A/B（CPU、p95 不變差）。
- 驗收：反向測例——登記檔不在、uid 不同、子指令是 `task accept` 三種都被拒；正向——收件方看到 `from` 為該席、`meta.via` 有值。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P0 | S | - | test -s /fast/seats-twgame/tmp/gates/chores/p0-facts.md | yes | 前置事實：PM「每輪」手動檢查的觸發方式、BD_FULL 在 PM 主機能否拿到全表、54 次 mark 與 183 次判定的形態（PM 席對自己 transcript 跑 census） |
| P1 | M | P0 | timeout 300 bash hooks/tests/chore-runner.test.sh | no | 執行器核心：清單、排程、子行程、逾時、斷路、稽核、動詞表（全部 shadow）、安裝器 |
| P2 | S | P0 | timeout 120 node --test hooks/pm-intake-hooks.test.js | no | pm-intake-b 認派單內文判定行 |
| P3 | M | P0 | timeout 300 bash -c 'cd "${FLEET_REPO:?}" && npm test --prefix plugins/claude' | no | fleet 子單 A：插件事件檔（dispatch_sent、reply_sent、batch_delivered） |
| P3b | M | P0 | timeout 600 bash -c 'cd "${FLEET_REPO:?}" && cargo test -p courierd chore_identity' | no | fleet 子單 B：本機代辦身分（courier 端；熱路徑規矩） |
| P4 | S | P1 | timeout 120 node /fast/seats-twgame/pm/scripts/chores/pm-backlog.js --selftest | yes | 件 1：pm-backlog、pm-unwaited 腳本與範本；shadow 一輪對帳後 (a)(c) 轉 live，停 PM 手動那一步 |
| P4b | XS | P3b,P4 | test -s /fast/seats-twgame/tmp/gates/chores/p4b-send-live.md | yes | 件 1 的 (b) 催單轉 live（身分上線後） |
| P5 | S | P1,P2,P3 | timeout 300 bash hooks/tests/chore-scripts.test.sh | yes | 件 2、件 3：intake-record、inbox-close 腳本，shadow 一輪後轉 live |
| P6 | XS | P4b,P5 | test -s /fast/seats-twgame/tmp/gates/chores/used-3h.md | yes | 3 小時讀數：KR1、KR2 |
<!-- /phases -->

順序理由：

- P1 不依賴 fleet，先合併、先在 PM 席以全 shadow 跑起來（只有 `every:1h` 的 pm-backlog 會觸發），可以在沒有事件檔時先驗執行器本身。
- 件 1 最先上 live：它不需要事件檔，也是 done_when 的主體；它對外發訊息，所以先 shadow 一輪對帳。
- 件 2 的 hook 改動（P2）不靠執行器也能生效，可以和 P1 平行；它單獨就能把 183 次降下來。
- 件 3 最後：標已讀做錯的代價是 PM 漏看訊息（靜默），所以必須等事件檔（P3）穩定、shadow 一輪逐筆對過才轉 live。
- 上線一律：合併 → PM go → hangar 把 autopilot pin 到該 sha → 只在 PM 席裝執行器（canary）→ 讀數。其他席要用時各自裝。

## 5. Test / validation

### 5.1 腳本可驗（P1／P5 測例，含負向對照，先紅後綠）

- 逾時：腳本 `sleep 10`、`timeout_s:1` → 稽核 `outcome:timeout`，process group 被收，下一件照跑。
- 非零退出、stdout 不是 JSON、JSON 缺 `v` → `outcome:error`，其他件照跑；連 3 次 → `circuit_open` 且只 wake 一次。
- 越權：腳本輸出 `{"do":"accept"}`、`{"do":"send","tpl":"未登記"}`、`{"do":"wake","to":"別席"}` → 整個動作 `act_refused`，沒有任何 fleet 寫入（fake fleet 記 argv 驗證）。
- 唯讀 shim：腳本呼叫 `fleet task accept …` → shim 退出 77、稽核記一行。
- 頻率限制：同收件人 50 分鐘內第二則被併掉。
- 壞清單列：一列 `timeout_s:0` → 該列不載入、`config_invalid`、其他列照跑。
- shadow：`mode` 省略時任何動作都不寫 fleet。
- intake-b：派單內文帶合法 `判定：` 行 → 通過；內文帶判定但缺證據 → 照舊擋一次；內文沒有判定、也沒有腳本紀錄 → 照舊擋一次（反向測例，證明沒有變寬成「有派單就放行」）。
- inbox-close：packet 含 question 條目 → 不標；`reply_to` 指向已非 unread 的條目 → 不動。

### 5.2 讀數（P6，人看）

- KR1：`~/.local/state/autopilot/chores/pm--claude/audit.jsonl` 在窗內 `id=pm-backlog` 至少 3 行、至少 1 個 `send ok:true`；PM 席該窗內沒有 `[chore:pm-backlog]` 的 wake（除非條件成立，成立則照實記並說明），也沒有舊的每小時觸發。
- KR2：由 PM 席自己對自己的 transcript 跑 `bookkeeping-census.js --since <窗起點> --json`（本席不讀 PM 席的 transcript），`inbox-mark` 與 `pm-intake-verdict` 兩類計數為 0；census 輸出只含工具名與遮罩過的指令前 80 字。
- 三件各自上線後各讀一次 24 小時數字，與 54／183 對比。

## 6. Risks + inversion

| 什麼會保證失敗 | 對策 |
|---|---|
| shell 簽名落成 `…/fleet-cli`，催單被收件方當成無主訊息、或被併進 digest | P0 先證；不成立就由 fleet 子單補代辦身分；在那之前 `send` 只能 shadow |
| 催單風暴：判準抄錯，一輪催十幾席 | shadow 一輪對帳；一輪上限 10 則，超過併成 wake 給 PM |
| 標已讀把需要回應的訊息標掉，PM 永遠看不到 | 只認 `reply_to` 精確對應與 FYI 類；question/result/pending_decision/safe-ask 不動；shadow 一輪逐筆對；`inbox-cli audit` 每小時漏件檢查照跑當後盾 |
| 事件檔寫入卡住插件工具回應 | 工具結果回給 session 之後才 append；append 失敗只記 stderr；fleet 子單照熱路徑規矩量 A/B |
| 執行器自己掛了，沒人知道 → PM 以為有人在查積單 | `Restart=on-failure`；pm-backlog 稽核超過 2 小時沒有新行，既有 `pm-backlog-stop-gate`（Stop 提醒，仍在）照舊提示；P6 讀數會直接看到缺輪 |
| 叫醒迴圈：wake 讓 PM 回覆 → `reply_sent` → 觸發代辦 → 又 wake | `inbox-close` 的 `out` 不含 `wake`；wake 只能給自己且每件 30 分鐘一次；執行器自己送出的訊息不寫事件（事件只在 MCP 工具與 shell dispatch 路徑寫，執行器的 `fleet send` 帶 `FLEET_CHORE=1`，插件與 CLI 看到就不寫） |
| 清單被改成跑任意腳本 | `argv[0]` 只能在該席 repo 內或 pin 住的 autopilot；清單在該席 repo 受審；動詞表封閉 |
| 舊的每輪手動檢查沒停，PM 照樣跑 → KR1 失敗 | P4 轉 live 與停手動是同一步，由 PM 席做並回報 sha |
| `pm-patrol.timer` 的叫醒被算成積單叫醒，KR1 誤判失敗 | 叫醒依來源分：`[patrol]` 開頭是 patrol、`[chore:pm-backlog]` 才是本件；讀數分列 |
| BD_FULL 拿不到全表，整輪走退路、永遠不出 STALL → 機器看似正常但從不催 | 退路輪記 `fallback_no_stall`，連續 2 輪退路就 (c) 叫醒 PM 說明「無法判 STALL」，不默默當成沒事 |
| 本機代辦身分遲遲不上線，件 1 卡在 shadow | 件 1 的 (c) 叫醒部分不依賴簽名，可先 live；(b) 催單在身分上線前只記意圖。done_when 的「至少 1 則範本催單」要等身分上線，P6 讀數照實寫 |

## 7. Out of scope

- courierd 內的任何改動；`[[sweep]]` 不動。
- `merge`、`operator_message` 等事件觸發（格式預留，本批不實作）。
- 讓機器做任何判斷：收件判定、STALL 之外的積單處置、驗收。
- 其他席的代辦（框架上線後各席自行加列）。
- 非 Claude 席的叫醒（`inbox-cli wake` 只對 Claude session）。

## 8. Open questions（只有 PM 能答）

1. 本機代辦身分（§3.5）屬 fleet 內部 courier 身分機制，依 d-ac4c4709 例外由 PM 決定；請 PM 確認可以做。若 PM 判定需要操作員卡，件 1 的 (b) 催單停在 shadow，done_when 的「至少 1 則範本催單」改不了，請 PM 決定是否暫以 `--as-cli` 簽名（收件方看到的是 `fleet-cli`）。
2. 件 1 的 STALL 判準沿用 `backlog-drain-check.sh` 現行規則；要改判準另開單。
3. PM 席「每輪」手動檢查由 PM 席自己停（PM repo）；本席只改 autopilot。

## Review log

- R0（2026-12-10，autopilot 席 opus）：初稿。trio 審查問題：機制和三件的順序有沒有會出事的洞。結果見下。
