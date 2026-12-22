# safe-delete：worktree／分支刪除的三條件共用規則

Fleet-Task: 01MAD87M6W201M71MP8A8276GE

## 問題
自動清理程式的刪除理由分散：有的看閒置天數，有的看單據狀態、保留標記、patch 相等／squash，有的只看檔案狀態或鎖。曾發生把還在用的目錄、未合併的工作或只剩被忽略資料的目錄刪掉。操作員定案：機械式刪除只能刪「安全、已經合併」的 worktree 與分支，其餘一律不動；判不出來就保留。

## 規則：三項同時成立才可刪
1. **已合併**：HEAD（以及 worktree 所在分支的 tip；刪分支時是分支 tip）必須是遠端 `origin` 的 `develop` 或 `main` 的祖先。不更動任何 ref：用 `git ls-remote origin refs/heads/develop refs/heads/main` 取得遠端 sha；本機沒有該物件時，用 `git fetch --no-tags --no-write-fetch-head --refmap= origin <ref>` 只抓物件，再用 `merge-base --is-ancestor` 直接比較 sha。連不到遠端、沒有 origin、兩個分支都不存在、淺層複本都算判不出來。patch 相等或 squash／cherry-pick 比對不算已合併。
2. **乾淨**：`git status --porcelain --ignored --untracked-files=all` 沒有任何項目；例外只有根目錄的 `.autopilot-worktree`、`.autopilot-worktree.lock`，以及明確的建置產物目錄（沿用 `scripts/lib/dispatch-residue.js` 的 `buildJunkExcludes`／`autopilot-build-junk-exclude` 清單）。清單以外的被忽略檔算不乾淨。進行中的 merge/rebase/cherry-pick/bisect、index 標了 assume-unchanged 或 skip-worktree 但檔案仍在磁碟上、git 指令失敗，都算不乾淨。
3. **沒有行程在用**：`.autopilot-worktree.lock` 沒有被持有，且沒有任何行程的 cwd、exe、開啟中的檔案或映射檔在該目錄之內。某個行程讀不到（權限不足）就當可能有人在用；行程中途結束（ENOENT、ESRCH）不算讀不到；核心執行緒（沒有 exe、cmdline 為空）略過。同一次執行處理多個目錄時行程表只掃一次；真正刪除前對該目錄再重判一次。

不看閒置天數、不看單的狀態、不看是否有標記。分支還被任何 worktree 取出時不可刪；主 worktree、`develop`、`main` 與 `origin` 的預設分支永遠不可刪。

## 實作
- 新共用模組 `scripts/lib/safe-delete.js`：
  - `judgeWorktree({ path, repo, ctx })` / `judgeBranch({ repo, branch, ctx })` 回傳 `{ deletable, reasons, branch, head, unmerged }`；`reasons` 固定代碼：`not_merged`、`merge_unknown`、`dirty`、`dirty_ignored`、`status_unknown`、`in_use`、`use_unknown`、`parent_repo_missing`、`git_metadata_missing`、`checked_out`、`main_worktree`。`unmerged` 列出未合併提交的 sha 與標題，最多 20 筆並附總數。
  - `deleteWorktree` 先重判，再用不帶 `--force` 的 `git worktree remove`；`deleteBranch` 先重判，再用 `update-ref -d refs/heads/<名稱> <判斷時的 tip>`。
  - 命令列入口：`node scripts/lib/safe-delete.js judge --repo <目錄> [--worktree <路徑>]... [--branch <名稱>]... --json`，輸出 schema `autopilot.safe-delete/1` 的單一 JSON；只判斷不刪。
- 本次改用的程式：`scripts/dispatch-status.js --reap` 的 worktree 判斷（manifest 紀錄檔保留邏輯不變）、`scripts/reap-scratch-checkouts.js`、`scripts/reap-dispatch-worktrees.sh` 的 `reap`（保留原本更嚴條件再加上 A 必成立，阻擋項目列在 `safe_delete_kept` 附 `reasons`）、`scripts/reap-retained-hetero-worktrees.sh` 退役為只印一行改用 `repo-residue-sweep` 並以 0 結束、不做任何刪除。
- 原本會刪、現在不刪的項目都列在輸出並附 `reasons`。

## 三階段
1. **第一階段（本次）**：新增 `scripts/lib/safe-delete.js` 與三條件判斷、刪除入口與 CLI；上列四支刪除程式改用；測試與計畫文件。
2. **第二階段**：`scripts/repo-residue-sweep.js`、`close-session`、`scripts/lib/dispatch-residue.js` 全面改用同一判斷；整理並固定穩定的 JSON 入口／schema，讓 shell 與其他消費端只透過同一個判斷來源取得結果，不再各自重寫天數、標記、patch 相等或取消狀態規則。
3. **第三階段**：每個席次收到一則通知，說明新規則與改用共用判斷；更新 `repo-hygiene` skill 與相關文件，移除舊的天數／archive 流程指引。

## 不改
本階段不改 `scripts/repo-residue-sweep.js`、`close-session`、`scripts/lib/dispatch-residue.js`；不新增 hook 或 gate；不動版本號。

## 驗收
- `scripts/lib/safe-delete.test.js`：以暫存目錄與本機 bare repo 當 origin；保留案例（閒置 30 天但未合併、來源 repo 不見、單已取消、只有被忽略檔的資料目錄、有未追蹤檔、squash、cherry-pick、origin 連不到、行程 cwd 在內、行程讀不到、分支被另一 worktree 取出）、可刪案例（已合併、乾淨、沒人用）、判斷前後 `git for-each-ref` 完全相同、三條件各自負對照。
- 更新 `hooks/tests/dispatch-status-reap.test.sh`、`hooks/tests/reap-scratch-checkouts.test.sh`、`hooks/tests/reap-dispatch-worktrees.test.sh`、`hooks/tests/reap-retained-hetero-worktrees.test.sh`、相關呼叫者測試；舊天數／標記／patch 相等期待改成新規則，每個改動的測試在 commit 訊息說明原因。
- `timeout 300 bash scripts/sync-all.sh` 與相關測試全綠。

```yaml
scope:
  - { id: safe-delete-rule, repo: autopilot, paths: [scripts/lib/safe-delete.js, scripts/lib/safe-delete.test.js, scripts/dispatch-status.js, scripts/reap-scratch-checkouts.js, scripts/reap-dispatch-worktrees.sh, scripts/reap-retained-hetero-worktrees.sh, scripts/lib/config-keys.json, hooks/tests/dispatch-status-reap.test.sh, hooks/tests/reap-scratch-checkouts.test.sh, hooks/tests/reap-dispatch-worktrees.test.sh, hooks/tests/reap-retained-hetero-worktrees.test.sh, hooks/tests/build-artifact-reap.test.sh, hooks/tests/worktree-removal-live-guard.test.sh, docs/scripts-inventory.md, docs/dev/scripts-index.md, skills/repo-hygiene/SKILL.md, references/hetero-dispatch.md, platforms/codex/plugin/scripts/lib/safe-delete.js, platforms/codex/plugin/scripts/dispatch-status.js, platforms/codex/plugin/scripts/reap-scratch-checkouts.js, platforms/codex/plugin/scripts/reap-dispatch-worktrees.sh, platforms/codex/plugin/scripts/reap-retained-hetero-worktrees.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/skills/repo-hygiene/SKILL.md, platforms/codex/plugin/references/hetero-dispatch.md, project/plans/2026-12-22-safe-delete-rule.md] }
```
