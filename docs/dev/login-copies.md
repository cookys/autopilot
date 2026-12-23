# 登入交給隔離環境（login copies into isolated environments）

每個引擎的登入怎麼交給隔離環境、會不會在裡面換憑證、換了會不會弄壞正本。
不知道就寫不知道；本頁只記已查證的事實，依據欄寫到檔案與行號。

| 引擎 | 交給隔離環境的方式 | 裡面會換憑證嗎 | 換了會弄壞正本嗎 | 依據 |
|---|---|---|---|---|
| codex | 副本：`auth.json` 經 `scripts/lib/login-copy.js`（kind codex）產生，refresh 欄位清空、到期檢查；放進私有 0700 目錄（派工）或座位 home（cleanroom） | 不會：副本的 `tokens.refresh_token` 是空字串，無可用的換新憑證 | 不會：正本只讀開啟，副本被刪除也不影響正本 | `scripts/lib/login-copy.js` 的 `makeLoginCopy`、`scripts/dispatch-hetero.sh` 的 `prepare_managed_codex_home`、`scripts/lib/nonclaude-home-deny.sh` 的 `nonclaude_home_deny_prepare_codex_home`、`scripts/lib/cleanroom-launch.sh` 的 `runner_main` |
| claude | 副本：`.credentials.json` 經 `scripts/lib/login-copy.js`（kind claude）產生，refresh 欄位清空、到期檢查；放進 0700 暫存目錄（`seed-claude-config.js`） | 不會：副本的 `claudeAiOauth.refreshToken` 是空字串 | 不會：正本只讀開啟 | `scripts/lib/login-copy.js:73-79`、`scripts/lib/seed-claude-config.js:24` |
| agy | 副本：`cleanroom-launch.sh` 的 `copy_runner_credentials` 直接 `cp` `~/.gemini/antigravity-cli/` 的 `antigravity-oauth-token` 等檔案 | 推論：依第三方實測，座位內換新後換新憑證不變；公開原始碼查證未做，行為未改 | 不知道：正本是否受影響沒有人測過，行為未改 | `scripts/lib/cleanroom-launch.sh:616-646`（第三方實測結論，未經本 repo 查證） |
| grok | 直接使用正本：派工與審查都以宿主 HOME 執行 grok，不複製登入目錄 | 不知道：是否換憑證未查證（無副本可傷） | 不適用：沒有副本 | `scripts/dispatch-hetero.sh:8813`、`scripts/dispatch-review.sh:119` |
| cursor | 直接使用正本：broker 模式由 broker 執行；local 模式以宿主 HOME 執行 `cursor-agent` | 不知道：是否換憑證未查證（無副本可傷） | 不適用：沒有副本 | `scripts/dispatch-hetero.sh:121`、`scripts/dispatch-hetero.sh:1001` |
| kimi | 副本（cleanroom）：`copy_runner_credentials` 只複製 `~/.kimi-code/` 的 `config.toml` 與 `device_id`；有 `credentials` 或 `oauth` 目錄（帳號登入）時不複製、不啟動引擎；考試 staging：`qualify_stage_credential` 對 `~/.kimi-code/credentials/` 與 `~/.kimi-code/oauth/` 路徑在 plan 與 execute 都不複製、不寫回，回非 0、訊息同 cleanroom；非 cleanroom 直接使用正本 HOME（local CLI 或 broker） | 推論：依公開原始碼（kimi-cli 主線），帳號登入會自動換新並寫回，故副本只放設定檔 | 不知道：帳號登入未複製、正本未經座位寫入；只有設定檔時沒有換新憑證可傷 | `scripts/lib/cleanroom-launch.sh:616-636`、`scripts/lib/qualify-stage-credentials.sh:27-32`、`scripts/dispatch-hetero.sh:15082`、`scripts/dispatch-hetero.sh:15139`（公開原始碼推論，查 kimi-cli 主線） |
| opencode | 副本：`opencode-containment.js` 在乾淨 HOME/XDG 樹下只放 `auth.json`，複製前逐供應商看 `type`：只有 `api` 項目進副本；要用的供應商是 `oauth`、看不出供應商卻有 `oauth`、檔案壞掉或型別不認得時不複製、不啟動；用不到的 `oauth` 項目不放進副本；`github-copilot` 的 `oauth` 照舊可複製。v2 用 `auth export` 匯出整份登入，匯出檔遞迴找到任何 `type: "oauth"` 帳號登入項目就停下、不匯入，用不到的也一樣 | 推論：依公開原始碼（opencode v1.2.15），`oauth` 登入會自動換新並寫回，故副本只放 `api` 項目 | 不知道：`oauth` 項目未複製、正本未經座位寫入；`api` 項目沒有換新憑證可傷 | `scripts/lib/opencode-containment.js:134-210,350-388`（公開原始碼推論，查 opencode v1.2.15） |
| qoder | 直接使用正本：派工以 `--config-dir`（未設時用預設）執行 `qoderclicn`，不複製登入目錄 | 不知道：是否換憑證未查證（無副本可傷） | 不適用：沒有副本 | `scripts/dispatch-hetero.sh:998-999`、`scripts/dispatch-hetero.sh:14984` |

## 規則

- 有會過期憑證的副本一律經 `scripts/lib/login-copy.js` 產生（codex、claude）。
  剩餘效期不到「這次派工的硬性時限 + 10 分鐘」、或讀不出到期時刻：不產生副本、
  不啟動引擎，訊息只寫到期時刻與補救方式。
- 副本權限 0600，放在呼叫端的私有目錄；正本只以唯讀開啟，不掛進沙箱、不寫回。
- 只用 API 金鑰、沒有會過期憑證的登入檔照原樣複製。
- kimi 帳號登入（`credentials` 或 `oauth` 目錄）與 opencode 要用的 `oauth` 供應商：
  不複製、不啟動引擎，訊息只寫欄位名稱、型別與檔案路徑，不出現憑證內容。
  考試 staging 入口 `qualify_stage_credential`（plan 與 execute）同樣不複製、
  不寫回，回非 0；只有 `config.toml`、`device_id` 等設定檔與裝置編號走
  `qualify_stage_identity` 照舊複製。
- 引擎在沙箱裡因憑證失效而失敗時，錯誤分類為 `login_expired`，不重試、不換同帳號
  再派：`scripts/engine-capability-state.js` 的 `classifyErrorContent`。
- agy 的換新憑證行為依第三方實測推論、正本是否受影響未測：行為未改，待查證後再
  決定是否接入 `login-copy.js`。
