# 席位交接改為「一次一個不可變檔」計畫

Fleet-Task: 01M8Q7AVS0DF2PRNWNXBK7J5H8（PM 派工；母單 P0 止血 01M8Q6MC8DA2D3KCKFTXQZWP6A）
輸入：PM 附件 inventory（sha16 b73fc1b43ccca7af）、fable／astra／neon 三份設計與交叉審查；PM 十點裁定為準，不重議。

## 目標與驗收（done_when）

每個席位壓縮或重開後，都拿到最新一份由腳本機械產生、附模型段的交接。
- develop 的 sha；
- 測試：下列「七種壞法」各一條，且每條有負控制（改壞實作就轉紅）；
- 舊的 `cat >>` 追加路徑與 `pm-handoff-write.js` 的占位寫法已移除，skill 與 hook 內不再出現舊路徑字樣；
- PM 席與另一個席位各做一次真實 compact，讀回注入內容含最新的模型段。

## 設計（照 PM 裁定）

1. P0 止血：讀端取檔尾（`hooks/lib/pm-resume.js` 已併 0e38ebc45de938bd）；`scripts/lib/compaction-handoff.js` 的 `modelNoteSection`（約 :308）與接續表取第一個（約 :332-337）同樣改取尾；`pm-handoff-write.js` 不再覆寫。
2. 儲存：`~/.local/state/autopilot/handoff/<席位名>/`，不放 tmpfs、不進 repo。一次一個不可變檔，檔名 `<seq6>-<UTC>-<trigger>.md`。席位 flock 內配序號，提交帶 `expected_prev_seq` 與 `event_id`（重試冪等）。雙指標：`LATEST`、`LATEST_WITH_NOTE`（最新一份有模型段）。保留：有模型段的留 30 份或 14 天，只有機械段的留 10 份；`LATEST_WITH_NOTE` 指到的永不輪替。
3. 欄位：機械段由腳本從 fleet、git、卡片、ledger 填；每個來源帶 `status`（ok／partial／unavailable），另有 `hub_truncated`。陣列定額並記總數，大小上限按 UTF-8 bytes。模型段五欄：`intent`（只有 PM 必填）、`next_steps`（每項 `kind: act|wait`，wait 填 who 即可）、`decisions`（附 ref：單號、commit sha 或 `op:<n>`）、`traps`、`open_questions`；模型段 JSON ≤1,800 字。不採 astra 的 `landed` 型。
4. 去敏：只掃模型段與 `last_operator`；完整詞界、完整四段 IP；命中就退回並指出位置，不自動遮罩。
5. 觸發：PreCompact 只寫機械段並沿用前一份模型段（標 `carried_from`），不在壓縮後補寫；Stop 驗內容（schema、占位黑名單、引用存在、`delta` 非空時不得照抄），連擋 3 次放行，寫一份標 `model_note: missing` 的檔並進 advisory 與 `landAudit`；不做定時快照。
6. 注入：startup／clear／compact／resume 四種來源與所有席位共用一個讀函式；順序為即時段、模型段全文、索引 5 筆（只列含模型段者）；上限一般約 8,000 bytes、compact 約 6,900；陳舊（>24h）標示。`compaction-handoff.js`、`pm-resume.js`、`session-start.js` 的三套舊讀法一次切換，以單一開關互斥，整合測試斷言只出現一個交接區塊。`~/.autopilot/handoff/<repoHash>.md` 路徑停用。
7. 衝突：狀態以 fleet 為準，意圖以交接為準；不一致要顯示。比對範圍是所有即時段的聯集；查不到的單號標「可能在 500 筆截斷之外」，不標作廢。操作員在交接之後說的話優先於 `intent`。
8. 通用化：寫端一開始就以 `--seat/--role` 參數化，機械段 profile 依 role（`profiles/<role>.js`）；關席前呼叫同一支寫端（`trigger=seat-close`）；條件式關席（`seat_lease_id` 加 `work_cursor`：交接寫完後有新單就取消關閉）；partial 不擋關席。介面與 PM 的 01M8Q6CNPF（席位生命週期）對齊，對齊點：關席前給模型一輪、上限 60 秒；閒置關席且 `open_ids` 不變時可沿用上一份模型段並標 `carried_from`。非 PM 席讀 transcript 的範圍限定在自己席位的 session 檔。
9. 順手修四件：占位字「(無)」過 land-gate（改驗內容）；「最新交接」用 mtime 且不分 session／席位（改看指標）；只有 clear＋PM 才注入（改全來源全席位）；`pm-auto-handoff.js` 無呼叫端（抽取邏輯併入新寫端後刪除）。
10. `fleet pm resume --json` 若需補在途欄位，開 fleet 子單；hook 端先在 `pm-resume.js` 暫接（把交接接在 resume 輸出後面）。

## 檔案地圖

| 檔 | 責任 |
|---|---|
| `scripts/handoff-write.js`（新） | 寫端：鎖、序號、機械段、驗證、去敏、輪替、指標 |
| `scripts/lib/handoff-store.js`（新） | 目錄、檔名、`LATEST`、`LATEST_WITH_NOTE`、`index.jsonl`、保留 |
| `scripts/lib/handoff-profiles/<role>.js`（新） | 各 role 的機械欄位 |
| `scripts/lib/handoff-read.js`（新） | 單一讀函式（四來源共用）與衝突標示 |
| `scripts/handoff-note.js`（新） | 模型交 JSON 的入口，驗證後合成 |
| `hooks/context-land-gate.js` | 改驗最新一份的內容與時間，不驗 mtime |
| `hooks/lib/pm-resume.js`、`scripts/lib/compaction-handoff.js`、`hooks/session-start.js` | 改呼叫單一讀函式 |
| `scripts/pm-handoff-write.js`、`scripts/pm-auto-handoff.js` | 刪（抽取邏輯併入新寫端） |
| `skills/handoff/SKILL.md` | 改寫成「只交 JSON」，移除 `cat >>` 與舊路徑 |
| `docs/scripts-inventory.md`、`scripts/CLAUDE.md` | 同步 |

## 階段與上線日

| 階段 | 內容 | 尺寸 | 目標日 | 單 |
|---|---|---|---|---|
| P0 | 讀端取尾（pm-resume 已併）；compaction 讀端取尾；停止覆寫 | S | 2026-12-01 | 01M8Q6MC8D…、本單 |
| P1 | 新寫端、目錄、指標、鎖、去敏、輪替、PM profile、單元測試 | M | 2026-12-02 | shipped 766afe046（本單） |
| P2 | 模型段入口、驗證規則、land-gate 改驗內容、skill 改寫 | M | 2026-12-03 | 本單 |
| P3 | 讀端合一（四來源、衝突標示、停用 repoHash 路徑與舊讀法）、`--json` 暫接 | M | 2026-12-04 | 本單；fleet 子單（若需要） |
| P4 | 工作席 profile、接 01M8Q6CNPF 的 seat-close、transcript 範圍 | S | 2026-12-05（視 01M8Q6CNPF 定案） | 本單 |
| P5 | 刪舊腳本與路徑、舊 tmpfs 檔一次性搬遷、文件 | S | 2026-12-06 | 本單 |
| 上線 | PM 席與另一席各做一次真實 compact 讀回 | — | 每階段 develop 合併後 updater 換版；全部完成後驗收 | 換版 go 向 PM 要 |

每階段各用獨立 worktree 與分支，交 sonnet 子代理實作，本席審 diff、跑 targeted 測試、`--no-ff` 合 develop。

## 七種壞法（每種一條測試加負控制）

1. hub 離線或查詢逾時：寫端各來源獨立 timeout 並降級（`unavailable: <原因>`），仍落檔；Stop 擋 3 次後放行並標 `model_note: missing`，席位不卡死。
2. hub 截斷（500 筆）：標 `hub_truncated`；查不到的單號標「可能在截斷之外」而非作廢；partial 不擋關席；衝突比對用所有即時段聯集，不只 in_flight 前 20 筆。
3. 壓縮後補寫的編造 note：PreCompact 只寫機械段並沿用前份模型段（`carried_from`），測試斷言壓縮後路徑不產生新模型段。
4. 模型段變合格廢話或 `landed` 後門：占位黑名單、引用必須存在、`delta` 非空時不得照抄；無 `landed` 型。
5. 去敏毀掉正常內容：`~/.local/state/…`、`settings.local.json`、版本號 `10.2.1` 不被改；真實主機名與完整 IP 命中時退回並指出位置，不靜默替換。
6. 機械檔擠掉有效模型段：分開計數保留；`LATEST_WITH_NOTE` 永不輪替；索引只列含模型段者；auto-only 檔回補最近一份有效模型段。
7. 並行寫入競爭：席位 flock、`expected_prev_seq` 不符即拒、`event_id` 冪等；測試用兩個程序同時提交，斷言指標與索引一致。

（七種清單由本席從三份交叉審查彙整；若 PM 手上的清單不同，以 PM 的為準，補測試即可。）

## 風險

- `fleet pm resume` 是外部指令：P3 要 fleet 配合時走子單；排不進就在 `pm-resume.js` 暫接（多一處讀法，P5 前拔掉）。
- 新舊路徑並存期可能讀錯：P3 一次切換，新目錄無 `LATEST` 才回退讀舊檔並標「舊格式」；P5 設刪除日並移除所有舊路徑字樣。
- 估時約 6.5 天；P4 取決於 01M8Q6CNPF 的關席流程定案。

## 自查

- 範圍：PM 十點皆對應到設計條款或階段；
- 占位：無 TBD；上線日與單號已列；
- 依賴：P1→P2→P3；P4 等 01M8Q6CNPF；P5 最後。
