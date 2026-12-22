# endpoints.env 收 _MODEL，local-impl-slot 讀得到檔案裡的 _MODEL 與 _TRANSPORT

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J · PM 裁定 A：01M9BN0Z0NG6YMFF24TAXG300W 第二點（2026-12-09）

## endpoints-model-key

問題：infra-repo 在建置主機佈好 glm_local（無 token、loopback、transport plaintext-private），`local-impl-slot --probe-only --role hands` 仍是 choose:false。

1. 載入器（`load-endpoints-env.sh` 和 `.js`）的白名單只收 `_URL`、`_TOKEN`、`_TRANSPORT`，`AUTOPILOT_ENDPOINT_<NAME>_MODEL` 被丟掉。服務實際回報的 id 不是家族名 `glm`，所以健康探測判 model_missing。
2. `local-impl-slot.js` 的 `endpointInfo` 從呼叫端的 env 讀 `_MODEL` 和 `_TRANSPORT`，但 endpoints.env 只在 `resolve-endpoint.sh` 的子行程裡載入，檔案裡的這兩個鍵它讀不到。loopback 端點因此永遠不符合健康探測的條件。

機制：

1. 兩個載入器的白名單都加上 `_MODEL`（非機密），codex 鏡像同步。
2. `local-impl-slot.js` 新增 `endpointFileMeta`：把 endpoints.env 載入一份拋棄式副本（既有 env 優先），只取該端點的 `_MODEL` 和 `_TRANSPORT`，其他值一律不回傳。
3. 測試的 `readyEnv` 改指一個不存在的 `AUTOPILOT_ENDPOINTS_ENV`，不讀真實檔。
4. `autopilot endpoints doctor`：
   - 有 URL、沒有 TOKEN、transport 是 plaintext-private 的端點，就是健康探測用的常駐本地服務。這種情況不算錯，另外印一行說明。
   - 其他「有 URL 沒 TOKEN」的情況，訊息改成 `token missing (half-set: URL without TOKEN)`，就是 PM 01M9BG39P3 要的半套設定訊息改進。
   - 這就是今晚建置主機上紅的那一條啟動檢查：ap-pin-fleet 的 endpoints_rc 跑的就是它。

驗收：

- 測試：
  - 載入器測試新增第 13 節：兩個載入器都收 `_MODEL`，也都拒收相近但不對的字尾。
  - local-impl-slot 測試新增一例：鍵只寫在檔案裡也要讀得到。
  - endpoints-cli 測試新增第 11 節：
    - 沒有 token 的 plaintext-private 本地端點，doctor exit 0；
    - TLS 網址沒有 token，仍然 exit 1，訊息寫 half-set。
  - 兩者在修正前都是紅的（負控制已跑過）。
- 上線：換版後，infra-repo 在建置主機的 endpoints.env 補上 `_MODEL`，讀回 `--probe-only --role hands` 要是 choose:true；再派一張真單，讀回確認它走本地完成。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: endpoints-model-key, repo: autopilot, paths: [scripts/load-endpoints-env.sh, scripts/lib/load-endpoints-env.js, scripts/lib/local-impl-slot.js, scripts/lib/local-impl-slot.test.js, hooks/tests/load-endpoints-env.test.sh, src/endpoints/cli.js, platforms/codex/plugin/src/endpoints/cli.js, hooks/tests/endpoints-cli.test.sh, scripts/lib/config-keys.json, docs/guide/settings-reference.md, platforms/codex/plugin/scripts/load-endpoints-env.sh, platforms/codex/plugin/scripts/lib/load-endpoints-env.js, platforms/codex/plugin/scripts/lib/local-impl-slot.js, platforms/codex/plugin/scripts/lib/config-keys.json] }
```
