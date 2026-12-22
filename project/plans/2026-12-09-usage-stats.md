# autopilot 用量週報 v1（01M9BD3RJ1）

Fleet-Task: 01M9BD3RJ1M44G93897KYES7WP

狀態：v1 計畫。
- R0–R2 是完整版（hook 計數加即時 metric），三輪審查兩席都判 NOT-READY。
- PM 01M9BHS8EA 裁定縮成 v1 週報，完整版不再審。R2 全文留在本檔的 git 歷史。
- v1 由 astra 審一輪（v1-r1：NOT-READY，5 Major 1 Minor，本版逐條修，見 §9），通過就做。

## 0. 要回答什麼

PM 每週看一頁，裡面三張表。每個數字旁標「實測」或「數不到」：

1. **哪些技能和流程節點有人用**：列出全部技能（含 0 次的），以及流程節點的轉換次數。
2. **各席、各引擎的 token**：只報 token 數，依模型分。不換算金額。沒有定價的模型，不准用退路費率寫出錢。
3. **閘門擋了幾次**：以主機為單位，分不到席就不分。

## 1. 不做（v2，記 backlog，不排期）

v2 的內容：按席分的閘門數字；即時 metric（`seat.*`）；成本歸席與金額。PM 看過 v1 兩週的報表，再決定做不做。

v1 不改任何 hook，也不在 hook 熱路徑上開 hub 連線。

## 2. 資料來源（全是現成的，只讀）

| 表 | 來源 | 粒度 | 標記規則 |
|---|---|---|---|
| 1 技能 | 本機 `~/.claude/projects/<dir>/**/*.jsonl` 裡的 `Skill` tool_use，計 `input.skill`（去掉 `plugin:` 前綴） | session 目錄 → 席（§3） | 讀到檔就是實測；目錄不存在或讀不到，標數不到 |
| 1 節點 | 同上，取 `stage-advance.js` 那次 Bash 呼叫的 tool_result：輸出是 JSON 且 `allowed:true`、`from` ≠ `to`，才算一次轉換，計在 `to` 名下。遭拒、同節點更新、`--coarse`、`--resume-from` 都不算轉換 | 同上 | 有結果可解析：實測。有呼叫但結果缺失或不是 JSON：該呼叫計入「節點數不到」筆數 |
| 2 席的 token | 同上，取 assistant 訊息的 `message.model` 與 `message.usage`（input、output、cache_read、cache_creation），依 `message.id` 去重 | 席 × 引擎（claude）× 模型 | 實測；`<synthetic>` 和沒有 usage 的列另計筆數。**跨來源去重**：某個 session id 等於帳本某列的 `provider_session_id` 時，只計一份：帳本該 run 的最後一列有 token 就用帳本，transcript 不計；帳本 token 全是 null 就用 transcript 的實測值，帳本那列不計 |
| 2 派工引擎的 token | `dispatch-usage-YYYYMM.jsonl`（同一個 `run_id` 取最後一列），依實際服務的 `served_by.runner`／`served_by.model` 分（缺值才用請求的 runner／model） | 主機；`requester.session_id` 對得到 §3 的席就歸席，對不到的列為「未歸席」 | 帳本有 token 就是實測；token 為 null 標數不到 |
| 3 閘門 | `guard-stats.jsonl`（`hook-log.js` 的 `statsPath`），取 `result=block`，依 hook 分。JS guard 和 native fleet-hookq daemon（`record_stat`）都寫同一份檔 | 主機（該 OS 使用者） | 讀到檔就是實測（含 native）；缺檔或讀不到標數不到 |

**統計範圍**：剛結束的那個 UTC 週，從週一 00:00 到下週一 00:00，含起點、不含終點。各來源的時間欄不同，各取各的，再套同一個區間：

- transcript：`timestamp`（ISO）；
- guard-stats：`at`（ISO）；
- 派工帳本：沿用 `dispatch-usage-report.js` 的順序，先每個 `run_id` 取最後一列，再取 `started_at`（epoch 秒），缺值才用 `ended_at`。

沒有時間的列不計入，只記筆數。**缺檔和實測零次要分開**：`readStats` 遇到缺檔會回空陣列，所以 collect 先自己檢查檔案在不在，缺檔標「數不到（缺檔）」，不寫 0。

**零次列**：技能名單在執行時動態列舉 repo 的 `skills/*/SKILL.md`，再加上本週有讀到、但不在名單上的名字（例如別的 plugin 的技能）；節點名單取 stage graph 的 `node_ids`（`scripts/stage-graph.js`）。兩者 0 次的都會列出來。

## 3. 席的歸屬

匯出時查兩個現成的來源（`fleet directory --local` 不能加 `--json`，CLI 會拒絕）：

1. `fleet peers --json`，用 `scripts/lib/fleet-peers.js` 解析，取本 courier 各列的 `member` 與 `sub`（Claude session id）。jsonl 檔名的 session id 等於某席的 `sub`，就歸那一席。
   子代理檔 `<session-id>/subagents/agent-<id>.jsonl` 不拿自己的檔名比，一律繼承父目錄 `<session-id>` 的歸屬。
2. 對不上的 session，再看 `fleet directory --local` 純文字輸出每列的 `project=` 欄，去對 session 目錄名（`-home-<user>-projects-<project>`）：
   - 一個專案只對到一席：歸那一席。
   - 一個專案對到多席，或一席都對不到：歸「主機／目錄名」，並標「歸席數不到」。

兩個指令都失敗時，整台主機的 session 都標「歸席數不到」，數字照樣計入主機合計。
- 派工子程序的暫存目錄（`-tmp-…`、`-fast-…-wt-…`）一律歸「主機／派工暫存」，不去猜是誰的。

## 4. 新檔

| 檔案 | 做什麼 |
|---|---|
| `scripts/usage-week-collect.js` | 零 LLM。<br>• 輸入：`--week <YYYY-Www>`（預設剛結束的週）、`--days N`（樣張用）、`--projects-dir`（預設 `~/.claude/projects`）、`--state-dir`、`--ledger-dir`、`--now`。<br>• 輸出一個 bundle JSON：`{schema:'usage-week-bundle/1', host, week, exported_at, seats:{<席或目錄>:{skills, nodes, tokens_by_model, flags}}, dispatch:{by_engine, unattributed}, gates:{by_hook, flag}}`。<br>• **只輸出計數和名字，不輸出任何訊息內文。** |
| `scripts/usage-week-export.sh` | 由主機排程呼叫。<br>• 收件地址 `AUTOPILOT_USAGE_PUSH_TO` 必須是完整 fleet 地址（`namespace/courier/member`），沒設或格式不對就 exit 非零、不送；unit 範本把它列為必填。<br>• 依序：跑 collect → `fleet upload` 上傳 bundle → `fleet send --attach <ref>` 給 `AUTOPILOT_USAGE_PUSH_TO`。<br>• 訊息內文只寫一行 `[usage-week] <host> <week>`。**ref 走附件，不放內文**：完整的 64 位 hex 放在內文會被當成機密擋下。<br>• 失敗時，30 分鐘後重試一次；第二次再失敗就 exit 非零，並在本機 log 寫一行。 |
| `scripts/usage-week-report.js` | 三個子指令，共用同一個收件夾 `<state-dir>/usage-week/<W>/`：<br>• `add --ref <sha>`：資料席收到 `[usage-week]` 附件時執行。自己 `fleet fetch`（會驗 sha），檢查 schema 和 week，存成 `<host>.json`；同一主機再到件，`exported_at` 較新才覆蓋。只收件，不送任何東西。<br>• `missing --week <W>`：讀同一個收件夾，對照名冊 `AUTOPILOT_USAGE_ROSTER`（主機清單），列出還沒交件的主機。<br>• `build --week <W> [--send]`：讀同一個收件夾，產生一頁 Markdown（三張表，缺件主機標「缺件」）和一份 JSON；`--send` 時 `fleet send --attach` 給 PM，並在收件夾寫 `sent` 標記，同一週只送一次。加 `--sample --bundle <file>…` 時直接讀給定的檔案，範圍可以不完整，標成樣張。 |
| 三支各自的測試 | 用假資料，至少涵蓋：<br>• 同一個專案對到兩席；<br>• `<synthetic>` 模型；<br>• 同一個 `message.id` 重複出現；<br>• 列的時間戳正好落在週界上；<br>• 帳本的 token 是 null；<br>• guard-stats 裡有損壞的行；<br>• 名冊上缺一台主機；<br>• 整份 bundle 全都讀不到。 |

## 5. 觸發（由機器做，不靠人記得）

- **各主機**：週一 00:30 UTC，用 systemd user timer 跑 `usage-week-export.sh`。timer 的安裝交給 infra-repo，走它既有的每日排程流程（同 01M97NTZ8X）。本計畫只提供腳本，以及放在 `docs/guide/usage-week.md` 的 unit 範本。
- **資料席**：`AUTOPILOT_USAGE_PUSH_TO` 設為本席的完整地址（`<namespace>/<資料主機 courier>/autopilot--claude`，部署時填），沒有預設值。附件到達時，courier 會叫醒本席，本席只跑一個確定性的指令 `usage-week-report.js add --ref <sha>`，只收件。
- **送 PM，一週一份**：資料主機 06:00 UTC 的 timer 跑 `build --week <W> --send`。收齊與否都在這時送出唯一的一份；缺件主機在表上標「缺件」，訊息內文一行寫三張表各自的總數和缺件主機名。06:00 之後才到的件只入收件夾，不自動重送；要補送由 PM 決定。

**權限前提**：collect 讀的是本機、自己這個 OS 使用者的 session 目錄，而且只輸出計數。這和 01M9BC0FXT 授權各席自己跑的 seat-closeout-counts 是同一類。

**替代做法**：如果 PM 認為「主機排程代席讀取」不算「席自己跑」，就改成由 courier 在週一叫醒各席，各席自己跑同一支腳本，其他都不變。

## 6. 驗收

1. **樣張（下週一之前）**：今晚對建置主機現有的六席，跑 `collect --days 7` 和 `build --sample`，交一頁樣張給 PM 看格式。樣張要逐席列出：已歸席，或「歸席數不到」。
2. **第一份正式週報**：2026-12-14 週一，由 timer 觸發，不靠人手動跑。
3. **反向探測**：在名冊放一台不存在的主機。`missing` 要報出它，06:00 的報表上要標「缺件」。
4. **收件測試**：兩台主機先後到件（同一台到兩次，取較新的）、一台缺件，`build --send` 只送出一份，再跑一次不重送。
5. **每個數字都要標實測或數不到**。「全都讀不到」的 bundle，產出的報表上不能出現沒有標記的 0。

## 7. 任務與驗證

| 節點 | 大小 | 驗證 |
|---|---|---|
| P1 collect + 測試 | S | `timeout 120 node --test scripts/usage-week-collect.test.js` |
| P2 export、report + 測試 | S | `timeout 120 node --test scripts/usage-week-report.test.js && timeout 60 bash hooks/tests/usage-week-export.test.sh` |
| P3 文件、inventory、codex 鏡像 | XS | `timeout 60 bash scripts/sync-codex-plugin-skills.sh --check` |
| P4 樣張交 PM | XS | 一頁 Markdown 交給 PM |

實作派 astra（`dispatch-hetero --no-campaign`），本席只負責審查與合併。

```yaml
scope:
  - { id: usage-week, repo: autopilot, paths: [scripts/usage-week-collect.js, scripts/usage-week-collect.test.js, scripts/usage-week-export.sh, hooks/tests/usage-week-export.test.sh, scripts/usage-week-report.js, scripts/usage-week-report.test.js, docs/guide/usage-week.md, docs/scripts-inventory.md, docs/dev/scripts-index.md, scripts/sync-codex-plugin-skills.sh, platforms/codex/plugin/scripts/sync-codex-plugin-skills.sh, scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/config-keys.json, docs/guide/settings-reference.md] }
```

## 8. 已知限制

- **席的歸屬靠「專案對應到席」**。同一個專案有兩席時歸不到席，報表會照實標出。
- **子代理的 jsonl 放在 session 目錄的下一層**。collect 會遞迴讀，所以數到的會比 seat-closeout-counts 多（後者只讀第一層）。
- **token 的來源只有兩個**：Claude 的 transcript 和派工帳本。codex、agy 等引擎自己的 session 檔，v1 不讀。

## 9. v1-r1 審查對照（astra）

| 發現 | 本版處理 |
|---|---|
| 1 週界只寫 `timestamp`，帳本和 guard-stats 的時間欄不同；缺檔會被當成 0 | §2 各來源各取時間欄，帳本沿用 dispatch-usage-report 的順序；缺檔標「數不到（缺檔）」 |
| 2 `fleet directory --local --json` 不能合用 | §3 改用 `fleet peers --json`（fleet-peers.js）的 `sub` 對 session，再退到 `directory --local` 純文字的 `project=` |
| 3 Claude 派工可能在 transcript 和帳本重算；模型取請求值會歸錯 | §2 用 `provider_session_id` 跨來源去重，帳本優先；引擎與模型取 `served_by` |
| 4 節點不能只看 Bash 參數；節點缺零次列 | §2 只計 tool_result `allowed:true` 且 from ≠ to；零次列取 stage graph 的 `node_ids` |
| 5 資料席收件夾、送 PM 的時點沒定 | §4 add／missing／build 共用 `<state-dir>/usage-week/<W>/`；§5 06:00 `build --send` 只送一份；§6 加收件測試 |
| 6 技能數寫 34，實際 32 | 改成動態列舉，不寫死數字 |

### v1-r2 審查對照（astra）

| 發現 | 本版處理 |
|---|---|
| 1 席名不是可解析的 fleet 地址 | §4、§5 收件地址必填完整地址，格式不對 exit 非零 |
| 2 帳本 token 為 null 時捨棄 transcript 會丟實測值 | §2 去重改成保留有實測值的那一份 |
| 3 子代理檔名是 agent id，對不到 `sub` | §3 子代理檔繼承父 session 的歸屬 |
| 4 native fleet-hookq 也寫 guard-stats | §2、§4 表 3 讀到就是實測，含 native |
