# 沙箱 TMPDIR：本機/cc-shim 子執行者可寫暫存（PM 裁定到上限 A）

Fleet-Task: 01M9VHV8FT3HMSSX8HBA0EYYDP

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9W099XN1TKAM2DNXB9FS5ZK。

## Scope（M6）
```yaml
scope:
  - { id: conv-SBXTMP, repo: autopilot, paths: [hooks/tests/dispatch-hetero-local-default.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/dispatch-hetero.sh, scripts/tmp-residue-allowlist.json] }
```

## Review log
- 審查：codex （PM 到上限裁定，審查原判 FIX-THEN-SHIP；rm-SBXTMP8-review.json）。
