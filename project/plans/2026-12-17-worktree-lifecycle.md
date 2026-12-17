# Worktree 生命週期統一計畫

## 目標

Fleet-Task: 01MA1W5JCBSQBHD2W2KPRV55MD；母單 01MA1SX5R3；fleet 過渡回收單 01MA1STFCQ。預定上線日：2026-12-17，與母單和 fleet 過渡腳本退役同班。上線後 24 小時在 <host> 完整盤點：已合併卻未回收的 worktree 數為 0、`/fast` 使用率 ≤80%，並附該觀察期間稽核日誌行數及檔案位置。觀察期只量測，不擋上線；未達標據實記錄、保留未回收原因並跟進，不靠放寬保護湊數。

## 範圍

涵蓋 dispatch-hetero 已提交且 `awaiting_merge` 的 worktree，以及各席重建的 rewt、lane clone、sbx redo、hetero worktree；盤點每個 clone 的 Git common directory 和其登記的 worktree，去重，連同受控根下獨立 clone。主 checkout、固定用途目錄、未受控路徑及身份不明者不自動刪除。與 refill lane 的 `feat/auto-t86bmmtq` 並行工作對齊：整合前以其最終 closeout 和 repo-residue-sweep 合併結果為準，避免另造競爭回收器。此文件不實作或執行清理。

## 釋放條件

只有可信地確定**該單已合併且沒有行程在用**，並完成以下保護，才可回收；資訊缺失、衝突、讀取失敗或部分盤點均跳過並記原因。單號是候選關聯，不是刪除憑證：fx-/cf- 修正輪或改名分支可能有該單的額外工作。對每個候選固定 repo 身份、路徑、HEAD、分支與工作樹狀態，核對單號及合併證據，且逐一識別所有未納入合併的提交；單已合併也不能推論整棵樹內容已合併。

閒置證明：建立時在候選之外的持久狀態目錄登記 repo 身分、路徑、PID、行程啟動時間、主機/開機身分、PGID/SID；鎖檔亦置於該處，正常退出只釋鎖，保留登記與鎖檔。跨入口先持全域短暫建立/登記 `LOCK_EX`，再取每候選鎖：使用者持 `LOCK_SH`，刪除者持 `LOCK_EX`，防掃描後啟動。子行程須顯式繼承鎖 fd，或受同 PGID/會話檢查，避免 `O_CLOEXEC` 脫離追蹤。僅登記存在、鎖確定未持有、所有登記 PID 已死且活躍行程表確認無啟動身分重用時可回收；無登記、重用、檢查錯誤或不確定均跳過。同一個 PGID 或 SID 仍有存活行程時，必須跳過，不得刪除。不得以 `ps` 路徑搜尋或 `/proc/*/cwd` 證明閒置；保留 lease、未解決 campaign/Mission 和受保護路徑限制。

提交及工作目錄保全：所有自動入口（dispatch-hetero closeout、排程、SessionStart/end-sweep）及預設 `prune-merged` 遇任何 staged、unstaged、untracked 或未合併提交（含已合併單的 fx-/cf- 額外提交）一律跳過；僅顯式人工旗標可在保全後移除，以 `git status --ignored` 檢查，任何未列入明確可棄快取白名單的 ignored 檔案均令自動模式跳過。保全須對所有未合併 refs/HEAD 建 bundle 並驗證及試還原，歸檔所有非白名單 ignored、untracked 與 manifest；staged/unstaged patch 用 `--binary`，依 HEAD→index→worktree 順序在隔離目錄試還原並驗雜湊。unmerged index、dirty submodule 或獨立 clone 的非空 stash reflog，除非有可驗證還原的保全規格，否則跳過。缺件、空間不足或驗證失敗即跳過。保全不能取代「單已合併」條件；尚未合併的單永不自動回收。保全產物放在候選之外的持久位置並記錄保留期限和還原指令。預設不刪分支；若另啟用分支清理，須固定 tip、保護 refs 和證據錨點並以比較交換防競態。

掃描與刪除間依上述層級持鎖，刪除前重新核對路徑、Git 身分、HEAD、狀態、合併證據及行程，任何變化即跳過；建立和使用 worktree 的入口須遵守同一鎖協定，避免檢查後啟動。只對確認的登記 worktree 使用 Git 移除；獨立 clone 須驗證邊界並保全 refs 與資料；common directory 仍有其他已登記 worktree 時不得刪主目錄，須逐個依規判定並移除；任一本地 branch/ref 有未合併提交或屬其他未合併單時自動模式跳過。缺失目錄預設記錄並跳過；僅逐筆確認登記 HEAD、相關 refs、合併證據及必要保全安全後才可清除該筆，不得連帶 prune 未通過的登記。

## 資料來源

- 單號候選：分支獨有提交範圍 `merge-base..HEAD` 的 `Fleet-Task` trailer、dispatch manifest 的 task/run/worktree 關聯、分支名中的單號，以及 run/residue ledger 的 repo、run、branch、tip、path 關聯。HEAD 已在 origin/develop 且無 manifest、ledger 或分支名佐證時，不得憑基底提交 trailer 歸屬。逐筆記來源、版本與證據；多個不同單號或無可靠映射時跳過，名稱前綴與模糊匹配不能證明身分。
- 合併證據：每個 canonical repo 僅從身分已驗的權威遠端 URL 取得並固定單一 `develop_sha`，不信任獨立 clone 未驗遠端身分的本地 origin/develop。交叉檢查所有可用 trailer、fleet 終態與合併證據及 m6 收據，均須綁定同單且無矛盾；查詢失敗、fleet 非明確已合併終態或對應合併在 develop_sha 已 revert 均跳過。merge commit 須驗 candidate HEAD 為 merge_sha 祖先且 merge_sha 為 develop_sha 祖先；squash/rebase 須以落入 develop_sha 的合併提交或收據綁定精確原 tip SHA 或樹雜湊，比對 candidate HEAD；無法精確綁定即跳過。記錄來源、SHA 和查詢時間。
- 起點為 `origin/develop` 的 `scripts/reap-dispatch-worktrees.sh`、`scripts/dispatch-hetero.sh` closeout、`scripts/repo-residue-sweep.js` 和 `docs/dev/how-we-work.md`。前者管理 schema-2 葉節點與 journal；後者已有保全及 auto sweep，但目前用 `/proc/*/cwd`，而且 auto 路徑有 lease-expired 分支，須在統一策略下修正，不能誤稱現況已符合本計畫。手寫 `reap-unmerged.sh`、`reap-main-wt.sh` 僅供遷移參考，其排除 untracked 的 dirty 計數和以 `ps` 路徑字串判閒置不足以授權刪除。

## 元件與檔案

以 `scripts/repo-residue-sweep.js` 為統一盤點、分類及執行入口，重用 `scripts/reap-dispatch-worktrees.sh` 的 schema-2 身分、journal 和鎖；抽共用判定而非各入口各寫一套。`scripts/dispatch-hetero.sh` closeout 繼續記錄 committed/awaiting_merge、task、tip 與 run 關聯，並在下一次 dispatch 觸發有界清理；另提供明確的 `prune-merged` 操作與 <host> 排程，三者呼叫同一判定器及同一鎖；預設皆為自動模式，人工保全移除須顯式旗標。現有 SessionStart/end-sweep 也必須走同一政策，不得留下繞過路徑。實際 CLI、排程位置與 fleet 狀態介面在實作時依母單最終介面確定，部署值用設定或參數提供。

每個候選（含 dry-run 的 would_remove、skip）報告前均向候選之外持久 JSONL append 決策行：`{"ts":"UTC ISO-8601","host":"<host>","run_id":"...","repo":"...","path":"...","branch":"...","tip":"...","task":"...","task_source":"...","merge_source":"...","merge_sha":"...","develop_sha":"...","lock":"...","pids":[],"decision":"remove|skip|error|would_remove","phase":"decision|result","outcome":"pending|removed|remove_failed|skipped|error","reason":"...","preservation":"..."}`。缺值用 null，保全欄記位置及驗證結果；remove 缺合併或行程欄位即拒絕。刪除前 append 並 fsync `phase=decision`、`outcome=pending`，寫入或 fsync 失敗即中止不刪；每個候選以 run_id 和 path 關聯 `phase=result`；移除後記實際成功或失敗及錯誤，skip 和 dry-run 也記最終結果。結果寫入失敗時停止後續刪除並由 journal 重啟核對補記。dry-run 寫持久稽核但不變更 worktree、refs 或保全。計數按候選最終結果行去重，日誌依 run、主機、時間查詢並管控權限與保留期限。

## 測試與負對照

實作以持久操作識別碼與 journal 串接決策及結果，重啟核對未完成項並補記；故障注入刪除成功後結果寫入失敗及程序中斷。實作時先建隔離 Git repo、獨立 clone、假 fleet/manifest/ledger、可控 PID 鎖與 `ps` fixture；不碰真實使用者資料。先以缺少合併證據卻擬刪除的未合併工作作負對照，讓保護斷言在有缺陷實作上紅，再修正到綠；測試必須證明工作樹、refs 和內容仍存在。另設負對照：登記的父行程已死、同 PGID 或 SID 的子行程仍存活時不得刪除，此測試須先紅後綠。紅燈基準鎖定既有 `repo-residue-sweep.js` lease-expired 自動回收路徑或等效缺合併證據刪除路徑；綠燈同步斷言持久日誌預期 skip reason。紅綠輸出與 commit SHA 固定存於實作專案的 `evidence/worktree-lifecycle/` 供跨模型審查。再覆蓋缺失目錄且 detached HEAD 含唯一未合併提交、已 revert 合併、含附屬 worktree 的獨立 clone，以及合併後 clean/dead 可刪、awaiting_merge 後合併、fx-/cf- 額外提交、改名、不同單衝突、僅 fleet 狀態或 m6 收據、develop 不可讀、陳舊 manifest、detached HEAD、PID 重用、持鎖、無鎖、`ps` 失敗、檢查後狀態變更、並發建立、主 checkout、dirty/untracked/ignored、bundle 或還原驗證失敗、磁碟滿及日誌失敗。驗證 dry-run 除稽核外零變更、重跑冪等、實際與預定行為一致。對每種入口驗證無 `/proc/*/cwd` 存取及同樣 fail-closed 行為；既有測試及新增整合測試均須通過，保留紅綠輸出、退出碼與 fixture 清單供跨模型審查。

## 上線與退役

2026-12-17 同班先整合母單 01MA1SX5R3 和本計畫的實作，固定版本與 develop SHA，跑完整驗證及獨立異模型審查；在 <host> 全範圍 dry-run，核對分類、覆蓋和保護原因，再小批啟用，監測審計與錯誤，確認排程與 dispatch 觸發確實運行。用相同 inventory 快照定義分母，記錄不可判定、live、dirty、未合併、保全失敗數；不得將未掃到或未知者計為零。記錄部署時間 T0、主機、版本、掃描範圍、完整性及日誌路徑；T0+24h 重掃並記已合併未回收數、`df` 對 `/fast` 的使用率、T0 至觀察終點日誌行數及命令輸出。若容量受非 worktree 資料影響，照實列出，不能假報達標。

新自動觸發啟用及 T0 快照前，先停用 fleet 單 01MA1STFCQ 過渡排程與舊入口並排空在途行程。`reap-unmerged.sh`、`reap-main-wt.sh` 改為刪除前非零退出的 fail-closed 存根，指向統一入口，移出執行路徑並移除執行權限。盤點 crontab、systemd timers、fleet 排程、CI、SessionStart/end-sweep、repo hooks、文件、package scripts 與活躍行程表，存停用前後檢查命令、輸出及時間戳，證明無殘留呼叫；保留可還原的既有 bundle、journal、log 路徑與校驗值。退役證據齊備前不得啟用新刪除器。回滾時關閉所有新自動觸發，保留日誌、journal 和 bundle，恢復前版只在安全邊界已確認時進行；不得重新啟用不符合本釋放條件的過渡刪除器。任何誤刪先停用，依保全與 Git refs 還原並核對內容。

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
