# claude-home read-guard 席位範圍

Fleet-Task: 01M9FJKVD9B8ZT8DAR7DMARCKK（PM 01M9FW9N8FGZDJ0XHACZ9HV4P8 要求單獨提交；01M9FX644Z 裁 A）

## 問題
read-guard 對所有席位一律擋自家 home 設定目錄的列名類指令（find/ls），非紅線席位的日常操作被誤擋；同時 glob 短路與遞迴讀憑證有繞過。

## 做法
- 非紅線席位對自己 home 的 find/ls 只列名放行；遇管線或替換即失效。
- 自家設定目錄不當檔案放行；擋 glob 短路與遞迴讀憑證；dotglob 開啟時萬用字元不再放行。
- 紅線帳號清單 hooks/claude-home-redline-accounts.json 明列。

## 不做
不放寬對憑證檔與他席 transcript 的讀取限制。

## 驗收
hooks/claude-home-read-guard.test.js 與 hooks/tests/claude-home-*.test.sh 全綠，含反向測例。

## Scope（M6）
```yaml
scope:
  - { id: claude-home-seat-scope, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js, hooks/claude-home-redline-accounts.json, hooks/tests/claude-home-card-exception.test.sh, hooks/tests/claude-home-copy-grant.test.sh, hooks/tests/claude-home-drift-md-grant.test.sh, hooks/tests/claude-home-edit-grant.test.sh, hooks/tests/claude-home-hooks-read.test.sh, hooks/tests/claude-home-write-guard.test.sh] }
```

## Review log
- grok-4.7 五代（/fast/seats-twgame/tmp/gates/rv5/chg*.out）；g5 FIX-THEN-SHIP 一條（printf/echo 非讀者組合）依 PM 01M9FX644Z 裁 A 列已知限制，不再追。
