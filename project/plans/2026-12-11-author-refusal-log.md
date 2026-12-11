# [fix] dispatch-author 擋下也寫 dispatch-refusals.jsonl

Fleet-Task: 01M9HS36B8TEB6CE9BAAHA8QXH

## 做法
改後盤點發現 dispatch-author.sh 的 die_precondition 只 emit_result，不寫 refusals，author 的擋下進不了 dispatch-gate-stats。照 dispatch-review.sh 寫一列（script、gate、fleet_task），鏡像同步，加測例。grok 實作。

## Scope（M6）
```yaml
scope:
  - { id: author-refusal-log, repo: autopilot, paths: [hooks/tests/dispatch-gate-refusal.test.sh, platforms/codex/plugin/scripts/dispatch-author.sh, scripts/dispatch-author.sh] }
```

## Review log
- neon（gemini-4-neon-high）g1 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/q4gw/authref-rv.json）。affected-suites --fast 8 套 0 failed。
