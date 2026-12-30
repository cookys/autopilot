# 設定目錄守門減少誤擋

Fleet-Task: 01MB2472W6PVGZTNSCJP9RABNF

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MB2472W6PVGZTNSCJP9RABNF。動到守門檔，只進私有分支 fleet-release。

## Scope（M6）
```yaml
scope:
  - { id: guard-false-block-1230, repo: autopilot, paths: [hooks/claude-home-read-guard-absent-cfg.test.js, hooks/claude-home-read-guard-falseblock-1230.test.js, hooks/claude-home-read-guard-pinned-tool.test.js, hooks/claude-home-read-guard-replay1230.test.js, hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js, hooks/lib/seat-tool-allowlist.json, platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json] }
```

## Review log
- 審查：agy gemini-4-neon-high＋codex gpt-6.1-terra SHIP-AS-IS。
