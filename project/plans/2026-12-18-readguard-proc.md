# read-guard：不再誤擋 /proc/*/cwd 只讀名稱（train-cleanup），find -exec/xargs/函式消費仍擋；已知限制另開 01MA31PZAD

Fleet-Task: 01MA2PNGPK87CS0JBGD2CXVKJ3

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA2Y3YTW5EP3S1TWWRXWAKDQ。

## Scope（M6）
```yaml
scope:
  - { id: readguard-proc, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js] }
```

## Review log
- 審查：grok grok-4.7（rgsq2-review.json）。
