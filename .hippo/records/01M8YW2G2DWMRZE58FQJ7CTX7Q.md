---
id: 01M8YW2G2DWMRZE58FQJ7CTX7Q
kind: issue
created: 2026-12-03T21:13:24.813Z
---
- **Since**: 2026-12-03
- **Problem**: 分支 fix/bl-0395 worktree 有 WIP commit 待交時，pre-commit 拒絕：platforms/codex/plugin/profiles/baselines/claude-hooks.json was deleted 且 codex plugin payload has drifted。需跑 sync-codex-plugin-skills.sh dry-run 查因並修正或寫明。
- **Impact**: 帶這個漂移的分支都無法 commit。
- **Trigger**: 平台線排入；現在即可開工
- **Source**: fleet task 01M8TEEJBS79SN260H5FM2N81E
- **Pointer**: none
