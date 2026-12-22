# autopilot — project conventions (Claude Code)

## Goal

- End goal: 打造給機隊的好用快速的底層環境，讓 agent 高效率、省 token、省時間、有智慧的系統化持續推進需要的事項。
- Current milestone: 一張 S 級單從派出到合併、上線讀回，中間不靠模型記得叫流程、不靠人催。判準：(a) 走 ticket-run／land-branch 的單，主線從審查 SHIP 到收尾完成的呼叫數與 token 中位數低於基準（量法見單 01M9JRP5TH85W6NATP2DBSAT2N）；(b) 每週已合併的單讀回自動結掉 ≥80%，repo-residue-sweep 的 needs_human 為 0。
- 槓桿優先（PM 裁定）：UTC 12-15 08:00 前五個槓桿優先，清單與期限見 PM repo projects/convergence/levers.tsv；槓桿單未上線前，其他單只用剩餘本機路數，不與槓桿搶同一班核心車與同一審查席。例外照常合併：直接擋住槓桿上車的修正、P11、控制主機 courier 寫入量修正、不進 live binary 的免車合併。UTC 12-15 08:00 後本段失效，回原 milestone。
- Not goals now: 重排 P2–P5、白名單匯出與 public repo、角色套件往後排（不動派工與收尾路徑，理由見同單）；升 3.1、hosted CI 不做。
- Source: 操作員在 PM 席親口說（ask a-1d6fdadb），PM 核於單 01M9JRP5TH85W6NATP2DBSAT2N（2026-12-11）。

## This repo is yours

This repo is yours, and you maintain it long-term. Fix what is broken, stale, duplicated or untested within your grant, unasked; what you cannot fix goes to the backlog with its impact stated.

## Within your grant, stop only at acceptance

Stop only at acceptance (global "Done = used"): merged, live pinned to that SHA, evidence of real use. A gate-type change also needs one reverse probe on live (violate it, confirm it blocks).

## How we work
- 工作狀態只記在 fleet task：開工、卡住、改期、交件都寫回單上。
- 主線是 depth-0，只接單排程、寫 brief 派工、判結果驗收、合併、換版、回報；沒有幾個指令就做完的例外，XS 也派本機引擎或 grok，每條一個 worktree。
- PM 或操作員的訊息進來，當輪先回一行並派出去，不排在手上工作後；主線不留佔住數分鐘以上的前景工作。
- 兩件以上可做就同時開，不排單線；進度回報附此刻在跑的子代理與本機派工路數。
- 部署類工具不寫死當次值，寫死退件（[細則](docs/dev/how-we-work.md#部署類工具不寫死當次值)）。
- 隨時保留兩件預檢已過、可直接開工的工作；等 go 時不空等。內部換版的 go 跟 PM 要，先 canary 再全面換。
- 卡住只向 PM 或 lead 回報一次，附建議；等別人時寫帶型別的 waiting_on。
- 同一件事失敗兩次，就換方法或換引擎。
- 不輪詢：等待只用 fleet watch、背景完成通知或單上帶型別的等待；不用 session 排程、sleep 迴圈、反覆讀同一狀態，不開子代理去等。子代理照這條，寫進 brief。
- 一件可獨立驗收的交付物一張單；回覆、轉交、查數、席位操作不開單；沒做完沿用原單號；取消前每項未交付內容要有承接單號。
- 單狀態、未結單處置、禁止事項、開單查同題、KR：見 [`docs/dev/how-we-work.md`](docs/dev/how-we-work.md)。

## Worktree and branch hygiene
- **先確認分支再動手**：編輯前、恢復 session 或換情境後，先跑 `git status` 與 `git branch --show-current`。
- **一件工作一條分支一個 worktree**：分支命名用 `feat/<slug>` 或 `fix/<slug>`，從最新的 develop（或本 repo 的主幹）開出來。hetero worktree 放在 `<repo>/.claude/worktrees/`，由 repo 的 hetero rail script 建立、由 `scripts/reap-dispatch-worktrees.sh` 清理。主 checkout 只用來整合，不在上面直接開發。同時只留 1～2 個，換單用 `git switch` 重用。
- **平行 worktree 不共用相依目錄**：每個 worktree 各有自己的 node_modules、venv、build 輸出，不用 symlink。
- **commit 要帶 trailer**：每個 commit 都加上 `Fleet-Task: <26 碼單號>`。不在 develop 或 main 上直接 commit 功能改動。
- **合併方式**：用 `git merge --no-ff` 合進 develop，合併訊息寫上審查結論和 tip 測試綠燈。main 只在 PM 給 go 後合併。共用分支一律禁止 force-push 和改寫歷史。
- **合併後當場清乾淨**（這屬於 tier 0）：刪掉本地和遠端分支（`git branch -d`、`git push origin --delete`），並 `git worktree remove` 掉對應的 worktree。最後跑一次 `git worktree prune`。
- **不留孤兒**：
  - 超過 3 天沒有 commit、又沒有對應活單的分支或 worktree，要嘛開單接著做，要嘛刪掉。
  - 沒有合併過的工作在刪除前，先推到遠端或打個 tag（`archive/<branch>`），這樣才算 tier 1。
- **不把 stash 當倉庫**：一輪結束時如果還有未提交的工作，就在分支上提交一個 WIP commit，不要留在 stash 裡。
- **live 只跑 pin 住的 sha 或 tag**，不跑分支的最新 commit。換版走既有的換版流程：每台主機先備份並記下 sha16，寫好回滾指令。
- **測試不碰正式環境**：worktree 和測試一律用沙箱 HOME 或暫存目錄，不能讀寫 live 的設定、狀態或憑證。
- **主 checkout 是 live plugin**：主 checkout 由 hangar pin 住；開發在獨立 clone 進行。

Other agents: [`AGENTS.md`](AGENTS.md); [portability](references/multi-agent-portability.md).

[Original wording](docs/dev/_archive/entry-docs/claude-md-detail.md). Directory rules load when a session reads or edits a file there: `{scripts,skills,references,platforms,mods}/CLAUDE.md`. A path assembled inside a script does not trigger the load, so every rule that causes damage when missed is also kept below.

## What this repo is

[Overview](docs/dev/_archive/entry-docs/claude-md-detail.md#what-this-repo-is) · [context index](docs/dev/_archive/entry-docs/claude-md-detail.md#where-context-lives) · 33 skills, 3 methodology agents, 91 hooks (68 default-on, 23 opt-in).

## Scripts (prefer over LLM judgment)

**Before hand-coding any mechanical step, check `scripts/` first** ([guidance](docs/dev/_archive/entry-docs/claude-md-detail.md#script-guidance)): group index and full name list in `scripts/CLAUDE.md`, descriptions in [`docs/scripts-inventory.md`](docs/scripts-inventory.md).

- 新關卡：真事故、登記 gates-registry、14 天到期。
- Every new or modified check (gate, hook, scan) ships a negative control: a deliberately broken case shown red before green ([evidence-discipline §58](references/evidence-discipline.md)).

## Skill evolution rules and severity vocabulary

[`skills/CLAUDE.md`](skills/CLAUDE.md) · [severity vocabulary](docs/dev/_archive/entry-docs/claude-md-detail.md#severity-vocabulary): 🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion

## Versioning

Bump with `scripts/sync-version.js` only. 3.0.0 final is the operator's "3.0.0.0 major"; during development a bump uses 3.0.0-alpha.N continuing from alpha.7 (never back to alpha.1). Bump table and collision procedure: [`docs/dev/versioning.md`](docs/dev/versioning.md).

## Process rules

- 閘門、檢查、hook、審查輪、流程規定：先答 pm repo `knowledge/harness-structure-earns-its-place.md` 第 3 節九條；審查新增檢查時要作者附第 1、5、6 條答案。
- Mission graphs: node `verification_commands` stay fast and fixed, never `bash hooks/tests/run.sh`; the whole suite runs once, alone, before a campaign merges into `develop`; red means no merge. Editing a sealed graph breaks its pinned digest.
- Pre-merge: `affected-suites.js --base develop --fast --run` (5 min cap, exit 5 = split); clean `git merge-tree` skips the rerun if `develop` moved. `scripts/post-merge-suite.sh`: once per release train, not per ticket; revert the introducing merge on a NEW red. `QC-Verdict`: first-parent `develop`/`main` merges only, not lane commits. Slow gates open a fleet task: cut the tests named that round.
- The merge gate runs `check-phase-review-receipt.js` against the merged branch tip, never the last reviewed head; post-review product-code deltas need re-review, at the generation cap only a PM ruling plus a post-head ledger passes ([`hetero-loops.md`](skills/dev-flow/references/hetero-loops.md)).
- No hosted CI (operator); suites and the merge gate run locally.
- Never read, print or copy credentials, and give dispatch children a throwaway config dir seeded with only `.credentials.json`, never the real `~/.claude` ([`references/hetero-dispatch.md`](references/hetero-dispatch.md)); destructive ops follow the global Red lines tiers.
- A SHIP-AS-IS reviewed branch merges to `develop` once suites are green, never batched; `check-unmerged-ship.js` flags it after 1 h.
- CN gate follows the endpoint operator: restricted cloud needs a clean brief in a fresh non-repo sandbox; private-repo work is refused, and local names must resolve locally.

## Don't

- Don't `cat`/retype a file/diff the user asks to see: call `mcp__autopilot__show` (`path`/`diff`), user-only, one line; Read the file to analyze.
- Don't hardcode dispatch model/mode in skills; use `scripts/resolve-dispatch.sh`.
- Don't write "manually check TODO/FIXME" in docs; call `scripts/completeness-scan.sh`.
- Don't list forbidden phrases inline in review logic; call `scripts/check-redispatch-prompt.sh`.
- Don't introduce new severity vocabulary; use unified 4-tier above.
- Don't add trust machinery (hash chains, ledgers, attestation): verify by independent re-derivation ([ADR-0001](docs/dev/adr/0001-verification-over-attestation.md)).
- Don't restate what the reviewer reads: code-review.md Invocation § is canonical; reviewer.md Workflow §1 cites it.
- Don't put release notes in Scripts-inventory; `CHANGELOG.md` owns history (`scripts/CLAUDE.md`).
- Don't claim unverified cross-platform env vars/CLI subcommands ([doc](references/multi-agent-portability.md) § "Corrected — previously mislabelled").
- Don't commit session transcripts, exam candidate conversations or raw review text to this repo (it is public); keep them under the host evidence dir and commit only counts, verdicts and a sha.
