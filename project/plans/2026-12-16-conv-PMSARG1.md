# post-merge-suite／bg-quiet：需要值的選項缺值時 exit 2，不再 shift 2 空轉

Fleet-Task: 01M9XH6CPRSCMC2524RNQ4R5GE

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9XH6CPRSCMC2524RNQ4R5GE。

## Scope（M6）
```yaml
scope:
  - { id: conv-PMSARG1, repo: autopilot, paths: [hooks/tests/post-merge-suite.test.sh, platforms/codex/plugin/scripts/bg-quiet.sh, platforms/codex/plugin/scripts/post-merge-suite.sh, scripts/bg-quiet.sh, scripts/bg-quiet.test.sh, scripts/post-merge-suite.sh] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-PMSARG1-review.json）。
