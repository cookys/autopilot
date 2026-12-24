# autopilot--claude 積單盤點（2026-12-09）

總張數 35（running、waiting、result_reported、lost 全部）。分類：A 全對上 0 張；B 缺讀回（含已審未合併、程式在分支）13 張；C 有整段沒做 13 張；D 等真實事件 5 張；requester 側（assignee 是別席）4 張。自派自驗 7 張；需控制主機或 PM 實跑 9 張。

更正（本席核對）：盤點時 live pin 已換到 2997a67801（PM go 01M9CRD46D），所以標〔已入develop未上線〕的提交其實已在線上，讀回可直接做。

判讀說明：「線上」指該 commit 是 live pin a7ed91af14 的祖先；標〔已入develop未上線〕者已在 origin/develop 2997a67801 但不在 a7ed91af14（PM go 01M9CRCSDX 換版窗到 2026-12-09T16:00Z）；標〔僅分支〕者尚未進 origin/develop。B 類裡多數是「已審未合併」，合併後再讀回。基準：origin/develop 2997a67801、origin/main b04869ba05。類型欄 R 即「requester 側」。

| 單號 | 標題(40字內) | state | 範圍各項: 證據或缺什麼 | 類型 | 建議引擎 | 自派自驗 | 控制主機實跑 | 備註 |
|---|---|---|---|---|---|---|---|---|
| 01M99NQP8Z2JJ1959P3G58A98J | 機隊純開發工作派給雲端/本地模型帳號 | running | 雲端表回 PM: 有，表 ref 9b64e2e7f1db（第 3 項重估）；雲端 runner 真單審查通過: 缺，CN 閘 cn_model_dispatch_barred，GLM/MiniMax 金鑰與 URL 已佈（ready:true）但等 PM 裁 A/B/C（01M9CS0M0F）；資料邊界拒絕讀回: 有，kimi_clean_refused / cn_model_dispatch_barred 兩次原文在單上；本地真單: 有，BL-0486 508c3ca260、BL-0576 1751a2a877、BL-0592 a93d9b5af4（雲端額度 0，已入 origin/develop 43becd7dc3 等三筆合併，未上線）〔已入develop未上線〕；本地預設走本地: 664c50ed27〔線上〕、99d8a14a33〔線上〕、7f568d1ddb〔線上〕；非 Claude worker 擋讀 Claude 設定（bwrap）: 缺，僅分支 fix/nonclaude-claude-home-deny 489214c616/6570bf64cb，g3 派工失敗，且 控制主機 實測 bwrap 未做〔僅分支〕；cn-clean 沙箱: 僅分支 8882fc5f5e〔僅分支〕 | C | neon（bwrap g3 重派）；雲端兩家真單等 PM 裁定 | 否 | 是 | 建議拆成：(a) 雲端兩家真單另開單（等 PM 裁 A/B/C），(b) bwrap 擋讀 Claude 設定獨立成單，本單只留本地端點部分並可結；控制主機：控制主機 上實測 codex/agy 在 bwrap 下派工；user namespace 不通要 infra-repo 修 |
| 01M97DSFKPQ7W0YRQ3JW7QJXF3 | context 預算閘門寫完 handoff 後自動換新 session | running | 程式（landed 後 opt-in auto_restart）: 781ccdaeea、3681cdc3a7、6c044dfb04 皆〔線上〕；模型段未寫不送 restart: 有，hooks/context-land-gate.js:261-279 與測例 :330；建置主機 canary 開 auto_restart: 有（config 備份 sha16 4aa193a3955d4a63）；T2 實際觸發的時間軸讀回: 缺，canary 席至今只遇 autocompact 沒遇 T2 landed；控制主機 infra-repo--claude T2 後 5 分鐘內自動接續: 缺，courier 側子單 01M97E0195 lost、控制主機 hook_enabled 仍 false | B | 本席讀回（需先有 控制主機 端設定 go） | 否 | 是 | 前置依賴 01M97E0195（lost），建議把 控制主機 設定與讀回併入本單，01M97E0195 取消；控制主機：控制主機 infra-repo--claude 下一次 T2 後讀 courier 的 seat restart --source hook 時間軸；前置為 控制主機 auto-clear.toml 開 hook_enabled（PM go） |
| 01M9BD3RJ1M44G93897KYES7WP | autopilot 用量週報上 fleet bus | waiting | 用量週報 v1（各席彙整、直接派工指令數、技能與節點計數）: a7ed91af14（含 e8fb0fac05 收據）〔線上〕；W50 樣張: 有，附件 e9a7f8a7ea28，本席實測數字（dispatch_hetero 415 等）；樣張排版三點: 6e4eed42b3 v1.1 已入 develop〔已入develop未上線〕；週一排程第一份週報: 缺，等 2026-12-14 週一排程（需 a7ed91af14 換版，已換），未發生；帳本 codex/claude-native 補 usage 與各席各自彙整送數字: 缺，列 v2（排在 01M9BNQHBB 之後） | D | 等事件（12-14 週一排程） | 否 | 否（各席自己跑，資料席彙整） | 到期日 2026-12-14T06:00Z；v2 兩項建議開單另排 |
| 01M9CY737K7T7JEJ22JJXY1KHC | autopilot 席積單盤點入庫並平行清掉 | running | 盤點表: 本檔即是（本單產出）；照 L5/L6 平行派異質實作清掉: 缺，待 PM 看表後依本表建議引擎派工；回報結掉張數: 缺，尚未有結掉的單 | C | 本席派工 | 否 | 否 | 本單自身；盤點完成後即可進入派工段 |
| 01M9BD3C4R8MSM7APD6ZWPYW6W | 派工自帶審查收據與收尾（dispatch-closeout） | running | P0 INT/TERM 保留 worktree 與 ref: ac54458cce，sonnet 審 SHIP-AS-IS，測試 10+74+66+12+16 綠，反向對照紅 8 條，未合併〔僅分支〕；P1 per-run 記錄與 closeout: 缺；P2 runner 能力表與派前拒派: 僅分支 bebf310450（target_precommit_failed）〔僅分支〕；P3 commit-msg/land-branch/pre-push 收據檢查: 缺；P4 單席與機隊判定只看本機: 缺；P5 預設刪已併入本地分支: 缺；P6 派前檢查清單: 缺；P7 一單一分支與終態收尾、封存、背壓: 缺；qc-gate 允許 refs/archive: 僅分支 12227991d5〔僅分支〕；agy 預設可跑 shell 與 git: 852fdd8dee/42ee297145〔線上〕；計畫: 僅分支 feat/dispatch-closeout-plan（定稿 c57be294e1）〔僅分支〕 | C | P0 本席審後合併；P1 起 neon / grok 分批 | 否 | 否（PM 要求的全機隊入口計數盤點: 已收 8 席，29 席未交） | L 大小，建議拆成 P0+P2+qc-gate（先合）、P1+P3、P4+P5+P6、P7 四張；本單同時承擔 01M9BD3C4R 與 01M99E517D 的 abort 保留項 |
| 01M9B83S6SS0DZ6NQYF1VPF40S | 盤點 autopilot 未合併分支並補上線 | waiting | 逐列證據表與語意抽查報告: 有，僅分支 chore/unmerged-branch-evidence-g2 584443017b、chore/unmerged-semantic-check 049194b936，皆未進 develop〔僅分支〕；PM 逐列裁定（封存/合併/復工）: 缺，待 PM 回；已被取代 17 列只有 4 列機械證明，13 列推翻；lc-b 缺項補上線: 另開 01M9CVE5BK（g1 a01ceedd1d 僅分支）〔僅分支〕；分支封存（refs/archive/日期/分支）: 缺，qc-gate 擋推 refs/archive，等 01M9BD3C4R；conn-lifecycle-fable 證據搬入 docs: 僅在 049194b936〔僅分支〕；(b) 類重套: 706aa4b36c、8dfd1d24f8、bb01c945c0、78d62cc6c6、68090dfa2b 皆〔線上〕 | C | 本席（文件合併、封存執行） | 否 | 否 | 建議併入 01M9BD3C4R（封存規則 P7）處理封存段，其餘計畫文件合進 develop 一次做完；plan-to-tasks 等 B 類由 PM 裁定後各開單 |
| 01M9AMDHCERWP357JBFNM39VVY | 收斂每席每回合起的 fleet CLI | waiting | PM gate 只在 PM 席跑: 1745f350f8（合併 4f0a327b8b）〔線上〕；inbox 與 task show 走讀取快取: 同上〔線上〕；bg-quiet-sweep 先查再起、fleet-stop 先查再起: 同上〔線上〕；改前改後每次 Stop 的 fleet 程序數: 有，PM 席 2/2→2/1、2/0→1/0，一般席 0（沙箱量測）；控制主機 fleet 程序數與 load 讀回: 缺，換版後尚未讀 | B | 本席讀回（控制主機） | 否 | 是 | requester 是 fleet--claude；程式已全在線上；控制主機：控制主機 換版後取樣各席每次 Stop 的 fleet 程序數與 load（前後各一次） |
| 01M9AA67ENP7NMNEPKBR3KFRZV | 改善項目收成有機器驗證的表 | waiting | 清單 projects/efficiency/items.tsv: 有，已在 pm repo main（106 列）；驗證腳本與第一輪驗證宣稱 done 的 14 列: 缺；每週 metrics.tsv 五個數字與 14 天搬 archive 腳本: 缺；autopilot repo 內相關提交: 無 | C | grok 或 neon（腳本）；驗證結果本席審 | 否 | 否（資料在 pm repo，需 PM 授權寫入） | 建議先寫計畫再做，排在 01M9BD3C4R P0 之後（PM 01M9CPB0Y4） |
| 01M99V1YP6JYVYKP53Z9543DB0 | 引擎分配規則做成 guard | waiting | 擋 fable/opus 做實作、寫定案文件、修審查意見: 84d27d7294、505799706f、e6025ef6fe〔線上〕；一行提示改用 astra/neon/本地: 同上〔線上〕；Engine-Exception 越過與保留盤點用 haiku: 505799706f〔線上〕；live 反向探針（故意派 opus 實作要被擋）: 缺；回報 PM 單上無 | B | 本席讀回 | 否 | 否 | 單上無交件；補一次 live 反向探針即可交件 |
| 01M99QK0DYMYZJTRVWV5J8TK6H | 本地模型當 lead 判斷層一天實驗 | waiting | 計畫與兩種接法比較表: 缺；重播一致率與漏升級數: 缺；過門檻後影子模式開啟讀回: 缺；實作與測試: 缺（本單停在 plan，依賴本地端點已通，現在 glm_local 可用） | C | sonnet（先出計畫） | 否 | 否 | 排在 01M99NQP8Z 之後（PM 01M9CPB0Y4）；前置條件已滿足可開工 |
| 01M99EP4TNWR5Y3XA0N08W7SGE | PM 席省 token 改造（L） | waiting | 量測: 部分，hook-member-stats 等見他單；動作包裝腳本: 缺；固定載入瘦身: 見 01M9CTTJFY 與 01M95KRS7C，本單無獨立交件；通知分流表: 缺；N1 三項（規則表草稿、離線重播工具、pm-wake-cost/1 計數器）交期 12-13: 缺；記憶與自我演進計畫一節: 缺；haiku context 門檻查證與 brief 輸入量上界機制: 缺；autopilot repo 內帶本單號的提交: 無 | C | sonnet（查證與計畫）；實作 neon / grok | 否 | 是 | L 太大，建議拆成 (a) N1 三項（交期 2026-12-13）(b) haiku 門檻查證與 guard (c) 自我演進計畫；固定載入瘦身併入 01M9CTTJFY；控制主機：pm-wake-cost/1 計數器與 PM 席量測需在 PM 席跑 |
| 01M99E517DTAYVFWMGTPYWV8SA | 修 PM 端工具缺陷 | waiting | fleet pm resume 一律回 75（含 rulings.sh 逾時）: 缺，在 fleet repo Rust CLI，已轉 fleet 席，本單無提交；cancelled 殘骸算待驗收: 缺，同在 fleet repo；剛 accept 的單仍擋 Stop: 部分，open-decision 對 goal/authority 卡修正 2261a991b4、6c7049daf9（合併 35977b126a）〔線上〕，是否即原第 3 項缺口待 PM 確認；dispatch-hetero 中止不得清掉未提交改動: 僅分支 ac54458cce（屬 01M9BD3C4R P0）〔僅分支〕；控制主機實跑 fleet pm resume 結束碼: 缺 | C | fleet 席（1、2 項 Rust）；abort 保留項併入 01M9BD3C4R | 否 | 是 | 建議拆單：1、2 項轉 fleet 席獨立單；abort 保留併入 01M9BD3C4R；本單可結；控制主機：PM 席在 控制主機 實跑一次 fleet pm resume 讀結束碼 |
| 01M9CT0CD0N9XT60ZRSQJM5H5Z | 關掉子代理補滿檢查並改舊句 | running | 三條子代理補滿檢查預設關: 265e315fc4 起 g4 f284a4814b，sonnet 審 SHIP-AS-IS，73/73 綠〔僅分支〕；各處「補滿」舊句改現行規則: c3f67ca303 與 b4bba7e57f〔僅分支〕；合併 develop: 缺；上線並重取基線填 01M9CSAF62「後」欄: 缺；fleet repo patch: 報告 docs/dev/reports/2026-12-09-subagent-refill-off.md，要交 fleet 席合 | B | 本席合併後讀回 | 否 | 否 | 已審未合併；舊 pending.json 殘留列後續（🟡） |
| 01M9CRW361FCW1RY26PGCZMQ11 | 修 claude-home-read-guard 誤擋起席腳本 | running | 放行不相交的字面讀取與 glob、有界遍歷、擋遞迴祖先 symlink: 357ae2f67a、37e89440a4、96b6238e49（g3 sonnet 審 SHIP-AS-IS，44/44 綠）〔僅分支〕；合併 develop: 缺；控制主機 席用一行 seat-launch 起回倒掉的席: 缺，要 ops-2 驗收；非遞迴中途 symlink 測例: 缺（🟡） | B | 本席合併；ops-2 驗收 | 否 | 是 | 已審未合併；控制主機：控制主機 上用 seat-launch 一行把倒掉的席起回來（ops-2 或 PM 席） |
| 01M9BE33R2NP57FVYZB4E19VG9 | 修 M6 閘門到上限 pm_adjudicated | waiting | 到上限且有 PM 訊息 id 的收據可過: 2a3faaa25c（含 2e842d8aba、e419d9356c）已入 origin/develop 2997a67801〔已入develop未上線〕；負對照（無 PM 訊息仍擋）: 有，new-mechanism-gate 62/62；上線並讀回 M6 到上限路徑: 缺，PM go 01M9CRCSDX 換版到 2997a67801，窗到 12-09T16:00Z，updater 進行中 | D | 等事件（updater 換版） | 是 | 否 | 到期日 2026-12-09T16:00Z；換版後本席讀回 M6 上限路徑與真回合否定句 |
| 01M979C5NMF26K1PNM87D0N7XF | fleet plugins Rust lib 接上線 | result_reported | courier 4 個 bin 改呼叫 plugins 的 tools::*/lib_client::*: 單上無逐項證據；Node 消費端約 30 檔改用 Rust 版並退役: 無逐項證據；ask 兩套收成一套: 無逐項證據；fleet 席交件只寫「關聯提交皆為 live f48c3f5aa520 的祖先」，不等於三項完成；fleet 席曾 requeue（無 live worker） | requester 側 | requester 側：不接受現交件 | 否 | 否 | 建議處置：reopen，要求 fleet--claude 逐項（三範圍）附提交與讀回；若 fleet 席無人力則取消重派並拆成三單。本席未能在 fleet repo 核對 |
| 01M9CHWYPHCF1J9R82PMQH5KN2 | 內部匯出工具（白名單匯出 C2） | waiting | 白名單、排除優先、strict、dangling require 掃描、目標必須在 repo 外: tools/release/export-public.js 與 tests/export-public.test.js（26 測例），多次修正 75bb937300 等〔線上〕；單上說「還沒開工」與現況不符；C2 計畫要求的 git commit-tree 隔離私有歷史與推前 rev-list 驗證: 缺；hooks.json 目標存在、bin --help、可重現、3MB 大檔、二進位檢查: 缺（工具內無）；全 fixture 進切換前綠: 部分 | C | grok 或 neon | 是 | 否 | 建議改標題為「匯出工具補 C2 缺的檢查」；建 public repo 屬 operator，不在範圍；排在 01M9BD3C4R 之後 |
| 01M97S9202ZGTMHRS3VJWVZ209 | autopilot hooks 三項（child、digest、lab） | waiting | (10) subagent 自動 child start/end: 5d7b993459〔線上〕；(6) wake-digest 每窗只擋一次: ab0cb5dafd〔線上〕；(12) 刪 lab deny-list 檢查: 不在 autopilot，已由 fleet--claude 轉 lab；一條 subagent 開到結束 fleet child 計數正確（線上讀回）: 缺；stop-hook 與通知回合數前後對照（基線約 1000 與 8000）: 缺，量測腳本 wake-turns-report 已有 | B | 本席讀回 | 否 | 否 | requester 是 fleet--claude；原指定由 01M976078P 讀回，但該單只涵蓋 conv-wire 與 plan-receipt，讀回要由本單自己做 |
| 01M97E0195DJERWJ4FSZ7DKX50 | courier 側 T2 hook seat restart | lost | dry-run 結果: 有，hippo 回報 fresh 全被降級（缺口在 pm resume --check，非 handoff）；courier 補測試與 usage: fleet 分支 e96f1aba6 未合併；canary 拋棄席與 hook_enabled: 缺；控制主機 infra-repo--claude seat_restart 設定唯讀: 缺，需 PM 或 infra-repo 代讀；單狀態 lost | requester 側 | requester 側：建議取消 | 否 | 是 | 建議處置：取消本單，剩餘（合併 e96f1aba6、控制主機 開 hook_enabled 需 PM go、canary）併入 01M97DSFKP；控制主機：控制主機 auto-clear.toml 設定與讀取（PM 或 infra-repo） |
| 01M9755T36SBKJRSE3K1FT11ZK | 修 courier 活子代理持有單仍補單 | lost | 排除有活子代理綁定的單: fleet 席稱已合併 7a962614b（fleet repo develop），本席無法核對；負控測試（修前紅、修後綠）: 單上未見；線上讀回: 缺，fleet 席說等含該提交的班車上線後讀；原 assignee fleet-glm 已退役，單 lost | requester 側 | requester 側：建議重派給 fleet--claude 後驗收 | 否 | 否 | 建議處置：重派 fleet--claude（它已實際接手），要求補負控測試 sha 與 live 讀回；或依 fleet 席說法以合併為準驗收，由 PM 定 |
| 01M9CSAF6279ZTHGX730NZYYMB | 掛鉤減量（零攔截 hook） | running | 階段 0 量測表: 0a6e368d7f（hook-member-stats）〔僅分支〕；零次成員分類（18 個: 7 不動、5 opt-in、6 影子）: d13f08dff8〔僅分支〕，PM 已裁 patrol-retire-guard 維持擋；未開 opt-in 成員不呼叫: a04903075d、eebe2ff7ad，沙箱每次 Bash 呼叫 PostToolUse 中位數 320→252 ms〔僅分支〕；hook-log 補 session/tool/digest 三欄: 638948eb93，owner-question-guard 152→53 ms〔僅分支〕；合併、版號與 CHANGELOG: 缺；鏈總耗時上線前後各 1 小時: 缺；PM 席統計: 缺，等 PM 在 控制主機 跑；處置表（成員｜類別｜處置｜復原指令）: 缺 | B | 本席合併與讀回 | 否 | 是 | 全部在分支未合併；PM 席限定 7 個等 PM 席統計；控制主機：PM 席在 控制主機 跑 node scripts/hook-member-stats.js --days 14 --seat pm--claude |
| 01M9B7K6HTT5TX37AWTA3RKAZD | 測試沙箱結束自己清掉 | waiting | 大型暫存改放 /fast（lib/big-tmp.js）: 303941f81c〔線上〕；sweep-test-tmp 缺根目錄不崩潰: 01c7214833〔線上〕；每日清理 timer 與 dry-run 讀回: 缺，要 infra-repo 在建置主機裝 timer，等待時間 12-09T12:00Z 已過；根分割區 /tmp 不再被塞滿的前後讀數: 缺 | B | 本席讀回（建置主機） | 否 | 否（讀回在建置主機） | requester 是 infra-repo--claude；先問 infra-repo timer 是否已裝 |
| 01M9A7MZBRZ5ZHB0GPVBH0K5WA | hetero-panel 全失敗時保留 stderr 與錯誤碼 | running | OUT_DIR 保留各引擎 stderr tail 與 rc: e71f19dc10；加固寫入、數字 rc、stderr 保真: f26a833e73；FIFO 不卡、改用目錄夾具、自建暫存才清: 3d18bd4adf（g3）〔僅分支〕；跑相關測試綠: 缺；合併 develop 與上線: 缺 | B | 本席合併 | 否 | 否 | 已 g2 上限，PM 裁 A 由 neon g3 機械修；requester 是 infra-repo--claude |
| 01M98G60E72XVZ4HCC6CVQ6AFV | 降低席位 token 消耗三項 | waiting | (1) 子代理硬上限（約 8M cache_read 或 120k context）: 缺，無提交；(2) owner-question-guard 誤判修正: 79bc776cc7、f4ac8a45f0、4ece0fe830（合併 2997a67801）〔已入develop未上線〕；「同一事項只擋一次」: 缺，PM 01M9CQZEZZ 排後；stop-hook 重提示 live 讀回: 缺；(3) PreCompact/SessionStart 灌回量先量後削: 僅有基線報告 6ed64c7923〔僅分支〕，削減與改前改後量測: 缺 | C | neon 或 grok（第 1、3 項）；glm（同一事項只擋一次） | 否 | 否 | 建議第 3 項併入 01M95KRS7C（slim-prefix 同線）；本單 stage 標 shipped 與證據不符 |
| 01M976078P87X84BBZ2KNCJDYF | 換版後讀回 conv-wire 與 plan-receipt 逾時 | waiting | live pin 含 conv-wire: ee7b39d5d5〔線上〕；live pin 含 plan-receipt 逾時: f77bc700d2、706d6d1ade〔線上〕；三台已換到 a7ed91af14: updater 讀回；各附一行使用中版本讀回: 缺；一次真實觸發紀錄: 缺 | B | 本席讀回 | 否 | 否（控制主機 版本已由 updater 讀回；若要 控制主機 觸發紀錄則是） | 單上等待鏈指向已結的 01M99NQP8Z，應直接做 |
| 01M95KRS7CPA5ZCNX0QA25M59E | 席位固定前綴瘦身（slim prefix、精簡全域檔） | waiting | AUTOPILOT_SLIM_PREFIX 開關: 0bbf08c154、66cc811b8d〔線上〕；seat-context-baseline 篩選與 --compare: 0eca48e291、2b347920d7、0d84315fd5〔線上〕；canary 精簡全域檔 sha16 a62698509dbc49db: infra-repo 已佈（PM 01M987XZ0E）；累積 20 張 XS/S 單後 --compare: 缺，累積中 | D | 等事件（累積 20 單） | 否 | 否（--compare 的 pool 差需 PM 判） | 到期日 2026-12-10T12:00Z；112 則留言，單上無程式缺口 |
| 01M9CWT2FRFD9G5NV66S3B272J | neon 在派工 worktree 能跑 git 與測試 | running | agy 預設可跑前景 shell 與本地 git（只改檔改 --agy-edit-only）: 852fdd8dee、42ee297145〔線上〕；GLM 當實作的參數與探針: 有，b8a6cf70b5 僅分支探針〔僅分支〕；neon 真單讀回（驗收單 01M9CT68A2）: 缺，fleet 席派；反向測試（讀 Claude 設定被拒）: 缺，等 01M99NQP8Z 的 bwrap g2 合併；27b qwen_local 被 CN 閘擋（local_gateway_hosts 空）: 缺，要 infra-repo 補 per-host config 並由 PM 裁 | B | 本席讀回 | 否 | 否 | 標題（neon）與單上後半內容（本地 glm、27b）混在一起，建議把 27b 閘道另開單給 infra-repo |
| 01M9CTTJFYB6DFQ9N4SKTN8EPY | 技能描述總量降到門檻以下 | running | 總和 8818→6634 B（≤6800），單支最大 319 B（≤320），--check-budget rc 0: d39eabde9f、65e9c1f184（g2，neon 審）〔僅分支〕；合併 develop: 缺；上線與每回合注入前後（8818→6634）填 01M9CSAF62: 缺 | B | 本席合併後讀回 | 否 | 否 | 需重做 profiles hash 重釘（skill: profiles-hash-repin）；不再送第 3 代審查 |
| 01M9BE2SP571RTM621ZEGEGDGJ | 修 Mode A phase base 符號名漂移 | waiting | collect 時存 sha、Mode A 只用存下來的 sha: 8ddf31b406（合併 bbe31a3047、收據 dd371b0fa7）已入 origin/develop〔已入develop未上線〕；負對照（符號 base 加移動 develop 現況紅修後綠）: 有；上線並讀回: 缺，同 01M9BE33R2 的換版窗 | D | 等事件（updater 換版） | 是 | 否 | 到期日 2026-12-09T16:00Z；可與 01M9BE33R2 一次讀回 |
| 01M9CX6RB55P67RQ3VX9GDNA8S | 修 hetero-review-loop finding id 撞號 | running | 修法（id 加標題或內文 hash、撞號加序號）: 缺，已派工（hetero start），尚無提交；測試（同 class、同 sites 兩個 finding）: 缺 | C | glm（規格寫死，測試可驗收） | 否 | 否 | requester 是 fleet--claude；S 單 |
| 01M9CVE5BKX40Q0WTAW1CY99R1 | 補 lc-b 收斂接線三項 | running | (1) schema generation 與 next_generation enum 放寬到 5: a01ceedd1d（讀數過）〔僅分支〕；(2) prompt 與 normalize 接 section_anchor、introduced_by_change、D5、g2 以上只送異動章節: a01ceedd1d〔僅分支〕；(3) 重查無答案時派審查席前停（審查席呼叫 0 次）: a01ceedd1d〔僅分支〕；g1 兩條必修（錨點錯 finding 被丟後誤判收斂、無異動時送空計畫）: 缺，g2 派工 7ae4fa7c52 failure；合併: 缺 | C | neon（重派 g2，最後一代） | 是 | 否 | 程式有缺陷故不算 B；第 4 項快照落盤列 backlog |
| 01M9BE2Y5H1FX2C2PEJ9B7MBVP | 修 cap recheck 漏掉前幾代 finding | running | recheck 範圍含跨代全部 open_findings: b917a8c68a、28731b3fb3（g1 審過）〔僅分支〕；負對照測試（g1 留未解、g2 上限）: 有（見提交）；合併 develop: 缺；上線: 缺 | B | 本席合併 | 是 | 否 | 已審未合併 |
| 01M984AQM11Z2VKRNCMXNSYWJV | 補 R8 hook 延遲真值 | waiting | 帶 --debug-file 重開一般席與 PM 席各一: 缺，控制主機 今晚無批次重開；停 hub 窗口跑 10-20 次工具呼叫量 p95/max: 缺；benchmark-hook-latency.js: 已存在於 repo | requester 側 | requester 側：保留等待 | 否 | 是 | 等待至 2026-12-16T00:00Z；若下一批重開排不進去建議取消，改用間接證據；控制主機：控制主機 席帶 --debug-file 重開後，hub 停機窗口量一次（hangar/ops-2） |
| 01M9CTAVMQ5X2A445R5VQ0GHCF | 修 main-checkout boundary 並行派工 cfg 誤判 | waiting | cfg 指紋排除 branch.* 與派工鐵軌 worktree 鍵: 缺，無提交；反向測例（兩並行互不觸發、改 core.hooksPath 仍觸發）: 缺 | C | glm（規格寫死，反向測例已指定） | 是 | 否 | BL-0610；排在 01M9CT0CD0 之後（PM 01M9CT9WJS 已准）；本單可在派工全數合併後立刻做 |
| 01M8TTW3NRQ7AE3KVWAY6JT1YA | wasted-turns P7 修後量測與每週自動跑 | waiting | P2-P5 合併: 有（如 fa5cc581cb 等）；wasted-turns-report.js: 已在 repo；每週 timer（名稱、unit 路徑、手動觸發輸出 JSON turns ≥300、回滾指令）: 缺，等 infra-repo 安裝單 01M9571J5W；修後量測: 缺 | D | 等事件（infra-repo 裝 timer） | 是 | 否 | 建議到期日由 PM 訂（單上無日期），本席提議 2026-12-12 |
| 01MAEJYZDRT45WT106MRXJZZ9K | 2027-01-06 之後刪 residue-auto-reap 空殼 | waiting | 刪 hooks/residue-auto-reap.js 與 hooks/hook-tombstone.test.js 裡的 residue-auto-reap 列: 缺，空殼要留到 2027-01-06 之後 | D | 本席 | 是 | 否 | 到期日 2027-01-06，不另開等待單 |

## 需控制主機或 PM 實跑的讀回

- 01M99NQP8Z2JJ1959P3G58A98J：控制主機 上實測 codex/agy 在 bwrap 下派工；user namespace 不通要 infra-repo 修
- 01M97DSFKPQ7W0YRQ3JW7QJXF3：控制主機 infra-repo--claude 下一次 T2 後讀 courier 的 seat restart --source hook 時間軸；前置為 控制主機 auto-clear.toml 開 hook_enabled（PM go）
- 01M9AMDHCERWP357JBFNM39VVY：控制主機 換版後取樣各席每次 Stop 的 fleet 程序數與 load（前後各一次）
- 01M99EP4TNWR5Y3XA0N08W7SGE：pm-wake-cost/1 計數器與 PM 席量測需在 PM 席跑
- 01M99E517DTAYVFWMGTPYWV8SA：PM 席在 控制主機 實跑一次 fleet pm resume 讀結束碼
- 01M9CRW361FCW1RY26PGCZMQ11：控制主機 上用 seat-launch 一行把倒掉的席起回來（ops-2 或 PM 席）
- 01M97E0195DJERWJ4FSZ7DKX50：控制主機 auto-clear.toml 設定與讀取（PM 或 infra-repo）
- 01M9CSAF6279ZTHGX730NZYYMB：PM 席在 控制主機 跑 node scripts/hook-member-stats.js --days 14 --seat pm--claude
- 01M984AQM11Z2VKRNCMXNSYWJV：控制主機 席帶 --debug-file 重開後，hub 停機窗口量一次（hangar/ops-2）

## 自派自驗單

- 01M9BE33R2NP57FVYZB4E19VG9（修 M6 閘門到上限 pm_adjudicated）
- 01M9CHWYPHCF1J9R82PMQH5KN2（內部匯出工具（白名單匯出 C2））
- 01M9BE2SP571RTM621ZEGEGDGJ（修 Mode A phase base 符號名漂移）
- 01M9CVE5BKX40Q0WTAW1CY99R1（補 lc-b 收斂接線三項）
- 01M9BE2Y5H1FX2C2PEJ9B7MBVP（修 cap recheck 漏掉前幾代 finding）
- 01M9CTAVMQ5X2A445R5VQ0GHCF（修 main-checkout boundary 並行派工 cfg 誤判）
- 01M8TTW3NRQ7AE3KVWAY6JT1YA（wasted-turns P7 修後量測與每週自動跑）

## requester 側單與建議處置

- 01M979C5NMF26K1PNM87D0N7XF（fleet plugins Rust lib 接上線，assignee fleet--claude，state result_reported）：建議處置：reopen，要求 fleet--claude 逐項（三範圍）附提交與讀回；若 fleet 席無人力則取消重派並拆成三單。本席未能在 fleet repo 核對
- 01M97E0195DJERWJ4FSZ7DKX50（courier 側 T2 hook seat restart，assignee hippo--claude，state lost）：建議處置：取消本單，剩餘（合併 e96f1aba6、控制主機 開 hook_enabled 需 PM go、canary）併入 01M97DSFKP
- 01M9755T36SBKJRSE3K1FT11ZK（修 courier 活子代理持有單仍補單，assignee fleet-glm--claude，state lost）：建議處置：重派 fleet--claude（它已實際接手），要求補負控測試 sha 與 live 讀回；或依 fleet 席說法以合併為準驗收，由 PM 定
- 01M984AQM11Z2VKRNCMXNSYWJV（補 R8 hook 延遲真值，assignee ops--claude，state waiting）：等待至 2026-12-16T00:00Z；若下一批重開排不進去建議取消，改用間接證據

## 派工登記（PM 12-09 規則：沒登記不開，結束當回合收）

| 單號 | 分支 | worktree / clone | 引擎 | 狀態 |
|---|---|---|---|---|
| 01M9CX6RB5 | fix/finding-id-collision | 派工父目錄 neon/ | glm | 在跑 |
| 01M9CSAF62 | feat/hook-zero-classify d13f08dff8 | 派工父目錄 neon/ | neon | 已審 SHIP-AS-IS，待合併 |
| 01M9CSAF62 | fix/zero-classify-patrol 128631d84a | 派工父目錄 neon/ | glm | 已核對，待合併 |
| 01M9CVE5BK | fix/lcb-gaps-g2 7ae4fa7c52 | 派工父目錄 neon/ | neon | 已審 SHIP-AS-IS，待合併 |
| 01M99NQP8Z | fix/nonclaude-claude-home-deny-g3 6570bf64cb | 派工父目錄 neon/ | neon | 審查中 |
| 01M9BD3C4R | fix/dispatch-closeout-p2-g2 | 派工父目錄 neon/ | grok | 在跑 |
| 01M9BD3C4R | feat/usage-ledger-skill-rows | clones/usage-ledger | sonnet 子代理 | 在跑 |
| 01M9CY737K | docs/autopilot-backlog-table | clones/backlog-doc | 本席 | 本提交 |
