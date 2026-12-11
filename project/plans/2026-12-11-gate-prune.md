# [feat] 刪六道無出處的派工守門

Fleet-Task: 01M9HS36B8TEB6CE9BAAHA8QXH

## 做法
PM 01M9HW4CVY：bwrap 巢狀 worktree、local 未列端點、claude-native 模型名檢查、context budget、合約摘要變動、vision-guard 六道刪除或改 stderr NOTE；分支已存在、--model 必填、bwrap not found 三列保留。grok 4.7 low 實作。

## Scope（M6）
```yaml
scope:
  - { id: gate-prune, repo: autopilot, paths: [docs/scripts-inventory.md, hooks/tests/claude-native-model-preflight.test.sh, hooks/tests/dispatch-gate-prune.test.sh, hooks/tests/dispatch-hetero-part2.test.sh, hooks/tests/dispatch-hetero-part5.test.sh, hooks/tests/dispatch-hetero-sandbox.test.sh, hooks/tests/resolve-endpoint-transport.test.sh, platforms/codex/plugin/scripts/dispatch-anthropic-review.js, platforms/codex/plugin/scripts/dispatch-author.sh, platforms/codex/plugin/scripts/dispatch-consult.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/lib/engine-vision.json, platforms/codex/plugin/scripts/lib/vision-guard.js, scripts/dispatch-anthropic-review.js, scripts/dispatch-author.sh, scripts/dispatch-consult.sh, scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, scripts/lib/engine-vision.json, scripts/lib/vision-guard.js, scripts/vision-guard.test.js] }
```

## Review log
- neon（gemini-4-neon-high）g1 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/q4gw/prune-rv3.json）。affected-suites --fast 9 套 0 failed。
