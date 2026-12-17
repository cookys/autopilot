# completeness-scan：同區塊前有非 return 敘述的 return 字面值不判 empty_impl

Fleet-Task: 01MA0WRCX1SY0B3JQAT3CN0P64

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA16PR8MJ50MZHJQ66YP88VF。

## Scope（M6）
```yaml
scope:
  - { id: empty-impl-stmt, repo: autopilot, paths: [hooks/tests/completeness-scan.test.sh, platforms/codex/plugin/scripts/completeness-scan.sh, scripts/completeness-scan.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-wrcx3.json）。
