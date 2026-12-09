# hooklog-fields：hook 記錄補 session、tool、digest 三欄，並加唯讀量測腳本

Fleet-Task: 01M9CSAF6279ZTHGX730NZYYMB · PM 授權：01M9CSKR191DCH7A7H100G7V3W（範圍收窄為量測）與 01M9CTTF2M（補 hook-log 欄位）；單上第 4 點

## hooklog-fields

問題：hook-log 與 guard-stats 的記錄沒有 session、tool、輸入摘要，量不出「被擋後改寫再過」的誤擋率；另外 owner-question-guard 每次 Stop 都讀滿 16 MB transcript，是最慢的 Stop 成員。

機制：
1. `hooks/_shared/hook-log.js` 每筆記錄加選填的 session、tool、digest；digest 只記 `{sha16, len}`，不記內容。所有成員自動帶欄位。
2. 新增唯讀腳本 `scripts/hook-member-stats.js`：每成員 14 天的啟用狀態、呼叫數、擋停、改寫、耗時；零擋停分三組；無記錄成員不算 0；`--seat` 篩選；60 秒內同 session、同工具、同摘要先擋後放行的配對。不讀訊息內容與憑證。
3. owner-question-guard 擋停語意不變，只讀 transcript 尾段需要的部分。沙箱 16 MB fixture 中位數 152 到 53 ms。
4. codex 鏡像與 hooks/ 逐位元組相同。

驗收：affected-suites 綠；neon 異質審查見收據；`hook-member-stats` 讀到新欄位。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: hooklog-fields, repo: autopilot, paths: [hooks/, platforms/codex/plugin/hooks/, scripts/hook-member-stats.js, scripts/sync-codex-plugin-skills.sh, platforms/codex/plugin/scripts/sync-codex-plugin-skills.sh] }
```
