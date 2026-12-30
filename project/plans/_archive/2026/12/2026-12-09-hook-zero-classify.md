# 零次 hook 分類：18 個成員分 opt-in／影子／不動

Fleet-Task: 01M9CSAF6279ZTHGX730NZYYMB · PM 裁定：01M9CY9KYPRNM84F5XYNW6TR7D（2026-12-09）

## hook-zero-classify

問題：近期量測有 18 個 hook 成員的觸發次數為零，仍在每個回合的鏈上付耗時。

機制：
1. 分類：opt-in 5、影子 5、不動 8。opt-in 成員改由 `hooks/_shared/opt-in.js` 與 `hooks/opt-in-manifest.json` 控管，預設不跑。
2. 影子：新增 `hooks/_shared/shadow-mode.js`，影子成員照常計算但不擋，只記一列。
3. PM 裁定：patrol-retire-guard 維持擋，不降影子；PM 席限定的 7 個不動，等 PM 席統計。
4. 同步：hook-log、gates.tsv、hooks.json、config-keys.json、check-hook-inventory 與 codex 鏡像。

驗收：
- 測試：`hooks/zero-classify.test.js` 及各 hook 既有測試全綠；審查無必修。
- 上線：換版後讀回處置表（成員｜類別｜處置｜復原指令）與鏈總耗時前後兩個數字。

回滾：revert 合併 commit；opt-in 成員可由設定重新開啟。

## 範圍

```yaml
scope:
  - { id: hook-zero-classify, repo: autopilot, paths: [hooks/, scripts/check-hook-inventory.js, scripts/lib/config-keys.json, scripts/lib/no-op-rerun.js] }
```

Codex 鏡像（platforms/codex/plugin/ 下同名檔）隨之同步。
