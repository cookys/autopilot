# Rubric — 2026-12-09-dispatch-closeout.md

> Source plan: project/plans/2026-12-09-dispatch-closeout.md

R1: 遠端分支永遠不刪。
R2: 本地分支只在 tip 是整合分支的祖先時，才用 `git branch -d` 刪；不用 `-D`。
R3: 主幹分支（develop、main、master、`release/*`）永遠不刪。
R4: dirty 的 worktree 保留，寫進 residue.json。
R5: 收尾和閘門自己出錯時，一律放行並留一行 log；只有「確定是 M 而且確定沒有收據」才擋。
R6: hook 不連 hub，只讀本機檔案。
R7: 測試用沙箱 HOME 和暫存 repo，不碰 live 設定。
R8: Node ≥ 20，只用內建模組。
R9: **誤刪未合併的工作。**
R10: **收尾卡住派工或合併。**
R11: **能力表過時，誤拒派。**
R12: **Size trailer 被漏寫。**
