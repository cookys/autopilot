# 非 Claude 引擎的 bwrap 拒讀 Claude 家目錄

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J · PM 裁定：01M9CSFDAZ265J0M6TY69QBMB9（2026-12-09）

## nonclaude-home-deny

問題：非 Claude 的雲端引擎（codex、agy）曾讀取其他席的對話紀錄內容，等於送到外部供應商；單靠 brief 寫一句不夠。

機制：
1. 新增 `scripts/lib/nonclaude-home-deny.js` 與 `.sh`：非 Claude worker（hetero、author、review 的 codex 與 agy）預設包在 bwrap 裡，Claude 設定目錄及其 symlink 目標、pools、profiles、CLAUDE_CONFIG_DIR 一律不可讀。
2. 被擋的讀取記一列，只記路徑樣式與次數；沒有 bwrap 就拒絕派工。
3. 接線：dispatch-author、dispatch-hetero、dispatch-review 與 codex transport；config-keys 與 tmp-residue-registry 同步。

驗收：
- 測試在沙箱 HOME 內跑，修改前先紅；g3 審查 172 個斷言綠，四個反向探針全擋。
- 上線：PM go 後換版，讀回一次被拒讀取的紀錄列。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: nonclaude-home-deny, repo: autopilot, paths: [scripts/dispatch-author.sh, scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, scripts/lib/config-keys.json, scripts/lib/dispatch-author-codex-transport.sh, scripts/lib/nonclaude-home-deny.js, scripts/lib/nonclaude-home-deny.sh, scripts/lib/tmp-residue-registry.json] }
```
