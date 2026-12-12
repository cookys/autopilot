# [feat] ticket-run.sh：派出到合併中間不坐模型

Fleet-Task: 01M9GB2AN9A20M8P01Z64NRXK9

## 做法
PM 01M9HW7HXH：實作→審查→affected-suites→merge --no-ff→終態 JSON 由腳本串完，主線只讀終態。Qwen4 實作，grok 修 g1、g2，本席修 g3。

## Scope（M6）
```yaml
scope:
  - { id: ticket-run, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/ticket-run.test.sh, scripts/ticket-run.sh] }
```

## Review log
- neon（gemini-4-neon-high）g1～g3 FIX-THEN-SHIP，g4 SHIP-AS-IS（/fast/seats-twgame/tmp/gates/gb2/rv4.json）。affected-suites --fast 7 套 0 failed。
