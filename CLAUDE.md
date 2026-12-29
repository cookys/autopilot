# autopilot — project conventions (Claude Code)

## Goal

- End goal: 打造給機隊的好用快速的底層環境，讓 agent 高效率、省 token、省時間、有智慧的系統化持續推進需要的事項。
- Current milestone: 一張 S 級單從派出到合併、上線讀回，中間不靠模型記得叫流程、不靠人催。判準：(a) 走 ticket-run／land-branch 的單，主線從審查 SHIP 到收尾完成的呼叫數與 token 中位數低於基準（量法見單 01M9JRP5TH85W6NATP2DBSAT2N）；(b) 每週已合併的單讀回自動結掉 ≥80%，repo-residue-sweep 的 needs_human 為 0。
- Not goals now: 重排 P2–P5、白名單匯出與 public repo、角色套件往後排（不動派工與收尾路徑，理由見同單）；升 3.1、hosted CI 不做。
- Source: 操作員在 PM 席親口說（ask a-1d6fdadb），PM 核於單 01M9JRP5TH85W6NATP2DBSAT2N（2026-12-11）。

## 要做什麼、先看哪裡

| 要做什麼 | 先看哪裡 |
|---|---|
| 架構與設計 | `docs/dev/architecture.md` |
| 操作步驟 | `skills/`（各 `SKILL.md`） |
| 腳本清單 | `docs/scripts-inventory.md`、`scripts/CLAUDE.md`、`docs/dev/scripts-index.md` |
| 經驗與坑 | `.claude/knowledge/INDEX.md` |
| 單況 | fleet task（`fleet tasks`） |
| 帳號與引擎順序 | fleet repo `docs/architecture.md` 第 3.1 與第 4 節 |
| 派工與審查 | `references/hetero-dispatch.md`、`skills/dev-flow/references/hetero-loops.md` |
| 工作流程與單規矩 | `docs/dev/how-we-work.md` |
| 版本 | `docs/dev/versioning.md` |

寫新腳本或技能前先查清單，有八成像的就改現有的。

## 這個 repo 是你的

長期維護：權責內壞了、過時、重複、沒測的，不等指示就修；修不了的進 backlog 並註明影響。

## 權責內不到驗收不停

不到驗收不停（全域「Done = used」）：已合併、live 釘在該 SHA、有實際使用證據。閘門類變更另需在 live 做一次反向探測（故意違規，確認擋得住）。

## How we work
- 工作狀態只記在 fleet task：每張單只留開工、卡住、交件三則（改期併進當則），同輪多件合一則，小進度不另發訊息。
- 主線是 depth-0，只接單排程、寫 brief 派工、判結果驗收、合併、換版、回報；沒有幾個指令就做完的例外。實作與量測（XS 也是）走 `scripts/dispatch-*.sh` 本機引擎，本機做不來才換引擎，每條一個 worktree；Agent 子代理只開工頭（`agents/foreman.md`），小件併同一路。
- PM 或操作員訊息進來，當輪先回一行並派出去，不排在手上工作後；主線不留佔數分鐘以上的前景工作。
- 主線上下文約 150k 就 `/handoff` 後重開，不等自動壓縮（`context-budget` 的提醒可能晚於這個數）；工具輸出先截斷（`head`／`tail`、Read 的 offset／limit）。
- 兩件以上可做就同時開，不排單線；進度回報附此刻在跑的子代理與本機派工路數。
- 部署類工具不寫死當次值，寫死退件（[細則](docs/dev/how-we-work.md#部署類工具不寫死當次值)）。
- 隨時保留兩件預檢已過、可直接開工的工作；等 go 不空等。內部換版的 go 跟 PM 要，先 canary 再全面換。
- 卡住只向 PM 或 lead 回報一次，附建議；等別人時寫帶型別的 waiting_on。
- 同一件事失敗兩次，就換方法或換引擎。
- 不輪詢：等待只用 fleet watch、背景完成通知或單上帶型別的等待；不用 session 排程、`sleep`、反覆讀同一狀態，不開子代理去等。子代理照這條，寫進 brief。
- 一件可獨立驗收的交付物一張單；回覆、轉交、查數、席位操作不開單；沒做完沿用原單號；取消前每項未交付內容要有承接單號。
- 單狀態、未結單處置、禁止事項、開單查同題、KR：見 [`docs/dev/how-we-work.md`](docs/dev/how-we-work.md)。

## Worktree 與分支衛生
- **先確認分支再動手**：編輯前、恢復 session 或換情境後，先跑 `git status` 與 `git branch --show-current`。
- **一件工作一條分支一個 worktree**：分支用 `feat/<slug>` 或 `fix/<slug>`，從最新 develop（或本 repo 主幹）開出。hetero worktree 放 `<repo>/.claude/worktrees/`，由 hetero rail script 建立、`scripts/reap-dispatch-worktrees.sh` 清理。主 checkout 只做整合，不在上面開發。同時只留 1～2 個，換單用 `git switch` 重用。
- **平行 worktree 不共用相依目錄**：各自的 node_modules、venv、build 輸出，不用 symlink。
- **commit 帶 trailer**：每個 commit 加 `Fleet-Task: <26 碼單號>`。不在 develop 或 main 直接 commit 功能改動。
- **合併**：`git merge --no-ff` 合進 develop，訊息寫審查結論和 tip 綠燈；main 只在 PM 給 go 後合；共用分支禁止 force-push 和改寫歷史。
- **合併後當場清乾淨**（tier 0）：刪本地與遠端分支（`git branch -d`、`git push origin --delete`），`git worktree remove` 對應 worktree，最後 `git worktree prune`。
- **不留孤兒**：逾 3 天沒 commit 又沒對應活單的分支或 worktree，開單接手或刪掉；沒合併過的工作刪前留本機參照（`refs/archive/`），不推公開遠端。
- **不把 stash 當倉庫**：一輪結束還有未提交的工作，就在分支提交 WIP commit，不留 stash。
- **live 只跑 pin 住的 sha 或 tag**，不跑分支最新 commit。換版走既有流程：每台主機先備份並記下 sha16，寫好回滾指令。
- **測試不碰正式環境**：worktree 和測試一律用沙箱 HOME 或暫存目錄，不讀寫 live 的設定、狀態、憑證。
- **主 checkout 是 live plugin**：由 hangar pin 住；開發在獨立 clone 進行。

其他 agent：[`AGENTS.md`](AGENTS.md)；[portability](references/multi-agent-portability.md)。

[原始措辭](docs/dev/_archive/entry-docs/claude-md-detail.md)。session 讀或改目錄下檔案時載入目錄規則：`{scripts,skills,references,platforms,mods}/CLAUDE.md`；腳本裡組出的路徑不觸發載入，故漏了會出事的規則也留在本檔。

## 這個 repo 是什麼

[概覽](docs/dev/_archive/entry-docs/claude-md-detail.md#what-this-repo-is) · [context 索引](docs/dev/_archive/entry-docs/claude-md-detail.md#where-context-lives) · 34 skills、62 hooks (61 wired, 1 disabled)。

## Scripts（寧可腳本不靠判斷）

**手寫機械步驟前先查 `scripts/`**：分組索引與全名單在 `scripts/CLAUDE.md`，說明在 [`docs/scripts-inventory.md`](docs/scripts-inventory.md)。

- 新關卡：真事故、登記 gates-registry、14 天到期。
- 每個新增或修改的檢查（gate、hook、scan）附反向對照：故意弄壞的案例先紅後綠（[evidence-discipline §58](references/evidence-discipline.md)）。

## Skill 演進與嚴重度詞彙

[`skills/CLAUDE.md`](skills/CLAUDE.md) · [severity vocabulary](docs/dev/_archive/entry-docs/claude-md-detail.md#severity-vocabulary)：🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion

## 版本

只用 `scripts/sync-version.js` 調版。3.0.0 final 即操作員的「3.0.0.0 major」；開發期用 3.0.0-alpha.N、續自 alpha.7（不退回 alpha.1）。對照表與碰撞程序：[`docs/dev/versioning.md`](docs/dev/versioning.md)。

## Process rules

- 閘門、檢查、hook、審查輪、流程規定：先答 pm repo `knowledge/harness-structure-earns-its-place.md` 第 3 節九條；審查新增檢查時要作者附第 1、5、6 條答案。
- Mission graphs：node `verification_commands` 保持快且固定，絕不 `bash hooks/tests/run.sh`；整套 suite 在 campaign 合進 `develop` 前單獨跑一次，紅就不合。改封存過的 graph 會壞掉釘住的 digest。
- Pre-merge：`affected-suites.js --base develop --fast --run`（上限 5 分鐘，exit 5 = 拆單）；`develop` 有動但 `git merge-tree` 乾淨可免重跑。`scripts/post-merge-suite.sh` 每個 release train 一次，不每張單跑；出現新紅就 revert 引進的那次合併。`QC-Verdict` 只算 first-parent 的 `develop`/`main` 合併，不算 lane commit。慢關卡開 fleet task：砍掉該輪點名的測試。
- 合併關卡對被合併分支的尖端跑 `check-phase-review-receipt.js`，不是最後受審的 head；審後改產品碼要重審；到輪數上限只有 PM 裁定加 post-head 帳本能過（[`hetero-loops.md`](skills/dev-flow/references/hetero-loops.md)）。
- 沒有 hosted CI（操作員裁定）；suite 與合併關卡都在本機跑。
- 不讀、不印、不複製憑證；派工子席給一次性 config 目錄，只種 `.credentials.json`，不用真的 `~/.claude`（[`references/hetero-dispatch.md`](references/hetero-dispatch.md)）；破壞性操作照全域 Red lines 分級。
- SHIP-AS-IS 審過的分支在 suite 綠了就合進 `develop`，不批次囤合；逾 1 小時 `check-unmerged-ship.js` 會標。
- CN gate 跟著 endpoint 營運方：受限雲端要乾淨任務書加全新非 repo 沙箱；私有 repo 工作拒絕；本地名稱要在本地解析。

## Don't

- 使用者要看的檔案或 diff 不 `cat`、不重打：呼叫 `mcp__autopilot__show`（`path`/`diff`），只給使用者看、回一行；分析用 Read。
- 派工的 model/mode 不寫死在 skills；用 `scripts/resolve-dispatch.sh`。
- 文件不寫「手動檢查 TODO/FIXME」；呼叫 `scripts/completeness-scan.sh`。
- 審查邏輯不內列禁語；呼叫 `scripts/check-redispatch-prompt.sh`。
- 不新增嚴重度詞彙；用上面統一的四級。
- 不加信任機制（hash 鏈、帳本、attestation）；用獨立重新推導驗證（[ADR-0001](docs/dev/adr/0001-verification-over-attestation.md)）。
- 不複述審查者會讀的內容：code-review.md Invocation § 為準，reviewer.md Workflow §1 引它。
- Scripts-inventory 不放 release notes；歷史歸 `CHANGELOG.md`（`scripts/CLAUDE.md`）。
- 不宣稱未驗證的跨平台 env var/CLI 子命令（[doc](references/multi-agent-portability.md) § "Corrected — previously mislabelled"）。
- session 轉錄、考試候選對話、原始審查文字不進本 repo（公開）；放 host evidence 目錄，只提交計數、verdict 和 sha。
