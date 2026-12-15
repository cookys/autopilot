# 修 RFA3 的 9 條（child end 收尾、jsonl 換行、lease 安全檔名、task 整串比對、聊天欄位不重疊、timeout>0、失敗記錄參數順序、pinned 拒絕回非零、stderr 範圍）；只審相對 RFA3 的差異

Fleet-Task: 01M9SXAA8GA8QRQPYJ9DKDN1CF

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9SXAA8GA8QRQPYJ9DKDN1CF。

## Scope（M6）
```yaml
scope:
  - { id: conv-RFAFIX1, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/refill-adapter.sh, scripts/dispatch-refill.sh, scripts/refill-adapter.sh, scripts/tests/dispatch-refill.test.sh, scripts/tests/refill-adapter.test.sh] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-RFAFIX1-review.json）。
