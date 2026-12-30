# CLAUDE.md 細節（從根檔搬來，字句不變）

根 `CLAUDE.md` 只留每一輪都用得到的 Goal、界線與對照表；步驟、指令與歷史原因放這裡與 `docs/dev/how-we-work.md`。搬移對帳見 commit 訊息與審查紀錄；界線條目一字未改寬。

## 這個 repo 是你的

長期維護：權責內壞了、過時、重複、沒測的，不等指示就修；修不了的進 backlog 並註明影響。

## 權責內不到驗收不停

完成定義照全域「Done = used」（本 repo：live 釘在該 SHA）。閘門類變更另需在 live 做一次反向探測（故意違規，確認擋得住）。

## Worktree 與分支衛生

- **先確認分支再動手**：編輯前、恢復 session 或換情境後，先跑 `git status` 與 `git branch --show-current`。
- **一件工作一條分支一個 worktree**：分支用 `feat/<slug>` 或 `fix/<slug>`，從最新 develop（或本 repo 主幹）開出。hetero worktree 放 `<repo>/.claude/worktrees/`，由 hetero rail script 建立、`scripts/reap-dispatch-worktrees.sh` 清理。主 checkout 只做整合，不在上面開發。換單用 `git switch` 重用。
- **平行 worktree 不共用相依目錄**：各自的 node_modules、venv、build 輸出，不用 symlink。
- **commit 帶 trailer**：每個 commit 加 `Fleet-Task: <26 碼單號>`。不在 develop 或 main 直接 commit 功能改動。
- **合併**：`git merge --no-ff` 合進 develop，訊息寫審查結論和 tip 綠燈；main 只在 PM 給 go 後合；共用分支禁止 force-push 和改寫歷史。
- **合併後當場清乾淨**（tier 0）：刪本地與遠端分支、移除對應 worktree，最後 `git worktree prune`。用共用刪除工具（`scripts/repo-residue-sweep.js`，遠端分支 `scripts/prune-merged-branch.js`，會記帳）；沒裝的地方用 `git worktree remove`，不加 `--force`。
- **沒合併的分支**：照 `~/.config/fleet-rules/shared-rules.md`「分支和 worktree」。
- **不把 stash 當倉庫**：一輪結束還有未提交的工作，就在分支提交 WIP commit，不留 stash。
- **live 只跑 pin 住的 sha 或 tag**，不跑分支最新 commit。換版走既有流程：每台主機先備份並記下 sha16，寫好回滾指令。
- **測試不碰正式環境**：worktree 和測試一律用沙箱 HOME 或暫存目錄，不讀寫 live 的設定、狀態、憑證。
- **主 checkout 是 live plugin**：由 hangar pin 住；開發在獨立 clone 進行。

其他 agent：[`AGENTS.md`](../../AGENTS.md)；[portability](../../references/multi-agent-portability.md)。

session 讀或改目錄下檔案時載入目錄規則：`{scripts,skills,references,platforms,mods}/CLAUDE.md`；腳本裡組出的路徑不觸發載入，故漏了會出事的規則也留在本檔（原句指根檔，隨本節搬移）。

## 這個 repo 是什麼

34 skills, 3 methodology agents、59 hooks (58 wired, 1 disabled)。

## Scripts（寧可腳本不靠判斷）

**手寫機械步驟前先查 `scripts/`**（清單位置見根檔對照表）。

- 新關卡：真事故、登記 gates-registry、14 天到期。
- 每個新增或修改的檢查（gate、hook、scan）附反向對照：故意弄壞的案例先紅後綠（[evidence-discipline §58](../../references/evidence-discipline.md)）。

## Skill 演進與嚴重度詞彙

[`skills/CLAUDE.md`](../../skills/CLAUDE.md) · [severity vocabulary](_archive/entry-docs/claude-md-detail.md#severity-vocabulary)：🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion

## 版本

只用 `scripts/sync-version.js` 調版。3.0.0 final 即操作員的「3.0.0.0 major」；開發期用 3.0.0-alpha.N、續自 alpha.7（不退回 alpha.1）。對照表與碰撞程序：[`docs/dev/versioning.md`](versioning.md)。

- 出版觸發：`develop` 比線上版多 50 個提交，或距上次出包過 24 小時，就出一包（併進 `fleet-release`、跑祖先自檢查、出 `~/.local/share/autopilot-release/<sha>/` 包、走 `ap-pin-fleet` canary 先行），不等任何一件未合併的工作；下一包再帶新修正。

## Process rules

- 閘門、檢查、hook、審查輪、流程規定：先答 pm repo `knowledge/harness-structure-earns-its-place.md` 第 3 節九條；審查新增檢查時要作者附第 1、5、6 條答案。
- Mission graphs：node `verification_commands` 保持快且固定，絕不 `bash hooks/tests/run.sh`；改封存過的 graph 會壞掉釘住的 digest。
- Pre-merge：`affected-suites.js --base develop --fast --run`（上限 5 分鐘，exit 5 = 拆單）；`develop` 有動但 `git merge-tree` 乾淨可免重跑。`scripts/post-merge-suite.sh` 每個 release train 一次，不每張單跑；出現新紅就 revert 引進的那次合併。`QC-Verdict` 只算 first-parent 的 `develop`/`main` 合併，不算 lane commit。慢關卡開 fleet task：砍掉該輪點名的測試。
- 合併關卡對被合併分支的尖端跑 `check-phase-review-receipt.js`，不是最後受審的 head；審後改產品碼要重審；到輪數上限只有 PM 裁定加 post-head 帳本能過（[`hetero-loops.md`](../../skills/dev-flow/references/hetero-loops.md)）。
- 沒有 hosted CI（操作員裁定）；suite 與合併關卡都在本機跑。
- 不讀、不印、不複製憑證；派工子席給一次性 config 目錄，只種 `.credentials.json`，不用真的 `~/.claude`（[`references/hetero-dispatch.md`](../../references/hetero-dispatch.md)）；破壞性操作照全域 Red lines 分級。
- SHIP-AS-IS 審過的分支在 suite 綠了就合進 `develop`，不批次囤合；逾 1 小時 `check-unmerged-ship.js` 會標。
- CN gate 跟著 endpoint 營運方：受限雲端要乾淨任務書加全新非 repo 沙箱；本地名稱要在本地解析。哪些資料能給哪個模型照 `~/.config/fleet-rules/shared-rules.md`「資料能給哪個模型」。

## Don't

- 使用者要看的檔案或 diff 不 `cat`、不重打：呼叫 `mcp__autopilot__show`（`path`/`diff`），只給使用者看、回一行；分析用 Read。
- 派工的 model/mode 不寫死在 skills；用 `scripts/resolve-dispatch.sh`。
- 文件不寫「手動檢查 TODO/FIXME」；呼叫 `scripts/completeness-scan.sh`。
- 審查邏輯不內列禁語；呼叫 `scripts/check-redispatch-prompt.sh`。
- 不新增嚴重度詞彙；用上面統一的四級。
- 不加信任機制（hash 鏈、帳本、attestation）；用獨立重新推導驗證（[ADR-0001](adr/0001-verification-over-attestation.md)）。
- 不複述審查者會讀的內容：code-review.md Invocation § 為準，reviewer.md Workflow §1 引它。
- Scripts-inventory 不放 release notes；歷史歸 `CHANGELOG.md`（`scripts/CLAUDE.md`）。
- 不宣稱未驗證的跨平台 env var/CLI 子命令（[doc](../../references/multi-agent-portability.md) § "Corrected — previously mislabelled"）。
- session 轉錄、考試候選對話、原始審查文字不進本 repo（公開）；放 host evidence 目錄，只提交計數、verdict 和 sha。
