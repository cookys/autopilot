# 派工端接上暫存登記

Fleet-Task: 01MAWRS9NFZ8A1H11SCG2V9QCF

## 做法
派工器向機隊暫存登記取自建暫存目錄，回收只刪自己建且仍為空的目錄；取不到登記就照舊用 mktemp。codex gpt-6.1-terra 實作，PM 01MAWZ5RBS 准改派。

## Scope（M6）
```yaml
scope:
  - { id: tmpowner-fx5, repo: autopilot, paths: [hooks/tests/dispatch-tmp-registry.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/worktree-reap.sh, platforms/codex/plugin/scripts/reap-dispatch-worktrees.sh, scripts/dispatch-hetero.sh, scripts/lib/worktree-reap.sh, scripts/reap-dispatch-worktrees.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS，head b5d6fa7350。
