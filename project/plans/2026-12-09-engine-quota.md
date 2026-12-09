# engine-quota：一次讀全部引擎額度的指令

Fleet-Task: 01M9D3HY0MAXY78QJGQWPDWRP2 · PM 授權：訊息 01M9D5BQC1NCQFBYFQNQ7K8T9H（2026-12-09，需求「做一個一次讀全部引擎額度的指令」）

## engine-quota

問題：要知道各引擎（Claude、Codex、agy、grok 等）還剩多少額度，得逐個引擎各查一次，沒有單一指令。

機制：
1. 新增 `scripts/engine-quota.js`：一次讀 `fleet seats --quota --json` 並彙整各引擎的 7 日用量、5 小時用量與重置時間；欄位為 null 時退回 `windows[]` 的 `used_pct` 與最大 `resets_at_ms`。
2. 唯讀，只讀數字欄位；Codex 鏡像（platforms/codex/plugin/scripts/）隨之同步。
3. 設定鍵登記於 `scripts/lib/config-keys.json`，並更新 scripts 索引與清單文件。

驗收：`scripts/engine-quota.test.js` 綠；neon g2 提出 1 條必修（null 欄位擋住 fallback）由 g3 修正；neon g3 審查（agy/gemini-4-neon-high）SHIP-AS-IS @cc3fca311d，無 findings（原始結果：/fast/seats-twgame/tmp/gates/engquota3-review.json；g2 findings：/fast/seats-twgame/tmp/gates/engquota-findings.txt）。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: engine-quota, repo: autopilot, paths: [scripts/engine-quota.js, scripts/engine-quota.test.js, scripts/lib/config-keys.json, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔與 lib/config-keys.json）隨之同步。
