# autopilot 用量統計上 fleet bus，加每週報表（01M9BD3RJ1）

Fleet-Task: 01M9BD3RJ1M44G93897KYES7WP
狀態：計畫 R2。R0、R1 兩席都是 NOT-READY；R1 的意見在本版逐條處理，對照表見 §9。

## 0. Context / thesis

PM 每週要看三件事，拿來決定技能怎麼改：

- 哪些技能和流程節點真的有人用；
- 花了多少；
- 閘門擋下了什麼。

01M9BBWQRG 讀逐字稿數出本席 7 天 finish-flow 0 次、dispatch_hetero 153 次。這是一次性的數字。數它的腳本 `seat-closeout-counts.js` 已合進 develop（1f04c3e904），之後拿來當校對基準。

介面依 fleet 席的回覆（01M9BD4DP5），分兩條：

- **即時**：seat metric `seat.ap_usage_day`，最多 16 個 key，值是數字或 null，`window_s` 86400。courier 只留 30 分鐘，hub 只留最新一筆。它只放今天到目前為止的粗計數，週報不靠它。
- **週報**：各席把計數寫進本機日誌。每週一由各主機的零 LLM 排程匯出，再由資料席彙總成一頁交給 PM。

## 0.5 既有計畫盤點

- **盤點範圍（R1 審查核對過）**：
  - `scripts/lib/dispatch-usage.js` 帳本 `dispatch-usage-YYYYMM.jsonl`：
    - 每筆派工一列，`run_id` 去重，同一 run 取最後一列；
    - 帶 `role`、token、`usd`；`usd` 可能是 null，表示價格未知；
    - **`requester.member` 在真實資料上是 null**：沒有任何派工軌設 `--requester-member`。`requester.session_id` 取自 `CLAUDE_CODE_SESSION_ID`。
  - `scripts/dispatch-usage-report.js`：沿用它的彙總邏輯（同一 run_id 取最後一列、時間戳退路、未知 USD 另計）。
  - `hooks/_shared/hook-log.js` 的 `recordStat`：只看得到 JS guard，拿不到 payload，也沒有 session。
  - Native `fleet-hookq` 的決定不經過 JS。Stop 聚合器記的是各成員自己的結果，之後還會再釋放或改判，所以「最後擋下了沒」要以聚合器的最終決定為準。
  - `hooks/cost-tracker.js` 的成本列帶 `member`、`session`、`run_id`。帳本路徑可能被改寫，也可能是舊路徑，由 `scripts/lib/config-path.js` 和 cost-ledgers.list 登記。
  - `hooks/audit-log.js`：既有的 PostToolUse 成員，已經依 `tool_name` 在行程內掛了好幾條輕量支線。
  - `mods/live/register.ts`：每個 tick 在背景啟動 `scripts/seat-tps.js`，用 session 本身的身分跑 `fleet metrics put`。
  - `hooks/stop-aggregator-lib.js` 的 `seatOf(env)`，以及 `scripts/lib/fleet-identity-cache.js`：既有的離線 member 解析，依 session_id 查，不 spawn fleet。
  - `scripts/stage-advance.js`：流程節點真正寫入的地方。
- **重疊群組與裁決**：
  - (a) 派工次數和 USD：唯一來源是 dispatch-usage 帳本。修 `dispatch-usage.js`，讓 `requester.member` 用 §3 的離線解析器補上（新資料）。舊資料 member 為 null 的，用 `requester.session_id` 對到日誌裡的 session→seat 對照；對不到的列為「未歸席」。
  - (b) 閘門：
    - PreToolUse、PostToolUse 的 JS guard 在 `recordStat` 計；
    - Stop 在聚合器做完最終決定後計；
    - native fleet-hookq 的決定不計。週報標明「只含 JS 閘門」，這列為已知限制。
  - (c) 技能、子代理：放在 `hooks/audit-log.js` 的 PostToolUse 支線，只數實際完成的呼叫。流程節點：`stage-advance.js` 在真正轉換節點（from ≠ to）時計。
  - (d) session 成本：讀 config-path 登記的所有成本帳本，依 `member` 歸席；價格未知的筆數另計。
- **seat-closeout-counts.js**：已合併。上線第一個完整週，拿它對本席同一個 UTC 週的逐字稿跑一次，比對 skill 和 subagents 數，差距寫進驗收。

## 1. Problem

技能用量沒有常態紀錄。閘門擋下的次數分散在各主機，分不出是哪一席。派工量只有主機層級的 7 天推送，而且歸不到席。PM 沒有週表可看。

## 2. KRs

- **KR1**：活席的 `seat.ap_usage_day` 在 hub 看得到，新鮮度在 30 分鐘內。這裡的活席指 mods/live 有在 tick 的 Claude 席。
- **KR2**：日誌、匯出 bundle、metric、週報 JSON，每一種都有自己的 schema。隱私測試逐一檢查：
  - key 只能是允許清單或指定 pattern；
  - 計數是非負整數，USD 是非負數字，未知時為 null；
  - 字串欄位只能是列舉值或指定 pattern（host、week、seat-key、date）。
- **KR3**：每週一 UTC 08:00 前，PM 收到一頁 Markdown，附 JSON。內容：
  - 技能使用排名，「從未用過」只算有覆蓋的席，見 §6；
  - 流程節點使用排名；
  - 擋下最多的閘門；
  - 各席 7 天合計；
  - 派工 USD 和 session 估算 USD，各自附上未知價格的筆數；
  - 缺席和未覆蓋的席，對照名冊。
- **KR4**：計數不新增任何 node 程序，也不新增 hook 檔或 hooks.json 項目。驗證方式：
  - 用註冊的確切指令跑合成 payload，量 PostToolUse 鏈的 p95，計數開和關的差 ≤ 3 ms；
  - 同一組 payload 下，一個 Skill 事件要剛好產生一筆計數，避免兩邊都沒數卻量出相同 p95；
  - 寫入失敗一律放行。

## 2.5 Global Constraints

- 只記計數，不記內容。技能名只接受 `skills/*/SKILL.md` 的固定名單，名單外記成 `other`。閘門名只接受固定名單（hook 檔名）。參數、指令、路徑、prompt、reason 一律不寫。
- hook 不連 hub，只寫本機日誌。即時推送由 mods/live 的 tick 在背景執行，和 seat-tps 同一路。
- 常態收集不讀 `~/.claude` 的逐字稿。
- 日期一律 UTC。
- 測試用沙箱 HOME，fleet 用假的執行檔。Node ≥ 20，只用內建模組。
- 不新增 `hooks/*.js`，不改 `PARALLEL_MEMBERS`，不在 hooks.json 新增項目。

## 2.6 Change-policy decisions

- **Compatibility impact**：internal-only。`dispatch-usage.js` 的 `requester.member` 從固定 null 改成有值，讀的人原本就把它當可選欄位。
- **Dependency decision**：existing。沿用 audit-log、seat-tps 與 mods/live tick、fleet-identity-cache、config-path、dispatch-usage-report 的彙總邏輯、dispatch-usage-push 的匯出和 timer 模式。

## 3. File-structure map

| 檔案 | 責任 |
|---|---|
| `scripts/lib/usage-day.js`（新） | 唯一的 schema 和寫入點。<br>• **離線席位解析** `seatKey(env, sessionId)`，依序取：`AUTOPILOT_FLEET_ADDRESS`、`FLEET_ADDRESS`、`FLEET_MEMBER`、`FLEET_SEAT` 的 member 段（同 `seatOf`）；再來是 `fleet-identity-cache.js` 依 session_id 唯讀查詢，零 spawn；都沒有就用 `session-<sid 前 12 碼>`；連 sid 也沒有就是 `unattributed`。結果只收 `[a-z0-9-]{1,64}`，其他一律視為 `unattributed`，防止路徑穿越。<br>• **日誌**：`<state-dir>/usage-day/<seat-key>/<YYYY-MM-DD>.jsonl`，每行 `{k, n}`，`k` 必須在允許清單或 pattern 內。開檔用 `O_APPEND\|O_NONBLOCK`，並先確認 `fstatSync(fd).isFile()`。不合併、不改寫，讀的人自己加總。<br>• 每席每天第一次寫入時，加一行 `{k:'observed', n:1, harness:'claude'}`，作為覆蓋證明。<br>• 每天第一次寫 session 時，記一行 `{k:'session', sid12}`，供 (a) 的對照使用；sid12 是 session id 的前 12 碼，不是內容。<br>• **共用讀取器** `readSeatDay(seat, date)`：合併日誌計數，再加上帳本計數（依 seat 或 sid12 歸屬，`run_id` 去重，邏輯抽自 dispatch-usage-report）。即時推送和週匯出都用它。 |
| `hooks/audit-log.js` | PostToolUse 支線，加一個 `try` 區塊，fail-open：<br>• `tool_name === 'Skill'`：先去掉 plugin 前綴，記 `skill:<名單名>`；<br>• `tool_name` 是 `Agent` 或 `Task`：記 `subagents`。<br>seat 用 payload 的 `session_id` 解析。可用 `AUTOPILOT_USAGE_DAY=off` 關閉。 |
| `hooks/_shared/hook-log.js` | `recordStat` 遇到 PreToolUse 或 PostToolUse 的 block 或 deny 時，記一筆 `gate_block:<hook>`。session 取自 `CLAUDE_CODE_SESSION_ID`，取不到就記到 `unattributed`。allow 不另寫，因為 allow 太頻繁，週報不需要。 |
| `hooks/stop-aggregator-lib.js` | 最終決定是 block 時，用 `payload.session_id` 記 `gate_block:<最終擋下的 stem>`。 |
| `scripts/stage-advance.js` | 節點真正轉換（from ≠ to）寫入成功後，記 `node:<節點名>`。節點名取自 stage-graph 的固定名單。只是標註、或粗略更新同一節點，都不算。 |
| `scripts/lib/dispatch-usage.js` | `requester.member` 用 `seatKey` 補上，只限新資料。 |
| `scripts/usage-day-push.js`（新） | 用 `readSeatDay(今天)` 投影成 16 個 key，執行 `fleet metrics put seat.ap_usage_day … --window-s 86400`，1 秒逾時。由 mods/live 的 tick 每 15 分鐘在背景啟動一次，和 seat-tps 同一路，用 session 本身的身分。 |
| `scripts/usage-week-export.js`（新） | 每台主機的 systemd timer 在**週一 UTC 00:30** 執行，零 LLM。<br>• 範圍：剛結束的 UTC 週（週一到週日）。<br>• 對每個 seat-key 跑 `readSeatDay` 7 次。<br>• 成本：config-path 登記的成本帳本依 member 歸席，另計未知價格的筆數。<br>• bundle：`{schema:'usage-week-bundle/1', host, week, exported_at, seats:{…}}`，chmod 0644 後 `fleet upload`。<br>• 寄送：`fleet send` 給 `AUTOPILOT_USAGE_PUSH_TO`（資料席），內文一行 `[usage-week] <host> <week> ref=<sha>`，同 dispatch-usage-push 的寫法。<br>• 失敗時在 30 分鐘後重試一次。 |
| `scripts/usage-week-report.js`（新） | 兩個子指令：<br>• `add --ref <sha>`：資料席收到 `[usage-week]` 訊息時執行，把 ref 存進 `<state-dir>/usage-week/<week>/refs.txt`，這一步是確定性的指令，不需要判斷；<br>• `build --week <W>`：由資料主機的 timer 在**週一 UTC 06:00** 執行。依 refs.txt 逐一 `fleet fetch` 並驗 sha256。同一個 (seat, date) 有多筆時，取 `exported_at` 較新的那筆。對照名冊 `AUTOPILOT_USAGE_ROSTER`，標出缺席和未覆蓋的席，產生 Markdown 和 JSON，再 `fleet send --attach` 給 `AUTOPILOT_USAGE_REPORT_TO`（PM）。build 失敗時，07:00 重試一次。 |
| `scripts/systemd/usage-week-{export,report}.{service,timer}`（新） | 照 dispatch-usage-push 的單元寫法。安裝由 hangar 照既有流程處理，不在本計畫內。 |
| 文件和閘門 | 要同步更新的檔案：<br>• `scripts/lib/config-keys.json` 和 `docs/guide/settings-reference.md`：加入 `AUTOPILOT_USAGE_DAY`、`AUTOPILOT_USAGE_ROSTER`、`AUTOPILOT_USAGE_REPORT_TO`；<br>• `docs/dev/scripts-index.md`：加入三支新腳本。<br>沒有新 hook，hook-inventory 不變。 |

`seat.ap_usage_day` 的 16 個 key（即時投影，週報用日誌的完整 key）：

`dev_flow, finish_flow, quality_pipeline, hetero_review, skill_other, subagents, stage_nodes, gate_block, dispatch, dispatch_author, plan_review, code_review, usd_dispatch, usd_unknown, zero_residue_false, write_errors`

- 有 5 個 key 來自帳本，透過共用讀取器取得：`dispatch`、`dispatch_author`、`plan_review`、`code_review`、`usd_dispatch`。
- `usd_unknown` 是價格未知的筆數。
- `zero_residue_false` 在 01M9BD3C4R 的 residue.json 上線前，一律是 null。
- 16 個 key 已全部分配；之後要加 key，就替換掉 `skill_other`。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | timeout 180 node --test scripts/lib/usage-day.test.js hooks/tests/audit-log-usage-day.test.js scripts/lib/dispatch-usage.test.js && timeout 60 node scripts/check-no-new-node-hotpath.js && timeout 60 node scripts/check-hook-inventory.js --check | no | 日誌、解析器和計數點（audit-log、recordStat、Stop 最終決定、stage-advance、帳本 member） |
| P2 | S | P1 | timeout 120 node --test scripts/usage-day-push.test.js | no | seat.ap_usage_day 推送（mods/live tick、帳本欄、null、假 fleet） |
| P3 | M | P1 | timeout 180 node --test scripts/usage-week-export.test.js scripts/usage-week-report.test.js && timeout 60 node scripts/check-config-docs.js | no | 週匯出和週報（去重、缺席與未覆蓋、交件、重試） |
<!-- /phases -->

## 5. Test / validation

- **隱私（每一層各自的 schema）**：
  - 準備五個不同的祕密標記，分別放進技能參數、Bash 指令、檔案路徑、Agent prompt 和 description、guard reason；
  - 再在 `FLEET_ADDRESS` 和 session_id 注入 `../secret` 與控制字元；
  - 檢查範圍：日誌原始行、bundle、metric 參數、週報 JSON 和 Markdown、錯誤路徑的 stderr。這些地方都不能出現任何標記，而且都要通過各自的 schema；
  - 負對照：多塞一個 key、塞一個字串計數、或 seat-key 帶 `/`，都必須轉紅。
- **確實有數到**：用 hooks.json 註冊的確切 PostToolUse 指令餵一個 Skill payload，日誌要剛好多一筆。負對照：拿掉 audit-log 支線就轉紅。
- **計數正確**：
  - 兩個行程各寫 1000 行，總數要是 2000；
  - 跨 UTC 午夜的寫入要分到兩個檔；
  - 帳本同一個 `run_id` 出現多列，只算一次；
  - member 是 null 但 sid12 對得上的列，要歸到對的席；
  - Stop 成員各自 block 但聚合器最終釋放的，不算。
- **週報**：fixture 放兩台主機、三席：
  - 一席缺一天；
  - 一台主機重送 bundle；
  - 一席是 codex（沒有 observed 行）；
  - 結果要標出缺席和未覆蓋，數字不能翻倍，未覆蓋的席不能出現在「從未用過」。
- **即時推送**：用假 fleet 跑一席「只有派工、沒有技能事件」的情境，送出的值要和帳本一致；null 原樣送出；參數是 `--window-s 86400`。
- **延遲**：見 KR4，每種 payload 各跑 200 次。
- **失敗放行**：日誌目錄唯讀、是 FIFO、ENOSPC 三種情況下，hook 都要 exit 0，而且沒有任何 fleet 呼叫。
- **真實驗收**：
  - KR1：上線後讀一次 hub；
  - KR3：第一個真實週一收到週報後，用 seat-closeout-counts 跑本席同一週的逐字稿比對，差距寫進驗收。由本席執行。

## 6. Risks + inversion

- **「從未用過」被誤判**：沒有 observed 行的日子算「未覆蓋」，不算 0。codex 和其他 harness 目前沒有 PostToolUse 收集器，週報把它們列為未覆蓋。「從未用過」只在有覆蓋的席之間計算。
- **歸席錯誤**：
  - 不同主機可能有同名 member，所以 bundle 的鍵是 host + seat-key，週報也照這樣分列；
  - 未歸席和 `unattributed` 另外列出，不併到任何一席。
- **閘門低估**：native fleet-hookq 的決定不計。週報表頭寫明「只含 JS 閘門與 Stop 最終決定」。
- **write_errors 低估**：計數存在行程內，行程結束後就沒了。下一次成功寫入時會補一行，但如果之後一直沒有成功寫入，或行程先結束，就會漏掉。這是已知限制；週報只當它是下限。
- **週一有主機離線**：該主機的 bundle 會缺，週報標出來，不補估。每週只匯出固定的 7 天。
- **日誌保存**：匯出成功後，刪掉 35 天前的日誌。這是 tier 0：只是可以重建的計數。

## 7. Out of scope

- courier 端的長期保留。
- native fleet-hookq 閘門的計數（屬於 fleet 端，要時另開單）。
- codex 和其他 harness 的收集器。
- PM 席的加權 token 成本。
- systemd 單元的安裝（hangar 照既有流程處理）。

## 8. Open questions

無。

## 9. R1 審查對照（R0 對照見前一版 aa8e5e82e9）

| 發現 | 處理 |
|---|---|
| 加進 CHAIN_MEMBERS 不會執行，加進 hooks.json 又違反閘門（neon 1、astra 1） | 改成 `hooks/audit-log.js` 內的支線，不動 member 清單和 hooks.json；KR4 和 §5 改用確切指令驗證「確實有數到」 |
| 帳本 requester.member 是 null（neon 2、astra 9） | 修 dispatch-usage.js 補 member；舊資料用 sid12 對照；有 5 個帳本 key 走共用讀取器 |
| 離線解析引錯 helper；recordStat 沒有 session（neon 3、astra 5） | 改用 seatOf 加 fleet-identity-cache 的鏈；recordStat 用 env session，拿不到就記 unattributed；主機加 seat 當鍵 |
| Stop 觸發推送會多一個程序，也保證不了新鮮度（astra 2、neon 9） | 改由 mods/live tick 推送，和 seat-tps 同一路 |
| 週一收集的路徑不完整（astra 3、neon 7） | 週一 00:30 匯出，資料席 add ref，06:00 build，07:00 重試；收件人和名冊都有設定鍵 |
| 隱私 schema 跟 USD 和字串欄位矛盾（astra 4、neon 4） | 每種產出各有 schema；USD 是非負數字或 null；字串欄位限列舉或 pattern |
| recordStat 不等於真的擋下（astra 6、neon 5） | 改看 Stop 最終決定；native 的不計並寫明 |
| 週報沒有流程節點；stage-advance 的語意（astra 7、neon 10） | KR3 加節點排名；只算 from ≠ to 的轉換 |
| 沒有觀測被當成從未使用（astra 8） | 加 observed 行；沒有的算未覆蓋 |
| 成本少算，或把未知價格當成已定價（astra 10、neon 6） | 讀登記的所有帳本，依 member 歸席；未知價格另計 |
| gate_allow 的 I/O 說法錯（neon 8） | 拿掉 gate_allow |
| write_errors 會消失（astra 11、neon 11） | 列為已知限制，週報當下限 |
| 依賴 seat-closeout-counts（astra 12） | 已在 1f04c3e904 合併，比對同一個 UTC 週 |
| spawn lint 和接線（neon 9） | 不從 hook spawn，lint 不適用 |
| seat-key 要淨化（neon 12） | 只接受 `[a-z0-9-]{1,64}`，§5 加穿越注入測試 |
