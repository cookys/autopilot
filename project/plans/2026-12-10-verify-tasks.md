# 驗收執行器 scripts/verify-tasks.js

Fleet-Task: 01M9GB2AN9A20M8P01Z64NRXK9（PM 裁定 01M9GH763V；01M9GHT2P0 改為一般優先）

## 問題
PM 今天讀到 137 張單已合併卻沒結；0 張有機器可查的完成條件。一直催沒用，要改成實測驗收。

## 做法
- 對單號清單平行開唯讀工作者，只用 grok-4.7 low 或本機 Qwen4/27b，不用 Claude。
- 工作者實跑唯讀檢查，每張單判為 verified、not_met、cannot_verify 或 no_artifact 其中一種。
- 證據只有「版本相等」的，降為 not_met。
- 不帶 --apply 時完全不寫 fleet；PM 開的單標 needs_pm_accept。

## 驗收
- 測試全綠，含反向對照：只有版本相等的證據會被降級、不帶 --apply 時寫入次數為 0。
- 試跑 20 張，結果交 PM。

## Scope（M6）
```yaml
scope:
  - { id: verify-tasks, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, scripts/tests/verify-tasks.test.js, scripts/verify-tasks.js] }
```

## Review log
- 實作：grok-4.7 low。
- 審查：gemini-4-neon-high，g1、g2 判 FIX-THEN-SHIP；g2 的必修由本席 XS 修，delta 判 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/verify/rv3.out）。
