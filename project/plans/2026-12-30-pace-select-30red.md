# pace-select-30red

目標：pace-select 30 紅修復（任務 01MB09JY42ZZRE2ZEQY4WTJM4V）。

範圍：合併涉及的 managed 檔案，見 scope 區塊。

驗收：合併後 affected-suites 受影響套件通過；m6-merge-gate 以本計畫頁與 mech receipt 放行。

```yaml
scope:
  - { id: pace-select-30red, repo: autopilot, paths: [scripts/lib/routing-table.json] }
  - { id: pace-select-30red, repo: autopilot, paths: [scripts/pace-select.js] }
```

Fleet-Task: 01MB09JY42ZZRE2ZEQY4WTJM4V
