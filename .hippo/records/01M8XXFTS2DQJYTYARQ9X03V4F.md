---
id: 01M8XXFTS2DQJYTYARQ9X03V4F
kind: issue
created: 2026-12-03T12:18:55.906Z
---
- **Since**: 2026-12-03
- **Problem**: scripts/scrub-tracked.js 以副檔名判斷純文字。evidence/setup.txt 若內容是 shell，會被改寫但只當純文字處理；無 NUL 的 ar 檔若改名成 txt，會被判成文字而改壞。
- **Impact**: 極少數歷史檔可能被改壞；只在 --apply 時發生，預設 dry-run 不受影響。
- **Trigger**: 下次調整 scrub-tracked 的二進位判斷時
- **Source**: PM 要求記一行（impl_review 第 6 輪殘留，裁定 01M8XXCACYBXVC1HCS7Z9858V9）。
