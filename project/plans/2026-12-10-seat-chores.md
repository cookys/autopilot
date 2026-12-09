# 席位代辦（seat chores）框架與首批三件（01M9DVCVWD）

Fleet-Task: 01M9DVCVWDHGWM5M08A253SEWN

> 狀態：R2 計畫。trio 兩輪都是 NEEDS-FIX（astra 兩輪都失敗缺席），已達兩輪上限；R2 依第 2 輪逐條修（§3.10），**R2 未再審**，待 PM 裁定。Owner：autopilot 席。分支：`docs/seat-chores-plan`。
> Frame：PM P0 單 01M9DVCVWD 的方向（登記／執行／結果去向／權限）；推翻處在 §0.2 寫理由。
> 共用：本席另一張單 01M9DV1DPSK0MBYCGXGJ3HC87B（為閘門補做的記帳改由機器記）用同一個執行器，見 §3.6。

## 0. Context / thesis

### 0.1 為什麼現在做

PM 席與各席把大量回合花在「機器就能做」的例行事上：

- PM 席每輪（約每小時）由模型手動跑 PM repo 的 `scripts/backlog-drain-check.sh`，讀表、判 STALL、再逐席手打催單；這支腳本沒有任何 timer 或 cron 引用（PM repo 內只有計畫 `knowledge/plans/2026-12-04-seat-stall-fix.md` 寫「每輪」），STALL 也沒有催單範本。腳本最後一行呼叫 `scripts/trigger-unwaited.sh`，對「PM 是 requester、state waiting、沒寫 waiting_on」的單發範本 `fleet task comment`。
- 收件批次標已讀（`inbox-cli mark`）：PM 席 24 小時內 54 次。
- 派單後收件判定（`scripts/pm-intake-verdict.sh`）：PM 席 24 小時內 183 次。
- 本席自己的量測（`bookkeeping-census.js`，/fast/seats-twgame/tmp/gates/census/autopilot.md）：4121 次呼叫裡 324 次是記帳（7.9%）。

每件單看都小，但每次都是一個模型回合或一次工具呼叫，而且全都在最貴的席上。

### 0.2 對 PM 方向的調整（各附理由）

| PM 方向 | 本計畫 | 理由 |
|---|---|---|
| 清單三欄：觸發、腳本、結果處理 | 保留三欄，另加必填 `id`、`timeout_s`，選填 `shadow`（逐動詞的只記不做清單） | 稽核一行要能指名是哪件；「每件要有逾時」需要每件自己的數字；新動作先只記不做、對帳後再開，而且要能「同一列的 wake 已開、send 還在 shadow」。 |
| 「結果處理」寫在清單裡 | 清單寫**允許的去向與範本**（如 `["log","send:stall-nudge","wake"]`）；每次走哪一種由腳本當次輸出決定，執行器只准清單允許的 | 同一件代辦每輪結果不同（沒 STALL 是 a、有 STALL 是 b、催過仍不動是 c），寫死一種去向做不到 PM 要的分流。 |
| 腳本用該席身分去做事 | 腳本**不直接做事**：只讀、算、輸出一行意圖 JSON；送訊息、留言、叫醒、標已讀都由執行器照封閉動詞表執行，動詞層自己再驗一次前提 | 權限邊界放在一個地方；新增一件代辦不可能多出核准／驗收的能力；腳本判錯最多是動作被拒。 |
| 用該席身分簽名 | fleet 補「本機代辦身分」（§3.5、子單 B）；上線前 `send`／`comment` 一律拒送（fail closed），**不用** `--as-cli` 退路 | 現況（fleet `courier/crates/cli/src/session.rs`、`docs/messaging.md`）：不在 Claude session、也不在已登記 tmux pane 的行程只能簽成 CLI 預設身分，回覆落到沒人讀的主機收件匣，催單等於無主訊息。冒用 `TMUX_PANE` 走 pane socket 是借殼，不採用。 |
| 派單後收件判定改由機器做 | 判定**不交給機器**；判定寫在派單內文開頭的一行，hook 逐張派單認這一行；機器只記帳 | 收件判定是「這件事是否已經有」的裁量，方向第 4 點寫明不能裁定。能拿掉的是那一次額外的工具呼叫，不是判斷。 |
| 事件來源：courier | 事件來源放在 fleet claude 插件（MCP 橋）寫本機事件檔，**不改 courierd 的排程或主迴圈**；courierd 只為子單 B 的身分驗證做改動 | courierd 目前沒有通用事件流（`TaskEvent` 標明 courier-internal、never on the wire）；派單、回覆、批次喚醒都經過插件。shell `fleet` 路徑插件看不到，見 §3.3。 |
| done_when「另外兩件呼叫次數為 0」 | 量「本計畫涵蓋類別內為 0」，涵蓋不到的殘餘類別逐類列出、照實報 | 件 3 的部分標記（例如對 result 做完 accept 之後、對問題做出裁量之後的 `no_action`）本身是判斷，機器不能代做；P0 先量出各類占比。是否接受這個改寫列 §8 請 PM 決定。 |

### 0.3 為什麼不用 courierd 既有的 `[[sweep]]`

fleet 已有 `courierd/src/sweep.rs`：courierd 內每 60 秒一 tick 的執行緒，讀 `hub.toml` 的 `[[sweep]]` 列執行 argv，結果合約 `fleet.sweep-result/1`，driver 把 finding 轉成給 owner 的單。不採用：

1. 跑在 courierd 行程裡，方向第 2 點明說不進 courier 主迴圈。
2. 列寫在每台主機的 `hub.toml`（hangar 產生），不是「每席自己的 repo」。
3. 只有排程，沒有事件觸發；結果只會變成單，沒有範本訊息與叫醒。

借用的部分：argv 不經 shell、每列一個 process group 逾時整組收、`timeout_s` 1..3600、壞列發警報不丟。

### 0.4 既有計畫盤點

- 盤點範圍：autopilot（`project/plans/`、`project/plans/research/`、`hooks/`、`scripts/`）、fleet（`courier/crates/courierd/src/sweep.rs`、`plugins/claude/src/inbox-cli.ts`、`deploy/services/`）、pm（`scripts/`、`ops/systemd/`、`knowledge/plans/`）、hangar（`etc/` 下各 timer）。
- 重疊群組：
  - 排程執行：fleet `[[sweep]]`（courierd 內）、pm `pm-patrol.timer`、fleet `fleet-inbox-audit.timer`、hangar 各 timer。本計畫不取代它們，只把每席例行事放進同一個執行器；patrol 反過來兼任執行器的外部停擺檢查。
  - 喚醒設計：autopilot 2026-10-03 的喚醒機制研究稿（事件、政策、sink 三層，預設只通知，防迴圈三道）。本計畫沿用「事件內容不進 prompt」「origin 標記防迴圈」「預算節流」。
  - 積單提醒：`hooks/pm-backlog-stop-gate.js`（Stop 提醒，PM 有回合才跑）、pm `scripts/backlog-drain-check.sh`、`trigger-unwaited.sh`、`chase-stale.py`。
  - 收件與判定：`hooks/inbox-drain-gate.js`、`scripts/pm-inbox-done.js`、`inbox-cli audit|digest`、`hooks/pm-intake-a.js`、`hooks/pm-intake-b.js`、`scripts/pm-intake-verdict.sh`。
- 要退役的零件：PM 席每輪手動跑 `backlog-drain-check.sh` 這一步（P4b）。`pm-intake-verdict.sh` 保留，作為派單以外情境的判定入口；`pm-backlog-stop-gate.js` 保留，作為 PM 回合中的提醒。

## 1. Problem

讓每席把「固定規則就能處理」的例行事交給機器：

- 新增一件只要在該席 repo 加一列、加一支腳本，不改 courier，也不改執行器。
- 機器只做該席本來就能做的事，用該席身分；永遠不能核准、驗收結單、裁定、碰憑證。
- 只有真的需要判斷時才叫醒模型，而且只送摘要。
- 機器壞了要有人知道，而且是在 PM 閒著的時候也會知道。

## 2. OKR / KRs

- **KR1（done_when 1）**：取一個連續窗，長度為「3 輪 `pm-backlog` 加 20 分鐘」：
  - 窗內稽核檔 `pm-backlog` 至少 3 行；窗前後 24 小時內至少 1 則 `send ok:true`（範本催單，見 §3.10-16）。
  - PM 席窗內沒有任何 `[chore:pm-backlog]` 叫醒；PM 席也沒有手動跑 `backlog-drain-check.sh`。
  - 窗內若有叫醒，逐則附上觸發它的升級條件（§3.7 件 1）；條件成立的叫醒是設計行為，照實寫，該窗不算數，換下一個窗。
- **KR2（done_when 2）**：同一窗內，PM 席 transcript 裡 `pm-intake-verdict` 呼叫為 0；`inbox-mark` 呼叫在 §3.7 件 3 涵蓋類別內為 0，殘餘類別逐類列計數。
- **KR3（框架）**：壞一件（逾時、非零退出、輸出不合約）只停那一件；執行器整個停擺時，15 分鐘內有獨立於 PM session 的叫醒（心跳門檻 5 分鐘＋patrol 週期 10 分鐘）。由 §5.1 的負向測例與 P4 的停機演練證明。
- KR 只量測，不擋上線（repo 規則）。

## 2.5 Global Constraints（逐字帶進每份派工與審查）

- 執行器不在 courierd 行程內，也不在任何 Claude Code hook 內；hook 不開 hub 連線。
- 動詞表封閉：`log`、`send`、`comment`、`wake`、`inbox-mark`、`intake-record`。另一張單 01M9DV1DPSK0MBYCGXGJ3HC87B 加 `task-progress`、`task-evidence`（限該席是 assignee 的單），由那張單自己過審。新增動詞要改執行器並過審；新增代辦不能新增動詞。
- 永遠不在動詞表、也不在 courier 代辦身分開放範圍的動作：`fleet approve`、`task accept`、`task cancel`、`task reassign`、`task amend`、`decision` 回答、`seat-*`、任何讀寫憑證或 `~/.claude` 的動作。
- 每個動詞在**執行器層**自己驗前提（狀態、類別、收件人樣式、頻率），不信腳本的判斷。
- `send`、`comment` 在本機代辦身分探測通過前一律拒送，記 `act_refused:no_identity`；不存在 `--as-cli` 退路。
- 腳本在隔離環境跑：`HOME` 是代辦專用的空目錄（不含 `~/.claude`、不含 fleet 設定）；`PATH` 最前面是執行器提供的唯讀 `fleet` 與 `inbox-cli` shim（shim 自己帶真實 HOME 去呼叫真實程式）。shim 只放行 `pm status`、`task show`、`task count`、`tasks`、`recent`、`receipt`、`inbox-cli list|packet|timeline`；其他子指令退出 77 並記一行。這是防手誤的護欄，不是安全邊界（同一個 uid）；邊界是動詞表加清單在該席 repo 的審查。
- 每件代辦一定有 `timeout_s`（1..3600）；逾時先 SIGTERM，5 秒後 SIGKILL，整個 process group 一起收。
- 每次執行恰好寫一行稽核（JSONL，append-only，不改寫舊行）。
- 所有跨重啟要記得的狀態（上次執行時間、頻率帳、斷路狀態、待重送叫醒、事件位移與 inode、上一輪各動作結果）都落盤，**在動作執行前先寫**。
- `send`／`comment` 只能用清單列宣告的範本；收件人必須符合該列 `to_match`；別席寫的文字（單標題等）只能以引號資料形式代入，前面標明是資料；每個變數上限 200 字、整則上限 1500 字。`wake` 同樣規則，上限 1500 tokens。
- 清單與範本從該席 repo 的固定 ref 讀（`git show <ref>:<path>`，預設 `origin/main`），不讀工作目錄。
- Node ≥ 20.10，只用內建模組；不加新相依。
- 測試一律用沙箱 HOME 與暫存目錄，不碰 live 的 fleet 狀態與憑證。

## 2.6 Change-policy decisions

- **Compatibility impact**：`internal-only`。執行器與清單格式是新的，沒有既有使用者。`pm-intake-b` 多認一個地方的判定行，規則逐張派單綁定，既有的腳本紀錄與回覆內判定照舊有效；機器寫的紀錄放另一個檔，hook 不認。插件事件檔是新增檔，不改既有 ledger 格式。
- **Dependency decision**：`existing`。排程與常駐用 systemd user service（repo 已有 `install-quota-mirror.js` 的安裝模式）；事件讀取用 Node `fs.watch` 加輪詢備援；送訊息、留言、叫醒用既有 `fleet` CLI 與 `inbox-cli wake`。courierd `[[sweep]]` 不採用，理由見 §0.3。

## 3. 設計

### 3.1 登記：每席 repo 一份清單

檔案：`<seat repo>/chores/chores.jsonl`，一行一件（JSONL：argv 不必處理空白跳脫）。範例（PM 席）：

```json
{"id":"pm-backlog","on":"every:1h","run":["scripts/chores/pm-backlog.js"],"timeout_s":120,"out":["log","send:stall-nudge","wake"],"to_match":"^[a-z0-9-]+/[a-z0-9-]+/[a-z0-9-]+--[a-z0-9-]+$","shadow":["send","wake"]}
{"id":"pm-unwaited","on":"every:1h","run":["scripts/chores/pm-unwaited.js"],"timeout_s":120,"out":["log","comment:unwaited"],"shadow":["comment"]}
{"id":"intake-record","on":"event:dispatch_sent","run":["@autopilot/scripts/chores/intake-record.js"],"timeout_s":15,"out":["log","intake-record"]}
{"id":"inbox-close","on":"event:reply_sent,event:batch_delivered","run":["@autopilot/scripts/chores/inbox-close.js"],"timeout_s":20,"out":["log","inbox-mark"],"shadow":["inbox-mark"]}
```

欄位：

| 欄 | 必填 | 意思 |
|---|---|---|
| `id` | 是 | `[a-z0-9-]{1,40}`，同一份清單內唯一 |
| `on` | 是 | 觸發，逗號分隔：`every:<5m..24h>`、`at:HH:MM`（本機時間）、`event:<kind>`；kind 見 §3.3 |
| `run` | 是 | argv 陣列，不經 shell。`argv[0]` 是相對於清單所在 repo 的路徑（同樣從固定 ref 取出到唯讀暫存目錄再執行），或 `@autopilot/` 開頭（hangar pin 住的 autopilot 主 checkout）；其他路徑拒絕 |
| `timeout_s` | 是 | 1..3600 |
| `out` | 是 | 允許的去向：`log` 一定在；`send:<範本>`、`comment:<範本>` 指向 `<seat repo>/chores/templates/<範本>.md`；其餘為動詞名 |
| `to_match` | `send` 時必填 | 收件人位址的正規式 |
| `shadow` | 否 | 只記不做的動詞清單；**省略等於 `out` 裡除 `log` 外全部**（新列預設全 shadow） |
| `enabled` | 否 | `false` 時跳過並在載入時記一行 |

清單載入：執行器不做 `git fetch`（ref 由該席平常的同步更新），每 5 分鐘比對固定 ref 的 sha，變了才重新載入。壞的一列不載入，記 `config_invalid`，走告警叫醒（§3.4，不受節流、失敗重送）；其他列照常。

### 3.2 執行器：`scripts/chore-runner.js`

- 每席一個 systemd user service：`autopilot-chores@<member>.service`，`Restart=on-failure`、`RestartSec=30`、`StartLimitIntervalSec=1h`、`StartLimitBurst=5`。安裝器 `scripts/install-chores.js install --member <m> --registry-repo <path> [--ref origin/main]`（照 `install-quota-mirror.js`：檔案帶 marker、冪等、uninstall 只刪帶 marker 的檔）。安裝器本身不跑 systemctl；P4 的上線步驟明列 `systemctl --user enable --now` 與 `loginctl enable-linger` 的檢查，列為驗收項。
- 執行器是長駐 Node 行程，自己算排程、讀事件檔；**不連 hub**，所有 fleet 互動都透過子行程。
- **心跳**：每個 tick（30 秒）覆寫 `~/.local/state/autopilot/chores/<member>/heartbeat`（時間、tick 序號、各件最後一次成功時間）。外部檢查見 §3.8。
- **排程類**（`every`／`at`）：同一件上一次還在跑，這次記 `overlap_skip`。上次執行時間落盤；啟動時已逾期只補跑一次。
- **事件類**（`event:*`）：每件一個 FIFO。一次執行把累積的事件整批交給腳本（`CHORE_EVENTS_FILE`，一行一事件），跑完、動作都處理完才推進該件的位移；失敗就不推進，下次重送同一批（腳本須冪等，§5.1 有測）。事件類與排程類各有獨立的併發槽（各 1），排程類的長任務不會佔住事件類。
- 子行程環境見 §2.5：隔離 HOME、shim PATH、`CHORE_ID`、`CHORE_STATE_DIR`（腳本自己的狀態）、`CHORE_LAST_ACTS`（上一次各動作的實際結果，腳本據此計輪，見件 1）。
- **斷路**：連續 3 次失敗（逾時／非零／輸出不合約）→ 半開：之後每小時試一次，成功就關；斷路期間每 6 小時重發一次告警叫醒。清單該列或腳本 sha 變了立即重置。
- **結果合約** `autopilot.chore-result/1`：腳本 stdout 最後一行是一個 JSON 物件：

```json
{"v":1,"acts":[{"do":"send","tpl":"stall-nudge","to":"ns/courier/lane--claude","key":"stall:lane","vars":{"seat":"lane","open":"5"}},{"do":"wake","key":"esc:lane","summary":["…"]}],"note":"2 stall, 1 escalated"}
```

  每個動作帶 `key`（去重鍵）。執行器逐一檢查：`do` 在 `out` 內、在動詞表內、動詞前提成立、`key` 未在去重窗內；不合的記 `act_refused:<原因>`。合的若在 `shadow` 清單就只記 `shadow:true`，否則執行。
- **單輪上限**：一輪 `send`＋`comment` 意圖超過 5 則，**整輪 0 則送出**，改成一則告警叫醒列出全部意圖（判準或解析出錯時不先發一半）。
- **稽核**：每次執行一行到 `~/.local/state/autopilot/chores/<member>/audit.jsonl`：`{ts, id, trigger, event_ids?, exit, dur_ms, outcome, acts:[{do, key, to?, tpl?, ids?, shadow, ok, refused?}], registry_sha, script_sha}`。`inbox-mark` 動作記下被標的每個 message id。不記腳本輸出的自由文字。

### 3.3 事件來源：fleet claude 插件寫本機事件檔

| kind | 何時寫 | 欄位 |
|---|---|---|
| `dispatch_sent` | MCP `dispatch` 成功拿到 message_id 之後 | `message_id, to, task_id, body_head`（內文前 5 行，判定行只認這裡） |
| `reply_sent` | MCP `reply`／`send`／`task_result`／`task_comment` 成功之後，且有 `reply_to` 或綁到某單 | `message_id, reply_to?, task_id?, tag?` |
| `batch_delivered` | `inbox-cli wake` 的批次 packet 送進 session、receipt 升到 `in_context` 之後 | `batch_id, ids[], full_text_ids[]`（packet 裡附全文、不是摘要的條目） |

- 檔案：`${FLEET_PLUGIN_STATE_DIR:-~/.local/state/fleet/plugins/claude}/events/<member>.jsonl`，每行 `{v:1, ts, kind, event_id, …}`。工具結果回給 session **之後**才 append；append 失敗只記一行 stderr。16 MiB 輪替成 `.1`。
- 讀取端：只吃以換行結尾的整行；位移與 inode 一起落盤；inode 變了先把舊檔（`.1`）從舊位移讀到結尾再切新檔。
- **shell 路徑不寫事件**：PM 若用 Bash 跑 `fleet dispatch`／`fleet send`，插件看不到。P0 量 PM 席最近 24 小時派單與回覆走 MCP 和 shell 的比例；shell 那部分列為殘餘類別（KR2 分列）。是否另開 CLI 寫事件的單（屬 CLI 熱路徑），看 P0 數字由 PM 決定，本計畫不做。
- 代辦身分送出的訊息（`meta.via=chore:*`）不經插件，不會產生事件，所以代辦不會觸發代辦。

### 3.4 結果去向

- (a) **log**：只有稽核那一行。
- (b) **send**／**comment**：讀範本、代入變數，以該席代辦身分送出。`send` 用 `fleet send`（範本寫明「不需回覆，動單即可」）；`comment` 用 `fleet task comment`。同一個 `key` 在該列宣告的去重窗內（預設 3 小時）只送一次。
- (c) **wake**：執行器用固定範本組 packet（第一行 `[chore:<id>] 需要你判斷`，接摘要條列，最後一行是稽核檔路徑），呼叫 `inbox-cli wake`。同一個 `key` 在 4 小時內只叫一次；不同 key 30 分鐘內合併成一則。
- **告警叫醒**（執行器自己發，不佔任何列的 `out`，不受上述節流）：`config_invalid`、`circuit_open`、單輪上限溢出、身分探測失敗超過 1 小時。送不出去（session 不在、`inbox-cli wake` 失敗）就落盤，下個 tick 重送，直到成功。

### 3.5 權限與身分

- **本機代辦身分**（fleet 子單 B）：
  - courier 從本機 socket 用 `SO_PEERCRED` 取對端 pid，確認它屬於 `autopilot-chores@<member>.service` 的 cgroup，才證實 `from` 為該席；
  - `meta.via=chore:<id>` 由 courier 填，不收送方自填；
  - 只開放 `send`、`task comment`；其餘子指令在 courier 端拒絕並記一行（另一張單要的 `task progress`／`evidence` 由那張單自己過審後再開）；
  - 收件端規則：`via=chore:*` 的訊息只是提醒，不具指派、核准、驗收效力。
- **同 uid 的殘餘風險**：同主機多席共用一個 OS 使用者時，任何同 uid 行程本來就能經 tmux pane socket 冒用他席；cgroup 檢查擋得住誤用，擋不住刻意冒用。本計畫不新增這個能力，也不宣稱解決它，記為已知限制。
- 身分屬 fleet 內部 courier 身分機制，依 d-ac4c4709 例外由 PM 決定（§8）。
- 動詞表（封閉，前提由執行器驗）：

| 動詞 | 做什麼 | 執行器驗的前提 |
|---|---|---|
| `log` | 無 | — |
| `send` | `fleet send` | 身分探測通過；範本已登記；`to` 符合 `to_match`；去重 |
| `comment` | `fleet task comment <id>` | 身分探測通過；範本已登記；該單 requester 是本席；去重 |
| `wake` | `inbox-cli wake` 給自己 | 只能給自己；節流 |
| `inbox-mark` | `inbox-cli mark` 單筆 | 現讀 ledger：條目屬本席、仍是 `unread`、不是 `pending_decision`、不是 safe-ask、類別在該規則的允許集合內（§3.7 件 3）；任一不符就拒 |
| `intake-record` | 寫 `pm-intake-chore.jsonl`（**不是** `pm-intake.jsonl`） | 判定行從事件 `body_head` 解析，格式與 `pm-intake-verdict.sh` 相同並跑同一個主機名掃描 |

### 3.6 與 01M9DV1DPSK0MBYCGXGJ3HC87B 共用

- 共用：執行器、清單格式、結果合約、稽核檔、心跳與外部檢查、事件檔、安裝器。
- 那張單只新增：動詞 `task-progress`、`task-evidence`（限該席是 assignee、單未結），對應的 courier 代辦身分開放項，以及 autopilot 席 repo 的清單列。需要的新事件 kind 由那張單補進子單 A 的同一個事件檔。
- 順序：本計畫 P1（執行器核心）是兩張單共同的前置；那張單的動詞擴充排在 P1 合併之後，不同 PR。兩張單都用 `bookkeeping-census.js` 與同一份 `bookkeeping-rules.json` 量前後差。

### 3.7 首批三件

**件 1：PM 積單檢查（`pm-backlog` 與 `pm-unwaited`，`every:1h`）**

- `pm-backlog.js`（PM repo）包住現有 `backlog-drain-check.sh`，不重寫判準：設 `BD_FULL=1`、`BD_NO_TRIGGER=1`，並把狀態 tsv 指到 `CHORE_STATE_DIR` 下的副本（P0 確認腳本支援指定路徑；不支援就由 PM 席先加一個環境變數，否則機器與 PM 手動兩邊寫同一個 `log/backlog-drain.tsv`，「上一輪／6 小時前」會算錯）。
- 現行判準（約 95–106 行）：`open>0 且 closed_6h==0 且 net_6h>=0` 為 STALL。`fleet tasks --all --json` 拿不到時走退路，退路**不出 STALL**：退路輪記 (a) 加 `note:"fallback_no_stall"`，不計入輪數；連續 2 輪退路走告警叫醒「無法判 STALL」。
- 計輪以 `CHORE_LAST_ACTS` 的實際結果為準：只有催單真的送出（`ok:true` 且非 shadow）才算「已催」。
- 輸出：
  - 沒有 STALL → (a)。
  - 某席 STALL 且尚未催過 → (b) `stall-nudge`（去重鍵 `stall:<席>`，3 小時去重）。
  - 某席已催過、且之後**連續 3 輪**仍 STALL（約 3 小時沒動，`closed_6h` 的 6 小時窗本來就要時間才會變）→ (c)，去重鍵 `esc:<席>`，4 小時內不重叫。
  - 等 PM 的事只認**新出現**的：`askpm.jsonl` 超過 30 分鐘未處置的問題（判法沿用 `hooks/pm-backlog-stop-gate.js`）、`waiting_on` 為 `person:<PM 位址> msg:…` 的單；去重鍵 `pm:<單號或問題 id>`，4 小時內不重叫。`result_reported` 待驗收**不**在這裡叫醒：PM repo 的 `pm-patrol.timer`（每 10 分鐘，`TASK_TO_ACCEPT`）已經負責，不重複。
- `pm-unwaited.js`：照 `trigger-unwaited.sh` 的選單規則與範本文字，輸出 `comment` 動作（去重鍵 `unwaited:<單號>`，3 小時去重）。
- 上線分兩段（避免空窗）：
  - **P4（身分未上線）**：兩列都裝上但 `send`、`comment`、`wake` 全在 shadow；PM 照舊手動跑 `backlog-drain-check.sh`（含 `trigger-unwaited.sh`）。對帳直到至少涵蓋一輪有 STALL、一輪沒有，機器意圖與 PM 手動結果逐席一致。
  - **P4b（子單 B 上線後）**：同一步做三件事——兩列拿掉 shadow、PM 席停手動那一步（P0 先問清楚「每輪」是 `/loop`、排程提示還是 CLAUDE.md 規則，由 PM 席改）、回報 sha。回滾 = 清單列恢復 shadow、PM 恢復手動。
- `pm-patrol.timer` 不搬、不關；它的叫醒以 `[patrol]` 開頭，讀數時分列。

**件 2：派單後收件判定（`intake-record`，`event:dispatch_sent`）**

- autopilot `hooks/pm-intake-b.js`：除了既有的腳本紀錄與回覆內 `判定：` 行，再認「**每一張**本回合派單（`mcp__fleet__dispatch` 的 `task` 或 `fleet dispatch` 指令）內文前 5 行裡的 `判定：` 行」，規則與回覆內判定完全相同（證據、`待確認`、`擁有 lane`、主機名掃描）。逐張綁定：本回合任何一張派單沒有合格判定行、也沒有對應的腳本紀錄，照舊擋一次。hook 直接讀 transcript，同步，不依賴事件檔時序。
- hook **不認** `pm-intake-chore.jsonl`。機器的 `intake-record` 只做事後帳（統計、稽核），不可能把不合格的判定洗成通過。
- 前置：PM 派單範本先加判定行（PM 席改自己的範本）。P5 的 shadow 要看到至少 5 筆帶判定行的 `dispatch_sent` 才轉 live。

**件 3：收件標已讀（`inbox-close`，`event:reply_sent`、`event:batch_delivered`）**

只做機器能確定的記帳，執行器的 `inbox-mark` 再驗一次（§3.5）：

1. `reply_sent` 帶 `reply_to=X` → 標 `X done --ref <回覆 id>`，**只限** X 的類別是 `fyi`、`progress`、一般 chat，且 X 不是 result、question、ruling、dispatch。result 與 question 即使回了也不動（回「收到，晚點看」不等於處理完）。
2. `batch_delivered` → 對 packet 裡同時滿足以下全部的條目標 `no_action --reason "chore:inbox-close delivered:<batch_id>"`：類別是機器可判定的「自動 digest」或「`expects_reply=false` 的 progress 評論」（不看寄件方自標的 FYI）；在 `full_text_ids` 內（全文進過 session）；離 `in_context` 已超過 15 分鐘且該 session 之後至少結束過一個回合（以之後出現任一 `reply_sent`／`dispatch_sent` 或 receipt 的 turn 標記為準，P0 確認可用哪個）；仍是 `unread`。
- 標記理由碼沿用 `inbox-cli digest` 認得的「自動關閉」形式，讓每天的 digest 列出機器標掉的條目，PM 可以抽查；另外每天一次 (a) 寫出當日被標 id 清單到 `CHORE_STATE_DIR`。
- `inbox-cli audit` 查的是「沒處置的」，查不到誤標；誤標的後盾是上面的 digest 抽查，不是 audit。
- P0 先用 `bookkeeping-census` 拆 PM 這 54 次的形態；規則 1、2 蓋不到的類別列為殘餘。shadow 對帳要每一類至少 5 筆逐筆對過才轉 live。

### 3.8 File-structure map

| repo | 檔案 | 責任 |
|---|---|---|
| autopilot | `scripts/chore-runner.js` | 常駐執行器：清單（固定 ref）、排程、事件 FIFO、子行程、逾時、斷路、心跳、稽核 |
| autopilot | `scripts/lib/chore-registry.js` | 清單解析與驗證（壞列警報不丟） |
| autopilot | `scripts/lib/chore-verbs.js` | 封閉動詞表、每個動詞的前提檢查、去重與節流帳（落盤） |
| autopilot | `scripts/lib/chore-shims/fleet`、`scripts/lib/chore-shims/inbox-cli` | 腳本用的唯讀 shim |
| autopilot | `scripts/install-chores.js`、`docs/guide/examples/autopilot-chores@.service` | systemd user unit 安裝器與範本 |
| autopilot | `scripts/chore-heartbeat-check.js` | 讀心跳，判是否停擺（給外部計時器呼叫） |
| autopilot | `scripts/chores/intake-record.js`、`scripts/chores/inbox-close.js` | 件 2、件 3 的通用腳本 |
| autopilot | `hooks/pm-intake-b.js`、`hooks/pm-intake-hooks.test.js` | 逐張認派單內文判定行；不認機器紀錄 |
| autopilot | `hooks/tests/chore-runner.test.sh`、`hooks/tests/chore-scripts.test.sh` | 正向與負向測例 |
| fleet | `plugins/claude/src` 事件檔寫入點與測試 | 子單 A |
| fleet | `courier/crates/courierd/src`、`courier/crates/cli/src`、`docs/messaging.md` | 子單 B：本機代辦身分 |
| pm | `chores/chores.jsonl`、`chores/templates/*.md`、`scripts/chores/pm-backlog.js`、`scripts/chores/pm-unwaited.js`、`scripts/patrol.js`（加心跳檢查一項） | PM 席清單、範本、件 1 腳本、外部停擺檢查 |

**外部停擺檢查**：PM repo 既有的 `pm-patrol.timer`（每 10 分鐘，獨立於 PM session）在 `patrol.js --check` 加一項：呼叫 `chore-heartbeat-check.js`，心跳超過 5 分鐘沒更新，或任一個啟用中的排程列超過 2 倍週期沒有成功執行，或檢查腳本本身呼叫失敗、逾時、輸出不合格式，就產生一條 finding，沿用 patrol 既有的叫醒與 2 小時去重。

M6 scope：

```yaml
scope:
  - { id: chore-runner, repo: autopilot, paths: [scripts/chore-runner.js, scripts/lib/chore-registry.js, scripts/lib/chore-verbs.js, scripts/lib/chore-shims, scripts/install-chores.js, scripts/chore-heartbeat-check.js, docs/guide/examples/autopilot-chores@.service, hooks/tests/chore-runner.test.sh, docs/scripts-inventory.md] }
  - { id: chore-scripts, repo: autopilot, paths: [scripts/chores/intake-record.js, scripts/chores/inbox-close.js, hooks/tests/chore-scripts.test.sh] }
  - { id: intake-inline, repo: autopilot, paths: [hooks/pm-intake-b.js, hooks/pm-intake-hooks.test.js, hooks/README.md] }
  - { id: chore-events, repo: fleet, paths: [plugins/claude/src] }
  - { id: chore-identity, repo: fleet, paths: [courier/crates/courierd/src, courier/crates/cli/src, docs/messaging.md] }
  - { id: pm-chores, repo: pm, paths: [chores/chores.jsonl, chores/templates, scripts/chores/pm-backlog.js, scripts/chores/pm-unwaited.js, scripts/patrol.js] }
```

Codex 鏡像（`platforms/codex/plugin/scripts/` 下同名檔）隨同步腳本跟上。

### 3.9 開給 fleet 席的子單

兩張，各自一個 worktree，照 fleet `CLAUDE.md` 熱路徑發版規則（260–267 行）。

**子單 A：claude 插件寫本機事件檔（P3）**
- 內容：§3.3 三種事件，寫在工具結果回給 session 之後；append 失敗只記 stderr；16 MiB 輪替；`batch_delivered` 帶 `full_text_ids`，只在 receipt 升到 `in_context` 後寫。不碰 hub、courierd、CLI。
- 附 A/B：同一組 MCP 工具呼叫，前後 p95 不變差。
- 驗收：三種事件欄位齊全；事件目錄唯讀時工具結果不變；`reply_sent` 帶出 `tag`。

**子單 B：本機代辦身分（P3b，courier 端，屬熱路徑）**
- 內容：§3.5 四點——`SO_PEERCRED`＋cgroup 驗 `autopilot-chores@<member>.service`；`meta.via` 由 courier 填；只開放 `send`、`task comment`；收件端把 `via=chore:*` 當成無效力提醒。CLI 端提供 `fleet chore-identity probe` 給執行器探測。
- 實作前過 fleet 三人計畫審查；出貨要 hetero-review 收據、qc-gate 綠、load harness A/B（CPU、p95 不變差）。
- 驗收：反向測例——非該 unit cgroup 的行程、送方自填 `meta.via`、子指令 `task accept` 三種都被拒；正向——收件方看到 `from` 為該席、`meta.via` 由 courier 填。

### 3.10 R2 修正（trio 第 2 輪，覆蓋前文衝突處）

前文與本節衝突時以本節為準。

1. **身分只給執行器本體**（子單 B）：腳本放進子 cgroup（`chore-scripts.scope`）。courier 只對 unit MainPID 的直接子行程、且不在該 scope 內的寫入請求證實為該席。寫入類 RPC 只准 `send`、`task comment`；唯讀查詢與 `chore-identity probe` 全放行。`meta.via` 由 courier 固定填 `chore:<member>`，`<id>` 只是附帶標籤。反向測例加「腳本子行程直接 `fleet send` 被拒」。
2. **shadow 不需要身分**：一列沒有任何 live 的 `send`／`comment` 時，身分探測失敗只記 `identity_ready:false`，不拒 shadow 動作，也不發身分告警。shadow 用獨立的去重帳，不污染 live 帳。shadow 計輪時視為「假設已送出」。
3. **轉 live 的順序**（P4b）：清單寫明 `"shadow":[]`；第一輪出現 `shadow:false` 且 `ok:true` 的稽核行之後，PM 才停手動。外部檢查加一項：live 列連續 2 輪只有 shadow 行就出 finding。`send` 先開，`wake` 晚一輪開。
4. **單輪上限**：在去重後計算，只算本輪會真的送出的動作。超過 5 則時，依 STALL 時間由舊到新送前 5 則，其餘列進一則叫醒；這則叫醒用內容雜湊去重，同一批 4 小時一次。清單列可用 `max_sends` 調整上限。
5. **事件帶 session id**：件 3 規則 2 要求**同一個 session** 在 `in_context` 之後有回合結束標記，session 不同就不標。
6. **規則 1 收窄**：只認 `fyi` 與 `progress`，而且要 `expects_reply=false`、不是操作員來源。一般 chat 列為殘餘，等 P0 數字再另外過審。
7. **件 3 補時間觸發**：`inbox-close` 的 `on` 加 `every:10m`。收到事件時把待標條目落盤，由排程輪收割。同一個 `id` 的排程槽與事件槽互斥。
8. **FIFO 不會卡死**：`act_refused` 算已處理，位移照推進。只有外部執行錯誤（`ok:false`）才不推進。同一批連續失敗 3 次就移進 dead-letter 檔、推進位移，並發一則告警。
9. **告警**：每則帶固定 id；重送前先查 receipt，已送達就不重送。重送用指數退避，上限 10 分鐘。同類告警合併成一則，同一原因每 6 小時最多一次。
10. **事件流活著嗎**：插件每 10 分鐘寫一行 `heartbeat` 事件；執行器把最後讀到事件的時間寫進心跳檔。外部檢查發現 session 活著、卻 30 分鐘沒有事件時出 finding。安裝器把事件檔路徑寫死進 unit，P5 驗收時比對兩邊路徑一致。`[chore:*]`、`[patrol]` 叫醒的 packet 不寫 `batch_delivered`。
11. **固定 ref 取整棵樹**：ref sha 變了就用 `git archive <sha>` 把整個 repo 展開到以 sha 命名的唯讀快取再執行；`askpm.jsonl` 等執行期狀態路徑由環境變數明確傳入。P0 加三項：tsv 副本用現有 tsv 做種子、`inbox-cli wake` 的失敗語意、PM 走 MCP 或 shell 的比例。
12. **計輪不靠上一輪**：執行器保留最近 24 小時已執行動作的摘要檔（`CHORE_RECENT_ACTS`），取代 `CHORE_LAST_ACTS`；只有腳本正常完成才更新。範例鍵與正文一致：`stall:<席>`。
13. **本機開關**：`~/.local/state/autopilot/chores/<member>/PAUSE` 存在時，所有非 log 動詞轉 shadow，每個 tick 都檢查。這是回滾第一步，不必等 ref 同步。
14. **收件人範圍**：`to_match` 必須釘住 namespace；`send` 前提再加一條：`to` 必須在本輪 `fleet pm status` 的席位名單內。
15. **`pm-unwaited` 上限**：每張單最多自動留言 3 次，超過就停，交給 `pm-backlog` 的升級叫醒。
16. **KR1 量法**：「至少 1 則 send」改成量窗前後各 24 小時；等 PM 的叫醒改用前綴 `[chore:pm-wait]`，不列入作廢條件，在讀數裡分列。

### 3.11 窄審定案（neon 窄審 §3.10，PM 01M9DWQNJT：審完就定，不開第 4 輪）

窄審提出 4 條 Blocker、1 條 Major，都有可達情境，全部採納。以下覆蓋 §3.10 中與之衝突的段落。

1. **告警不走 `send`。**
   - 執行器的一切告警（身分失敗、dead-letter、壞列）只寫本機 `~/.local/state/autopilot/chores/<seat>/alerts.jsonl`，不經 `fleet send`，所以不受 §2.5 拒送約束。
   - 由外部檢查（PM 的 `pm-patrol.timer`，在執行器行程外）讀這個檔，再轉成給 PM 的訊息。
   - 清單中有 live 列、但 `identity_ready:false` 時，執行器停止更新心跳，讓 KR3 的停擺檢查一定響，不會靜默停擺。
   - P3b 上線前，P4、P5 的告警也走同一條路。
2. **P4b 分兩步切流。**
   - 第一步：合併 `"shadow":["wake"]`。第二步：再合併 `"shadow":[]`。刪掉「清單寫明 `"shadow":[]`」那句。
   - 外部檢查只對清單中標為 live 的動詞計「連續 2 輪只有 shadow 行」。
   - 停手動的門檻只認 live 的 `send` 或 `comment`，條件是 `ok:true` 且 `fleet receipt` 讀回送達；`log` 行不算。
   - PM 在第一步合併時同步停手動，不做兩邊並行。
   - 第一步後 24 小時內若一直沒有 STALL，就在測試席造一筆受控的 STALL 來驗證。驗不過就撤回第一步，恢復手動。
3. **`CHORE_RECENT_ACTS` 分成 shadow 與 live 兩個檔。**
   - 升級叫醒只計 live 檔。
   - shadow 的「假設已送出」只寫進 shadow 檔。
   - 撤除 `PAUSE` 或切成 live 之後，第一輪只看 live 檔。
4. **腳本各自跑在唯一的 scope 裡。**
   - 執行器直接以 `systemd-run --user --scope --unit=chore-<id>-<run>.scope -- <腳本>` 當子行程啟動，其中 `<run>` 是隨機值。`systemd-run` 先把自己移進 scope，再 exec 腳本，所以腳本從第一條指令起就在 scope 內，沒有搬移的競爭窗。
   - courier 的信任條件改為：執行器 MainPID 的直接子行程，而且 cgroup 不在任何 `chore-*.scope` 內。腳本即使 exec 成 `fleet send`，或直連 socket，也會被拒。
   - 名稱每次執行都不同，不會並發碰撞。
5. **`PAUSE` 期間 FIFO 不推進。**
   - `PAUSE` 存在時，事件類列不推進位移，處理方式比照 `ok:false`。撤除後從原位移補處理。
   - 外部檢查看到 `PAUSE` 檔，只回報「暫停中（自何時起）」，不出 finding。

收據：`gates/chores/narrow.json` 的 raw_log。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P0 | S | - | test -s /fast/seats-twgame/tmp/gates/chores/p0-facts.md | yes | 前置事實：PM「每輪」的觸發方式；BD_FULL 能否拿到全表、狀態 tsv 能否改路徑；PM 派單與回覆走 MCP／shell 比例；54 次 mark 與 183 次判定的形態；batch 後「回合結束」可用的標記 |
| P1 | M | P0 | timeout 300 bash hooks/tests/chore-runner.test.sh | no | 執行器核心：固定 ref 清單、排程、事件 FIFO、隔離環境與 shim、逾時、半開斷路、心跳、落盤帳、動詞表與前提檢查（預設全 shadow）、安裝器 |
| P2 | S | P0 | timeout 120 node --test hooks/pm-intake-hooks.test.js | no | pm-intake-b 逐張認派單內文判定行；不認機器紀錄 |
| P3 | M | P0 | timeout 300 bash -c 'cd "${FLEET_REPO:?}" && npm test --prefix plugins/claude' | no | fleet 子單 A：插件事件檔 |
| P3b | M | P0 | timeout 600 bash -c 'cd "${FLEET_REPO:?}" && cargo test -p courierd chore_identity' | no | fleet 子單 B：本機代辦身分（熱路徑規矩） |
| P4 | S | P1 | timeout 120 node /fast/seats-twgame/pm/scripts/chores/pm-backlog.js --selftest | yes | 件 1 全 shadow 上線、外部心跳檢查上線、停機演練（停 service 15 分鐘內 PM 收到 patrol 叫醒；另演練把檢查腳本路徑弄壞也要出 finding）；enable 與 linger 驗收 |
| P4b | XS | P3b,P4 | test -s /fast/seats-twgame/tmp/gates/chores/p4b-cutover.md | yes | 件 1 轉 live：拿掉 shadow、PM 停手動、回報 sha |
| P5 | S | P1,P2,P3,P4 | timeout 300 bash hooks/tests/chore-scripts.test.sh | yes | 件 2、件 3：PM 派單範本加判定行；shadow 涵蓋條件滿足後轉 live |
| P6 | XS | P4b,P5 | test -s /fast/seats-twgame/tmp/gates/chores/used-3h.md | yes | 讀數：KR1、KR2（殘餘分列）、KR3 |
<!-- /phases -->

順序理由：

- P1 不依賴 fleet，先合併、先在 PM 席全 shadow 跑起來；外部心跳檢查在 P4 就上，在任何 live 動作之前。
- 件 1 的 live 綁在身分（P3b）之後，PM 手動一直跑到 P4b 同一步才停，沒有空窗，`trigger-unwaited` 也沒有空窗。
- 件 2 的 hook 改動（P2）不靠執行器也能生效，和 P1 平行；它單獨就能把 183 次降下來，且只會更嚴（逐張綁定），不會變寬。
- 件 3 最後：標已讀做錯的代價是靜默漏看，所以等事件檔（P3）穩定、每一類 shadow 逐筆對過才轉 live。
- done_when 要等 P3b（熱路徑子單，時程由 fleet 席定）；在那之前 P4、P5 可以先完成，P6 只量得到 KR2 與 KR3。
- 上線一律：合併 → PM go → hangar pin autopilot 到該 sha → 只在 PM 席裝執行器（canary）→ 讀數。其他席要用時各自裝。

## 5. Test / validation

### 5.1 腳本可驗（P1／P2／P5 測例，含負向對照，先紅後綠）

- 逾時：腳本睡 10 秒、`timeout_s:1` → `outcome:timeout`，process group 被收，下一件照跑。
- 非零退出、stdout 不是 JSON、缺 `v` → `outcome:error`；連 3 次 → 半開；之後一次成功 → 關；斷路告警送失敗 → 下個 tick 重送。
- 越權：腳本輸出 `{"do":"accept"}`、未登記範本、`to` 不符 `to_match`、`wake` 給別席 → `act_refused`，fake fleet 記到 0 次寫入。
- 動詞前提：`inbox-mark` 目標是 `pending_decision`、safe-ask、已是 `done`、類別是 question → 全部拒；`comment` 目標單的 requester 不是本席 → 拒。
- 身分：探測失敗時 `send`／`comment` 記 `act_refused:no_identity`，fake fleet 0 次寫入；沒有任何程式路徑帶 `--as-cli`（grep 測）。
- shim：腳本呼叫 `fleet task accept`、`inbox-cli mark` → 退出 77、稽核一行；腳本看到的 `HOME` 下沒有 `.claude`。
- 單輪上限：一輪 6 則 send 意圖 → 0 則送出、1 則告警叫醒。
- 去重與落盤：同 `key` 3 小時內第二輪不送；執行器在送出後被 kill、重啟 5 次 → 總共只送 1 則；位移在動作成功後才推進，kill 在中間 → 重啟後同一批重送，腳本冪等不重複標記。
- 事件 FIFO：1 秒內 5 個 `reply_sent` → 1 或 2 次執行吃完全部 5 個，沒有 `overlap_skip`；排程類長任務佔槽時事件類照跑。
- 事件檔輪替：舊檔尾段未讀時輪替 → 舊尾段先讀完；寫一半的行不吃。
- 固定 ref：工作目錄改了清單但 ref 沒動 → 不載入。
- shadow：`shadow` 省略時任何非 log 動作都不寫 fleet。
- intake-b：一回合 2 張派單，只有 1 張有合格判定行 → 擋；判定行在內文第 20 行 → 不認；只有 `pm-intake-chore.jsonl` 紀錄 → 擋（證明機器紀錄不能放行）；2 張都合格 → 過。
- inbox-close：回覆的對象是 result 或 question → 不標；batch 條目不在 `full_text_ids` → 不標；寄件方自標 FYI 但類別是 question → 不標。

### 5.2 讀數（人看）

- KR1：`~/.local/state/autopilot/chores/<PM 成員>/audit.jsonl` 在窗內的 `pm-backlog` 行數與 `send ok:true shadow:false` 數；PM 席窗內的 `[chore:pm-backlog]` 叫醒數（`[patrol]` 分列）。
- KR2：由 PM 席自己對自己的 transcript 跑 `bookkeeping-census.js --since <窗起點> --json`（本席不讀 PM 席 transcript），`pm-intake-verdict` 為 0、`inbox-mark` 依類別分列。
- KR3：P4 停機演練的時間戳（停 service、patrol 叫醒到達）。
- 三件各自上線後讀一次 24 小時數字，與 54／183 對比。

## 6. Risks + inversion

| 什麼會保證失敗 | 對策 |
|---|---|
| 催單簽成 CLI 預設身分，收件方當成無主訊息 | 身分探測不過就拒送；沒有 `--as-cli` 路徑；件 1 live 綁在 P3b 之後 |
| 判準或解析出錯，一輪催十幾席 | shadow 對帳涵蓋有／無 STALL；單輪超過 5 則整輪 0 送出並叫醒 PM |
| 重啟迴圈把頻率帳清零，每次重啟發一輪 | 所有帳落盤、動作前先寫；`StartLimitBurst=5`；「重啟 5 次只發 1 則」測例 |
| 標已讀把需要處理的訊息標掉 | 只認機器可判定類別；result／question 不動；全文進過 session 且回合結束後才標；動詞層現讀 ledger 再驗；digest 每日列出供抽查 |
| 事件在重疊或輪替時丟失 | 事件類每件 FIFO、成功才推位移；輪替先讀完舊檔；只吃整行 |
| PM 用 shell 派單或回覆，事件檔沒事件 | P0 量比例；shell 部分列殘餘；是否補 CLI 事件由 PM 依數字決定 |
| 執行器死掉或卡住，PM 閒著沒人發現 | 心跳由 `pm-patrol.timer` 外部檢查（10 分鐘一次，獨立於 PM session）；P4 停機演練實測；enable＋linger 列驗收 |
| 斷路後唯一一次告警送丟，件永久沉默 | 半開每小時重試；告警不節流、送不出就落盤重送；斷路期間每 6 小時重提醒 |
| 等 PM 的單每小時叫醒一次 | 只叫新出現的，4 小時去重；`result_reported` 交給既有 patrol，不重複 |
| 機器紀錄讓判定閘門放行 | 機器紀錄寫另一個檔，hook 不認；反向測例 |
| 一回合多張派單只有一張寫判定就全過 | 逐張綁定；反向測例 |
| 叫醒迴圈 | 代辦身分送出的訊息不產生事件；`intake-record`、`inbox-close` 的 `out` 不含 `wake` |
| 清單在分支或未提交狀態下生效 | 只讀固定 ref |
| 代辦腳本讀到憑證 | 隔離 HOME；shim 由執行器持有真實 HOME |
| 同 uid 他席冒用代辦身分 | cgroup 驗證擋誤用；刻意冒用與既有 pane socket 同等，記為已知限制 |
| 機器與 PM 手動同寫 backlog tsv，`net_6h` 算錯 | 機器用自己的 tsv 副本；P0 確認可改路徑 |
| 子單 B 時程拖長，done_when 遲遲量不到 | P4、P5 先完成並讀 KR2、KR3；P6 照實寫 KR1 在等 P3b |

## 7. Out of scope

- courierd 的排程、主迴圈與 `[[sweep]]` 一概不動；courierd 只有子單 B 的身分驗證改動。
- shell `fleet` 路徑的事件（看 P0 數字由 PM 決定是否另開單）。
- `merge`、`operator_message` 等事件觸發（格式預留，本批不實作）。
- 讓機器做任何判斷：收件判定、積單處置、驗收。
- 其他席的代辦（框架上線後各席自行加列）。
- 非 Claude 席的叫醒（`inbox-cli wake` 只對 Claude session）。

## 8. Open questions（只有 PM 能答）

1. 本機代辦身分（§3.5、子單 B）屬 fleet 內部 courier 身分機制，依 d-ac4c4709 例外由 PM 決定；請 PM 確認可以做。若 PM 判定需要操作員卡，件 1 停在 shadow，KR1 量不到。
2. KR2 改成「涵蓋類別內為 0、殘餘逐類列」是否接受（理由見 §0.2）。
3. 件 1 的 STALL 判準沿用 `backlog-drain-check.sh` 現行規則；要改判準另開單。PM 席「每輪」手動檢查由 PM 席自己停（PM repo）。

## Review log

- R0（2026-12-10，autopilot 席 opus）：初稿。trio 問題：機制和三件的順序有沒有會出事的洞。
- trio 第 1 輪（panel-20261209T165910Z-402083；receipts 在 /fast/seats-twgame/tmp/gates/chores/out/receipts/）：
  - fable 5.2：NEEDS-FIX，Major 10、Minor 9（sha16 40ff8290d5789ea2）。
  - neon（agy gemini-4）：NEEDS-FIX，標 Critical 3、Major 5、Minor 2（sha16 e22505ab527cf789）。
  - astra（codex gpt-6.2）：failed，缺席，未替補。
  - 兩席交集的主題與 R1 處置：事件重疊丟失 → 每件 FIFO（§3.2）；`mode` 整列、P4–P4b 空窗 → 逐動詞 shadow、live 綁 P3b、手動到 P4b 才停（§3.1、§3.7）；shell 路徑無事件 → 明列殘餘、P0 量（§3.3）；KR 達不到 → KR1 改窗與升級條件、KR2 改涵蓋類別（§2）；同 uid 冒用 → cgroup 驗證、courier 填 via、只開 send/comment、記已知限制（§3.5）；執行器死掉無人知 → 心跳加 patrol 外部檢查、停機演練（§3.8、P4）；斷路與告警只一次 → 半開、告警不節流重送（§3.2、§3.4）；標已讀誤標 → 類別白名單、全文與回合結束條件、動詞層再驗、digest 抽查（§3.7、§3.5）；單輪上限先發一半 → 整輪 0 送出（§3.2）。
  - 單席提出、R1 也採納：落盤帳與重啟上限（fable M9）；機器紀錄洗白判定（fable M7）；隔離 HOME 與 inbox-cli shim（neon 5）；逐張判定綁定、固定 ref、輪替讀尾段、`to_match`、`intake-record` 去掉 wake、計輪看實際結果、tsv 副本、shadow 涵蓋條件、§7 矛盾、P5 前置（fable m1–m9、neon 9、10）。
- trio 第 2 輪（panel-20261209T170639Z-2683536）：
  - fable 5.2：NEEDS-FIX，Major 8、Minor 數條、Critical 0。
  - neon：NEEDS-FIX，Major 5、Minor 4（sha16 bd7516bb201fbc08）。
  - astra：failed，缺席，未替補。
  - 兩席交集：心跳門檻和 KR3 的時間在設計上達不到、cgroup 範圍太寬（腳本也能簽成該席）、P4 期間 shadow 會被身分前提擋掉、件 3 規則 2 沒有時間觸發、規則 1 的 chat 太寬、固定 ref 只取單檔、計輪靠上一輪、FIFO 會被 `act_refused` 卡住、告警沒有去重。全部在 §3.10 處置。
- R2：依第 2 輪逐條修（§3.10），已達兩輪上限，**未再審**。依「啟發式修正審查到 g2 就要裁定」，交 PM 裁定兩條路：照 R2 開工；或再開一輪只審 §3.10。
