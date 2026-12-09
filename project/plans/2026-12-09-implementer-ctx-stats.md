# implementer-ctx-stats：依引擎統計 implementer 的上下文用量

Fleet-Task: 01M9D1VRFJH27FW3RPWWHEDDND · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）

## implementer-ctx-stats

問題：不知道各引擎的 implementer 實際用掉多少上下文，無法據以調整派工與簡報長度。

機制：
1. 唯讀腳本 `scripts/implementer-ctx-stats.js`，只讀 transcript 的數字欄位（token 數、時間戳、模型），不讀訊息內容，依引擎分組統計。
2. 引擎名稱經 `^[a-z0-9_-]{1,24}$` 檢查，不合者歸 `other:unknown`。
3. 報告放在 `docs/dev/reports/`。

驗收：`scripts/implementer-ctx-stats.test.js` 綠；neon g2 審查 SHIP-AS-IS（g1 三條必修已修）。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: implementer-ctx-stats, repo: autopilot, paths: [scripts/implementer-ctx-stats.js] }
```

Codex 鏡像（platforms/codex/plugin/scripts/implementer-ctx-stats.js）隨之同步。
