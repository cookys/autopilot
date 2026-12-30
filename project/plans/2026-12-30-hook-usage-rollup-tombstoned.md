# hook-usage-rollup-tombstoned

目標：修 scripts/hook-usage-rollup.test.js 既有紅：納入 TOMBSTONED_MEMBERS（任務 01MB1X3MVHTHG0ZNCQSAZ48ZAP）。

範圍：scripts/hook-usage-rollup.js 及其 codex 平台鏡像，見 scope 區塊。

驗收：合併後 affected-suites 受影響套件通過；m6-merge-gate 以本計畫頁與 mech receipt 放行。

```yaml
scope:
  - { id: hook-usage-rollup-tombstoned, repo: autopilot, paths: [scripts/hook-usage-rollup.js] }
```

Fleet-Task: 01MB1X3MVHTHG0ZNCQSAZ48ZAP
