# 放行規則改讀 hub feed fleet.model-pool，讀不到用快取再退回內建值

Fleet-Task: 01MAC4Z0T6S33WG1TX86Z838WW

## 做法
操作員定案（PM 01MAC57Y50）：放行規則不寫死在 repo 版本裡。PM 把資料發布到 hub feed `fleet.model-pool`，全機隊即時生效。autopilot 只做讀取端；發布命令由 fleet 另單提供，不在本單。

讀取順序：
1. `timeout` 跑 `fleet feed show fleet.model-pool --json`，取 `entries[0].payload` 的 JSON 字串解析（先例：`capacity.pool-registry`）。
2. 讀成功就原子寫入 `${AUTOPILOT_HOME:-$HOME/.autopilot}/model-pool.cache.json`。
3. feed 讀不到、逾時或格式錯，改用快取。
4. 快取也不能用，用 repo 內建的三份 JSON。
每次在 stderr 印一行，說明這次用了哪個來源。

驗證格式照 `scripts/lib/fallback-chain.js`（01MA7T8XHF）：整份不合格就整份退回，不半套套用。來源改成 feed 加快取。

## Scope
- 計畫本檔
- 讀取端：`scripts/lib/model-pool.js`、`scripts/model-pool.js`
- 三份內建規則仍留在 repo 當最後退回：`scripts/lib/cloud-operators.json`、`scripts/lib/data-class-policy.json`、`scripts/lib/cn-repo-allowlist-families.json`
- 消費端改走讀取端：`scripts/lib/data-class-policy.js`、`scripts/lib/cn-model-dispatch-gate.js`、`scripts/lib/supplier-preflight.js`、`scripts/resolve-dispatch.sh`、`scripts/lib/fallback-chain.js`、`scripts/dispatch-hetero.sh`（check-lane 補 `--runner`）
- 範例 payload：`config/fleet.model-pool.example.json`（PM 拿去發布；repo 不直接發布）
- 測試：`hooks/tests/data-class-gate.test.js`（沙箱 HOME）、`scripts/lib/model-pool.test.js`
- 登記：`scripts/lib/config-keys.json`、`docs/guide/settings-reference.md`、`docs/scripts-inventory.md`、`docs/dev/scripts-index.md`；`bash scripts/sync-all.sh` 同步鏡像

## 資料檔 schema（`fleet.model-pool/1`）
```json
{
  "schema": "fleet.model-pool/1",
  "cloud_operators": { "operators": [ { "operator": "", "restricted": true, "endpoints": [], "host_suffixes": [] } ] },
  "data_class_policy": { "transcript": { "mode": "allow", "families": [] }, "deny_families": [], "deny_names": [] },
  "cn_repo_allowlist_families": { "repo_allowlist_families": [] },
  "private_code_exceptions": [ { "runner": "opencode", "models": ["opencode-go/kimi-k3"], "data_class": "code" } ],
  "role_pools": {
    "implementer": {
      "cloud": [ { "runner": "opencode", "model": "opencode-go/kimi-k3", "hint": "" } ],
      "local": [ { "runner": "cc-shim", "model": "qwen4-a3b", "hint": "" } ]
    }
  }
}
```
例外鍵同時綁 `runner` 與完整模型 id，不比模型名稱。`role_pools` 每個角色列出雲端與地端引擎，每列一句 hint。

第一份要發布的例外：runner=`opencode` 且模型 id 為 `opencode-go/kimi-k3`、`kimi-k3.1-pro`、`kimi-k3.1-pro-fast`、`minimax-m3`、`minimax-m3.1-flash`、`minimax-m4`、`glm-5.3`、`glm-5.3-fast`、`glm-5.3-flash`、`glm-5.4`（皆帶 `opencode-go/` 前綴）可做私有 repo 程式碼。同樣模型走 cursor 或直連原廠、以及 opencode-go 的 deepseek，仍只能做 fleet / autopilot 程式碼。

## 退回規則
- 格式錯（缺 schema、三份規則缺欄、例外或角色池列不合格）：整份丟棄。
- 資料檔只能放寬到操作員規則允許的範圍。transcript、憑證、主機事實、席位畫面的拒絕寫死在程式碼裡，資料檔把這些 class 寫成放行也無效。
- 出站掃描（個資、主機序號、outbound secret）保留。
- feed 與快取都沒有時，行為與現在完全一樣。
- 測試用 PATH 上的假 `fleet` 模擬：成功、格式錯、讀不到、feed 寫 transcript 放行。一律沙箱 `HOME` 與 `AUTOPILOT_HOME`。

## 不做
- 不寫 fleet 發布命令。
- 不改版本號。
- 不把範例 payload 直接打進 live feed。
