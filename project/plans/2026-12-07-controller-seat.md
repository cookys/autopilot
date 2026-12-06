# Plan: 固定席位主線只當 controller

Fleet task 01M963A61F6VDNRXEP83H65XXV。依 PM 裁定 8 點（msg 01M963KFRMJ7QN9K87QDCS2KAT，trio 三方一致），取代題目原提案第 1、2 點。題目：pm repo knowledge/plans/2026-12-07-controller-seat-design.md（f821edbe）。已併入：收斂線 W2（守門一次列全缺項）、W10 autopilot 部分（等待判定合一）。

## 目標與非目標

- 目標：派工比主線自做便宜；P0 不再被主線的實作、測試或同步 hook 卡住 15 分鐘以上。
- 目標：只刪不加；新增的只有一支派工腳本和一支合併後的 controller 閘。
- 非目標：不新增 PreToolUse 擋人 hook；不判斷 Bash 指令內容；不做 statusline 計量；本檔不改任何 hook、程式，不碰 live。

## 盤點（現況與處置；行號為本分支 docs/controller-seat-plan 所見）

| # | 項目 | 現況 | 處置 |
|---|---|---|---|
| I1 | hooks/dispatch-model-guard.js（matcher 在 hooks/hooks.json:215，Task、Agent、mcp__fleet__dispatch） | 主檔 1140 行；表頭逐項拒絕：Engine 與 model 不符 emitDeny（:310）、cost 行 denyIfMissingCostLine（:708，呼叫在 :1069）、Fleet-Task checkPmFleetTask（:392）、機械改派 checkMechanicalReroute（:507）、唯讀 Role 影子 checkReadonlyRoleShadow（:443）；Size/Used-by/Stages 只警告 checkBriefSizeUsedByStages（:868） | 表頭缺項類（Engine、cost、Fleet-Task、Size、Used-by、Stages）全搬進單一檢查器，一次列全缺項；從本檔刪除。模型與成本路由類（機械改派、過載、唯讀 Role）保留，不屬表頭 |
| I2 | scripts/dispatch-author.sh 的表頭或 Fleet-Task 重複檢查 | :1173–1190 對 prompt 檔再做一次 PM Console 的 Fleet-Task 必填檢查（呼叫 scripts/lib/fleet-task-ref.js pm-check），與 I1 的 checkPmFleetTask（:392）重複。表頭其他欄位（Engine、Role、Size、Used-by、Stages）的重複檢查：dispatch-author.sh 內未找到 | 刪 :1173–1190 重複段，改由共用檢查器；其餘未找到，不猜 |
| I3 | hooks/orchestrator-edit-gate.js（由 hooks/opt-in-multiplexer.js:43 掛，matcher Edit、Write、NotebookEdit） | opt-in、預設 warn，只在 /l4–/l6 標記的 session 生效（:2–8）；mode 讀取 :44–48，block 時 exit 2（:141–144） | 與 I4 合併成「主線 controller 閘」，單檔 |
| I4 | hooks/depth0-delegate-gate.js（在 hooks/hooks.json:153 的 post-tool-chain --pre 內） | 讀取爆量提醒；前景等待只提醒不擋（:37–45，shell 的 sleep 滿 20 秒才提醒，且 block 模式也只提醒）；等待規則用共用 scripts/lib/bash-wait-rules.js（:107）；另有與等待無關的 Bash 規則（pkill、ls、rm、zsh 等 :169–176） | 讀取與等待那部分併入 I3 的 controller 閘；與等待無關的 Bash 安全規則（pkill、rm 等）保留原處，不動 |
| I5 | hooks/foreman-guard.js（同在 hooks.json:153） | 前景 sleep、輪詢直接拒（:120–122、:527）；Monitor 與輪詢同列拒（:615）；提示文字 :95、:605、:609 仍列「fleet watch、Monitor」 | 等待判定與提示與 I4 合成一份（W10）：判定集中到 scripts/lib/bash-wait-rules.js，提示只寫 run_in_background 與 fleet watch（帶逾時和 --task），Monitor 不列；foreman-guard 的 token 上限、bash-cap 等非等待規則保留 |
| I6 | scripts/dispatch-brief-header.js | 已能依 --fleet-task、--role、--lane、--size、--engine 印出守門接受的表頭（:1–12），引擎須在 routing-table；不從單號取資料、不補缺漏、不啟動 | 擴成派工腳本的表頭生成模組（只增加「從單取值、只補缺漏」），不另寫第二套 |
| I7 | 同步 PostToolUse（hooks/hooks.json:312 起，全部 sync） | 候選：lease-progress-emit.js（timeout 10）、reload-watch（10）、subagent-refill（8）、plan-receipt.js（25，只在 task_accept）、post-tool-chain --parallel intent-capture audit-log（無 timeout）、context-budget（無 timeout）。哪一支實際卡主線：本檔未驗證，由基準第 3 項量出 | 量到前景等待超標者改 async，並設逾時；沒有超標者不動，不憑猜測改 |
| I8 | 各 repo CLAUDE.md、references/CLAUDE.md:21 等的 controller 或「優先開 subagent」文字 | autopilot 內 AGENTS.md:95、references/CLAUDE.md:5 有 depth-0 controller 規則；其他 repo 未盤 | 規則只留 hangar 範本 3 行；同一次推送刪各 repo 重複文字（第 8 點） |

## 落地步驟（三步）

### 第 1 步：量基準加派工腳本（兩條可平行，都不擋人）

| 列 | 內容 | 擁有席 | 完成條件（真席讀回加反向探針） | 刪除 |
|---|---|---|---|---|
| C1 | ops-2 基準（第 7 點，見下節），改版前先量並貼數字 | autopilot 設計，hangar 在 ops-2 取資料 | 三項各有樣本數與數值，貼在單上；探針：任一項樣本數 0 時回報「未量到」，不得填 0 | 無 |
| C2 | 派工腳本（第 1 點）：CLI 與 MCP 都可呼叫，/work 為薄殼。從單號生成 brief，依 class 選 Engine；只補缺漏欄位、不覆寫已有值，並印出補了哪些；背景啟動後立刻回 worker id；同單重送回原 worker | autopilot（courier 共用同一支，由 fleet 接） | 在 ops-2 真席：對一張缺 3 個欄位的真單執行，印出補的 3 欄、worker id 在 5 秒內回；同單再送一次回同一個 worker id，process 數仍為 1。反向探針：已有 Engine 的單送出後 Engine 不被改寫；單號不存在時退非 0 並寫明原因 | 無（先立腳本，刪除在 C3） |

### 第 2 步：表頭檢查收成一支（含 W2），舊檢查同步下架

| 列 | 內容 | 擁有席 | 完成條件 | 刪除 |
|---|---|---|---|---|
| C3 | 單一表頭檢查器（第 2 點）：一次列出全部缺項。W2：檢查器自己讀取失敗（設定檔壞、單讀不到）只警告、放行；壞單（缺必填欄位、非法 Fleet-Task）仍擋。同一推送下架 I1 的表頭逐項拒絕與 I2 的重複段 | autopilot | ops-2 真席：送缺 Engine 加缺 Size 的 dispatch，一次回兩項缺項（不是兩次來回）；弄壞設定檔後送合法單，只警告並放行；送壞單仍被擋。探針：還原舊 hook 時同一輸入需兩次才列全（證明新舊差異）；grep 不到 I1 的 denyIfMissingCostLine、I2 的 pm-check 段 | I1 表頭類各 deny 與其 config 旗標（require_engine_header、require_cost_line、brief_size_used_by），I2 :1173–1190 |
| C4 | courier 路由（第 3 點）：已有 worker 的單，後續訊息直送 worker；一般新單附派工參數；只有 P0、需要裁決、派工失敗、worker 失聯四種叫醒主線 | fleet | ops-2 真席：5 則一般訊息不喚醒主線（主線 turn 數不增加）；P0、裁決、派工失敗、worker 殺掉後失聯各 1 次都喚醒。探針：把派工參數拿掉，一般新單退回舊路（喚醒主線），並寫 log | courier 現行「全部叫醒主線」預設分支 |

### 第 3 步：controller 閘（warn 到 enforce）、等待合一、規則收斂

| 列 | 內容 | 擁有席 | 完成條件 | 刪除 |
|---|---|---|---|---|
| C5 | 合併 I3、I4 的讀寫與等待部分，成一支「主線 controller 閘」；不新增 PreToolUse hook（第 4 點）。W10：I4、I5 等待判定與提示合成一份；Monitor 不列入；courier 掛掉時降到 run_in_background 的路任何 hook 都不准擋。查外部狀態 fail-open，逾 1–2 秒放行。先在一席 warn/shadow 跑 24 小時，期間打一次演練 P0 | autopilot | 真席 24 小時 log：warn 次數、各情境誤擋清單、演練 P0 到首次確認延遲（與基準第 1 項比）。W10 探針：沒人等的 detach 與空轉迴圈有擋或警；同一 shell 的 wait、單次退避、一次性 PID 診斷放行；停掉 courier 後 run_in_background 仍可用；foreman-guard 與 depth0 提示文字相同且不含 Monitor | orchestrator-edit-gate.js、opt-in-multiplexer.js:43 該條目、I4 讀取與等待段、I5 重複提示文字 |
| C6 | 轉 enforce 的條件：誤擋清單清空，且主線自做比例仍高；只針對 build/test 這類窄範圍。不判斷 Bash 內容，改用執行期短逾時；卡主線的同步 PostToolUse hook 改 async（I7，依 C1 實測名單） | autopilot | 反向探針：在真席主線故意跑一條超時 build，逾時被截斷且 P0 能插入；一般 Edit 控制面寫檔仍放行。未達條件則維持 warn，不強轉 | I7 中被改 async 者的同步註冊 |
| C7 | controller 規則只放 hangar 範本 3 行以內；同一次推送刪各 repo 重複文字（第 8 點） | hangar 範本，autopilot 與各 repo 各刪自己的 | 新開一席讀回範本 3 行；各 repo grep 重複句為 0（含 AGENTS.md:95、references/CLAUDE.md:5、:21 中屬 controller 的重複句） | 各 repo 重複文字 |

## 基準量測（第 7 點，改版前在 ops-2 量，三項各報樣本數）

1. P0 到首次確認延遲：取近 7 天 ops-2 收到的 P0 訊息，從 courier 送達時間到該席第一次 reply 或 task_progress 的時間差；報 p50、p90 與最大值。
2. 派工重試數：同一 Fleet-Task 在 24 小時內被 hook 擋後重送的次數，從 hook 的 deny log（只存 rule，不存指令）按單號計；報每單平均與最多一單。
3. 最長前景等待：從 session transcript 的 tool_use 與 tool_result 時間戳量主線單次工具呼叫最長耗時（只讀時間欄位，不讀內容），並列出前 5 名屬於哪個 hook 或工具，供 I7 判定哪支要改 async。

## 誤擋情境清單（第 6 點展開；全部應放行，並各做一個探針）

| 情境 | 為何會誤擋 | 避開方式 |
|---|---|---|
| P0 接報或還沒建單 | 主線第一步要寫計畫或查資料，尚無單號可派 | 無單號且訊息為 P0 時放行 |
| 控制面寫檔：計畫、交接、memory、.autopilot、scratch | 這些是 Edit 或 Write，與產品檔同工具 | 以路徑白名單放行（沿用 I3 的 isAllowlisted 與 :114 的主 checkout 處理） |
| git 收尾：commit、merge、worktree remove | 會被當成長 Bash | 不看指令內容，靠逾時而非判斷；收尾短指令不觸發 |
| 沒有單號的操作員當場交辦 | 無單可派，也沒表頭可補 | 無單號時放行並記一筆 |
| subagent 自己的工具呼叫 | payload 帶 agent_id，閘只管主線 | 有 agent_id 一律放行（I4 已有此判斷 :6） |
| 閘查外部狀態（單狀態、courier）逾時或失敗 | 外部慢或掛掉會變成擋主線 | fail-open，逾 1–2 秒放行，並記一筆 |
| courier 掛掉時要降級等待 | 若擋 sleep 或 background 會堵死退路 | 任何 hook 不得擋 run_in_background（C5 探針） |
| XS 單與標了主線例外的單 | 派 subagent 比直接改更貴 | 單上有例外標記或 size 為 XS 時放行 |
| 設定檔壞、單讀不到 | W2：守門自己壞了不該擋人 | 只警告、放行；壞單才擋 |

## 風險與回滾

- 風險 1：C3 下架舊檢查後，檢查器漏掉某欄位會放過壞表頭。緩解：C3 探針逐欄位送缺項，舊 hook 的測試案例改打新檢查器。
- 風險 2：C5 合併閘誤擋拖慢主線。緩解：先 warn 24 小時，誤擋清單未清空不轉 enforce；enforce 僅限窄範圍。
- 風險 3：C4 路由出錯造成 P0 漏叫醒。緩解：四種叫醒情境都有真席探針；路由參數缺失時退回舊的全叫醒。
- 回滾：每步獨立 commit 與獨立 live pin；回滾指令為把 pin 指回前一個 sha（每台先備份並記 sha16）。C3 的舊 hook 在下架前先 tag（archive/<branch>），可還原。C5 以 config mode=off 立即關。不碰 force-push。

## 待 trio 決定（最多 3 題）

1. 派工腳本的 class 對 Engine 對照放哪裡：沿用 scripts/lib/routing-table.json，還是由 fleet 單的 class 欄直接帶？（建議沿用 routing-table，只讀不複製。）
2. enforce 的「主線自做比例仍高」門檻用多少、量哪個窗口？（建議以 C1 基準為底，7 天內主線自做的 build/test 呼叫佔比超過 30%。）
3. I7 同步 PostToolUse 改 async 後，plan-receipt 這類需要結果才能繼續的 hook 怎麼處理？（建議不改 async，改為縮短逾時並 fail-open。）
