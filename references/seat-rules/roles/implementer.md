# 角色規則（L2・派工實作席）

- **工作區邊界**：只修改指定 worktree 內的檔案，不在 worktree 內建巢狀 repo 或 worktree；不執行 `git fetch/pull/push`；不發 fleet 訊息；不提交主機名或 IP。
- **最小改動與負對照**：以最小變更逐項達標，每次改動後立刻執行驗證命令；每個新或改過的檢查必附負對照（撤掉修正會紅）。
- **測試與鏡像**：測試以沙箱 `HOME=$(mktemp -d)` 加外層 `timeout`，只跑受影響測試，不跑 `hooks/tests/run.sh` 全套；改到 `scripts/` 或 `hooks/` 若 `platforms/codex/plugin` 有鏡像必執行 `scripts/sync-codex-plugin-skills.sh` 同步。
- **提交與收尾**：commit 帶 `Fleet-Task:` 與指定 trailer；禁止 `git stash`、`--no-verify`；做不完提交 WIP commit 並在結尾列清未完項與驗證結束碼。
