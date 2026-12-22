# Plan: 固定席位主線只當 controller

Fleet task 01M963A61F6VDNRXEP83H65XXV。依 PM 裁定 8 點（msg 01M963KFRMJ7QN9K87QDCS2KAT，trio 三方一致），取代題目原提案第 1、2 點；再依 trio4 審查裁定（必改 11、待決 3）與 PM 第二代裁定（B1–B13，msg trio5-ruling，只改文字不重做設計；落點見文末兩張對照表）修訂。題目：pm repo knowledge/plans/2026-12-07-controller-seat-design.md（f821edbe）。已併入：收斂線 W2（守門一次列全缺項）、W10 autopilot 部分（等待判定合一）。

## 目標與非目標

- 目標：派工比主線自做便宜；P0 不再被主線的實作、測試或同步 hook 卡住 15 分鐘以上。
- 目標：只刪不加；新增的只有一支派工腳本和單一表頭檢查器（C4，落在既有 dispatch-model-guard 內，取代而非追加）。不新增 controller 閘，新增的 PreToolUse 註冊為 0 支。
- 非目標：不新增 PreToolUse 擋人 hook；不判斷 Bash 指令內容；不做 statusline 計量；本檔只改計畫文字，不碰 live；計畫內的 C1 會動 hook-log（補 record 與 task 欄），不是「不改任何 hook」，以各列為準。

## 盤點（現況與處置；行號為本分支 docs/controller-seat-plan 所見）

| # | 項目 | 現況 | 處置 |
|---|---|---|---|
| I1 | hooks/dispatch-model-guard.js（hooks.json:211 起的 matcher 區塊，hook 條目在 :215；matcher Task、Agent、mcp__fleet__dispatch） | 主檔 1140 行；表頭逐項拒絕：Engine 與 model 不符 emitDeny（:310）、cost 行 denyIfMissingCostLine（:708，呼叫在 :1069）、Fleet-Task checkPmFleetTask（:392）、機械改派 checkMechanicalReroute（:507）、唯讀 Role 影子 checkReadonlyRoleShadow（:443）；Size/Used-by/Stages 只警告 checkBriefSizeUsedByStages（:868） | 表頭缺項類（Engine、cost、Fleet-Task、Size、Used-by、Stages）全搬進單一檢查器（C4），一次列全缺項；從本檔刪除。模型與成本路由類（機械改派、過載、唯讀 Role）保留，不屬表頭。B5：dispatch-model-guard.js:947 對 mcp__fleet__dispatch 提前 exit 0（只跑其上的 fleet dispatch 區塊），所以 dispatch 的表頭缺項改由 C4 單一檢查器在該提前返回之前檢查，C4 要寫明這一層 |
| I2 | scripts/dispatch-author.sh 的表頭或 Fleet-Task 重複檢查 | :1173–1190 對 prompt 檔再做一次 PM Console 的 Fleet-Task 必填檢查（呼叫 scripts/lib/fleet-task-ref.js pm-check），與 I1 的 checkPmFleetTask（:392）重複。表頭其他欄位（Engine、Role、Size、Used-by、Stages）的重複檢查：dispatch-author.sh 內未找到 | 刪 :1173–1190 重複段，改由共用檢查器；其餘未找到，不猜 |
| I3 | hooks/orchestrator-edit-gate.js（由 hooks/opt-in-multiplexer.js:43 掛，matcher Edit、Write、NotebookEdit） | opt-in、預設 warn，只在 /l4–/l6 標記的 session 生效（:2–8）；mode 讀取 :44–48，block 時 exit 2（:141–144） | 刪除（C6），不另合一個新閘；僅當 C1 量到它近 7 天真的擋過問題才保留，保留時改用 C6 的固定席位判定。注意 :105 遇無 marker 即放行，所以在固定席位上零警告不算通過 |
| I4 | hooks/depth0-delegate-gate.js（在 hooks/hooks.json:153 的 post-tool-chain --pre 內） | 讀取爆量提醒；前景等待只提醒不擋（:37–45，shell 的 sleep 滿 20 秒才提醒，且 block 模式也只提醒）；等待規則用共用 scripts/lib/bash-wait-rules.js（:107）；另有與等待無關的 Bash 規則（pkill、ls、rm、zsh 等 :169–176） | 讀取爆量計數（read-counter）刪除（C6，同 I3 的例外條件）；前景等待提醒併入 I5 的單一等待判定（W10）；與等待無關的 Bash 安全規則（pkill、rm 等）保留原處，不動 |
| I5 | hooks/foreman-guard.js（同在 hooks.json:153） | 規則表 POLL_RULES :119–124：sleep（任何數字，:121）、while-wait（:122）、liveness-poll（:123，pgrep、ps -p、kill -0 一律擋，會誤殺一次性 PID 診斷）；Monitor 另設 deny（:615、:739，理由文字 :609–610）。depth0-delegate-gate.js 的前景等待提醒門檻是 20 秒（:128），其提示文字提到 Monitor（:39、:358、:545）；foreman-guard 的 :95、:605 只列 run_in_background 與 fleet watch。兩邊 sleep 門檻不同（foreman-guard 任何 sleep，depth0 滿 20 秒） | 等待判定與提示與 I4 合成一份（W10）：判定集中到 scripts/lib/bash-wait-rules.js，sleep 門檻統一成一個值：20 秒（該檔 detectForegroundWait 既有預設，:77），一次性短 sleep 放行，但加同 session 跨呼叫計數（B11，沿用 depth0-delegate-gate.js 既有的 waitHits，:251、:507）；Monitor 從提示（depth0-delegate-gate.js:39、:358、:545）和規則（foreman-guard.js 的 Monitor deny :615、:739 與 :609–610 理由、PRE_SPEC 的 matcher）兩邊都拿掉；提示只寫 run_in_background 與 fleet watch（帶逾時和 --task）；修 liveness-poll（:123）：單次 pgrep、ps -p、kill -0 診斷放行，迴圈內的輪詢由 while-wait 擋；foreman-guard 的 token 上限、bash-cap 等非等待規則保留 |
| I6 | scripts/dispatch-brief-header.js | 已能依 --fleet-task、--role、--lane、--size、--engine 印出守門接受的表頭（:1–12），引擎須在 routing-table；不從單號取資料、不補缺漏、不啟動 | 擴成派工腳本的表頭生成模組（只增加「從單取值、只補缺漏」），不另寫第二套 |
| I7 | 同步 hook 的逾時與阻塞面（PostToolUse 自 hooks/hooks.json:312 起；UserPromptSubmit :88 起；Stop :467 起；以及沒設逾時的 PreToolUse） | PostToolUse：post-tool-chain --parallel（:318，無 timeout）是單一行程、成員依序執行、各有自己的逾時上限（post-tool-chain-lib.js:264–273：多數 60 秒，opt-in-multiplexer 590 秒，secret-output-redact、pm-output-cap 5 秒），不是平行；context-budget（:322，無 timeout）、subagent-refill（:323–327，8）、reload-watch（:348，10）、run-approval-gate PostToolUse（:359，無 timeout）、plan-receipt（:427，25，只在 task_accept）、lease-progress-emit（Bash :438，10；PostToolUseFailure :460，10）。UserPromptSubmit：advisory-relay（:94–96，70）、pm-intake-a（8）、其餘 2–5。Stop：stop-aggregator（:531–533，70）、lease-progress-emit（:607，10）。PreToolUse 沒設逾時：post-tool-chain --pre（:153）、dispatch-model-guard（:215）、run-approval-gate（:219）、agent-dispatch-shed（:229）。plan-receipt 程式本身永遠 exit 0、不擋（plan-receipt.js:17，main 在 :317 起），內部各段上限合計 18 秒（:36：show 1、repoSearch 4、triage 8、comment 5）。B6 補漏（hooks.json 行號，無逾時者）：PreToolUse ask-decision（:173）；PostToolUse session-tasks（:368）；Stop 5 支：opt-in-multiplexer Stop（:473）、cost-tracker（:482）、dirty-protected-paths（:502）、unmerged-ship-advisory（:511）、awaiting-owner（:542）；另 post-tool-chain-lib.js:284 的 pm-intake-c 為 PreToolUse（15 秒）。計時方式：工具起訖時間分不出慢在工具或 hook，且 post-tool-chain-lib.js:650–659 的成員並行執行（opt-in-multiplexer 等另起），不能照成員順序歸因，所以量法改為每支 hook 自己記錄起訖時間（C1 第 3 項）。哪一支實際卡主線：未驗證，由 C1 第 3 項量出 | 由 C2 處理：量到單次前景超過 60 秒者才動，沒有就不動，不憑猜測改 |
| I8 | 各 repo CLAUDE.md、references/CLAUDE.md:21 等的 controller 或「優先開 subagent」文字 | autopilot 內 AGENTS.md:95、references/CLAUDE.md:5 有 depth-0 controller 規則；其他 repo 未盤 | 規則只留 infra-repo 範本 3 行；同一次推送刪各 repo 重複文字（第 8 點，C8） |

## 落地步驟（三步）

### 第 1 步：量基準、同步 hook 逾時、派工腳本（C1 先行；C2、C3 可平行，都不擋人）

| 列 | 內容 | 擁有席 | 完成條件（真席讀回加反向探針） | 刪除 |
|---|---|---|---|---|
| C1 | 試點席 基準（第 7 點，見下節），改版前先量並貼數字。B4：第 2 項基準先從近 7 天 transcript 的 tool_result 錯誤回溯取數（表頭 deny 在 dispatch-model-guard.js:248–261 不寫 hook-log，fleet-dispatch-class 也沒呼叫 record()，只加 task 欄量不到東西）；之後才補 record() 與 task 欄，收集上限 24 小時；C1 的第 2 項不得擋 C3、C4 開工。B6：第 3 項由每支 hook 自記起訖時間 | autopilot 設計，infra-repo 在 試點席 取資料 | 三項各有樣本數與數值，貼在單上；探針：任一項樣本數 0 時回報「未量到」，不得填 0 | 無 |
| C2 | 同步 hook 逾時處理（I7）：範圍含 PostToolUse、UserPromptSubmit、Stop，以及沒設逾時的 PreToolUse（post-tool-chain --pre、dispatch-model-guard、run-approval-gate、agent-dispatch-shed）。依 C1 第 3 項名單，單次前景超過 60 秒者縮短逾時並 fail-open；沒超標者不動。plan-receipt 不擋人（程式永遠 exit 0），逾時從 25 秒縮短到 20 秒（內部各段合計 18 秒，plan-receipt.js:36），維持 onFailure continue。B13：async 要在釘住的 harness 版本上實測 hooks.json 的 async 欄位（不能只靠靜態 grep 判定）；實測確認可用才改用 async，不支援才走同步 20 秒加 fail-open。B6：名單範圍含 I7 補列的無逾時 hook（ask-decision、session-tasks、Stop 5 支、pm-intake-c） | autopilot | 真席：對名單上的一支 hook 注入人為延遲，主線單次呼叫在新逾時內被截斷、P0 可插入；plan-receipt 在 hub 停掉時 20 秒內結束且 task_accept 不被擋。探針：沒超標的 hook 設定不變（diff 為空） | 無（只改逾時值） |
| C3 | 派工腳本（第 1 點）：CLI 與 MCP 都可呼叫，/work 為薄殼。從單號生成 brief，依 class 選 Engine（class 對照見待決題 1：routing-table 加薄的 class→role 表，單上明寫的 Engine 優先）；只補缺漏欄位、不覆寫已有值，並印出補了哪些。worker 限定為行程外的 runner（沿用 dispatch-hetero.sh 一路的 runner，不是 Agent、Task 行程內子代理）；登記狀態存在 scripts/lib/runtime-paths.js 的 runsDir（dispatch run manifest），以單號為鍵、用獨占建立（O_EXCL）判定同單只起一個；背景啟動後立刻回 worker id，同單重送回原 worker。B9：worker 只啟動一次且恰好一次：manifest 帶 pid 與租約，O_EXCL 建檔後 runner 沒起來就退出時，重送若見 pid 不在或租約過期即接手重啟，不撞殘留 manifest 得 0 個 worker；runsDir 只能有一個來源（scripts/lib/runtime-paths.js:108 的 runsDir，CLI 與 MCP 都由它取，不各自推算），避免同單起 2 個。worker 啟動後不收第二則訊息（runner 是一次性行程）：後續一律由主線改單或重派，message_id 的收訖回寫改由主線負責，不由 worker 回寫 | autopilot（courier 共用同一支，由 fleet 接） | 在 試點席 真席：對一張缺 3 個欄位的真單執行，印出補的 3 欄、worker id 在 5 秒內回；同單再送一次回同一個 worker id，process 數仍為 1。併發探針：CLI 與 MCP 同時送同一張單，只起 1 個 worker（manifest 只有 1 筆、runner 行程數 1）。反向探針：已有 Engine 的單送出後 Engine 不被改寫；單號不存在時退非 0 並寫明原因；O_EXCL 建檔後殺掉 runner 再重送，接手後仍恰好 1 個 worker；CLI 與 MCP 的 runsDir 解析結果相同 | 下架 scripts/dispatch-brief-header.js 的獨立 CLI 入口（併入腳本後只留模組函式，I6）；其餘刪除在 C4 |

### 第 2 步：表頭檢查收成一支（含 W2），舊檢查同步下架

| 列 | 內容 | 擁有席 | 完成條件 | 刪除 |
|---|---|---|---|---|
| C4 | 單一表頭檢查器（第 2 點）：落在既有 dispatch-model-guard.js 內，一次列出全部缺項；新增的 PreToolUse 註冊為 0 支。逐支處置 Task、Agent、mcp__fleet__dispatch 路徑上所有會擋的 hook（hooks.json:211–238 與 :262–288 兩段）：dispatch-model-guard（:215）表頭缺項類併入、模型與成本路由類保留；fleet-dispatch-class（:283，Role 缺或無法對應 class 的 deny）併入，補 class 的 updatedInput 與 applyShedRouting 保留；fleet-send-work-order-guard（:266）中 dispatch 側的 PM Size、Plan 必填檢查併入，reply、send、task_comment 的 work order 與設定目錄路徑規則保留；subagent-budget（:223，lane、輪數、單號預算上限，不是表頭缺項）保留；agent-dispatch-shed（:229）、run-approval-gate（:219）、subagent-refill（Task、Agent 路徑）、operator-quote-source-guard（:272）保留。W2：檢查器自己讀取失敗（設定檔壞、單讀不到）只警告、放行；壞單（缺必填欄位、非法 Fleet-Task）仍擋。hub 停掉時：格式合法的單號放行；格式錯、確定不存在或已關閉的單號仍擋。B3：fleet-task-ref.js 在 hub 停掉或斷路器打開時（:55、:63、:160）對合法 26 碼一律回 unavailable 並放行，所以探針拆兩個：hub 停掉只擋格式錯（不存在與已關閉在此狀態查不到，不列為預期擋）；hub 正常才擋不存在、已關閉的單號。B5：盤點補三項，subagent-budget.js:883／:973／:978 在 remind 模式下仍擋缺 Lane（併入或明寫保留）、post-tool-chain-lib.js:284 的 pm-intake-c（Bash、dispatch 等 PreToolUse，15 秒）逐支處置、dispatch-model-guard.js:947 的 dispatch 提前返回由哪一層檢查要寫明（見 I1）。同一推送下架 I1 的表頭逐項拒絕與 I2 的重複段 | autopilot | 試點席 真席：送缺 Engine 加缺 Size 的 dispatch，一次回兩項缺項（不是兩次來回）；弄壞設定檔後送合法單，只警告並放行；送壞單仍被擋。hub 停掉探針：停掉 hub 後送合法單號放行，送格式錯的單號被擋。hub 正常探針：送不存在、已關閉的單號各被擋。一次列全缺項探針含「缺 Engine 加缺 Lane」（subagent-budget 的 Lane 缺項）。grep 不到 I1 的 denyIfMissingCostLine、I2 的 pm-check 段；hooks.json 的 PreToolUse 條目數不增加 | I1 表頭類各 deny 與其 config 旗標（require_engine_header、require_cost_line、brief_size_used_by），I2 :1173–1190，fleet-dispatch-class 與 fleet-send-work-order-guard 中已併入的表頭類 deny |
| C5 | courier 路由（第 3 點）：一般新單附派工參數；只有 P0、需要裁決、派工失敗、worker 失聯四種叫醒主線。B10 失聯判定：不採用「靜默 10 分鐘」（健康的長編譯可全程無輸出）；失聯＝worker 行程不在，立即叫醒；或 runner 自己的 idle-timeout 觸發（scripts/dispatch-hetero.sh:148、:536，看輸出位元組或行程樹 CPU 成長，預設 5 分鐘）。不另設時鐘。B9：已有 worker 的單，後續訊息不直送 worker（worker 不收第二則訊息，見 C3），改為叫醒主線改單或重派。先跑 24 小時 shadow（只記路由決定，不改行為），shadow 記錄與預期路由一致才開實際路由 | fleet | 試點席 真席：shadow 24 小時記錄的每一則路由決定都附理由；開實際路由後，5 則一般訊息不喚醒主線（主線 turn 數不增加），且每一則的 message_id 收訖由主線回寫、可在單上讀回；P0、裁決、派工失敗、worker 行程殺掉後立即失聯各 1 次都喚醒，runner idle-timeout 觸發也喚醒 1 次。探針：把派工參數拿掉，一般新單退回舊路（喚醒主線），並寫 log | courier 現行「全部叫醒主線」預設分支 |

### 第 3 步：刪舊閘、等待合一、enforce 判定、規則收斂

| 列 | 內容 | 擁有席 | 完成條件 | 刪除 |
|---|---|---|---|---|
| C6 | 刪除 I3 orchestrator-edit-gate 與 I4 depth0 的 read-counter，不另合新閘，不新增 PreToolUse hook（第 4 點）；例外：C1 量到它們近 7 天真的擋過問題才保留。B1：新增固定席走獨立清單與獨立開關（例如 FIXED_SEAT_ROLES 與其 warn 開關），在 hooks/_shared/long-call.js（:7–36 現只對 isNeverAskSeat 生效、一律 deny）加 warn 模式只對新清單生效；既有五類席（pm、ops、infra-repo、updater、capacity）維持 deny 不變；「刪 enforce」只適用新增席；不得動 NEVER_ASK_ROLES（hooks/lib/ask-guard.js:192，它同時管 AskUserQuestion 禁用 :190–196 與 bash-test-timeout-guard.js:173 的 opt-out）；回滾＝把新清單設空，不碰 NEVER_ASK_ROLES。B2：固定席的前景 Bash 一律要補 timeout ≤60000，不看指令內容（未帶 timeout 的 cargo、npm、go build 不在 isTestOrCheckSegment 內，bash-test-timeout-guard.js:99–124，會前景跑到 120 秒）；fleet 原生 guard 的固定席清單同步改，不能只改 JS。固定席位判定：以 session 的 seat 位址 member 名比對一份固定清單（沿用 hooks/lib/ask-guard.js 的 seatAddressOf、memberOf，:192–197 的 isNeverAskSeat 同法），不依賴 /l4–/l6 標記；清單在本列開工前寫死並貼在單上，並讓 long-call.js（:9 起只對該清單內的席生效）涵蓋固定席。W10：I4、I5 等待判定與提示合成一份（sleep 門檻維持 20 秒，另加同 session 跨呼叫計數（B11，沿用 waitHits）：同一 session 連續第 3 次只有 sleep 或輪詢的呼叫就擋，`while pgrep -x worker; do date; done` 這類被判 null 的迴圈也要擋；不採 5 秒門檻，因跨輪繞過用計數解決；Monitor 不列、liveness-poll 單次放行）；waiting-typed-guard（hooks.json:193）、fleet-quota-wait-guard（:294）、scheduled-wakeup-guard（:105、:255）三支檢視後保留，它們不含 sleep 門檻或 Monitor 文字，管的是 waiting_on 型別、等額度聲明與排程喚醒；courier 掛掉時降到 run_in_background 的路任何 hook 都不准擋，查外部狀態 fail-open、逾 1–2 秒放行。warn 期 7 天，第一個 24 小時內打一次演練 P0 | autopilot | 真席 7 天 log：warn 次數、各情境誤擋清單、演練 P0 首次確認延遲 ≤60 秒（與 C1 第 1 項比）。B1 探針：新清單內的席被 warn（不擋）、既有五類席仍被擋、NEVER_ASK_ROLES 內容與 AskUserQuestion 禁用不變。B2 探針：固定席送未帶 timeout 的 cargo build 被要求補 timeout。固定席位反向探針：非固定席的 session 不受影響（同樣的長前景呼叫不被記、不被擋）；固定席上 marker 缺席時仍判為固定席。W10 探針：每回合 sleep 19 加 pgrep 連續第 3 次被擋，`while pgrep -x worker; do date; done` 被擋；沒人等的 detach 與空轉迴圈有擋或警；同一 shell 的 wait、單次退避、一次性 PID 診斷放行；停掉 courier 後 run_in_background 仍可用；foreman-guard 與 depth0 提示文字相同且不含 Monitor | orchestrator-edit-gate.js、opt-in-multiplexer.js:43 該條目、I4 讀取計數與等待段、I5 Monitor 規則與重複提示文字 |
| C7 | enforce 判定（只針對 long-call.js 與 bash-test-timeout-guard，後者註冊在 hooks.json:182）：不新增判斷 Bash 內容的規則。絕對值：演練 P0 首次確認 ≤60 秒、warn 期內最長 <15 分鐘；主線單次前景呼叫 ≤60 秒（long-call.js 現行 Bash 前景上限 60000ms）；誤擋清單 0 筆（以上為 warn 期量測目標）；B8：上列絕對值只在 warn 期量測，不設為達標條件（否則 P0 超過 15 分鐘或前景超過 120 秒本身就違反，enforce 永遠啟用不了）。觸發 enforce 的條件＝warn 期間出現可歸因於主線的違規：P0 首次確認 >15 分鐘一次，或前景 >120 秒三次；7 天內無任何觸發就刪掉新增席的 enforce 分支，不轉。只適用新增固定席，既有五類席維持 deny（B1） | autopilot | 反向探針：在固定席主線故意跑一條超過 60 秒的前景 build，被截斷或擋下且 P0 能插入；一般 Edit 控制面寫檔仍放行；非固定席不受影響。條件未達則刪 enforce 分支，並貼 7 天數字 | 條件未達：enforce 分支；條件達成：無 |
| C8 | controller 規則只放 infra-repo 範本 3 行以內；同一次推送刪各 repo 重複文字（第 8 點）。B12：固定 grep 指令與 repo 清單見本表下方的 code block（表格內的 `\|` 貼進 -E 會變字面豎線而 0 命中假通過，所以指令移出表格）。repo 清單由腳本實際產生，不手列。樣式只針對規則句；同節內無關的教訓（references/CLAUDE.md:9–24）保留。基準：autopilot 現有命中 AGENTS.md:93、:95、references/CLAUDE.md:1、:5、:7（:21 屬等待規則，由 W10 處理）；另已知漏列處（capacity/CLAUDE.md:38、memory-repo、hangar/CLAUDE.md:42、fleet/CLAUDE.md:201、autopilot/AGENTS.md:97、references/CLAUDE.md:18）須由產生的清單與 grep 涵蓋，並以實測確認。PM、lead、lane 各開一個新席，三席都讀回範本 3 行後，才刪各 repo 的副本 | infra-repo 範本，autopilot 與各 repo 各刪自己的 | 三個新席（PM、lead、lane）各讀回範本 3 行；各 repo 跑上列 grep，命中 0（範本本身除外） | 各 repo 重複文字 |

C8 的 grep 與 repo 清單產生方式（計畫只寫方式，實作另案）：

```
# repo 清單：~/projects 下實際的 git repo，加 capacity、memory-repo 等不在該目錄時另列的位置（腳本內讀 infra-repo 盤點）
for d in ~/projects/*/; do git -C "$d" rev-parse --show-toplevel >/dev/null 2>&1 && echo "$d"; done
# 對每個 repo 根目錄只掃規則句
grep -rnE 'depth-0 controller|cross-controller|Orchestration Discipline|優先開 subagent' --include=CLAUDE.md --include=AGENTS.md .
```

## 基準量測（第 7 點，改版前在 試點席 量，三項各報樣本數）

1. P0 到首次確認延遲：取近 7 天 試點席 收到的 P0 訊息，從 courier 送達時間到該席第一次 reply 或 task_progress 的時間差；報 p50、p90 與最大值。B7：first-ack 必須綁定來訊的 message id 或單號：只算 reply 其 message_id（或 task_progress 其 task_id）等於該 P0 的回覆，舊單剛好回的 task_progress 不算，否則還沒接報的 P0 會被算成達標；C6 的演練 P0 ≤60 秒同樣綁定該演練訊息 id。
2. 派工重試數：同一 Fleet-Task 在 24 小時內被 hook 擋後重送的次數。hook-log 目前沒有單號欄（hooks/_shared/hook-log.js:66 組出的欄位只有 hook、rule、decision、intercepted、tool、recipient、key、head、reason、at），所以先從 7 天 transcript 的 tool_result 錯誤回溯取數（B4），再在 C1 補 record() 與一個可選的 task 欄位（只存 26 碼單號，不存指令），補之前的歷史記錄無法歸因，寫「未量到」；補欄位後的樣本（收集上限 24 小時）報每單平均與最多一單。
3. 最長前景等待：從 session transcript 的 tool_use 與 tool_result 時間戳量主線單次工具呼叫最長耗時（只讀時間欄位，不讀內容），並列出前 5 名屬於哪個 hook 或工具，供 C2（I7）判定哪支要縮短逾時。

## 誤擋情境清單（第 6 點展開；對象是 long-call 擴到固定席後的擋，以及 C1 量到須保留的 I3、I4；全部應放行，並各做一個探針）

| 情境 | 為何會誤擋 | 避開方式 |
|---|---|---|
| P0 接報或還沒建單 | 主線第一步要寫計畫或查資料，尚無單號可派 | 無單號且訊息為 P0 時放行 |
| 控制面寫檔：計畫、交接、memory、.autopilot、scratch | 這些是 Edit 或 Write，與產品檔同工具 | 刪除 I3 後不再攔寫檔；若 C1 量到須保留 I3，沿用其 isAllowlisted 與 :114 的主 checkout 處理 |
| git 收尾：commit、merge、worktree remove | 會被當成長 Bash | 不看指令內容，靠既有的 long-call.js 與 bash-test-timeout-guard 逾時；收尾短指令不觸發 |
| 沒有單號的操作員當場交辦 | 無單可派，也沒表頭可補 | 無單號時放行並記一筆 |
| subagent 自己的工具呼叫 | payload 帶 agent_id，閘只管主線 | 有 agent_id 一律放行（long-call.js:12 與 depth0-delegate-gate.js:6 已有此判斷） |
| 閘查外部狀態（單狀態、courier）逾時或失敗 | 外部慢或掛掉會變成擋主線 | fail-open，逾 1–2 秒放行，並記一筆 |
| courier 掛掉時要降級等待 | 若擋 sleep 或 background 會堵死退路 | 任何 hook 不得擋 run_in_background（C6 探針） |
| XS 單與標了主線例外的單 | 派 subagent 比直接改更貴 | 單上有例外標記或 size 為 XS 時放行（僅在 C1 量到須保留 I3、I4 時適用） |
| 設定檔壞、單讀不到 | W2：守門自己壞了不該擋人 | 只警告、放行；壞單才擋 |

## 風險與回滾

- 風險 1：C4 下架舊檢查後，檢查器漏掉某欄位會放過壞表頭。緩解：C4 探針逐欄位送缺項，舊 hook 的測試案例改打新檢查器。
- 風險 2：C6、C7 擴大 long-call 到固定席後誤擋拖慢主線。緩解：warn 期 7 天，誤擋清單不是 0 筆不轉 enforce；條件未達就刪 enforce 分支。
- 風險 3：C5 路由出錯造成 P0 漏叫醒。緩解：四種叫醒情境都有真席探針，先跑 24 小時 shadow；路由參數缺失時退回舊的全叫醒。
- 回滾：每步獨立 commit 與獨立 live pin；回滾指令為把 pin 指回前一個 sha（每台先備份並記 sha16）。C4 的舊 hook 在下架前先 tag（archive/<branch>），可還原。C6 刪除的 I3、I4 同樣先 tag；C7 的 long-call 擴大以固定席清單設空立即關。不碰 force-push。

## 待決題的裁定結果（trio4）

1. 派工腳本的 class 對 Engine 對照：沿用 scripts/lib/routing-table.json，另補一張薄的 class→role 對照表，複用 fleet-dispatch-class.js:26–48 的 ROLE_CLASS_MAP；fleet 單上明寫的 Engine 優先（落在 C3）。
2. enforce 門檻：放棄「佔比 30%」。warn 期 7 天；期間任一次 P0 首次確認超過 15 分鐘且能歸因到主線前景工作，或前景等待超過 120 秒累計 3 次，才轉 enforce；兩者都沒發生就刪掉 enforce 分支（落在 C6、C7）。
3. plan-receipt：程式本身不擋、永遠 exit 0（plan-receipt.js:17、main 在 :317 起）。async 查證：本 repo 的 hooks/hooks.json 沒有任何 "async" 用例，repo 內文件與測試也沒有 hooks.json async 欄位的用例或探針（只有 project/plans/2026-12-03-subagent-stop-refill.md 探針表提到 asyncRewake，屬另一個欄位）。外部官方文件的 hook 欄位表列有 async，但本 repo 未在釘住的版本上探測，因此 async 支援未確證。照「不支援」的路走：plan-receipt 逾時從 25 秒縮短到 20 秒並維持 fail-open（C2）；之後若在固定席探測確認 async 可用，另案改用。

## trio4 裁定對照

| 裁定 | 落在計畫哪裡 |
|---|---|
| 必改 1 絕對值 | C6（演練 P0 ≤60 秒）、C7（最長 <15 分鐘、前景 ≤60 秒、誤擋 0 筆、缺任一不准轉 enforce） |
| 必改 2 固定席位判定與反向探針、刪 I3 與 read-counter | I3、I4 處置列；C6（seat 位址 member 名清單、非固定席探針、零警告不算通過）；C6 刪除欄 |
| 必改 3 C3 盤點補齊 | C4（逐支併入或保留，hooks.json:211–238、:262–288）；新增 PreToolUse 為 0 |
| 必改 4 hub 停掉探針 | C4 完成條件的 hub 探針 |
| 必改 5 C1 第 2 項單號來源、I1 與 I7 行號 | 基準量測第 2 項（補 task 欄位，無法歸因寫未量到）；I1、I7 列行號更正 |
| 必改 6 用 long-call.js 與 bash-test-timeout-guard | C7（沿用二者，不新增判斷 Bash 內容的規則） |
| 必改 7 I7 擴大範圍並獨立成列 | I7 盤點列（範圍與 post-tool-chain 描述更正）；C2 獨立列，接在 C1 後 |
| 必改 8 W10 盤點、sleep 值、Monitor、foreman-guard:123 | I5 列；C6 的 W10 部分（三支 hook 保留、sleep 20 秒、Monitor 兩邊拿掉、liveness-poll 單次放行） |
| 必改 9 C2 worker 與登記狀態、併發探針 | C3（行程外 runner、runsDir manifest、O_EXCL、下架 dispatch-brief-header.js CLI 入口、併發探針） |
| 必改 10 C4 shadow、失聯時限、送達讀回 | C5（24 小時 shadow、失聯 10 分鐘、每則 worker 讀回） |
| 必改 11 C7 grep 與 repo 清單、三新席 | C8（固定 grep、repo 清單、PM、lead、lane 三席讀回後才刪） |
| 待決 1 | 待決題 1；C3 |
| 待決 2 | 待決題 2；C6（warn 7 天）、C7（轉 enforce 條件） |
| 待決 3 | 待決題 3；C2（plan-receipt 逾時 20 秒、fail-open；async 未確證） |

## PM 第二代裁定（B1–B13）對照

| 裁定 | 落在計畫哪裡 |
|---|---|
| B1 long-call 獨立 warn 清單、不動 NEVER_ASK_ROLES | C6（新清單與 warn 開關、既有五類席維持 deny、回滾＝清單設空）；C7（只適用新增席） |
| B2 固定席前景 Bash 一律補 timeout ≤60000 | C6（含 fleet 原生 guard 清單同步、探針） |
| B3 hub 探針拆兩個 | C4（hub 停掉只擋格式錯；hub 正常擋不存在、已關閉）及其完成條件 |
| B4 C1 第 2 項改 transcript 回溯、24 小時上限、不擋 C3 C4 | C1；基準量測第 2 項 |
| B5 C3 盤點補漏與缺 Engine 加缺 Lane 探針 | I1（:947 提前返回）；C4（subagent-budget、pm-intake-c、探針） |
| B6 無逾時 hook 盤點補漏與每支 hook 自記計時 | I7；C1；C2 |
| B7 first-ack 綁定 message id | 基準量測第 1 項；C6 演練 P0 |
| B8 enforce 觸發與 warn 目標矛盾 | C7；待決題 2 |
| B9 worker 恰好啟動一次、後續訊息通道 | C3（pid 與租約、單一 runsDir、後續由主線改單或重派）；C5 |
| B10 失聯＝行程不在或 runner idle-timeout | C5 |
| B11 sleep 20 秒加跨呼叫計數 | I5；C6（連續第 3 次擋、while pgrep 例子、探針） |
| B12 grep 移出表格、repo 清單腳本產生 | C8 與其下 code block |
| B13 async 實測 | C2；待決題 3 |

作者自訂五項處置：sleep 20 秒與 hook-log task 欄保留並附 B11、B4 條件；失聯判定、C8 清單、grep 依 B10、B12 改。備註（實作時順手修）：emitDeny 定義在 dispatch-model-guard.js:277；:9 的「不改任何 hook」已更正；platforms/codex 鏡像檔（例如 platforms/codex/plugin/hooks/_shared/long-call.js）要同步；implementer 與 foreman 都映到 implement，須定預設角色；寫了 Engine 卻沒有 Engine-Pin 時 applyShedRouting 不得改寫。

編號變動：I7 獨立為 C2 後，原 C2 到 C7 依序改為 C3 到 C8，文內交叉引用已一併更新。
```yaml
scope:
  - { id: C1, repo: autopilot, paths: [scripts/controller-baseline.js, scripts/controller-baseline.test.js, docs/scripts-inventory.md, platforms/codex/plugin/scripts/controller-baseline.js, scripts/CLAUDE.md] }
```