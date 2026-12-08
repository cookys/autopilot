# 無 token 本地端點：健康探測代替租約；hands 本地優先

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J · PM 裁定 A：01M9AHW4FQ8T3CZJ8AXYFDK7K0（2026-12-08）

## local-health-probe

問題：local-impl-slot 對每個 ready 端點都要租約（token + /v1/local/lease）。常駐本地端點（GLM、qwen）走私網、沒有 token，於是 lease 一律 `lease_query_failed:unreachable`，實作與讀檔整理永遠不會自動走本地。

機制：
1. `endpointInfo` 多回 `health`：沒有 token，且 transport 為 plaintext_private（或 loopback 加設定 plaintext-private）。
2. `decide()`：health 端點不走租約，依序 GLM、qwen 打 `GET <origin>/v1/models`（不帶 Authorization，2 秒）；2xx 且列出設定的 model 即選中，`local_lease.mode = "health"`。都不過回 `no_free_slot` 與兩個原因。有 token 的端點維持租約。
3. dispatch-hetero：health 模式沒有 lease id，不做 heartbeat／release。
4. 路由：`routing-table.json` 新增 `local_first`（roles 只有 `hands`）。resolve-dispatch 在該 role 時跑 `local-impl-slot.js --probe-only`；選中就解析為 runner local，未選中（exit 1）照舊走帳號池路由、負載路由與表內預設（haiku）。`AUTOPILOT_LOCAL_FIRST=0` 可關。transcript 資料類（ar-analyst）不納入。

阻擋分支：resolve-dispatch 新增「選中本地即 finish_ok」的提早結束路徑；選中前仍過 `private-model-ok` 資料類檢查。

驗收：
- 測試：local-impl-slot（GLM 選中不打 lease、GLM 壞改 qwen、兩者皆壞、`--probe-only` 未選中 exit 1）；resolve-dispatch role-defaults（hands 本地／端點壞回 haiku／開關關閉／implementer 不受影響）。負控制各一。
- 上線：換版後讀回一張真單的 hands 子工作經本地端點完成，0 雲端額度。

回滾：`AUTOPILOT_LOCAL_FIRST=0`（只關路由），或 revert 合併 commit。
