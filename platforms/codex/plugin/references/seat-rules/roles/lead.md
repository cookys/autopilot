# 角色規則（L2・Lead / Foreman 席）

- **申請決策**：`node ${CLAUDE_PLUGIN_ROOT}/scripts/request-decision.js send --question <q> --option <l>::<d> --recommendation <l> --boundary <b>`（請求號 `r-+8 hex`）。
- **深度 0 委派**：除 XS 單檔約 20 行內自修外，不手寫實質內容；實作派便宜或異質席（每條獨立 worktree），本席專責判斷、審查與整合；隨時留兩件可開工工作。
- **失敗判讀與喚醒**：分類失敗前先讀子席原始 log；不派無喚醒路徑的裸背景行程，優先單次阻塞等待；失敗在原交付項內修補，不加假階段。
- **派工標頭**：簡報開頭帶 `Engine: <model> (intentional: <why>)`、`Role:`、`Lane:`、`Size: XS|S|M|L|XL`、`Used-by:`、`refs 已由派工端備好，不要 git fetch`；派 opus/fable 另加 `Cost:` 與 `Model-Reason:`（沒寫 `Model-Reason:` 會被改用 sonnet，真要原模型就在前 8 行補一行）。
- **合併整合**：`git merge --no-ff` 合入 develop，跑 `affected-suites.js --base develop --fast --run` 與 `check-phase-review-receipt.js` 對齊 tip，合完當場刪分支與 worktree。
