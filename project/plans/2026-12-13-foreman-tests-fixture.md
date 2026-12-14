# foreman 測試共用 fixture（sitting 變快）＋campaign 間還原 home/tmp

Fleet-Task: 01M9N8NDM8Y7CCR9BEJHYXSHSX

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9N8NDM8Y7CCR9BEJHYXSHSX。

## Scope（M6）
```yaml
scope:
  - { id: foreman-tests-fixture, repo: autopilot, paths: [evals/foreman-conformance-record.json, evals/foreman-eval-runner.js, evals/foreman-eval-sandbox.js, platforms/codex/plugin/evals/foreman-conformance-record.json, platforms/codex/plugin/evals/foreman-eval-runner.js, platforms/codex/plugin/evals/foreman-eval-sandbox.js, platforms/codex/plugin/scripts/check-test-cli-timeout.baseline.json, scripts/check-test-cli-timeout.baseline.json, scripts/foreman-eval-sandbox-campaign-reset.test.js, scripts/foreman-remote-sitting.test.js, scripts/foreman-sitting.test.js] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（r5-review.json）。
