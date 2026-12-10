# [feat] dispatch-closeout P1

Fleet-Task: 01M9BD3C4R8MSM7APD6ZWPYW6W

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: dispatch-closeout-p1-g2, repo: autopilot, paths: [.githooks/post-merge, hooks/git/post-merge, hooks/tests/dispatch-closeout.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/dispatch-residue.js, scripts/dispatch-hetero.sh, scripts/lib/dispatch-residue.js, scripts/lib/dispatch-residue.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/bd3c/p12x.rv）。
