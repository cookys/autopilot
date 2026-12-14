# 補位歸屬 B：autopilot 轉接層計畫

## 現況與責任切分

- `scripts/systemd/autopilot-refill-sweep.timer:10` 每輪指向 service；`:11-12` 首次一分鐘、之後間隔三分鐘。`scripts/systemd/autopilot-refill-sweep.service:15` 執行 sweep。這是模板，已安裝的 unit 亦須停用。
- `scripts/refill-sweep.sh:117-199` 盤點本機席、鎖與執行數；`:271-403` 的 `running_scan_worktrees`、`running_hit_source`、`progress_running`、`seat_queue_rows`、`merged_verdict` 和 `sweep_seat` 是判斷段；`:507-519` 呼叫 dispatch-refill。整個 sweep 退役，包含容量、去重及失敗排除判斷。
- `scripts/dispatch-refill.sh:160-245` 的 `json_is_array`、`candidate_is_startable` 與佇列挑選，`:270-365` 的 `lock_acquire`、`lock_release`、`release_all_claims`、slot/票鎖與 claim walk 均是判斷段，刪除而不另建排程器。
- 保留起 lane 的能力：`scripts/dispatch-refill.sh:140-158` 的引擎解析、`:374-403` 分支與 brief、`:405-445` 背景啟動與輸出記錄，移除其中舊鎖和失敗排除。`:387` 票內容讀不到時目前只寫 ID；新契約要由 fleet 供應或以本機資料取得 brief，缺資料須回報失敗，不能假稱完整。
- `scripts/dispatch-hetero.sh:2366-2377` 完成 hook 背景呼叫 dispatch-refill；退役這條舊入口。`scripts/dispatch-refill.sh:425-427` 啟動 `ticket-run.sh`；`scripts/ticket-run.sh:620-634` 再呼叫 dispatch-hetero，後者在 `scripts/dispatch-hetero.sh:8037-8041` 開 worktree。`ticket-run.sh:2-5,38-58` 還會 review、測試、合併：不可誤稱它只開 lane；實作時確認後續生命週期由誰持有，避免連帶自動合併。

## 介面與回報

- 建議入口 `scripts/refill-adapter.sh --task <id> --seat <addr> --lease <id>`；spawn 事件欄位、編碼、確認與重送規則均**待 fleet 段定**。參數驗證後只處理指定票與租約，不掃佇列、不搶 slot；選引擎、生成 brief、開隔離 worktree 並啟動 lane。以 task+lease 關聯日誌與結果；重播不得多開，租約 fencing、原子去重和失敗重試由兩段共同定義並驗證。
- courier 的事件 handler 非阻塞：將工作交給背景程序，限時的狀態查詢和回報都不阻塞 hook；hook 不開 hub 連線。讀不到 courier 狀態時放行 hook、記錄可診斷原因；不憑未知狀態自行另選票或重複起 lane。啟動失敗記錄並回報，不能報成功。
- 本機實測 `fleet --help`（此版 help exit 1）列有 `fleet task progress <id> <blocked_human|running> [note...]`、`fleet task result <id> <done|failed|declined|accepted|progress> [text...]`、`fleet task exec-lease acquire|heartbeat|release`；這些不是已證實的本機 spawn/lease 回執，不能假設其本機性或以其取代 lease 協定。
- 本機 `fleet child --help`（exit 64，印 usage）實有 `fleet child start --seat ... --session ... --child ... --source autopilot --engine ... --task ... --pid ...` 與 `fleet child end ... --status ok|error|killed|timeout --result ...`；usage 明言只送本機 courier socket，exit 0 accepted/duplicate、2 refused、3 unreachable。它能記 PID、結果，但沒有 lease 欄位，**尚未證明能確認 spawn 或完成 lease**。fleet 段須確定受支援的本機回執及 lease 關聯、PID 身分、失敗與重送；定案前不得虛構命令或宣稱可上線。

## 刪除、切換與回滾

- 刪 `scripts/refill-sweep.sh`、`scripts/systemd/autopilot-refill-sweep.{timer,service}`、舊判斷與完成 hook；遷移或刪 `scripts/tests/refill-sweep.test.sh`、`scripts/tests/dispatch-refill.test.sh` 及 `hooks/tests/dispatch-refill.test.sh` 的舊行為斷言，保留可重用啟動測試。同步 scripts 索引、相關文件及消費者；用 `scripts/sync-codex-plugin-skills.sh` 重新產生 `platforms/codex/plugin`，不手改生成品。實作前全倉搜尋所有引用與安裝器，含外部 updater。
- fleet 和 autopilot 先在隔離環境一起驗證事件與回執，準備同一版部署及舊版回滾包。上線時暫停 spawn、停用已安裝 timer/service 和舊 hook，等待在途 sweep/舊 lane 結束或明確交接並核對租約；同一維護窗口安裝兩段，驗證舊入口不可觸發後才啟用新 spawn。不得讓兩代判斷同時生效；有在途租約而無法安全交接就維持暫停。
- 驗證新事件、PID、結果和無重複後恢復流量；失敗則暫停新 spawn、停新 adapter、處理在途新租約並核對無子程序，再以同一窗口還原兩段及原 unit/hook，確認舊路徑可用後恢復。不可只回滾一段或在兩條入口均啟用時恢復。

## macOS 與 Windows

- 查 `scripts/`、`platforms/` 中 darwin、win32、MINGW、CYGWIN、uname：現有 refill → ticket-run → dispatch-hetero 路徑沒有找到平台分支，不能聲稱已支援原生 macOS 或 Windows。`scripts/dispatch-refill.sh:440-445` 使用 setsid/nohup fallback，`:471` 讀 Linux `/proc`；`scripts/ticket-run.sh:240` 要求 `timeout`。它們需在目標環境實測，不能直接移植假定可用。
- `scripts/lib/seat-dispatch.js:32-45,168-214` 有 Windows CPU/記憶體 PowerShell 分支，屬容量判斷，不是起 lane；`scripts/lib/autocompact-window.js:79-80` 的 darwin/win32 是設定檔路徑，也不是 launcher。`platforms/CLAUDE.md` 說明 Codex/OpenCode 封裝，不證明 OS 起程序支援。
- 實作前分別在真實 macOS 與 Windows 席確認 fleet 事件入口、shell/Node/Git、隔離 worktree 路徑、分離程序與 PID/結果回報；Windows 必須明確選原生或受支援的 shell 環境。缺能力時記為平台上線阻擋，不用 Linux 路徑默默代替。

## 測試計畫（實作與 fleet 聯測時執行）

1. 指定事件建立一次正確 task/seat/lease 關聯、引擎、brief、隔離 worktree 與 lane；負對照：錯 ID、缺欄或錯租約不得啟動，重播與並發同一租約只能一個子程序。
2. 本機 courier 收到真實子程序 PID 與最終結果，並可關聯租約；負對照：偽 PID、失敗啟動、重複回報不得顯示成功或結束錯誤租約。以 fleet 定案的實際回執檢查，不以 child 記錄冒充租約確認。
3. 慢啟動及 courier 無回應時 hook 在約定時間內返回，無 hub 連線；負對照：注入無限等待或 hub 連線並確認測試失敗。courier 不可讀時 hook 放行且記錄原因，不重派；負對照：刪掉記錄或改為阻擋須測試失敗。
4. 並行部署演練核對舊 timer/service/hook 均停、新入口工作且沒有重複；負對照：刻意保留舊入口，部署驗證必須拒絕恢復。中途失敗演練雙段回滾及在途 lease 處理；負對照：僅還原一段必須阻擋。
5. Linux、真實 macOS、約定的 Windows 環境各跑完整 spawn、PID、終止結果與含空白路徑；負對照：移除依賴或令路徑不可寫，必須報可診斷失敗且不誤報啟動。
6. 掃描舊引用、生成品與受影響測試，確認無死入口；負對照：在測試副本恢復舊呼叫或 timer，掃描須報錯。所有命令及預期 exit 在實作時固定並留下執行紀錄。
