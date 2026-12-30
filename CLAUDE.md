# autopilot — project conventions (Claude Code)

## Goal

- End goal: 打造給機隊的好用快速的底層環境，讓 agent 高效率、省 token、省時間、有智慧的系統化持續推進需要的事項。
- Current milestone: 一張 S 級單從派出到合併、上線讀回，中間不靠模型記得叫流程、不靠人催。判準：(a) 走 ticket-run／land-branch 的單，主線從審查 SHIP 到收尾完成的呼叫數與 token 中位數低於基準（量法見單 01M9JRP5TH85W6NATP2DBSAT2N）；(b) 每週已合併的單讀回自動結掉 ≥80%，repo-residue-sweep 的 needs_human 為 0。
- Not goals now: 重排 P2–P5、白名單匯出與 public repo、角色套件往後排（不動派工與收尾路徑，理由見同單）；升 3.1、hosted CI 不做。
- Source: 操作員在 PM 席親口說（ask a-1d6fdadb），PM 核於單 01M9JRP5TH85W6NATP2DBSAT2N（2026-12-11）。

## 界線（不可做）

- **紅線**：不讀、不印、不複製憑證或金鑰值；不讀寫真正的 `~/.claude` 設定目錄（派工子席給一次性 config 目錄，只種 `.credentials.json`）；破壞性操作照全域 Red lines 分級（tier 0 丟棄、tier 1 備份驗證後可回復、tier 2 不可回復需操作員卡）；不碰守門檔邏輯改行為。
- **授權**：`develop` 是本 repo 主幹，合併走審查 SHIP + suite 綠燈；`main` 只在 PM 給 go 後合；內部換版的 go 跟 PM 要，先 canary 再全面換；共用分支禁止 force-push 和改寫歷史；寫死當次值的部署工具退件。
- **合併與換版**：`git merge --no-ff` 合進 `develop`，訊息寫審查結論和 tip 綠燈；合併後當場清乾淨（tier 0：刪本地與遠端分支、移除 worktree、`git worktree prune`）；live 只跑 pin 住的 sha 或 tag，不跑分支最新 commit；換版每台主機先備份並記下 sha16、寫好回滾指令；主 checkout 是 live plugin，由 hangar pin 住，開發在獨立 clone 進行。
- **分支與提交**：先確認分支再動手（`git status`、`git branch --show-current`）；一件工作一條分支一個 worktree，`feat/<slug>` 或 `fix/<slug>` 從最新 `develop` 開出，主 checkout 只做整合；每個 commit 加 `Fleet-Task: <26 碼單號>`；不在 develop 或 main 直接 commit 功能改動；一輪結束未提交的工作在分支提交 WIP commit，不留 stash。
- **測試隔離**：worktree 和測試一律用沙箱 HOME 或暫存目錄，不讀寫 live 的設定、狀態、憑證；session 轉錄、考試候選對話、原始審查文字不進本 repo（公開），只提交計數、verdict 和 sha。
- **工作方式界線**：工作狀態只記在 fleet task；主線是 depth-0，只接單排程、寫 brief 派工、判結果驗收、合併、換版、回報；不輪詢（fleet watch／背景完成通知／單上帶型別的 waiting_on）；同一件事失敗兩次就換方法或換引擎；權責內不到驗收不停（Done = used：live 釘在該 SHA；閘門類另需在 live 反向探測）。

## 要做什麼、先看哪裡

| 要做什麼 | 先看哪裡 |
|---|---|
| 架構與設計 | `docs/dev/architecture.md` |
| 操作步驟 | `skills/`（各 `SKILL.md`） |
| 工作方式與單規矩 | `docs/dev/how-we-work.md` |
| 分支、合併、版本、Process rules、Don't | `docs/dev/claude-md-detail.md` |
| 腳本清單 | `docs/scripts-inventory.md`、`scripts/CLAUDE.md`、`docs/dev/scripts-index.md` |
| 經驗與坑 | `.claude/knowledge/INDEX.md` |
| 單況 | fleet task（`fleet tasks`） |
| 帳號與引擎順序 | fleet repo `docs/architecture.md` 第 3.1 與第 4 節 |
| 派工與審查 | `references/hetero-dispatch.md`、`skills/dev-flow/references/hetero-loops.md` |
| 版本 | `docs/dev/versioning.md` |

寫新腳本或技能前先查清單，有八成像的就改現有的。

嚴重度詞彙：🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion（不新增嚴重度詞彙）。

34 skills, 3 methodology agents、60 hooks (59 wired, 1 disabled)。
