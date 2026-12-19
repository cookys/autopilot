# decision_gate/class_close 預設由 Rust enforce、不再起 node；hook-native-status.sh 讀回（PM 01MA6DZN3E：既有 Rust live 路徑的預設切換與唯讀讀回，不是新機制；有回退開關 AUTOPILOT_NATIVE_ENFORCE=0）

Fleet-Task: 01MA6CR59EE13MR5XBR6A7CWF4

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA6DZZG4855HAXVFJ3XGNE9V。

## Scope（M6）
```yaml
scope:
  - { id: rustsw-native-enforce, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/fleet-hook-run.sh, hooks/tests/fleet-hook-run-native-enforce.test.sh, platforms/codex/plugin/scripts/hook-native-status.sh, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/hook-native-status.sh, scripts/lib/config-keys.json] }
```

## Review log
- 審查：grok SHIP-AS-IS g3 SHIP-AS-IS（review.json）。
