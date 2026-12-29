# seat-waste-dispatch-m3-confirm

目標：seat-waste-daily create_ticket 改用 fleet dispatch（任務 01MB1PDA9QJTNV27NSQN7D48KM）。

範圍：合併涉及的 managed 檔案，見 scope 區塊。

驗收：合併後 affected-suites 受影響套件通過；m6-merge-gate 以本計畫頁與 mech receipt 放行。

```yaml
scope:
  - { id: seat-waste-dispatch-m3-confirm, repo: autopilot, paths: [scripts/seat-waste-daily.py] }
  - { id: seat-waste-dispatch-m3-confirm, repo: autopilot, paths: [scripts/seat-waste-daily.test.py] }
```

Fleet-Task: 01MB1PDA9QJTNV27NSQN7D48KM
