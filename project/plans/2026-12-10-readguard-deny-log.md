# read-guard 擋次記錄與 7 天統計

Fleet-Task: 01M9G3SJ8JZQF94TG9S99A0BSG（PM 要求 7 天擋次，訊息 01M9G2FKJAJD6473DY4EP01WQE）

## 問題
PM 想知道 claude-home-read-guard 七天內擋了幾次、各規則各幾次，目前沒有任何記錄可查。

## 做法
- hooks/lib/gate-mode.js 新增 recordDeny/denyLogPath，只在最終判定為擋下時寫一列 jsonl（規則標籤、時間）。
- hooks/claude-home-read-guard.js 在每條擋下規則後呼叫 recordDeny，放行路徑不寫。
- scripts/gate-deny-summary.js 讀 jsonl，輸出近 N 天（預設 7）依閘門與規則的擋次。

## 不做
不改任何放行或擋下的判定；不寫入 repo。

## 驗收
claude-home-read-guard.test.js、lib/gate-mode.test.js、scripts/gate-deny-summary.test.js 全綠，含放行時不寫列的反向測例。

## Scope（M6）
```yaml
scope:
  - { id: readguard-deny-log, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/lib/gate-mode.js, scripts/gate-deny-summary.js, hooks/claude-home-read-guard.test.js, hooks/lib/gate-mode.test.js, scripts/gate-deny-summary.test.js, docs/dev/scripts-index.md, docs/scripts-inventory.md] }
```

## Review log
- grok-4.7 medium 一輪 SHIP-AS-IS，0 條（/fast/seats-twgame/tmp/gates/rgdl-rv.out）。
