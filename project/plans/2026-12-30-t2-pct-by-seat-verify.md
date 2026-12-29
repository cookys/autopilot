# t2-pct-by-seat-verify

目標：t2-pct-by-seat 驗證：t2-autocompact 沙箱隔離宿主 autoCompactWindow（任務 01MB11SHSSQ9JVTKN1QJVKE63K）。

範圍：合併涉及的 managed 檔案，見 scope 區塊。

驗收：合併後 affected-suites 受影響套件通過；m6-merge-gate 以本計畫頁與 mech receipt 放行。

```yaml
scope:
  - { id: t2-pct-by-seat-verify, repo: autopilot, paths: [hooks/context-budget-lib.js] }
  - { id: t2-pct-by-seat-verify, repo: autopilot, paths: [scripts/lib/config-keys.json] }
  - { id: t2-pct-by-seat-verify, repo: autopilot, paths: [scripts/lib/config-path.js] }
```

Fleet-Task: 01MB11SHSSQ9JVTKN1QJVKE63K
