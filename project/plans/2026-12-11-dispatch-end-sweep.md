# 派工結束收尾：保留類結局無新提交就收、結束後背景 reap 所屬 clone

Fleet-Task: 01M9J96TG5EVHEPKF6V20K6BV5

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JACD62XRPWJR1TM6PM9QNN。

## Scope（M6）
```yaml
scope:
  - { id: dispatch-end-sweep, repo: autopilot, paths: [platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/dispatch-residue.js, scripts/dispatch-hetero.sh, scripts/lib/dispatch-residue.js, scripts/lib/dispatch-residue.test.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/closeout-fix/es-g2.rv）。
