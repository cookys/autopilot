# Hook CPU 削減計畫 — 控制主機 10 分鐘窗 < 10 秒

單號 01M9V94HT5PSXH5PH9X1P428SF · 2026-12-21 · v3（依 g2 trio 審查 12 條修訂，9 條必修）· 本輪只交計畫，未動 hooks/ 與 scripts/。

現況（控制主機）：PM 讀數前五名合計 60.5 秒；ctl 全表（同窗 2026-12-21T14:20Z）28 支、749 列、TOTAL 86.371 秒，全表見 §3.2。目標：四項量測契約（§4.1）總和 < 10 秒。

## 0. 資料與方法

- 14 天 block 計數：來源一 `gbs-local.json`（gate-block-stats，本席）；來源二本席 transcript 副本（`/fast/seats-twgame/tmp/hookcut/tx/*.jsonl`，18 檔）以臨時 node 腳本歸類（scratch，未進 repo）。歸類法：`tool_result.is_error` 為真且文字含各 hook 專屬特徵訊息，按 `tool_use_id` 去重；每支上限 40 筆人工判讀、其餘按規則外推；分真攔截（擋下規則真正要擋的違規）／誤擋（原指令無害、改寫後同一件事照樣完成，gbs `retried_ok` 即改寫成功訊號）。
- 兩源窗不完全重合（差 −6%～+21%）；表列兩源，判讀比例以 transcript 為基準。
- CPU 秒為控制主機 10 分鐘窗讀數（PM 提供）。本機 `local-guard-stats.jsonl*`（5.75 小時、5.2 萬次呼叫）僅用相對佔比與每呼叫成本（五支 0.145–0.26 秒/呼叫，皆 node 行程＋模組載入）；本機最差窗 TOTAL 888.5 秒，前五名排序與控制主機一致（另 depth0-delegate-gate 佔 14%）。
- registry：五支皆無真事故（incident 欄空），2026-12-19 登記、2027-01-02 到期；全表有真事故編號者為 `model-dyno-render-row-gate` 與 `check-merge-review`（後者 2026-12-21 登記 01MAC41PBTWFJYBJ4SAQ2R9Q6Y）。
- 量測口徑：`scripts/hook-cpu-window.sh` 只加總 guard-stats/hook-log JSONL 的 node 列（`cpu_user_s+cpu_sys_s`）。驗收口徑擴為四項契約（node 列＋`fleet-hook-run.sh` sh 包裝＋`fleet-hookq` 客戶端＋daemon 行程，§4.1），guard-stats 只覆蓋第一項；daemon CPU 以 `/proc/<daemon-pid>/stat` utime+stime 同窗前後差量得。

## 1. 五支 hook 總表

registry 真事故欄全「無」、到期日全 2027-01-02，不佔欄。gbs 欄＝blocked/retried_ok。

| hook | gbs 14天 b/r | tx 去重 | 真攔截 | 誤擋 | CPU 秒/10分 | 建議 | 理由 |
|---|---|---|---|---|---|---|---|
| claude-home-read-guard | 137/125 | 122 | ≈66（真設定目錄讀取：settings、credentials 類名、外掛快取等） | ≈56（55 筆 repo／/fast／tmp 路徑誤判＋1 own-session，皆唯讀） | 16.9 | 併進 multiplexer（先修誤判） | 真攔截 54% 且是紅線需要它；46% 誤擋是 matcher bug；0.26 秒/呼叫全場最貴，值常駐化 |
| foreman-guard | 202/195 | 191 | ≈127（輪詢迴圈 85＋單發含等待語意 ≈42） | ≈62（單發唯讀查詢無等待語意，含 PM 口頭 2 筆）＋2 筆無法歸類，合計 191 | 11.1 | 併進 multiplexer | 真攔截約 2/3 且有事故背書（1,900–7,400 次呼叫、≈$2,200/36h）；誤擋靠語意收窄不靠刪 |
| pm-terminal-call-guard | 87/49 | 105 | ≈22（終態呼叫包進迴圈/管線/命令替換） | ≈83（done_when 65、cancel note 12 等；誤擋源多已於 hook-slim C4／01MA7R9VKD 移除） | 11.8 | 併進 multiplexer | 現存規則（≈22 筆全真）保「終態不落錯單」，是讀回結單 ≥80% 的前提 |
| cn-cli-outbound-guard | 0/0（未出現） | 0 | 0 | 0 | 12.4 | **改判：保留，併進 multiplexer**（§2） | 0 攔截僅本席讀數；直連 CN CLI 路徑刪後無其他關卡（§2） |
| secret-output-redact | 0/0（未出現） | 0 | —（PostToolUse 遮罩，設計上不擋） | — | 8.3 | 併進 multiplexer | 非攔截型 gate；刪了 PII／金鑰明文直接進 transcript；保留為設計判斷（遮罩量未量測） |

## 2. cn-cli-outbound-guard 處置（改判：保留）

與其他四支同樣保留、併進 daemon（§3.3-5）；`hooks/cn-cli-outbound-guard.js`、hooks.json／PRE_MEMBERS 註冊與 `.test.js` 完整保留為 node fallback，**不 tombstone**（§4.4 kill/hang 回退探針因此與現況 node 路徑等價）。它擋的路徑：shell 直連 CN 雲端供應商 CLI（kimi/qwen/qodercli…）且命令文字、heredoc 或所指檔案含內網位址、金鑰／私鑰路徑、主機序號或 leak-guard 主機短名；`scripts/lib/cn-model-dispatch-gate.js` 只蓋派工乾淨稿路徑，全 repo 無其他關卡在這條直連路上（派工閘探針是另一條路徑，不能代替本閘）。

ctl 的 14 天攔截數讀不到（gate-block-stats 資料在席位設定目錄），0 攔截不構成刪除證據；v2 的「三條件＋tombstone＋刪除清單」整段移除。刪除日後另開單，見 §7。

## 3. 保留的幾支怎麼合併

### 3.1 既有的 Rust 守門在哪

呼叫入口 `hooks/fleet-hook-run.sh`，優先序：`fleet-hookq`（daemon）→ `fleet-hook`（Rust 二進位，`$HOME/.local/share/fleet/current/bin/`，FLEET_HOOK_BIN 可換）→ node `post-tool-chain.js`（現況主力）。fleet-hook／fleet-hookq 本體在 fleet repo，autopilot 只持 sh 包裝、註冊表與 node fallback。先例：rustsw-native-enforce（01MA6DZZG4855HAXVFJ3XGNE9V）已走 Rust enforce＋`AUTOPILOT_NATIVE_ENFORCE=0` 回退＋per-hook shadow rollback；`scripts/hook-native-status.sh` 已存在。現況：五支規則仍在 node 側執行，daemon 尚未接管。

### 3.2 兩條路比較

| | 路 A：逐支併進 fleet-hook 原生規則 | 路 B：常駒 multiplexer（fleet-hookq 接管整鏈） |
|---|---|---|
| 做法 | 四支規則逐支移植進 fleet-hook（先例在），hooks.json 不變 | 兩條鏈＋stop 聚合＋no-op-rerun-guard：--pre／--parallel 整鏈成員（含四支＋secret-output-redact 遮罩）、stop 聚合成員與 no-op-rerun-guard 搬進 daemon 規則集，node 僅 fallback |
| 省多少 | 五支 60.5s→原生 ≈1–2s；鏈外 18.4s 不動 → **TOTAL ≈20s，未達標** | 搬遷清單內 node 行程消失；按下方四項預算算式逐項計，總和 < 10s 才鎖（A0 後） |
| 風險/回退 | 移植期雙實作漂移；回退 `AUTOPILOT_NATIVE_ENFORCE=0`／shadow | daemon 崩潰→整鏈 fallback 回 node（現成機制）；需 watchdog／重啟計數；回退 `AUTOPILOT_HOOKQ=0` |

**選路 B（A0 後鎖定）**：唯一把鏈內 67.9s 一起收掉的路；daemon 優先＋node fallback 皆現成機制（rustsw 先例框架）。路 A 逐支 Rust 化不廢棄，作為 daemon 內後續深化。路 B 與搬遷清單於 A0（§5）交出四項預算與基準測試並過 <10s 線後才定案。

**ctl 全表（同窗 2026-12-21T14:20Z，`sh scripts/hook-cpu-window.sh <guard-stats> 10`，TOTAL 86.371s／749 列）**。鏈別判準：pre＝`post-tool-chain --pre` 成員（`post-tool-chain-lib.js` PRE_MEMBERS，同 hooks.json PreToolUse `.*`）；par＝`--parallel` 成員（PARALLEL_MEMBERS）；stop＝Stop 事件 `stop-aggregator-prefilter.sh` 成員；獨立＝hooks.json 自行註冊。

| hook | 鏈 | rows | CPU 秒 | 秒/呼叫 |
|---|---|---|---|---|
| claude-home-read-guard | pre | 72 | 16.939 | 0.235 |
| cn-cli-outbound-guard | pre | 68 | 12.388 | 0.182 |
| pm-terminal-call-guard | pre | 68 | 11.835 | 0.174 |
| foreman-guard | pre | 68 | 11.054 | 0.163 |
| secret-output-redact | par | 63 | 8.250 | 0.131 |
| no-op-rerun-guard | 獨立 | 3 | 4.890 | **1.630** |
| depth0-delegate-gate | pre | 74 | 3.157 | 0.043 |
| pm-intake-c | pre | 57 | 2.366 | 0.042 |
| pm-own-fault-gate | stop | 26 | 1.972 | 0.076 |
| operator-quote-source-guard | 獨立＋stop | 26 | 1.607 | 0.062 |
| owner-question-guard | stop | 13 | 1.057 | 0.081 |
| context-land-gate | stop | 13 | 1.053 | 0.081 |
| redo-on-reject | stop | 13 | 1.042 | 0.080 |
| inbox-drain-gate | stop | 13 | 1.024 | 0.079 |
| askpm-remind | stop | 13 | 1.000 | 0.077 |
| pm-backlog-stop-gate | stop | 13 | 0.998 | 0.077 |
| pm-intake-b | stop | 13 | 0.988 | 0.076 |
| pm-p0-stop-gate | stop | 13 | 0.988 | 0.076 |
| native-msg-record | 獨立＋stop | 13 | 0.948 | 0.073 |
| class-close-guard | pre | 6 | 0.882 | 0.147 |
| decision-gate-guard | pre | 3 | 0.447 | 0.149 |
| decision-recall-guard | pre | 11 | 0.424 | 0.039 |
| fleet-send-work-order-guard | 獨立 | 10 | 0.410 | 0.041 |
| patrol-retire-guard | pre | 1 | 0.200 | 0.200 |
| dispatch-model-guard | 獨立 | 2 | 0.174 | 0.087 |
| pii-read-guard | 獨立 | 4 | 0.165 | 0.041 |
| agent-dispatch-shed | 獨立 | 2 | 0.113 | 0.057 |
| bash-test-timeout-guard | 獨立 | 68 | 0.000 | 0.000 |

鏈內（pre＋par）67.94s；鏈外 18.43s（stop 聚合 12.68s＋獨立註冊 5.75s）。

**no-op-rerun-guard 單列**：僅 3 列卻吃 4.890s，1.630s/呼叫為全表最高（五強 0.13–0.24s 的 7–12 倍），單支佔全窗 5.7%；鏈外獨立註冊，路 B 不會自動收掉。實作含 spawnSync git 與 transcript 增量讀（cursor 未命中整段重掃），**值得先修**：納入 A0 診斷（重掃量、git spawn 次數）後修正或隨搬遷清單上 daemon。

**鏈外 18.4s ≥ 10s ⇒ 只搬兩條鏈不達標**：路 B 搬遷清單必須包含 stop 聚合成員（12.68s）與 no-op-rerun-guard（4.89s）；否則須改判路線。

**路 B 四項預算算式**（取代原 3–6s 估值；A0 以本表釘值後鎖）：
`TOTAL_新 = Σ_殘餘node (rows_h × 秒/呼叫_h) ＋ N_sh × c_sh ＋ N_sh × c_q ＋ T_daemon`

1. 殘餘 node 列：`hook-cpu-window.sh`；前提是 stop 聚合成員與 no-op-rerun-guard 均已搬走，殘餘＝獨立註冊小額五支 ≈0.86s＋雙註冊兩支的獨立路徑 ⇒ 預算 ≤ 1.5s。
2. sh 包裝（fleet-hook-run.sh）：N_sh × c_sh。同窗以 pidstat（或逐秒 `/proc/<pid>/stat`）取樣、按 cmdline 分類累加；N_sh＝窗內 sh 呼叫數，本表結構初估 ≈220（鏈 ~135＋獨立 ~89），A0 釘值；c_sh 預算 ≤ 0.01s ⇒ ≈2.2s。
3. fleet-hookq 客戶端：與 2 同一次取樣按行程分類累加；N 同上，c_q 預算 ≤ 0.01s ⇒ ≈2.2s。
4. daemon：`/proc/<daemon-pid>/stat` utime+stime 同窗前後差 ⇒ 預算 ≤ 2s。

以上述成員均已搬走為前提，四項合計預算 ≈ 8s < 10s；A0 另交一次代表性基準測試（hook-cpu-window 相容口徑），實測四項過線前不鎖路 B、不開 F1b。

### 3.3 上 daemon 順序

1. claude-home-read-guard（16.9s）——先落 §3.4 修正再上，避免把 bug 常駐化。
2. foreman-guard（11.1s）——單發唯讀查詢加「等待語意」判定（A2 單），無語意者降級 warn。
3. pm-terminal-call-guard（11.8s）——現行規則直接上（格式規則已於 C4／01MA7R9VKD 移除）。
4. secret-output-redact（8.3s）——遮罩純樣式替換，daemon 內逐輸出呼叫。
5. cn-cli-outbound-guard（12.4s）——規則原樣搬進 daemon，node 版完整保留為 fallback，不 tombstone（§2）。
6. no-op-rerun-guard（4.9s）——A0 診斷後先修或搬遷（§3.2 單列）。

### 3.4 順帶修正（A1 單）

claude-home-read-guard 誤判：把「設定目錄」判定收斂到解析後真設定目錄前綴（`$HOME/.claude` 與 `CLAUDE_CONFIG_DIR` 解析結果）；repo 內相對路徑與 `/fast`、`/tmp` 工作區一律不視為設定目錄；40 筆人工判讀樣本當回歸（負向控制：repo 路徑 grep 必須放行）。上 daemon 前先行。

## 4. 驗收

1. **CPU 線（四項量測契約，總和 < 10 秒才算過）**：換版後同時段 10 分鐘窗，(i) node 列：`sh scripts/hook-cpu-window.sh <guard-stats> 10`；(ii) fleet-hook-run.sh sh 包裝與 (iii) fleet-hookq 客戶端：兩者無 guard-stats 列，同窗以 pidstat（或逐秒 `/proc/<pid>/stat`）對這兩類行程取樣、按 cmdline 分類累加；(iv) daemon 行程：`/proc/<pid>/stat` utime+stime 同窗前後差。四項相加 < 10 秒（防帳面達標）。換版前先量基線（§3.2 全表）貼單。
2. **native 讀回**：`sh scripts/hook-native-status.sh` 逐 hook 顯示 daemon/enforce 覆蓋（先於 A3 擴充 per-hook daemon 覆蓋欄位）；保留 hook 全數非 node 路徑。
3. **行為不變**：每支搬進 daemon 的 hook，原 `.test.js` 斷言以 daemon 模式重跑綠燈；node fallback 測試保留不刪。雙路徑一致性測試分工：fleet 側以 autopilot 匯出的 golden JSON fixtures 驗證；autopilot 側 A3–A5 的 CI 跑 node 對 daemon live parity。
4. **故障/回退三探針（必過）**：(a) kill daemon → 自動回退 node，回退後行為等於現況 node 路徑（含 A1/A2 修正）；(b) 模擬 daemon hang → 逾時回退（現值：FLEET_HOOKQ_TIMEOUT_MS=1000ms/讀、stage_cap 2.5s 總額，`hooks/fleet-hook-run.sh`），不得 fail-open 或無限卡住；(c) `AUTOPILOT_HOOKQ=0`（回退開關實名，位於 `hooks/fleet-hook-run.sh`，已 grep 核對）切回 node，行為不劣於現況。
5. **daemon 常駐規格（F1a／F1b fleet 單交付，§5）**：F1a——watchdog＋重啟計數／退避遙測、每次 IPC 顯式帶 cwd 與關鍵 env（HOME、CLAUDE_CONFIG_DIR）做到長駐行程狀態隔離、協議擴充含 PostToolUse 遮罩回傳；F1b——規則集與規則版本雜湊檢核，不符自動重載或退回 node，防雙實作漂移。CI 雙路徑一致性見 §4.3 分工。
6. **反向探針**：保留 hook 的真攔截樣本（輪詢迴圈、真設定目錄讀、終態呼叫包迴圈、含 PII 輸出）daemon 模式重放必同樣被擋／被遮罩；cn-cli-outbound-guard 以直連 RFC1918 樣本（`kimi -p` 內含 <RFC1918 內網位址樣本>）在 daemon 模式重放必同樣被擋。
7. **誤擋讀回**：上線 14 天重跑歸類腳本（scratch 隨單附），誤擋不回升——claude-home-read-guard <10%；foreman-guard 以硬性比較 ≤ 現況基線 62/191（32.5%），即不得高於現況，不設 40% 上限。

## 5. 拆單建議

fleet repo 的 daemon 本體（規則集實作、fleet-hookq 協議擴充含 PostToolUse 遮罩回傳、watchdog／重啟計數）歸 fleet 席前置單；autopilot 只做對接、註冊、回退、讀回、驗收。

| 單 | repo/大小 | 交付物（各自獨立驗收） |
|---|---|---|
| A0 選路前置 | autopilot＋ctl 讀數/S | 四項 CPU 預算釘值（§3.2 算式：N_sh 事件釘值＋c_sh/c_q/T_daemon 實測）＋一次代表性基準測試過 <10s 線＋no-op-rerun-guard 診斷；產出＝鎖定路 B 與搬遷清單（必須含 stop 聚合成員與 no-op-rerun-guard）。A0 未過線前不開 F1b／A4 |
| F1a 前置 | fleet/S–M | 協議擴充（含 PostToolUse 遮罩回傳）＋watchdog／重啟計數＋IPC 契約欄位（cwd、env）；驗收＝§4.5；獨立交付，解鎖 A3 |
| F1b 規則集 | fleet/M | daemon 規則集＋規則版本雜湊，對齊 A0 搬遷清單與 A1/A2 規格、回歸樣本；依賴 A0、A1、A2；解鎖 A4/A5 |
| A1 | autopilot/S | claude-home-read-guard 誤判修正＋40 筆回歸＋負向控制（§3.4） |
| A2 | autopilot/S | foreman-guard 等待語意收窄＋回歸樣本＋負向控制（§3.3-2） |
| A3 對接 | autopilot/M | hooks.json／註冊調整、`AUTOPILOT_HOOKQ=0` 回退演練、IPC 契約對接、`hook-native-status.sh` 讀回擴充；依賴 F1a |
| A4 搬遷 | autopilot/M | PreToolUse 鏈成員逐支上 daemon＋每支重放探針＋故障三探針（§4.4）；依賴 A1、A2、A3、F1b |
| A4b stop 搬遷 | autopilot/S–M | stop 聚合成員上 daemon＋重放探針，保留 node fallback；依賴 A3、F1b |
| A4c no-op | autopilot/S | no-op-rerun-guard 依 A0 診斷先修或搬遷＋重放探針，保留 node fallback；依賴 A0、A3、F1b |
| A5 遮罩 | autopilot/S | PostToolUse secret-output-redact 遮罩上 daemon＋PII 重放＋故障三探針（§4.4：daemon 崩潰/hang/回退開關皆落回 node 遮罩、不漏明文）；依賴 A3、F1b（F1a 協議含遮罩回傳） |
| A6 達標 | autopilot/S | 控制主機 10 分鐘窗四項總和 <10s（§4.1）＋14 天歸類讀回；依賴 A4、A4b、A4c、A5 |

依賴：A0 最先；A1、A2 互不依賴，可與 A0／F1a 並行；F1a 獨立交付；F1b 依賴 A0+A1+A2；A3 依賴 F1a；A4 依賴 A1+A2+A3+F1b；A4b 依賴 A3+F1b；A4c 依賴 A0+A3+F1b；A5 依賴 A3+F1b；A6 壓軸依賴 A4+A4b+A4c+A5。cn-cli-outbound-guard 全程保留，規則隨 A4 搬、node 版留作 fallback。路 B 與搬遷清單於 A0 過線後鎖定；A6 過了，控制主機窗四項總和按 §3.2 預算 < 10 秒。

## 6. 限制

- 資料只有本席 transcript 副本（18 檔、14 天）；ctl 的 gate-block-stats 讀不到（席位設定目錄），cn-cli-outbound-guard 因此全程保留（§2）；控制主機誤擋僅 PM 口頭 2 筆（foreman-guard 讀 /proc io、pgrep），未在原資料重放。
- gbs 與 transcript 兩源窗差 −6%～+21%；真攔／誤擋比例以 transcript 為基準，絕對數隨窗漂移。
- 每支 40 筆人工判讀上限，其餘按規則外推（foreman-guard 以 16/40 等待語意比例外推 64 筆；claude-home-read-guard 55 筆誤判抽 2 筆全文確認、其餘按路徑類規則歸類）。
- CPU 前五名取自控制主機單一 10 分鐘窗（PM 提供）；本機統計含全部平行 session，僅用相對佔比，兩者不可相加。
- secret-output-redact 遮罩量不在 gate-block-stats 計數內，未量測；要量化另開讀數單。
- 鏈外成員已全表盤點（§3.2）；sh 包裝／客戶端／daemon 單次成本尚未實測，N_sh 為結構初估，四項預算由 A0 釘值後才鎖路 B。

## 7. 未採納

- F6「registry 句指 check-merge-review 有真事故但表上無」：不成立——`hooks/gates-registry.tsv` 已於 2026-12-21 登記（01MAC41PBTWFJYBJ4SAQ2R9Q6Y），原句維持。
- cn-cli-outbound-guard 刪除路線（三條件式刪除、tombstone stub 與 14 天退場、刪除清單、PM 接受無閘風險的分支）：不採納——ctl 14 天攔截讀數不可得（席位設定目錄），刪除論證無法閉合；日後另開單承接，先決條件：ctl／他席 14 天 0 攔截讀數＋daemon 承接已部署＋直連 RFC1918 反向探針必擋（F2/F5/F8/F11；day-14 時 `.test.js` 與 stub 一併移除入該單）。
