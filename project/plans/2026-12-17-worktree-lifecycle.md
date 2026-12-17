# Worktree 生命週期統一計畫

## 目標

Fleet-Task: 01MA1W5JCBSQBHD2W2KPRV55MD；母單 01MA1SX5R3；fleet 過渡回收單 01MA1STFCQ。預定上線日：2026-12-17，與母單和 fleet 過渡腳本退役同班。上線後 24 小時在 <host> 完整盤點：已合併卻未回收的 worktree 數為 0、`/fast` 使用率 ≤80%，並附該觀察期間稽核日誌行數及檔案位置。觀察期只量測，不擋上線；未達標據實記錄、保留未回收原因並跟進，不靠放寬保護湊數。

## 範圍

涵蓋 dispatch-hetero 已提交且 `awaiting_merge` 的 worktree，以及各席重建的 rewt、lane clone、sbx redo、hetero worktree；盤點每個 clone 的 Git common directory 和其登記的 worktree，去重，連同受控根下獨立 clone。主 checkout、固定用途目錄、未受控路徑及身份不明者不自動刪除。與 refill lane 的 `feat/auto-t86bmmtq` 並行工作對齊：整合前以其最終 closeout 和 repo-residue-sweep 合併結果為準，避免另造競爭回收器。此文件不實作或執行清理。

## 釋放條件

只有可信地確定**該單已合併且沒有行程在用**，並完成以下保護，才可回收；資訊缺失、衝突、讀取失敗或部分盤點均跳過並記原因。單號是候選關聯，不是刪除憑證：fx-/cf- 修正輪或改名分支可能有該單的額外工作。對每個候選固定 repo 身份、路徑、HEAD、分支與工作樹狀態，核對單號及合併證據，且逐一識別所有未納入合併的提交；單已合併也不能推論整棵樹內容已合併。

行程判定：持有的 lifetime flock/PID 鎖、有效 PID 與其啟動身分，以及 `ps` 的 PID、父行程與完整命令列共同判斷；建立者和使用者必須在使用期間持鎖並登記 PID，涵蓋 clone 與短命子行程。不得讀 `/proc/*/cwd`；`ps` 字串未命中不是獨立的閒置證據。無法確定使用者已退出、PID 重用、鎖缺失或檢查失敗一律跳過；歷史無鎖候選須先補足可信使用者登記或由持有人完成遷移，不能靠年齡推定。保留既有 lease、未解決 campaign/Mission 和受保護路徑的限制。

提交及工作目錄保全：自動模式遇任何 staged、unstaged、untracked 或未合併提交一律跳過，含 ignored 資料也不可默默遺失；要回收此類候選須先建立可還原的完整保全：對所有未合併 refs/HEAD 建 bundle 並驗證及試還原，另保存 staged/unstaged patch、untracked 和需保留的 ignored 檔案與 manifest，驗證還原內容與雜湊。缺件、空間不足或驗證失敗即跳過。保全不能取代「單已合併」條件；尚未合併的單永不自動回收。保全產物放在候選之外的持久位置並記錄保留期限和還原指令。預設不刪分支；若另啟用分支清理，須固定 tip、保護 refs 和證據錨點並以比較交換防競態。

掃描與刪除間持有共用 lifecycle 鎖，刪除前重新核對路徑、Git 身分、HEAD、狀態、合併證據及行程，任何變化即跳過；建立和使用 worktree 的入口須遵守同一鎖協定，避免檢查後啟動。只對確認的登記 worktree 使用 Git 移除；獨立 clone 要驗證其邊界、保全所有 refs 與資料後才可移除。缺失目錄的 Git 登記另行記錄並 prune，不能當作已驗證回收內容。

## 資料來源

- 單號候選：候選提交的 `Fleet-Task` trailer、dispatch manifest 的 task/run/worktree 關聯、分支名中的單號，以及 run/residue ledger 的 repo、run、branch、tip、path 關聯。逐筆記來源、版本與證據；多個不同單號或無可靠映射時跳過，名稱前綴與模糊匹配不能證明身分。
- 合併證據：固定本次可信 `origin/develop` SHA，在其可達合併提交的 `Fleet-Task` trailer 對應單號；或以 fleet task 的終態及其明確的合併提交證據、m6 收據與其被合併的提交/樹作交叉核對。fleet 狀態本身及 m6 審查收據本身不證明已落到 develop；其引用必須能綁定同單並驗證落在固定 develop 上。查詢失敗、狀態非明確已合併、收據不匹配、證據互相矛盾均跳過。記錄證據來源、SHA 和查詢時間，對修正輪另核對其提交是否已納入，未納入則依保全規則處理。
- 起點為 `origin/develop` 的 `scripts/reap-dispatch-worktrees.sh`、`scripts/dispatch-hetero.sh` closeout、`scripts/repo-residue-sweep.js` 和 `docs/dev/how-we-work.md`。前者管理 schema-2 葉節點與 journal；後者已有保全及 auto sweep，但目前用 `/proc/*/cwd`，而且 auto 路徑有 lease-expired 分支，須在統一策略下修正，不能誤稱現況已符合本計畫。手寫 `reap-unmerged.sh`、`reap-main-wt.sh` 僅供遷移參考，其排除 untracked 的 dirty 計數和以 `ps` 路徑字串判閒置不足以授權刪除。

## 元件與檔案

以 `scripts/repo-residue-sweep.js` 為統一盤點、分類及執行入口，重用 `scripts/reap-dispatch-worktrees.sh` 的 schema-2 身分、journal 和鎖；抽共用判定而非各入口各寫一套。`scripts/dispatch-hetero.sh` closeout 繼續記錄 committed/awaiting_merge、task、tip 與 run 關聯，並在下一次 dispatch 觸發有界清理；另提供明確的 `prune-merged` 操作與 <host> 排程，三者呼叫同一判定器及同一鎖。現有 SessionStart/end-sweep 也必須走同一政策，不得留下繞過路徑。實際 CLI、排程位置與 fleet 狀態介面在實作時依母單最終介面確定，部署值用設定或參數提供。

每次候選決策寫一行 JSONL 至候選之外的持久稽核日誌，至少：`{"ts":"UTC ISO-8601","host":"<host>","run_id":"...","repo":"...","path":"...","branch":"...","tip":"...","task":"...","task_source":"...","merge_source":"...","merge_sha":"...","develop_sha":"...","lock":"...","pids":[],"decision":"remove|skip|error|would_remove","reason":"...","preservation":"..."}`。缺值用 null；保全欄含位置及驗證結果。日誌寫入失敗則不刪；結果行記錄實際成功或失敗，dry-run 只輸出預定動作，不更動 worktree、refs、保全或持久日誌。日誌需可依 run、主機和時間計數，並管控權限與保留期限。

## 測試與負對照

實作時先建隔離 Git repo、獨立 clone、假 fleet/manifest/ledger、可控 PID 鎖與 `ps` fixture；不碰真實使用者資料。先以缺少合併證據卻擬刪除的未合併工作作負對照，讓保護斷言在有缺陷實作上紅，再修正到綠；測試必須證明工作樹、refs 和內容仍存在。再覆蓋合併後 clean/dead 可刪、awaiting_merge 後合併、fx-/cf- 額外提交、改名、不同單衝突、僅 fleet 狀態或 m6 收據、develop 不可讀、陳舊 manifest、detached HEAD、PID 重用、持鎖、無鎖、`ps` 失敗、檢查後狀態變更、並發建立、主 checkout、dirty/untracked/ignored、bundle 或還原驗證失敗、磁碟滿及日誌失敗。驗證 dry-run 零變更、重跑冪等、實際與預定行為一致。對每種入口驗證無 `/proc/*/cwd` 存取及同樣 fail-closed 行為；既有測試及新增整合測試均須通過，保留紅綠輸出、退出碼與 fixture 清單供跨模型審查。

## 上線與退役

2026-12-17 同班先整合母單 01MA1SX5R3 和本計畫的實作，固定版本與 develop SHA，跑完整驗證及獨立異模型審查；在 <host> 全範圍 dry-run，核對分類、覆蓋和保護原因，再小批啟用，監測審計與錯誤，確認排程與 dispatch 觸發確實運行。用相同 inventory 快照定義分母，記錄不可判定、live、dirty、未合併、保全失敗數；不得將未掃到或未知者計為零。記錄部署時間 T0、主機、版本、掃描範圍、完整性及日誌路徑；T0+24h 重掃並記已合併未回收數、`df` 對 `/fast` 的使用率、T0 至觀察終點日誌行數及命令輸出。若容量受非 worktree 資料影響，照實列出，不能假報達標。

同班將 fleet 單 01MA1STFCQ 的過渡 reclaim 排程與入口停用並確認無殘留觸發；手寫兩支過渡腳本亦停止使用，保留既有 bundle 與日誌供還原，記錄退役證據。回滾時關閉所有新自動觸發，保留日誌、journal 和 bundle，恢復前版只在安全邊界已確認時進行；不得重新啟用不符合本釋放條件的過渡刪除器。任何誤刪先停用，依保全與 Git refs 還原並核對內容。

## 風險

歷史 clone 可能沒有可靠單號或持鎖資訊，故會跳過並使 24 小時零殘留目標未達；需補資料和遷移所有使用入口，不能以清理率掩蓋未知。`ps` 無法辨識所有未登記使用者，鎖協定是必要前提；外部程序不遵守時必須保留。單號合併不涵蓋後續修正，須逐提交檢查及保全。bundle 不含未提交內容，需另存工作樹資料；保全本身占 `/fast` 空間，容量統計須涵蓋 archive。日誌與鎖故障、倉庫或網路不可讀均 fail closed，可能延後回收；實作與母單合併衝突須在上線前消除。

## 審查標準

- R1: [unmerged-work] 未合併單或無法確認內容安全時必須跳過，避免誤刪未合併工作。
- R2: [process-liveness] 行程在用判定涵蓋鎖、PID 與啟動身分及行程資訊，不確定時跳過。
- R3: [branch-identity] fx-、cf- 修正輪及換名分支須辨識額外提交，不能僅憑單號或分支名稱授權刪除。
- R4: [merge-evidence] 合併證據須綁定同單並驗證落在固定的 develop SHA，缺失或衝突時跳過。
- R5: [preservation-restore] 保全涵蓋未合併 refs、工作樹資料與 manifest，並驗證可還原及內容雜湊。
- R6: [audit-record] 每次候選決策與實際結果有持久稽核行，日誌失敗時不得刪除。
- R7: [negative-control] 負對照證明缺少合併證據的未合併工作不被刪除，並保留紅綠驗證證據。
- R8: [retirement] 過渡排程及入口退役須確認無殘留觸發，保留還原資料並記錄證據。
