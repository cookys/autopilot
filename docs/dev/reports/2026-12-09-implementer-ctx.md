# implementer 上下文量測（近 7 天，2026-12-09）

Fleet-Task: 01M9D1VRFJH27FW3RPWWHEDDND。腳本：`scripts/implementer-ctx-stats.js`（`--days 7 --md|--json`）。只讀數字欄位，不讀任何訊息內容。

## 資料來源與限制

- sonnet 子代理：本機 Claude 專案目錄下各 session 的 subagents 子目錄（agent-*.jsonl）的 `message.usage`（每請求，依 message.id 去重），只讀 token 數、模型、時間戳、stop_reason 與內容區塊的類型計數。只算 `toolUseId` 等於派工帳本（dispatch-usage）裡 role=implementer 的 run_id 者，共 1300 個子代理、73814 次請求。`sonnet-subagent-wt` 是其中以 worktree 啟動的 878 個（較貼近真正寫碼的實作者）。
- 本機 glm、neon、其他 agy：帳本 `dispatch-usage-202612.jsonl` 的 per-run 累計 usage（`provider_response` 列）。這是整個 run 的合計，不是每請求。glm 另有 5 筆在 result json 有 `num_turns`，才算得出每請求均值。
- grok、astra、codex-terra：帳本與 manifest 只有起訖與狀態，沒有任何 token 欄（`usage_source=none`；result json 的 usage 為空物件；grok/codex 原始 log 已不在 /tmp）。
- 本機 27b：近 7 天沒有 implementer 樣本（0 筆）。
- manifest 只保留到 12/08，所以 grok/astra 的 run 數主要來自帳本（12/02 起）。
- 併發 = 每個 run 的起訖區間重疊數；常態為「有 run 在跑時」的時間加權中位數。sonnet 用子代理第一與最後一筆 assistant 時間戳。

## 表

| 引擎 | 樣本 | 每請求輸入長度 p50/p90/p99/max | 峰值上下文(末3輪) p50/p90/max | 每請求輸出 p50/p90 | 輪數 p50/p90 | 工具呼叫 p50/p90 | 快取命中 | 思考 token 佔輸出 | 併發 常態/尖峰 | 撞上限/截斷 |
|---|---|---|---|---|---|---|---|---|---|---|
| local-glm | runs=21 transcripts=0 runs含usage=21 | 每請求均值 p50/p90=42934.500/65052.722 (n=5) | 缺 | 每 run 總輸出 14888/46061 (n=21) | 44/76 (n=5) | 缺 | 0.972 | 缺 token 欄; manifest effort=medium:21 | 1/2 (n=21) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| local-27b | runs=0 transcripts=0 runs含usage=0 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 token 欄 | 缺 | 0 (status truncated=0, stop max_tokens/ctx=0) |
| grok | runs=248 transcripts=0 runs含usage=0 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 token 欄; manifest effort=high:3,low:23 | 1/12 (n=235) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| neon | runs=58 transcripts=0 runs含usage=52 | 缺 | 缺 | 每 run 總輸出 30776/89675 (n=52) | 缺 | 缺 | 0.959 | 缺 token 欄; manifest effort=high:36,medium:9 | 1/6 (n=57) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| astra | runs=114 transcripts=0 runs含usage=0 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 token 欄; manifest effort=low:35,medium:49,high:17 | 1/12 (n=111) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| sonnet-subagent | runs=1342 transcripts=1300 runs含usage=0 | 160635/299784/454022/500121 (req=73814) | 152393/273107/499837 | 249/1122 | 42/122 (n=1300) | 42/127 | 0.985 | 0.228 (有思考 token 的請求 33444/73814) | 2/16 (n=1300) | 4 (status truncated=0, stop max_tokens/ctx=4) |
| sonnet-subagent-wt | runs=878 transcripts=878 runs含usage=0 | 167721/313585/459455/500121 (req=59934) | 162303/304681/499837 | 247/1155 | 50/142 (n=878) | 52/151 | 0.987 | 0.229 (有思考 token 的請求 26881/59934) | 3/16 (n=878) | 4 (status truncated=0, stop max_tokens/ctx=4) |
| codex-terra | runs=30 transcripts=0 runs含usage=0 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 token 欄; manifest effort=high:9,low:11,medium:9 | 1/5 (n=30) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| other:agy | runs=2 transcripts=0 runs含usage=2 | 缺 | 缺 | 每 run 總輸出 3216/11518 (n=2) | 缺 | 缺 | 0.839 | 缺 token 欄; manifest effort=low:2 | 1/1 (n=2) | 0 (status truncated=0, stop max_tokens/ctx=0) |
| other:claude-native | runs=39 transcripts=0 runs含usage=0 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 | 缺 token 欄 | 1/5 (n=34) | 0 (status truncated=0, stop max_tokens/ctx=0) |

全引擎同時在跑的實作者：常態=2 尖峰=16 (有起訖的 run=1790)

缺欄位（固定代碼）：
- local-glm: reasoning_tokens_missing, per_request_tokens_missing
- local-27b: no_samples
- grok: per_run_usage_tokens_missing, num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing
- neon: num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing
- astra: per_run_usage_tokens_missing, num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing
- sonnet-subagent: per_run_usage_tokens_missing, num_turns_missing, reasoning_tokens_missing
- codex-terra: per_run_usage_tokens_missing, num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing
- other:agy: num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing
- other:claude-native: per_run_usage_tokens_missing, num_turns_missing, reasoning_tokens_missing, per_request_tokens_missing


cache_hit 的算法：sonnet 為 cache_read / (input + cache_read + cache_creation)；per-run 引擎為 cache_read / (input + cache_read)，假設 input 不含快取讀取（帳本無法證實，列為假設）。思考比例只有 sonnet 有 `thinking_tokens`；其他引擎的 `reasoning_tokens` 欄全是 null（缺），僅能從 manifest 的 effort 設定看出有沒有開。

## 補充數字（每 run，非每請求）

| 引擎 | 筆數 | 每 run 輸入（不含快取讀）p50/p90/max | 每 run 輸出 p50/p90/max | 每 run 耗時秒 p50/p90 |
|---|---|---|---|---|
| local-glm | 21 | 45145 / 61254 / 86859 | 14888 / 46061 / 87076 | 157 / 1043 |
| neon | 52 | 153905 / 472478 / 979278 | 30776 / 89675 / 171103 | 545 / 1397 |
| grok | 235（無 token） | 缺 | 缺 | 533 / 1377 |
| astra | 111（無 token） | 缺 | 缺 | 283 / 1464 |

## 結論：「標準代理型流量」

以下數字都來自上表分布。每請求數字只有 sonnet（73814 次請求）是實測；本機 glm 只有 5 個 run 能算均值，其餘引擎缺每請求資料，不能代表。

1. 輸入長度（每請求，含快取）：測試檔以 p50 約 160k、p90 約 300k、p99 約 454k token 為準，上限 500k（實測最大 500121，疑似撞到 500k 窗）。本機 glm 的每請求均值 p50 約 43k、p90 約 65k（n=5，樣本少），可作為小窗模型的下界檔。
2. 峰值上下文（任務最後三輪的最大輸入）：p50 約 152k、p90 約 273k、max 約 500k。
3. 輸出（每請求）：p50 約 250、p90 約 1100 token，最大出現過 32000。輸出遠短於輸入，流量是「長前綴加短輸出」型；快取命中約 98.5%（sonnet）、約 97%（glm per-run），所以 prefix cache 與長前綴 prefill 是這型流量的主要負載。
4. 輪數：一個任務 p50 約 42 輪、p90 約 122 輪（worktree 型 50 / 142）；glm 為 44 / 76（n=5）。工具呼叫約每輪一次（p50 42、p90 127）。
5. 併發：同時在跑的實作者常態 2（有 run 時的中位數），尖峰 16（全引擎重疊，主要由 sonnet 子代理造成）；grok 與 astra 單引擎尖峰各 12，neon 6，glm 2。建議壓測用 2 路為常態、12 到 16 路為尖峰。
6. 思考：sonnet 的 1300 個任務全部設定為開思考，思考 token 約佔輸出 23%（45% 的請求帶思考 token）。其他引擎的思考 token 欄缺；manifest effort：glm=medium、neon=high 36 加 medium 9、astra=low 35 / medium 49 / high 17、grok=low 23 / high 3。
7. 撞上限：sonnet 有 4 次請求以 max_tokens 或 context 超出收尾；帳本 status=truncated 在這些引擎的 implementer 中為 0。

## 缺的資料與該由誰補

- 本機 glm / 27b 每請求 token：需由閘道持有席（infra-repo ops-2 或 GPU 組長）提供請求紀錄的 token 數欄。本席未讀閘道紀錄。
- grok、astra、codex-terra、neon 的 per-run usage 與 num_turns：派工層沒有把 usage 寫進帳本；需 dispatch 維護者在 runner 結束時彙整 token 與輪數寫進 dispatch-usage。neon 有 usage 但缺 num_turns。
- 所有非 sonnet 引擎的 reasoning/thinking token：帳本欄位 `reasoning_tokens` 全為 null，需 runner 填。
- 本機 27b：本週沒有 implementer 派工，需有派工後再量。
