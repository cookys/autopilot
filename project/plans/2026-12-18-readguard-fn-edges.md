# read-guard：函式消費邊角（引號替換、指派後消費、function 關鍵字、換行分隔、$$/<( 擷取）一律重判

Fleet-Task: 01MA31PZADQNSC3742QTZXHPYC

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA2Y3YTW5EP3S1TWWRXWAKDQ。

## Scope（M6）
```yaml
scope:
  - { id: readguard-fn-edges, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rg9-review.json）。
