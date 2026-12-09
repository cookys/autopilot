# Hook Log 三欄補齊與 owner-question-guard 耗時優化報告

- 日期：2026-12-09
- 分支：`feat/hooklog-fields-g2`（核心實作 commit `57eed3bc79`，基準 commit `0a6e368d7f`）
- Fleet-Task：`01M9CSAF6279ZTHGX730NZYYMB`
- 目的：
  1. 為 `hook-log.jsonl` 與 `guard-stats.jsonl` 補齊無內容外洩的三欄（`session`、`tool`、`digest`），讓 `scripts/hook-member-stats.js` 在一週後量測表可計算「擋後 60 秒內改寫再過」比例。
  2. 針對 `docs/dev/reports/2026-12-09-hook-member-stats.md` 測得的 `owner-question-guard` 高耗時（live 中位數 `0.469 s`、p95 `3.073 s`）進行 profile 並優化，同時保持所有擋停／放行語意完全不變。

---

## 一、三欄格式（`session`、`tool`、`digest`）

### 1. 欄位規格（寫入 `hook-log.jsonl` 與 `guard-stats.jsonl`）

| 欄位 | 型別 | 來源與規範 | 內容安全限制 |
|---|---|---|---|
| `session` | `string`（選填） | 取自 hook stdin payload `session_id`；空字串或非字串時省略，最長截斷至 200 字元（`clip()`）。 | 僅 session 識別碼，不含對話內容。 |
| `tool` | `string`（選填） | 取自 hook stdin payload `tool_name`；空字串或非字串時省略，最長截斷至 200 字元（`clip()`）。 | 僅工具名稱（如 `Bash`、`Read`、`mcp__fleet__send`）。 |
| `digest` | `{ sha16: string, len: number }`（選填） | 由 `inputDigest(payload.tool_input)` 產生：`stableJson(tool_input)` 遞迴按字典序排序所有物件鍵後，取 UTF-8 `sha256` 前 16 碼小寫十六進位為 `sha16`（驗證 `/^[0-9a-f]{16}$/`），並記 `Buffer.byteLength(json, 'utf8')` 為 `len`（非負安全整數）。 | **純無內容摘要（content-free）**：`sanitizeDigest()` 嚴格只保留 `{ sha16, len }` 兩鍵，捨棄任何額外鍵或格式錯誤物件，絕不寫入任何原始 `tool_input` 或訊息本文。 |

### 2. JSONL 範例

```json
{"hook":"fleet-send-work-order-guard","rule":"send-work-order","decision":"block","intercepted":true,"session":"sess-fields-001","tool":"mcp__fleet__send","recipient":"a/b/c","digest":{"sha16":"0123456789abcdef","len":64},"at":"2026-12-09T07:00:00.000Z"}
```

```json
{"hook":"pii-read-guard","result":"allow","seconds":0.031,"at":"2026-12-09T07:00:01.000Z","session":"sess-arm-only","tool":"Read","digest":{"sha16":"fedcba9876543210","len":48},"cpu_user_s":0.025,"cpu_sys_s":0.006,"max_rss_kb":49152}
```

### 3. 寫入與消費路徑

- **`hooks/_shared/hook-log.js`**：
  - `stableJson(value)`：遞迴排序物件鍵，處理循環引用、`toJSON`、`undefined`、陣列，確保相同語意但鍵順序不同的 `tool_input` 產生一致的 `{ sha16, len }`。
  - `callFields(payload)`：統一萃取 `{ session, tool, recipient, digest }`。
  - `armStats(hook, mod)` + `tapStdinOnce()`：攔截 `fs.readFileSync(0 | '/dev/stdin')` 一次以自動擷取 `capturedFields`；即使未改動個別 guard 成員程式碼，`guard-stats.jsonl`（透過 `recordStat()`）與 `hook-log.jsonl`（透過 `logDecision()` 自動補齊未顯式傳入的欄位）都能自動寫入三欄。
- **`hooks/stop-aggregator-lib.js`**：
  - `runMember()` 解析傳給 Stop 子成員的 `stdin` JSON，透過 `callFields(parsed)` 傳給 `recordStat(...)`，使 stop-aggregator 寫出的 `guard-stats.jsonl` 列同樣帶三欄。
- **`scripts/hook-member-stats.js`**：
  - 新增 `normalizeDigest(r)`：將 `{ sha16, len }` 物件標準化為 `"${sha16}:${len}"`（同時相容既有字串 `digest` / `input_digest` / `input_hash`），供 `pairRetry()` 進行「同 `session`、同 `tool`、同 `digest`、60 秒內先 block 後 allow」的配對計算。

---

## 二、`owner-question-guard` Profile 結果與耗時瓶頸分析

### 1. 量測環境與限制

- 所有 profile 與效能實測均於獨立沙箱 `HOME`（`$TMPDIR` 暫存目錄）執行，設定 `XDG_STATE_HOME`、`AUTOPILOT_LIVE_DIR` 指向沙箱，並關閉 `AUTOPILOT_GUARD_STATS=off`、`AUTOPILOT_HOOK_LOG=off`、`AUTOPILOT_ASK_GUARD=off`；**完全未讀取家目錄下任何 Claude 設定或真實 transcript**。
- 使用合成 JSONL fixture transcript（混合 `user` 提示、`assistant` `tool_use` / `text`、`user` 5.8 KB `tool_result` 與 0.9 KB `progress` 事件，大小約 4 MB 與 16 MB）。
- 改前基準：以 `git archive 0a6e368d7f` 解壓至暫存目錄執行；改後版本：目前 worktree（`57eed3bc79`）。每道指令皆以 `timeout 300` 包裹。
- 統計口徑與 `scripts/hook-member-stats.js` 一致：中位數取排序後第 10、11 筆平均（`n=20`），p95 取最近秩（`a[Math.ceil(n * 0.95) - 1]`，`n=20` 時為第 19 筆）。

### 2. 逐段 Profile 分解（16 MB 正常放行 fixture，10 次獨立 Node 程序中位數 / p95）

| 階段 | 改前（`0a6e368d7f`）中位數 / p95 (ms) | 改後（`57eed3bc79`）中位數 / p95 (ms) | 降幅（中位數） | 改前耗時原因 |
|---|---:|---:|---:|---|
| `require('owner-question-rules.js')` | 13.63 / 14.35 | 15.16 / 18.10 | — | 基礎模組載入（不變） |
| `require('transcript-reader-lib.js')` | 1.47 / 1.63 | 0.77 / 1.77 | — | 基礎模組載入 |
| `readTranscriptTail()` 讀檔 | **20.34 / 21.27** | **0.77 / 1.00** | **-96.2%** | 每次 Stop 固定讀滿 `STOP_TRANSCRIPT_TAIL_BYTES`（16 MB）並 UTF-8 解碼 |
| `assistantTextsThisTurn(raw, false)` 當輪掃描 | **12.68 / 13.71** | **0.18 / 0.20** | **-98.6%** | `raw.split('\n')` 切出數千列陣列並對每列直接 `JSON.parse` |
| `assistantTextsThisTurn(raw, true)` + `topicedCardIds()` 全歷史掃描 | **39.29 / 43.98** | **0.01 / 0.01** | **-99.97%** | 不管回覆裡有沒有 `d-xxxxxxxx` 卡號，都再一次 `split('\n')` 掃完整份 16 MB 並 `JSON.parse` 每一列（含大量 `tool_result` 與 `progress`） |
| `reasonForTurn()` 規則與 session 狀態 | **34.85 / 37.81** | **6.28 / 6.40** | **-82.0%** | 無論該 session 有沒有 marker 檔，`rootState()` 與 `isAutonomous()` 皆會 `require('../../scripts/session-mode.js')`（2,200+ 行，冷載入 ~28 ms），且單次判定會重複呼叫 `rootState` / `askGuard.decide` |
| **程式內總耗時（不含 Node 啟動 ~30 ms）** | **121.10 / 127.82** | **23.68 / 26.13** | **-80.4%（5.11x）** | — |

### 3. Lagging Transcript Settle 迴圈 Profile（16 MB、無 `last_assistant_message`、檔案未變動、`settleMs=400`，各 20 次）

| 指標 | 改前（`0a6e368d7f`）中位數 / p95 | 改後（`57eed3bc79`）中位數 / p95 | 降幅（中位數） |
|---|---:|---:|---:|
| Wall time (ms) | 438.78 / 458.71 | 405.61 / 406.19 | -7.6%（貼近等待視窗下限） |
| CPU user (ms) | **126.49 / 146.19** | **37.74 / 42.70** | **-70.2%** |
| CPU sys (ms) | **80.45 / 102.13** | **10.96 / 16.40** | **-86.4%** |
| Peak RSS (MB) | **177.3 / 177.7** | **52.9 / 53.0** | **-70.2%** |

> 說明：改前在 `READ_SETTLE_MS=2000`、`READ_STEP_MS=100` 的預設設定下，若 transcript 寫入落後，迴圈最多重讀 16 MB 達 21 次（總計 >300 MB 讀取與重複 `split('\n')`）；在多席併發的 live 主機上疊加 `stop-aggregator` 平行執行與磁碟/CPU 競爭，這正是 `2026-12-09-hook-member-stats.md` 出現中位數 `0.469 s`、p95 `3.073 s`（逼近 3 s 逾時上限）的主因。

---

## 三、改了什麼與擋停語意如何保持不變

### 1. 具體改動清單

| 檔案 | 改動項目 | 效果 |
|---|---|---|
| `hooks/owner-question-guard.js` | 1. 漸進式尾巴讀取：`FAST_TAIL_BYTES = 256 KB` 先讀；若未碰到 user turn 邊界（`!scan.hitUserBoundary`）且需要更長脈絡，或裸卡號在 256 KB 內尚未全數找到主題且歷史未滿 200 筆時，自動回退讀取完整 `readTranscriptTail`（預設 16 MB，仍尊重 `AUTOPILOT_STOP_TRANSCRIPT_TAIL_BYTES`）。 | 絕大多數 Stop I/O 由 16 MB 降至 256 KB。 |
| `hooks/owner-question-guard.js` | 2. `readSettledTranscript()` 改用 `SETTLE_TAIL_BYTES = 64 KB` 輪詢，並比對 `fs.statSync` 簽章（`size:mtimeMs:ino`），檔案未變動時直接跳過重讀與解析；`lastEntryIsAssistantText()` 改用 `lastIndexOf('\n')` 反向掃描並預檢 `"assistant"` / `"user"`。 | Settle 迴圈避免重複讀入 16 MB，CPU 降 70–86%、峰值 RSS 降 70%。 |
| `hooks/owner-question-guard.js` | 3. 延遲計算 `topicedCardIds`：僅在 `!rules.bareCardLintOff()` 且 `text`（或短更正情境下的 `prev`）真的含未解裸卡號（`CARD_ID_TEST` + `unresolvedBareIds`）時，才掃描歷史並傳入 `wanted` 集合。 | 無卡號的 Stop 完全省去歷史掃描（~39 ms → ~0 ms）。 |
| `hooks/lib/owner-question-rules.js` | 4. `assistantTextsThisTurnScan()` 以 `lastIndexOf('\n')` 取代 `split('\n')`，先用字串預檢 `"assistant"`（或 `"assistant"`/`"user"`）才呼叫 `JSON.parse`，並支援 `limit` 提早停止；`topicedCardIds(texts, wantedIds)` 改由新到舊掃描並在找齊 `wantedIds` 時提早 `break`。 | 消除大陣列配置與大量非目標列（`tool_result`/`progress`）的 `JSON.parse`。 |
| `hooks/lib/owner-question-rules.js` | 5. 新增 `sessionMarkerExists(sessionId)` 快速檔案存在檢查（與 `scripts/session-mode.js` 相同目錄與正規化規則），無 marker 時直接回傳而不載入 `session-mode.js`；於 `withShowCache()` 內建立 per-evaluation `evalCache`（`root`、`seat`）並在 `finally` 清空。 | 無 session marker 時省去 ~28 ms 模組載入；單次評估不重複查 `rootState` 與 `askGuard.decide`。 |
| `hooks/_shared/hook-log.js`、`hooks/stop-aggregator-lib.js`、`scripts/hook-member-stats.js` | 6. 補齊三欄（`session`、`tool`、`digest: { sha16, len }`）與 `normalizeDigest()` 60 秒配對支援。 | 支援一週後量測表計算擋後改寫再過比例。 |
| `platforms/codex/plugin/hooks/*` | 7. 執行 `bash scripts/sync-codex-plugin-skills.sh` 同步四份 Codex 鏡像檔案。 | 消除 pre-commit 漂移失敗。 |

### 2. 擋停／放行語意保持不變的保證

1. **當輪文字與短更正（short-correction）脈絡不遺漏**：
   - 若 256 KB 內未遇到非 `tool_result` 的 user 訊息邊界（`!scan.hitUserBoundary`），且屬於無 `direct`、`direct.length <= SHORT_CORRECTION_MAX`、或 `texts.length === 0` 任一條件，立刻回退讀取完整 16 MB 尾巴重新掃描；當輪 `text` 與 `prev` 與改前完全一致。
2. **裸卡號（`bare_card_id`）歷史上限 200 筆語意不變**：
   - 延遲觸發條件同時檢查 `text` 與短更正時的 `prev`，且使用與 `unresolvedBareIds()` 相同的 `/\bd-[0-9a-f]{8}\b/i` 規則，無卡號時本來就不會命中 `bare_card_id`。
   - 命中裸卡號時先在 256 KB 歷史尋找；若 `topiced.size < wanted.size` 且 256 KB 內歷史未滿 200 筆，會回退讀取完整 16 MB 並掃滿最近 200 筆（`all.slice(-201, -1)`）。下方實測已驗證「900 KB / ~120 輪前曾說明主題 → 仍放行」與「8 MB / >200 輪前才說明主題 → 仍擋停」兩者皆與改前一致。
3. **JSON 預檢不漏判任何角色列**：
   - `assistantTextsThisTurnScan()` 只保留 `role === 'assistant'`（`wholeTranscript: true`）或 `role === 'assistant' || role === 'user'`（`wholeTranscript: false`），且 JSON 序列化中角色值必然出現字面 `"assistant"` 或 `"user"`，因此 `line.includes(...)` 預檢為嚴格必要條件，不會跳過任何有效列。
4. **`sessionMarkerExists()` 與 `scripts/session-mode.js` 路徑完全等價**：
   - 採用相同的 `AUTOPILOT_SESSION_MODE_DIR || ~/.autopilot/session-mode` 與 `replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)` 檔名規則；無 marker 檔時 `readSessionRoot()` 與 `isAutonomousSession()` 原本就會回傳 `{ root: null }` 與 `false`。
5. **`evalCache` 生命週期嚴格受限於單次評估**：
   - 僅在 `withShowCache()` 內建立並於 `finally` 清空，絕不跨次評估殘留舊的 `rootState` 或 `askGuard.decide` 結果。
6. **行為回歸驗證**：
   - 既有全部 `owner-question-guard` 測試（Node 143 項 + Shell 73 斷言）全數通過，且 6 組效能實測情境改前改後決策（`allow` / `block` 與規則訊息）逐一比對一致。

---

## 四、改前 vs 改後各 20 次實測數字（CLI 端到端，含 Node 啟動）

所有情境皆以 `timeout 300` 包裹，於沙箱 `HOME` 執行 `node hooks/owner-question-guard.js` 改前（`0a6e368d7f`）與改後（`57eed3bc79`）各 **20 次**（單位：ms，p95 取最近秩）：

| 測試情境（Fixture 大小） | 判定結果（改前／改後一致） | 改前中位數 (ms) | 改前 p95 (ms) | 改後中位數 (ms) | 改後 p95 (ms) | 加速倍數（中位數 / p95） |
|---|---|---:|---:|---:|---:|---:|
| 16 MB 正常回覆（含 `last_assistant_message`） | `allow`（一致） | 151.95 | 155.17 | **53.48** | **57.33** | **2.84x / 2.71x** |
| 4 MB 正常回覆（含 `last_assistant_message`） | `allow`（一致） | 101.15 | 104.53 | **50.68** | **55.45** | **2.00x / 1.89x** |
| 16 MB 含裸卡號（主題在近 256 KB 內） | `allow`（一致） | 154.11 | 158.59 | **51.84** | **55.98** | **2.97x / 2.83x** |
| 16 MB 含裸卡號（主題在 ~900 KB / ~120 輪前，觸發回退 16 MB） | `allow`（一致） | 150.46 | 158.24 | **76.42** | **82.21** | **1.97x / 1.92x** |
| 16 MB 含裸卡號（主題在 ~8 MB / >200 輪前，觸發回退 16 MB） | `block`（一致） | 152.67 | 167.58 | **79.70** | **84.12** | **1.92x / 1.99x** |
| 16 MB 含需請示操作員問句 | `block`（一致） | 154.96 | 161.05 | **55.26** | **58.80** | **2.80x / 2.74x** |

> 註：16 MB 情境下 Node 啟動與基礎模組載入約佔 ~45 ms，扣除固定啟動開銷後，hook 實際處理耗時由 ~105–121 ms 降至 ~8–24 ms（約 5x 加速）；即使是最壞情況（裸卡號觸發回退讀取完整 16 MB 尾巴），因反向掃描與預檢最佳化仍快 ~1.95x。

---

## 五、先紅後綠驗證紀錄

1. **三欄與配對測試（先紅後綠）**：
   - 改前（`0a6e368d7f` 套用新測試檔）：`node --test hooks/tests/hook-log-autopilot.test.js scripts/hook-member-stats.test.js` → **exit 1**（24 測例中 19 pass、5 fail，新增 5 項三欄／配對測例全紅）。
   - 改後（`57eed3bc79`）：`timeout 300 node --test hooks/tests/hook-log-autopilot.test.js scripts/hook-member-stats.test.js` → **exit 0**（24/24 pass）。
2. **Codex 鏡像同步（先紅後綠）**：
   - 同步前：`timeout 300 bash scripts/sync-codex-plugin-skills.sh --check` → **exit 1**（4 個檔案漂移：`hook-log.js`、`owner-question-rules.js`、`owner-question-guard.js`、`stop-aggregator-lib.js`）。
   - 執行 `bash scripts/sync-codex-plugin-skills.sh` 後：`timeout 300 bash scripts/sync-codex-plugin-skills.sh --check` → **exit 0**。
3. **`owner-question-guard` 既有測試與 `stop-aggregator` 測試**：
   - `timeout 300 node --test hooks/owner-question-guard.test.js hooks/owner-question-guard-patterns.test.js hooks/owner-question-guard-hung-fleet.test.js hooks/owner-question-rules-false-block.test.js` → **exit 0**（143/143 pass）。
   - `timeout 300 bash hooks/tests/owner-question-guard.test.sh` → **exit 0**（73 assertions pass）。
   - `timeout 300 node --test hooks/stop-aggregator.test.js hooks/stop-aggregator-whoami-once.test.js hooks/tests/hook-log-resource-usage.test.js` → **exit 0**（40/40 pass）。
