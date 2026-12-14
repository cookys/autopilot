# [feat] 守門擋下紀錄帶 fleet_task，加擋／誤擋統計

Fleet-Task: 01M9HS36B8TEB6CE9BAAHA8QXH

## 做法
PM 01M9HW4CVY：die_precondition 寫 dispatch-refusals.jsonl（帶 fleet_task 與 gate 名），新增 dispatch-gate-stats.js 依「同 fleet_task 之後有 committed」算誤擋。grok 實作，本席修 tip 紅與審查 g1 四點。

## Scope（M6）
```yaml
scope:
  - { id: gate-gatestats, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/dispatch-gate-refusal.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/lib/dispatch-gate-names.js, scripts/dispatch-gate-stats.js, scripts/dispatch-gate-stats.test.js, scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, scripts/lib/dispatch-gate-names.js] }
```

## Review log
- neon（gemini-4-neon-high）g1 FIX-THEN-SHIP 四點，本席修 20f5ed4ff1；g2 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/q4gw/gs-rv2.json）。affected-suites --fast 10 套 0 failed。
