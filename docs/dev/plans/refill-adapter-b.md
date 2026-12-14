# 補位歸屬 B：autopilot 轉接層計畫

## 現況與責任切分

- `scripts/systemd/autopilot-refill-sweep.timer:10` 每輪指向 service；`:11-12` 首次一分鐘、之後間隔三分鐘。`scripts/systemd/autopilot-refill-sweep.service:15` 執行 sweep。這是模板，已安裝的 unit 亦須停用。
- `scripts/refill-sweep.sh:117-199` 盤點本機席、鎖與執行數；`:271-403` 的 `running_scan_worktrees`、`running_hit_source`、`progress_running`、`seat_queue_rows`、`merged_verdict` 和 `sweep_seat` 是判斷段；`:507-519` 呼叫 dispatch-refill。整個 sweep 退役，包含容量、去重及失敗排除判斷。
- `scripts/dispatch-refill.sh:160-245` 的 `json_is_array`、`candidate_is_startable` 與佇列挑選，`:270-365` 的 `lock_acquire`、`lock_release`、`release_all_claims`、slot/票鎖與 claim walk 均是判斷段，刪除而不另建排程器。
- 保留起 lane 的能力：`scripts/dispatch-refill.sh:140-158` 的引擎解析、`:374-403` 分支與 brief、`:405-445` 背景啟動與輸出記錄，移除其中舊鎖和失敗排除。`:387` 票內容讀不到時目前只寫 ID；新契約要由 fleet 供應或以本機資料取得 brief，缺資料須回報失敗，不能假稱完整。
- `scripts/dispatch-hetero.sh:2366-2377` 完成 hook 背景呼叫 dispatch-refill；退役這條舊入口。`scripts/dispatch-refill.sh:425-427` 啟動 `ticket-run.sh`；`scripts/ticket-run.sh:620-634` 再呼叫 dispatch-hetero，後者在 `scripts/dispatch-hetero.sh:8037-8041` 開 worktree。`ticket-run.sh:2-5,38-58` 還會 review、測試、合併：不可誤稱它只開 lane；實作時確認後續生命週期由誰持有，避免連帶自動合併。

## 介面與回報

- fleet v1 的持久 outbox 在本機 courier；非阻塞本機 hook 指令從本機 socket 取件，交背景 adapter，絕不連 hub。socket 不可用時 hook 放行並記錄原因，不自行挑票；未 ack 的事件由 courier 至少一次重送。
- 事件包含 `event_id`、`task_id`、`seat`、`lease_id`、`request_id`、`engine_hint`、`brief_source`、`startup_ttl_ms`、`expires_at_ms`、`trigger`、`created_at_ms`；`startup_ttl_ms` 預設 120000。`brief_source` 是帶型別的本機參照，不包含 brief 內容。實作時與 fleet 確認型別編碼及取件／ack 命令，不得自行發明已存在的介面。
- `brief_source` 的單號型別從本機可用的票資料依 ID 讀完整 brief；檔案型別讀指定本機檔案；內嵌型別解析本機參照所指的內嵌 brief 資料。型別未知、資料缺失或讀取失敗均回報 failed 與原始錯誤，不以單號充當 brief。內嵌資料仍由本機參照取得，不放進事件。
- `engine_hint` 經明確的 hint→role 映射交 `scripts/resolve-dispatch.sh` 解析 `{model, mode, agent}`，再依結果啟動；未知 hint 或解析失敗回報 failed，不默默換引擎。映射及可接受值與 fleet 聯測固定。
- adapter 使用 OS 狀態目錄下 `autopilot/refill/events/<event_id>.json`，每個事件一份版本化 JSON，至少含事件 ID、task、seat、lease、狀態、PID、程序啟動身分及 run_id；檔名須安全編碼。以獨佔建立與原子更新防並發，啟動前持久記錄 claim，取得 PID 與可驗證的程序啟動身分後落地並 fsync，再 ack。崩潰發生在啟動與落地之間須以可恢復的啟動標記及程序身分對帳，不得盲目重啟。
- 啟動後在 `startup_ttl_ms` 內以本機 `RunLeaseReport` RPC 回報 `started`；CLI 為 `fleet run-lease report`，MCP 為 `run_lease_report`。回報含 `event_id`、`task_id`、`seat`、`lease_id`、`pid`、`run_id`、`outcome`；啟動失敗回報 `failed` 並附錯誤原文。回報可冪等重試，暫存未確認回報並在重啟後重試；實際參數編碼依 fleet 介面確認。
- 啟動前檢查 `expires_at_ms`；過期不啟動並回報失敗。若 lease 過期後的 started 被拒，終止該未登記程序，無法確認終止時隔離並告警，禁止將它視為已登記或重派。重啟時先以記錄的 PID 和啟動身分核對活程序、租約及回報，再處理重送；相同 `event_id` 不起第二路，也不因 PID 重用誤認程序。

## 刪除、切換與回滾

- 刪 `scripts/refill-sweep.sh`、`scripts/systemd/autopilot-refill-sweep.{timer,service}`、舊判斷與完成 hook；遷移或刪 `scripts/tests/refill-sweep.test.sh`、`scripts/tests/dispatch-refill.test.sh` 及 `hooks/tests/dispatch-refill.test.sh` 的舊行為斷言，保留可重用啟動測試。同步 scripts 索引、相關文件及消費者；用 `scripts/sync-codex-plugin-skills.sh` 重新產生 `platforms/codex/plugin`，不手改生成品。實作前全倉搜尋所有引用與安裝器，含外部 updater。
- fleet 和 autopilot 先在隔離環境一起驗證事件與回執，準備同一版部署及舊版回滾包。上線時暫停 spawn、停用已安裝 timer/service 和舊 hook，等待在途 sweep/舊 lane 結束或明確交接並核對租約；同一維護窗口安裝兩段，驗證舊入口不可觸發後才啟用新 spawn。不得讓兩代判斷同時生效；有在途租約而無法安全交接就維持暫停。
- 驗證新事件、PID、結果和無重複後恢復流量；失敗則暫停新 spawn、停新 adapter、處理在途新租約並核對無子程序，再以同一窗口還原兩段及原 unit/hook，確認舊路徑可用後恢復。不可只回滾一段或在兩條入口均啟用時恢復。

## macOS 與 Windows

- 狀態目錄：Linux 用 `${XDG_STATE_HOME:-$HOME/.local/state}`，macOS 用 `$HOME/Library/Application Support`，Windows 原生用 `%LOCALAPPDATA%`；各自再接 `autopilot/refill/events/`。路徑含空白須安全傳遞；目錄私有且不可寫時回報失敗，不 ack 或啟動。

- 查 `scripts/`、`platforms/` 中 darwin、win32、MINGW、CYGWIN、uname：現有 refill → ticket-run → dispatch-hetero 路徑沒有找到平台分支，不能聲稱已支援原生 macOS 或 Windows。`scripts/dispatch-refill.sh:440-445` 使用 setsid/nohup fallback，`:471` 讀 Linux `/proc`；`scripts/ticket-run.sh:240` 要求 `timeout`。它們需在目標環境實測，不能直接移植假定可用。
- `scripts/lib/seat-dispatch.js:32-45,168-214` 有 Windows CPU/記憶體 PowerShell 分支，屬容量判斷，不是起 lane；`scripts/lib/autocompact-window.js:79-80` 的 darwin/win32 是設定檔路徑，也不是 launcher。`platforms/CLAUDE.md` 說明 Codex/OpenCode 封裝，不證明 OS 起程序支援。
- 實作前分別在真實 macOS 與 Windows 席確認 fleet 事件入口、shell/Node/Git、隔離 worktree 路徑、分離程序與 PID/結果回報；Windows 必須明確選原生或受支援的 shell 環境。缺能力時記為平台上線阻擋，不用 Linux 路徑默默代替。

## 測試計畫（實作與 fleet 聯測時執行）

1. 指定事件建立一次正確 task/seat/lease 關聯、引擎、brief、隔離 worktree 與 lane；負對照：錯 ID、缺欄或錯租約不得啟動，重播與並發同一租約只能一個子程序。
2. 本機 courier 收到真實子程序 PID 與最終結果，並可關聯租約；負對照：偽 PID、失敗啟動、重複回報不得顯示成功或結束錯誤租約。以 fleet 定案的實際回執檢查，不以 child 記錄冒充租約確認。
3. 慢啟動及 courier 無回應時 hook 在約定時間內返回，無 hub 連線；負對照：注入無限等待或 hub 連線並確認測試失敗。courier 不可讀時 hook 放行且記錄原因，不重派；負對照：刪掉記錄或改為阻擋須測試失敗。
4. 並行部署演練核對舊 timer/service/hook 均停、新入口工作且沒有重複；負對照：刻意保留舊入口，部署驗證必須拒絕恢復。中途失敗演練雙段回滾及在途 lease 處理；負對照：僅還原一段必須阻擋。
5. Linux、真實 macOS、約定的 Windows 環境各跑完整 spawn、PID、終止結果與含空白路徑；負對照：移除依賴或令路徑不可寫，必須報可診斷失敗且不誤報啟動。
6. 注入啟動後、落地前及 ack 前的崩潰，重啟對帳與重送只保留一路；負對照：移除持久 claim 或忽略程序啟動身分須測試失敗。重試同一 started／failed 回報須冪等；負對照：重複回報造成第二次狀態轉移須失敗。
7. 模擬啟動超時與 lease 過期後 started 被拒，驗證終止或隔離及告警；負對照：留下未登記程序且未隔離必須失敗。分別測試單號、檔案、內嵌參照與 hint 映射；負對照：缺資料、未知型別或 hint 不得啟動或回報成功。
8. 掃描舊引用、生成品與受影響測試，確認無死入口；負對照：在測試副本恢復舊呼叫或 timer，掃描須報錯。所有命令及預期 exit 在實作時固定並留下執行紀錄。
