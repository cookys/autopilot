# completeness-scan：try/finally 後的 return 字面值不判 empty_impl

Fleet-Task: 01MA0WRCX1SY0B3JQAT3CN0P64

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA0WNSRZNPJGBA44NF8SC8KK。

## Scope（M6）
```yaml
scope:
  - { id: empty-impl-return, repo: autopilot, paths: [hooks/tests/completeness-scan.test.sh, platforms/codex/plugin/scripts/completeness-scan.sh, scripts/completeness-scan.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-wrcx1.json）。
