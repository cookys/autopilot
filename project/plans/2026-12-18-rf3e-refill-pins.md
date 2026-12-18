# 補位統一步驟 3：未開啟時新引擎區塊不執行

Fleet-Task: 01MA2Y7TDXBHREX9A9K54XK714

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: rf3e-refill-pins, repo: autopilot, paths: [hooks/tests/dispatch-refill-pins.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/ticket-run.sh, scripts/dispatch-hetero.sh, scripts/dispatch-refill.sh, scripts/ticket-run.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rf3e-review.out）。
