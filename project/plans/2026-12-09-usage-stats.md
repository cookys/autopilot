# autopilot 用量統計上 fleet bus，加每週報表（01M9BD3RJ1）

Fleet-Task: 01M9BD3RJ1M44G93897KYES7WP
狀態：計畫 R1（R0 兩席皆 NOT-READY：astra 9 條、neon 12 條；本版逐條回應，對照見 §9）

## 0. Context / thesis

PM 每週想看三件事，用來決定怎麼改技能：

- 哪些技能和流程節點真的有人在用；
- 花了多少；
- 閘門擋下了什麼。

實際數據：01M9BBWQRG 讀逐字稿數出本席 7 天 finish-flow 0 次、dispatch_hetero 153 次。那是一次性的，不能每週重跑。

介面依 fleet 席的回覆（01M9BD4DP5）：

- **即時**：一個 seat metric `seat.ap_usage_day`，最多 16 個 key，值是數字或 null，`window_s` 86400。courier 只留 30 分鐘，hub 只留最新一筆。它只放「今天到目前為止」的粗計數，不承擔週報。
- **週報歷史**：每席寫自己的日誌（只有計數），每週由各主機零 LLM 的排程匯出，資料席彙總成一頁交 PM。

## 0.5 既有計畫盤點

- **盤點範圍**：現有的用量和成本零件：
  - `scripts/lib/dispatch-usage.js` 帳本 `dispatch-usage-YYYYMM.jsonl`：每筆派工一列，`run_id` 去重（最後一列為準），帶 `requester.member`／`requester.session_id`、`role`（author／implementer／reviewer／plan-review）、token 和 `usd`。
  - `scripts/dispatch-usage-report.js`、`scripts/dispatch-usage-push.sh` 和 systemd 單元：主機層級、7 天滾動窗的彙總和推送，沒有分席、沒有分日。
  - `hooks/_shared/hook-log.js` 的 `recordStat` 寫 `guard-stats.jsonl`：每次 guard 執行的 hook 名、結果、秒數，**沒有席位欄**。
  - `hooks/cost-tracker.js` 寫 `costs/<profile>.jsonl`（每 session 的 token 和估算金額），`scripts/cost-digest.js` 讀它。
  - `scripts/pm-seat-cost-metrics.js`：讀逐字稿算 PM 席的加權 token，不是跨席 USD，也不適合常態收集（要讀 `~/.claude`）。
  - `scripts/seat-tps.js`：已有 `fleet metrics put` 的寫法（1 秒逾時、throttled 丟棄、null 編碼），由 session 內呼叫。
  - `scripts/stage-advance.js`：流程節點真正寫入的地方。
  - `scripts/seat-closeout-counts.js`：01M9BBWQRG 的一次性逐字稿計數器。
- **重疊群組與裁決**：
  - (a) 派工次數、USD：**唯一來源是 dispatch-usage 帳本**，依 `run_id` 去重、依 `requester` 歸席、依 `started_at` 的 UTC 日分日。hook 不另數派工，也不讀主機層級的 7 天推送。
  - (b) 閘門結果：在 `recordStat` 同一處，額外往本席日誌記一行 `{gate:<hook 名>, result}`。`guard-stats.jsonl` 照舊不動。
  - (c) 技能使用：PostToolUse 計數（只算實際執行完的呼叫）。流程節點：`stage-advance.js` 寫入成功後計數。
  - (d) session 成本：讀 `costs/<profile>.jsonl`，依 session 歸席。
- **seat-closeout-counts.js**：照 PM 01M9BDB6KV 照現版合併，當作常態計數的校對基準。上線第一週，用它對本席同一週的逐字稿跑一次，兩邊數字差距寫進驗收。

## 1. Problem

技能用量沒有常態紀錄。閘門擋下數散在各主機的 guard-stats，而且分不出是哪一席。派工量只有主機層級的 7 天推送。PM 沒有一張週表可以看。

## 2. KRs

- **KR1**：活席的 `seat.ap_usage_day` 在 hub 看得到，而且新鮮度不超過 1 小時（`fleet metrics fleet seat.ap_usage_day` 列出三台主機的活席，`at` 在 1 小時內）。
- **KR2**：日誌只含計數；隱私測試在每一層都用結構斷言證明這點。每一層指日誌、匯出 bundle、metric 值和週報 JSON；結構斷言指 key 只能在允許清單內，值只能是非負整數或 null。
- **KR3**：週報每週二 UTC 08:00 前送到 PM，是一頁 Markdown，附 JSON。內容：
  - 三個清單：最常用的技能、從未用過的技能、擋下最多的閘門；
  - 各席 7 天合計；
  - 派工 USD 和 session 估算 USD，未知價格的筆數另列；
  - 缺哪幾席（對照名冊）。
- **KR4**：計數不新增任何 node 程序。量測方式：用合成 payload 量 PostToolUse 鏈的 p95，計數開和關各量一次，增量 ≤ 3 ms。四種 payload：Skill、Agent、Task、一般 Bash。寫入失敗一律放行。

## 2.5 Global Constraints

- 只記計數，不記內容。技能名只接受 `skills/*/SKILL.md` 的固定名單，名單外一律記成 `other`。閘門名只接受 hook 檔名（固定名單）。參數、指令、路徑、prompt、reason 文字一律不寫。
- hook 不連 hub，只寫本機日誌。推送由 Stop hook 背景執行（detached、`stdio: 'ignore'`、`unref()`），失敗就放行。
- 常態收集不讀 `~/.claude` 的逐字稿。
- 日期一律用 UTC，和 guard-stats、dispatch-usage 帳本一致。
- 測試用沙箱 HOME，fleet 用假的執行檔。Node ≥ 20，只用內建模組。
- 不新增任何 `hooks/*.js`，也不在 hooks.json 新增 node 項目（`check-no-new-node-hotpath.js` 是 shrink-only）。

## 2.6 Change-policy decisions

- **Compatibility impact**：internal-only。新增 lib、腳本、systemd 單元和 metric 名稱。既有的 PostToolUse 鏈多一個成員。
- **Dependency decision**：existing。沿用的元件：
  - post-tool-chain worker
  - state-dir
  - seat-tps 的 metrics 寫法
  - dispatch-usage 帳本
  - dispatch-usage-push 的匯出和附件模式

## 3. File-structure map

| 檔案 | 責任 |
|---|---|
| `scripts/lib/usage-day.js`（新） | 唯一的 schema 來源。內容：允許的 key、技能名單（啟動時讀 `skills/*/SKILL.md` 的 name，快取）、閘門名單、`appendCount(seat, key, n)`、`readDay(seat, date)`。日誌路徑 `<state-dir>/usage-day/<seat-key>/<YYYY-MM-DD>.jsonl`，每行一個 `{k, n}`，用 `O_APPEND\|O_NONBLOCK` 開檔，並先檢查 `fstatSync(fd).isFile()`。**不做合併、不改寫**：讀的人自己加總，前一天的檔案自然不再變動。state-dir 用 `scripts/lib/state-dir.js`。`seat-key` 依序取 `AUTOPILOT_FLEET_ADDRESS`、`FLEET_ADDRESS` 的 member 段，見 `hooks/_shared/fleet-seat.js` 的離線解析；都沒有時用 `session-<session_id 前 12 碼>`，週報另外標成「未綁席」。寫入失敗時只在行程內計數，下一次成功寫入時補一行 `write_errors`；在完全不能寫的情況下 `write_errors` 會少算，這點列為已知限制。 |
| `hooks/post-tool-chain-lib.js` | `CHAIN_MEMBERS` 加 `usage-day`，matcher 是 `Skill\|Agent\|Task`。Skill 計 `skill:<名單名>`，plugin 前綴 `autopilot:` 先去掉。Agent 和 Task 計 `subagents`。在既有 worker 內執行，不起程序；`AUTOPILOT_USAGE_DAY=off` 可關。 |
| `hooks/_shared/hook-log.js` | `recordStat` 在 `result` 是 block 或 deny 時，額外呼叫 `appendCount(seat, 'gate_block:<hook>')`。allow 只累加總數 `gate_allow`，不分閘門，以免每次都多一次 I/O。fail-open。 |
| `scripts/stage-advance.js` | 節點寫入成功後計 `node:<節點名>`，節點名取自 stage-graph 的固定名單。 |
| `scripts/usage-day-push.js`（新） | 讀今天的日誌，投影成 16 個 key，執行 `fleet metrics put seat.ap_usage_day … --window-s 86400`，1 秒逾時，throttled 就丟棄。由既有的 Stop 聚合器背景 spawn，同一席 15 分鐘內最多一次（用時間戳檔節流）。`hook-fleet-spawn-allowlist.json` 會補上這個 spawn 點。 |
| `scripts/usage-week-export.js`（新） | 每台主機的 systemd timer 每週二 UTC 02:00 執行，零 LLM。對這台主機上每個 seat-key，取上週一到週日共 7 個完成的 UTC 日，內容是日誌加總，加上從 dispatch-usage 帳本依 `run_id` 去重、依 requester 歸席的派工次數和 USD，再加上 `costs/<profile>.jsonl` 依 session 歸席的估算 USD。輸出 bundle `{schema, host, week, seats:{<seat>:{<date>:{counts…}}}}`，先 chmod 0644，再 `fleet upload` 並 `fleet send --attach` 給 `AUTOPILOT_USAGE_PUSH_TO`（資料席）。訊息第一行固定是 `[usage-week] <host> <week>`。 |
| `scripts/usage-week-report.js`（新） | 資料席收到 bundle 後，在週二 UTC 06:00 執行一次（同一回合處理已到的全部 ref）。fetch 時驗 sha256；依 (seat, date) 去重，同一鍵以 bundle 內 `exported_at` 較新的為準。對照名冊 `AUTOPILOT_USAGE_ROSTER`（JSON，列出預期席位）標出缺席，接著產生 Markdown 和 JSON，用 `fleet send --attach` 給 PM。 |
| `scripts/systemd/usage-week-export.{service,timer}`（新） | 照 dispatch-usage-push 的單元寫法。 |
| 文件和閘門 | 要同步更新的檔案：<br>• `scripts/lib/config-keys.json` 和 `docs/guide/settings-reference.md`：新增 `AUTOPILOT_USAGE_DAY`、`AUTOPILOT_USAGE_ROSTER`。<br>• hook 清單：`check-hook-inventory.js --check` 涉及的各檔，這次只多一個鏈成員，沒有新 hook。<br>• `docs/dev/scripts-index.md`：登記三支新腳本。 |

`seat.ap_usage_day` 的 16 個 key 是即時投影；週報用的是日誌的完整 key：

`dev_flow, finish_flow, quality_pipeline, hetero_review, plan_review, code_review, dispatch, dispatch_author, subagents, gate_block, gate_allow, skill_other, stage_nodes, usd_dispatch, zero_residue_false, write_errors`

- `plan_review` 和 `code_review` 不是技能，來源是 dispatch-usage 帳本的 `role`（`plan-review`、`reviewer`）。
- `dispatch` 和 `dispatch_author` 也只從帳本來，hook 不數。
- `zero_residue_false` 在 01M9BD3C4R 的 residue.json 上線前填 null。
- R0 的 `bypass` 欄找不到可靠來源，這版刪除；`merge_no_receipt_block` 併入 `gate_block`，用閘門名區分。
- 16 個 key 全部有分配，沒有保留欄；要加新 key 時，替換 `skill_other`。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | timeout 180 node --test scripts/lib/usage-day.test.js hooks/tests/post-tool-chain-usage-day.test.js && timeout 60 node scripts/check-no-new-node-hotpath.js | no | 日誌與計數點（鏈成員、recordStat、stage-advance；隱私、失敗放行、延遲） |
| P2 | S | P1 | timeout 120 node --test scripts/usage-day-push.test.js && timeout 60 node scripts/check-hook-fleet-spawns.js | no | seat.ap_usage_day 推送（Stop 背景、節流、null、假 fleet） |
| P3 | M | P1 | timeout 180 node --test scripts/usage-week-export.test.js scripts/usage-week-report.test.js && timeout 60 node scripts/check-config-docs.js && timeout 60 node scripts/check-hook-inventory.js --check | no | 週匯出與週報（去重、缺席、交件） |
<!-- /phases -->

## 5. Test / validation

- **隱私（每一層）**：用四個不同的祕密標記，分別放在技能參數、Bash 指令、檔案路徑、Agent prompt 和 description 裡。
  - 檢查範圍：日誌原始行、匯出 bundle、metric 參數、週報 JSON 和 Markdown、錯誤路徑的 stderr。
  - 斷言 1：上述各處都不含任何一個標記。
  - 斷言 2：結構斷言，key 只能在允許清單內，值只能是非負整數或 null。
  - 負對照：注入一個多餘的 key，或一個字串值，結構斷言要轉紅。
- **計數正確**：
  - 兩個行程各寫 1000 行到同一席、同一日，加總要等於 2000。
  - 跨 UTC 午夜的寫入要落在兩個檔案。
  - 匯出時同一個 `run_id` 出現多列，只算一次。
  - 兩席 fixture，其中一席缺一天、另一席重送一次 bundle：週報要標出缺席，數字不能翻倍。
- **負對照**：
  - 拿掉 Skill 前綴去除，`autopilot:quality-pipeline` 會落到 `skill_other`，測試要轉紅。
  - 拿掉 run_id 去重，派工數會翻倍，測試要轉紅。
- **延遲**：用合成 payload（Skill、Agent、Task、一般 Bash）呼叫 `post-tool-chain.js`，各跑 200 次，比較計數開與關的 p95 差。不用 hook-latency，因為它只跑 Read，量不到這個鏈。
- **失敗放行**：日誌目錄改成唯讀、改成 FIFO、磁碟滿（用 ENOSPC 注入）。三種情況下 hook 都要 exit 0，而且 fleet 呼叫次數是 0。
- **推送**：用假 fleet 檢查三件事：metric 名稱完全一致、null 照原樣送出、`--window-s 86400`。
- **真實驗收**：
  - KR1：上線後讀一次 hub。
  - KR3：第一個真實週二收到週報後，用 seat-closeout-counts 跑本席同一週的逐字稿，比對兩邊的 skill 和 subagents 數，差距寫進驗收。由本席執行。

## 6. Risks + inversion

- **計數誤差**：只做 append，不合併、不改寫，所以沒有讀改寫競爭。各席分目錄，不會混。
- **拖慢每一回合**：放在既有 worker 鏈內，不起程序。allow 只累加總數，以減少 I/O。
- **隱私外洩**：名單外的名字一律記成 `other`；schema 拒收字串值；每一層都做結構斷言。
- **週二收集時有主機離線**：該主機的 bundle 缺席，週報對照名冊標出來，不補估。下週的匯出會帶上週缺的日子嗎？不會；每週只匯出固定的 7 天，缺了就是缺。
- **未綁席的 session**：以 session 為鍵獨立計數，週報另列，不併進任何一席。
- **日誌保存**：匯出完成後刪除 35 天以前的日誌（tier 0，可重建的計數）。

## 7. Out of scope

- courier 端的長期保留（fleet 席說那是 fleet 端的改動，需要時另開單）。
- PM 席的加權 token 成本（pm-seat-cost-metrics 照舊負責；週報只放 USD）。
- 逐字稿回補歷史週。

## 8. Open questions

無。

## 9. R0 審查對照

| 發現 | 處理 |
|---|---|
| 新 hook 檔違反 hot-path shrink-only；node 啟動 p95 約 31 ms（astra 5、neon 1） | 改成 post-tool-chain 成員，不新增 hook 檔或 node 項目；KR4 改量增量 |
| 日檔不分席；guard-stats 沒有席位欄；dispatch 報表是主機層級（neon 2、astra 4） | 日誌分席目錄；閘門在 recordStat 同點寫進本席日誌；派工從帳本依 requester 歸席、依 run_id 去重 |
| 缺「花了多少」；三個清單無法從 16 欄推出（neon 3、astra 3） | 週報 USD 來源是 dispatch-usage 帳本加 costs/；日誌記完整的技能和閘門名，16 欄只是即時投影 |
| 週一收集用 dispatch 會叫醒所有 LLM 席、規格不明（neon 4、astra 9） | 改成零 LLM 的 timer 匯出，用 upload 加 send attach，只由資料席彙總一次；定義時間、名冊、去重和 0644 |
| key 自相矛盾（dispatch 重複計、plan_review 和 code_review 不是技能、qp 名稱、Task 漏掉、bypass 沒有來源）（neon 5） | 見 §3 的 key 說明 |
| hook-latency 量不到（neon 6、astra 5） | 改用合成 payload 量鏈的增量 |
| Stop spawn 沒有接線、O_APPEND 和日檔的合併矛盾、write_errors 悖論、PreToolUse 會數到被擋的呼叫（neon 7、astra 2、6） | 由 Stop 聚合器 detached spawn，加進 allowlist；不合併；write_errors 列為已知限制；改用 PostToolUse，只數實際完成的呼叫 |
| 隱私測試太弱（neon 8、astra 7） | §5 各層加結構斷言、四個標記、負對照 |
| 漏了既有元件和閘門（neon 9、10） | 沿用 seat-tps、dispatch-usage、state-dir；讀 stdin 照 hook 慣例；把 config 和 inventory 閘門列進驗收 |
| 16 欄沒有保留欄（neon 11） | 寫清楚：全部分配，要加新 key 就替換 skill_other |
| 用零 LLM 推送模式（neon 12） | 採用 |
| 推送沒有每日保證（astra 8） | KR1 改成新鮮度 1 小時，只在有活動的席要求；週報不依賴 metric |
