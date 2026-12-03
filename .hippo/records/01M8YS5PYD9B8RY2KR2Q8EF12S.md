---
id: 01M8YS5PYD9B8RY2KR2Q8EF12S
kind: issue
created: 2026-12-03T20:22:44.429Z
---
- **Since**: 2026-12-03
- **Problem**: affected-suites 在乾淨 develop 同樣紅三處：test-suite-finalize-gate（guard-stats.test.sh 缺 finalize_test）、codex-plugin-package（2 條 guided payload）、mods/live run-tests（10 條）。
- **Impact**: 每次合併都要對照清單才能判斷是否新紅，容易漏看分支新增的紅。
- **Trigger**: 有人修
- **Source**: autopilot lane 2026-12-04 affected 對照乾淨 develop
- **Pointer**: none
- **Context**: 證據：本席 2026-12-04 在 origin/develop 77cf254cc 乾淨 worktree 重跑，三處失敗訊息與分支上一致。
