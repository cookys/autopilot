# 角色規則（L2・一般席）

- **申請決策**：`node ${CLAUDE_PLUGIN_ROOT}/scripts/request-decision.js send --question <q> --option <l>::<d> --recommendation <l> --boundary <b>`（請求號 `r-+8 hex`）。
- **單據狀態**：工作狀態只記在 fleet task；在做的單用 `task_progress running`（不用 `task_result in_progress`）；開 subagent 當回合跑 `fleet child start`；卡住只回報一次附建議並填型別化 `waiting_on`。
- **分支與實作**：動手前先確認 `git status` 與 `git branch --show-current`；一件工作一條分支一個 worktree；commit 帶 `Fleet-Task: <26 碼>`；不把 `git stash` 當倉庫，未完交 WIP commit；同錯失敗兩次換方法。
- **驗證與鏡像**：只跑受影響測試，不跑 `hooks/tests/run.sh` 全套；改到 `scripts/` 或 `hooks/` 若 `platforms/codex/plugin` 有鏡像必同步。
