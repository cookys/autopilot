# branch-reconcile：清 worktree 與分支前逐條對帳是否已合回 base

Fleet-Task: 01M9CY737K7T7JEJ22JJXY1KHC · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）；規則見 01M9D1EQ8XPBKWRAEFRAYVNCKH

## branch-reconcile

問題：清理本地分支與 worktree 時，缺一支共用的唯讀對帳工具，判斷「是否已合回 base」靠人工，容易誤刪未合併的工作。

機制：
1. 唯讀腳本 `scripts/branch-reconcile.js`，對每條本地分支與 worktree 判定 ancestor、cherry-equivalent 或 no。
2. 未合併者列出獨有提交、檔案、Fleet-Task 與日期，並給 a?、b?、c? 處置建議。
3. 髒的 worktree 把內容存成 patch，記 sha16；tip 已遺失或目錄已移除的 worktree 不中斷，以 EMPTY_TREE 為基準對帳並標 worktree-missing。

驗收：`scripts/branch-reconcile.test.js` 綠，含 tip 遺失與目錄已移除兩個反向測例；neon g2 審查 SHIP-AS-IS（g1 兩條必修已修）。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: branch-reconcile, repo: autopilot, paths: [scripts/branch-reconcile.js] }
```

Codex 鏡像（platforms/codex/plugin/scripts/branch-reconcile.js）隨之同步。
