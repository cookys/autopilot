# 程序細節（L3・分支、Worktree、合併與換版）

> 按需載入（Layer 3）：僅在建立 worktree、合併分支、清理孤兒、執行 pre-merge gate 或換版時讀取，不常駐每席。

## 1. 分支與 Worktree 衛生

- **開始前確認**：編輯前與恢復 session 後先執行 `git status` 與 `git branch --show-current`，確認位於正確分支與 worktree。
- **一件工作一條分支一個 worktree**：分支命名採 `feat/<slug>`、`fix/<slug>`、`chore/<slug>`、`docs/<slug>`（多階段可用 `<type>/v<version>-<short-name>`），自最新 `develop` 開出。hetero worktree 由派工鐵軌建立於 `<repo>/.claude/worktrees/`，以 `scripts/reap-dispatch-worktrees.sh` 清理。主 checkout 僅供整合，不直接開發；換單時用 `git switch` 重用。
- **不相依共用**：平行 worktree 各持獨立 `node_modules`、venv 與 build 輸出，不用 symlink。
- **不把 stash 當倉庫**：一輪結束若有未完改動，提交 WIP commit，不使用 `git stash`。
- **沒合併的分支**：照 `~/.config/fleet-rules/shared-rules.md`「分支和 worktree」。

## 2. 合併前與合併後閘門

- **Pre-merge**：跑 `node scripts/affected-suites.js --base develop --fast --run`（上限 5 分鐘，逾時 exit 5 須拆單）；若 `develop` 前進但 `git merge-tree` 乾淨可免重跑。
- **審查收據**：合併閘門執行 `scripts/check-phase-review-receipt.js` 對齊即將合併的分支 tip（非上次審查 head）；審查後若有產品碼改動，僅當修正動到設計時才重審那個提交，惟動到共用核心、憑證、資料遷移或 root 工具的產品碼時，該段差異仍須重審；到上限時僅接受 PM 裁定加 post-head ledger（見 `skills/dev-flow/references/hetero-loops.md`）。
- **合併與清理**：用 `git merge --no-ff` 併入 `develop`，合併訊息附審查結論與 tip 測試綠燈；`main` 僅於 PM 核准 go 後合併。併入後當場刪本地／遠端分支、移除對應 worktree 並跑 `git worktree prune`。
- **換版車全套**：`scripts/post-merge-suite.sh` 每班換版車驗一次（不逐單於併入後執行、不逐單擋 go），出現新增紅測即歸因並 revert 引入該紅測的合併；SHIP-AS-IS 分支測試全綠即合併，不批次囤積（`check-unmerged-ship.js` 逾 1 小時警示）。
- **Mission 圖驗證**：節點 `verification_commands` 維持快速固定檢查，絕不寫 `bash hooks/tests/run.sh`；已封存（sealed）圖不直接改動以免破壞 pinned digest。

## 3. Live Pin、換版與 CN Gate

- **Live 只跑 pin 住的 sha 或 tag**，不跑分支最新 commit；換版依既有流程先備份、記 sha16 並附回滾指令。
- **憑證與 CN 閘門**：派工子行程僅給臨時設定目錄（只種子 `.credentials.json`），絕不給真實 `~/.claude`（見 `references/hetero-dispatch.md`）。CN gate 依端點營運商判定：受限雲端須在乾淨非 repo 沙箱內以潔淨簡報執行，本機名稱須本機解析；哪些資料能給哪個模型照 `~/.config/fleet-rules/shared-rules.md`「資料能給哪個模型」。
