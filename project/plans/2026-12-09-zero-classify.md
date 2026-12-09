# zero-classify：18 個零次攔截 hook 的分類處置

Fleet-Task: 01M9CSAF6279ZTHGX730NZYYMB · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）

## zero-classify

問題：18 個長期零次攔截的 hook 沒有分類，不知道該保留、改 opt-in 或影子模式。

機制：
1. 新增 `hooks/_shared/shadow-mode.js`：影子模式只記錄「本來會攔」，不真正攔。
2. 18 個 hook 逐個分類：opt-in 5、影子 5、不動 8；opt-in 清單與 hook 目錄計數同步。
3. 逐 matcher 可達性測試。

驗收：affected-suites 綠（hook 盤點檢查綠）；sonnet reviewer g2 SHIP-AS-IS @346ee45835（neon agy rc=3，無結論）。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: zero-classify, repo: autopilot, paths: [hooks/, platforms/codex/plugin/hooks/, scripts/check-hook-inventory.js, scripts/lib/config-keys.json, scripts/lib/no-op-rerun.js] }
```
