# 派工收據逐請求記用量（per_request_tokens）

Fleet-Task: 01M9DA976PZ61SAJTX2TJ9P65X · PM 授權：派工訊息 01M9DA8YJ73XNH0M4NG4TV050X（2026-12-09）

## per-request-tokens

問題：派工收據只有每個 run 的總用量，看不出單一請求的輸入、快取輸入、輸出有多大，無法量單請求的 p50、p90、max。

機制：
1. 新增 `scripts/lib/per-request-tokens.js`：cc-shim（local runner）的 worker 結束後、拋棄式 config dir 被刪之前，讀 claude CLI 的 session transcript，以 message.id 去重，每個請求輸出固定六鍵（model、ts、input_tokens、cached_input_tokens、output_tokens、stream）。只輸出白名單過濾後的數字、短識別字串、null、true；不含任何請求或回應內容。端點沒回 usage 的欄位記 null，不補 0。
2. `scripts/dispatch-hetero.sh` 只在 cc-shim 的結果 JSON 加 `per_request_tokens`；其他 runner 的輸出位元組不變。
3. `scripts/lib/dispatch-usage.js` 帳本列新增同名欄位並重新套白名單；`scripts/implementer-ctx-stats.js` 讀此欄位，新增 `per_request_receipt`（n、n_usage_null、p50/p90/max），原本以 run 為單位的統計不動。

驗收：新測試含負向對照（無 usage 記 null、回應內容不得出現在收據）；neon g1 審查 SHIP-AS-IS。

回滾：revert 合併 commit；帳本多出的欄位是加法，舊讀者忽略。

## 範圍

```yaml
scope:
  - { id: per-request-tokens, repo: autopilot, paths: [scripts/lib/per-request-tokens.js, scripts/dispatch-hetero.sh, scripts/lib/dispatch-usage.js, scripts/implementer-ctx-stats.js] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔）隨之同步。
