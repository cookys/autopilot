# CN 守門：本機引擎名先打 /v1/models 精確比對型號

Fleet-Task: 01M9F7ZK2NFRHWGE92CWN27N77（PM 01M9F7XVFM 第 1 件；PM 01M9F9JN72 裁 A）

## 問題
CN 守門只看本機端點名稱和位址形狀就放行。閘道聚合口可以用本機引擎名登記，把請求轉到雲端模型，守門看不出來。

## 做法
- 名冊 local-sandbox-endpoints.json 加 endpoint_meta：每個本機引擎名登記 kind 與 expected_models（整串 id，不分大小寫）。
- 本機名派工前先打端點的 /v1/models（base_url 沒有 /v1 就補），3 秒逾時；連不上、清單沒有登記 id、名冊沒登記 → 擋。拒絕類別 local_name_unverified、local_name_model_mismatch。
- 只快取通過的結果 10 分鐘，快取檔要求本 uid、0600、一般檔，寫入用 wx 暫存再 rename。
- 登記值只收 GPU 線實測：glm_local=GLM-5.3-Flash-NVFP4，qwen4_35b_local=Qwen4-35B-A3B（別名 qwen4-35b），qwen_local=Qwen3.8-27B-QUASAR-NVFP4；qwen_local 並行上限 4（入口 proxy 4 連線）。

## 不做
不用家族字串比對；不改其他守門規則；不碰 live 端點設定或憑證（端點改指引擎本體由 infra-repo 做）。

## 驗收
- 測試：雲端 id（qwen-max、glm-4-plus）冒充 → mismatch；未登記名 → unverified；base_url 無 /v1 仍探到；被改權限的快取檔被忽略；三個登記 id 各自放行。負對照：子字串比對復原時 f11 紅；拿掉 qwen_local 登記時 f14 紅。
- 上線後反向實測：live 上對閘道聚合口用本機名派一次，確認被擋；對引擎本體派一次，確認放行。

```yaml
scope:
  - { id: cn-gate-models-probe, repo: autopilot, paths: [scripts/lib/cn-model-dispatch-gate.js, scripts/lib/local-sandbox-endpoints.json, scripts/cn-model-dispatch-gate.test.js, platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, platforms/codex/plugin/scripts/lib/local-sandbox-endpoints.json, scripts/tmp-residue-allowlist.json, platforms/codex/plugin/scripts/tmp-residue-allowlist.json] }
```

## Review log
- R0 qwen4 實作；grok-4.7 第 1 輪 FIX-THEN-SHIP（子字串比對可被雲端 id 冒充）已改精確比對；補登 GPU 線實測 id。
- 合併時 tmp-residue 閘門指出探測快取路徑無字面前綴；它是固定名快取檔不是暫存殘留，加 allowlist 條目並補入 scope。
