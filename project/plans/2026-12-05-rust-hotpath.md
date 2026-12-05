# Plan — 熱路徑改寫 Rust（hooks、Stop 扇出、watcher、熱門 scripts、pm patrol）

> Status: 第 2 代（上限代）CONDITIONAL，PM 裁 A：P0 量測放行，P1 以後等本輪 8 條修訂經 PM 讀過。Owner: autopilot--claude。Branch: feat/rust-hotpath-plan。Fleet-Task: 01M93B563GN8K5DKJPWRMJXV0A。
> Frame: 操作員 2026-12-05T15:00Z 經 PM 裁定 01M93B563G：「我討厭 node，能改 Rust 的全改，做到快 100 倍」。方向已定，本計畫只定分期、量測與刪除，不重開方向。
> 上線日：S0 2026-12-06 起，每期 2–3 天，最後一期 2026-12-17。每期開單號在表內以 `<to-open>` 佔位，開工前先開單回填。

## 既有計畫盤點
- 範圍：本 repo `project/plans/` 內與 hook、Stop、watcher 相關者：`2026-12-05-pm-p0-stop-gate.md`（獨立 Stop 閘，P2 保留其不計次語意）、`2026-12-04-g6-leak-gates.md`（SUNSET guards 的出處）；fleet 與 pm repo 的計畫不在本 repo，列為外部依賴。
- 重疊群組：SUNSET guards 與 fleet writer 計畫重疊（fleet 負責驗證，本計畫只刪、不重寫）；watcher 與 fleet bus 計畫共用事件 schema。
- 要退役的零件：見 §3 刪除清單；本計畫不取代上述兩份計畫的行為，只改其執行載體。

## 0. Context / thesis

- 現象：<host>（Z13，Tctl 88–91 C、風扇近滿載、整機約 91% idle 但平均 3.7 GHz、PPT 36 W、load avg 7.6）。操作員 bpftrace 10 s：node「MainThread」合計約 5.6 核，為最大單項；`affected-suites.js --jobs 2 --run` 單獨約 0.8 核。
- 一次 Stop 同時起約 10 支 node（每支 50–230 MB RSS，瞬間 25–114% 單核）；約 7 個 claude 席，每次工具呼叫與每次 Stop 都觸發 hooks。
- `autopilot status runs --watch --interval 10` 目前 6 支（每個 opted-in repo 一支），皆由 `hooks/runs-watch-autostart.js` 在 SessionStart、每次 prompt、每次 PostToolUse 拉起（idle-exit 3600 s）；一支已跑 9.4 小時，合計約 2.2 核。residue 掃描部分已由 `73829a4f7` 修（只在 refs/worktrees 變動時掃、最長 15 分鐘），**不重做**；`owner-question-guard` 誤擋修正 `46a395d36` 也已出貨，**不重做**。
- 20 分鐘 /proc 取樣（utime+stime，2 s 間隔，<host>）：

| 類別 | cpu_s/小時 | 行程數 |
|---|---|---|
| fleet-cli | 3942.5 | 795 |
| claude | 2203.2 | 40 |
| other | 1456.7 | 3143 |
| git | 917 | 894 |
| script:repo-residue-sweep.js（舊 pin，已由 73829a4f7 修，不計收益） | 500.2 | 103 |
| script:autopilot.js | 170.6 | 44 |
| script:owner-question-guard.js | 28.8 | 10 |
| script:sample.js（取樣器自身） | 19.2 | 1 |
| script:dirty-protected-paths.js | 12.3 | 4 |
| script:no-op-rerun-guard.js / cost-tracker.js | 2.7 / 2.7 | 6 / 6 |
| script:stop-aggregator.js | 1.6 | 20 |
| script:dispatch-status.js | 1.6 | 28 |
| 其餘 script（session-start、native-msg-record、context-budget…） | 各 < 1.2 | — |

- 重要判讀：fleet-cli + claude + git 約占 78% CPU，**不是 node hook 本體**，所以「整機 100x」不成立；100x 只能逐類別（hook 自體 CPU、RSS、單次延遲）驗收。2 秒取樣會漏短命行程，只適合排序，不足以驗收啟動成本。
- 三份 digest（fable、astra、neon）取共識與可驗證事實；不一致處見 §3 末「digest 差異裁決」。

## 1. Problem

使用者目標不是「換語言」，而是：autopilot 的 hook 與常駐程序不再把一台機器吃滿（溫度、風扇、其他席的回應時間）。根因有四：
1. 每個 hook 事件扇出多支 node（V8 啟動 + 50–230 MB RSS 乘以次數）。
2. 常駐 watcher 每 repo 一支，固定 10 s 輪詢，且被每次 prompt／工具呼叫喚起，沒人看也在跑。
3. 熱路徑上反覆 exec 外部程式（`fleet whoami`、`git status`），且節流判斷放在 exec 之後。
4. 無人驗證過「這個 guard 14 天內抓到過什麼」，死 hook 與純提醒照燒 CPU。

## 2. OKR / KRs

- O：把 autopilot 自有熱路徑的 CPU 與行程扇出降兩個數量級，並以量測證明，不以「寫了 Rust」當完成。
- KR1（逐類別 >= 100x，S1–S4）：Stop 群、Pre/Post/UserPrompt/Subagent hook、watcher 側 `script:autopilot.js`、熱門 scripts 各自的「自體 CPU（cpu_s/小時）」與「單次延遲 p95」新值 <= 舊值 / 100。最大單行程 RSS 與行程數**不是** 100x 項：RSS 以絕對上限 <= 10 MB 驗收（舊 50–230 MB，約 5–23x，是物理下限而非未達標），行程數以 Stop 22–24 → 1、每次工具呼叫 8–12 → 1 的合併為準。此降級是需要 PM 裁定的要求決定（Open question 5），不是默默換門檻。
- KR2（端到端另列）：含外部 fleet／git／等待的端到端延遲與 cpu_s 單獨報告，不與 KR1 混算，不足 100x 者在 §3 表中寫實測下限。
- KR3（常駐）：同機 watcher 6–8 支 → 0 或 1 支；沒人在看時 0 支；常駐 daemon 的 cgroup `cpu.stat` 每小時 <= 舊值 1/100。
- KR4（刪除）：§3 刪除清單到每期驗收時真的刪掉，且新增 node 熱路徑檔被 lint 擋下。
- KR5（PM 驗收）：<host> 改版前後的 Tctl／PPT 對照，加上各類別 cpu_s/小時前後表。驗收證據用 cgroup `CPUUsageNSec` + execsnoop／strace 計數；2 s /proc 取樣只用來排序與找對象，不當前後驗收證據（它會漏短命行程，見 §0）。

## 2.5 Global Constraints (copied verbatim into every dispatch)

- 方向已定：node 熱路徑改寫 Rust，目標「每類別」>= 100x，不是整機 100x。
- 不重做 fleet：fleet 團隊自己的 Rust 本體由 fleet lane 負責；共用元件（socket 協定、事件 schema、client crate）與其對齊；Rust 程式**不得 exec fleet CLI**；需要 crate 或 socket 時向 fleet lane 要，不自己造第二套。
- 驗收矩陣在 §5.1；RSS 與行程數屬「合併目標」不是 100x 目標（物理下限），見 §5.1 與 Open question 5。
- 已出貨不重做：residue 指紋節流 `73829a4f7`；owner-question-guard 修正 `46a395d36`。
- 事件驅動優先：輪詢只留給「崩潰或被殺、沒寫 `.exit` 的 run」，且為分鐘級 pid 存活檢查；每個輪詢項目必須在本計畫列出「為何只能輪詢」。
- 驗收一律用重播擷取的真實 payload，決策 diff = 0；行為與副作用相同是前置門檻，沒有達成就不算比較。
- 每期驗收當天：舊 node 路徑**刪除**（不留相容墊片、不留雙系統），並以 lint 鎖住「新增 node 熱路徑」。
- 新增或修改的每個檢查（gate、hook、scan）附反向對照：故意弄壞的案例先紅再綠。
- 測試不碰正式環境：沙箱 HOME 或暫存目錄；不動 live 的設定、狀態、憑證；不讀真 `~/.claude`。
- 重命令（cargo build、cargo test、vitest）用 `heavy-run [-m 2G] -- <cmd>`。
- 主 checkout 是 live plugin，只在獨立 clone 開發；live 只跑 pin 住的 sha；換版走 PM go + canary + 每機備份 sha16 + 回滾指令。
- Rust 二進位不得含私有值（IP、家目錄路徑）；repo 是公開的，用佔位。

## 2.6 Change-policy decisions

- **Compatibility impact**: `internal-only`。受影響消費者：`hooks/hooks.json` 註冊（command 由 `node …` 換成單一 `autopilot-hook <event>`）、codex 鏡像（`scripts/sync-codex-plugin-skills.sh` 產生）、`status runs` 的 band／review page／PM 看板讀取路徑。外部 plugin 使用者沒有直接依賴這些入口；每期附遷移與刪除工作，無過渡期墊片。
- **Dependency decision**: `established-new`（Rust 工具鏈與少量 crate：`gix`、`notify`、`serde_json`，及 fleet lane 提供的 client crate）。為何不能用較前順位：platform/stdlib 的 node 就是被要求移除的對象；repo 目前沒有 `Cargo.toml`，無既有 Rust 依賴可用。記錄項：`gix`／`notify`／`serde_json` 皆活躍維護、MIT 或 Apache-2.0、供應 Linux x86_64 與 macOS；傳遞相依在 S1 的 `cargo tree` 輸出中留檔，單一二進位目標 <= 10 MB。fleet client 優先採 fleet lane 提供的 crate 或 courier socket 協定（見 Open questions 1）。

## 3. File-structure map

新增（Rust 工作區，位置待 S1 開工時依 fleet lane 的 crate 佈局對齊）：
- `rust/Cargo.toml`、`rust/autopilot-hook/`：單一二進位，子命令 `stop`、`pre-tool`、`post-tool`、`user-prompt`、`subagent`、`session`；內建 matcher 派發、transcript tail 讀取、共用 bash lexer、state 讀寫、audit 寫入（沿用 `hooks/_shared/hook-log.js` 的 guard-stats 格式）。
- `rust/autopilot-watchd/`（S3）：host 級單一常駐 watcher。
- `scripts/bench-hotpath.sh`、`scripts/replay-hook-payloads.js`（S0 擷取工具；過渡期 node，S1 後改 Rust 子命令 `autopilot-hook replay`）：新增量測工具，標明為新增。
- `scripts/check-no-new-node-hotpath.js`：lint，擋「新增 node hook／熱路徑 script」。

修改：
- `hooks/hooks.json`：Stop 11 筆、PreToolUse 31、PostToolUse 19、UserPromptSubmit 8、SubagentStop 5、SubagentStart 3 的 command 逐期收斂為單一 `autopilot-hook <event>`。
- `hooks/_shared/hook-log.js:112` `recordStat`：S0 加 `process.resourceUsage()`（user/system CPU、maxRSS）。
- `hooks/runs-watch-autostart.js`、`src/status/runs-watch.js`、`scripts/render-review-page.js:570-578`、`scripts/dispatch-status.js`（S3）。
- 快速贏（不需要 Rust）：`hooks/dirty-protected-paths.js:187-207`、`hooks/lib/pm-resume.js:40`、`hooks/lease-progress-emit.js:88-90`、`scripts/lib/fleet-task.js:103-128`、`hooks/owner-question-guard.js:33-60`。
- pm repo：`patrol.js`（S5，由 pm lane 配合；本 repo 不改 pm repo）。

刪除（逐期，見 §4 與刪除清單）：`hooks/stop-aggregator-lib.js` 的 node spawn 層、被併入的 hook 檔、`hooks/opt-in-multiplexer.js` 外殼、SUNSET guards 等。

### 刪除清單（DELETE list）

| 項目 | 依據（file:line） | 刪除條件 | 期 |
|---|---|---|---|
| `hooks/capture-payload.js` | 未在 `hooks/hooks.json` 註冊（grep 0 筆） | 立刪，但先把「擷取 payload」功能搬進 S0 的 recordStat 擷取模式 | S0 |
| `hooks/_transcript-timing-probe.js` | 未註冊為 hook 命令；`hooks/hooks.json:2` 的註解仍提到它，所以同 commit 改註解再刪 | 立刪 | S0 |
| `hooks/suggest-compact.js` | `hooks.json` 註冊 1 筆；只數 Write/Edit，`context-budget.js` 讀真實 context window 已涵蓋 | 驗證 context-budget 覆蓋後刪；14 天零命中也可 | S2 |
| `hooks/reload-watch.js`、`hooks/failure-escalation.js` 的獨立註冊 | 各 1 筆；`hooks/post-tool-chain-lib.js` 已內建（neon 引 `:38,172-185`，開工時重 grep） | 刪註冊，邏輯留在 Rust `post-tool` | S2 |
| `hooks/pm-terminal-call-guard.js`、`hooks/close-dangling-guard.js`、`hooks/waiting-typed-guard.js` | `hooks/gates.tsv:9,10,11` 寫「SUNSET 隨 fleet writer 驗證上線移除」 | fleet writer 上線並證明涵蓋原檢查（含 CLI／MCP 路徑）後刪；**不重寫成 Rust guard** | S2 起，隨 fleet |
| `hooks/patrol-retire-guard.js` | `:28` 註明 SUNSET P2（courier `heartbeat_stale` 與 fleet scheduler registry 接手） | fleet 接手後刪 | 隨 fleet |
| `hooks/fleet-stop.js` | 31 行薄殼只呼叫 `fleet hook stop`；由 `hooks/stop-aggregator-lib.js` 與 `hooks/opt-in-manifest.json` 引用，**不在 hooks.json**（digest 差異，見下） | 該行為移給 fleet 自己的 Rust；Rust 端不 exec CLI | S1 |
| 純 advisory：`hooks/dirty-protected-paths.js`、`hooks/unmerged-ship-advisory.js`、`hooks/pm-resume-stop.js`、`hooks/version-drift-check.js`、`hooks/bg-quiet-sweep` 類（開工時逐檔以 `hooks/hooks.json` 行號補 file:line）| 各在 `hooks.json` 註冊；純提醒、不擋 | 14 天零命中規則：`node hooks/_shared/hook-log.js report`（讀 `guard-stats.jsonl`，見 `hook-log.js:101,178-193`），`warn/block/rewrite/ask` 全 0 者刪；`pm-resume-stop` 若仍有價值改為 SessionStart 讀一次 | S1–S2 |
| opt-in 預設關閉卻佔註冊：`hooks/pm-output-cap.js`、`hooks/work-order-adopt.js`、`hooks/per-turn-gate.js`、`hooks/decision-unbound-stop.js`，及 `hooks/opt-in-manifest.json` 其餘預設關閉 stem | `hooks.json` 各有註冊；未開設定即空轉 | Rust 入口零成本讀設定；14 天未被啟用者刪檔與註冊 | S1–S2 |
| `hooks/opt-in-multiplexer.js` | `hooks.json` 四處每事件必啟的外殼 | 被 Rust 入口取代後刪 | S2 |
| `hooks/stop-aggregator.js` 與 `hooks/stop-aggregator-lib.js`（含非 spawn 程式碼） | `:41-45` 11 個 members、`:326` runMember、`:337` spawn、`:424` Promise.all；整個聚合器被 `autopilot-hook stop` 取代 | S1 驗收當天刪；每 turn 最多擋 2 次、timeout／fail-open 語意搬進 Rust | S1 |
| scripts 無人引用的 7 支 | fable 的 inventory | 不在本計畫範圍；Board 審過清單後另案（Open question 3） | 無 |

### digest 差異裁決（以 grep 為準）

- Stop 註冊數：fable、astra 寫 12；`hooks/hooks.json` 以 JSON 解析 Stop 實為 **11** 筆（PreToolUse 31、PostToolUse 19、UserPromptSubmit 8、SubagentStop 5、SubagentStart 3）。以 11 為準；「22–24 支 node／次」為靜態結構推算（11 筆 + aggregator 10 members + `askpm-log.js` + `check-unmerged-ship.js`），**S0 用 execsnoop 實測確認**，不當成現場事實。
- `fleet-stop.js`：astra 列為註冊中的薄殼；實際不在 `hooks.json`，經 aggregator 與 opt-in 引用。以 grep 為準。
- `capture-payload.js`、`_transcript-timing-probe.js` 未註冊：neon 與 grep 一致。
- `pm-resume.js` whoami：實際路徑 `hooks/lib/pm-resume.js:40`（呼叫 `whoamiSession`，`:10` 引入），非 `lib/pm-resume.js:35`；另兩處 `hooks/lease-progress-emit.js:88-90`、`scripts/lib/fleet-task.js:103,128` 成立。
- fable 主張「目前沒有 14 天命中資料，立即可刪 0 個」；neon 主張部分立刪。裁決：未註冊的兩支診斷檔立刪（無執行路徑，無需命中資料）；其餘依 14 天規則，不把「樣本沒看到」當證據。

## 4. Phases

### 事件驅動設計（S3 的核心，先於各期說明）

- 偵測 Claude Code 子代理結束：由 `SubagentStop`／`Stop` hook（Rust `autopilot-hook subagent|stop`）直接把「run 結束」事件寫進 fleet bus；不再由 watcher 輪詢找。
- dispatch 腳本（`scripts/dispatch-author.sh` 等）在 run 開始與結束時各推一個事件到 fleet bus（沿 `.exit` 檔寫入點同處，一行呼叫共用 client；不 exec fleet CLI，用 fleet lane 提供的 crate／socket）。
- 讀者（`status runs` band、review page、PM 看板）一律從 bus 讀；watcher 只是「訂閱者 + 渲染者」，**tick 由事件觸發**，另加 5 s debounce（現況 `src/status/runs-watch.js:26` 已有「manifest 集合、`.exit` 落地…四個來源變化才重算」的設計，延伸之），不再固定 10 s。
- 只能輪詢的項目（逐項理由）：
  1. 崩潰或被 SIGKILL 的 dispatch run：沒寫 `.exit`，也沒機會推 bus 事件；唯一信號是 pid 消失。處理：只在有檢視端（watchd 因檢視端而在跑）時每分鐘一次 `kill(pid,0)`（微秒級，無 exec）；無檢視端時由讀取端 lazy 核對。
  2. 整個 Claude Code seat 被殺：不輪詢，交給 fleet courier `heartbeat_stale`。
  3. 時間到期型信號（idle-exit、overdue）：用單一 timer 排最近到期點，非固定掃描。
- 崩潰偵測**不**起常駐程序：`bus-emit run-start` 只把事件追加到 bus／state，絕不啟動或保持 `autopilot-watchd`（沒有檢視端時 0 行程，KR3）。做法：bus 讀取端（`dispatch-status`、`status runs` 單次模式、PM 看板，或檢視端連上後的 watchd）讀取時做一次 lazy `kill(pid,0)` 核對並補寫死亡事件。整個 seat 被殺的偵測交給 fleet courier 的 `heartbeat_stale`（`hooks/patrol-retire-guard.js:28` 已指出），autopilot 不自設 seat pid 輪詢。dispatch-author 以 Rust 子命令 `autopilot-hook bus-emit` 推事件。
- 一 host 一個 watcher：`autopilot-watchd` 用 host 級鎖與 unix socket；多 repo 以訂閱清單管理，不再 per-repo 起程序。
- autostart 預設 **OFF**：只有「有人在看」才起——判準：存在已開啟的 band／review page 檢視端（檢視端連線 socket 或寫 `watching` 心跳；無則不起）。**不需要常駐 watcher 的 repo**：操作員看的是 fleet 看板而非 autopilot band／review page 的 repo，一律不起（含目前 6 個 opted-in repo 中沒人開 band 的）；這些 repo 的 run 狀態仍由 hook 事件寫入 bus，需要時才由檢視端臨時拉起 daemon 重建。`hooks/runs-watch-autostart.js` 的 SessionStart／每 prompt／每 PostToolUse 三處觸發全部移除，改為檢視端發起。

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P0 | S | - | bash scripts/bench-hotpath.sh --stage s0 --selftest | no | S0 工具切片（2026-12-06，便宜席可做）：建 bench-hotpath.sh、replay-hook-payloads.js、recordStat resourceUsage、去識別 helper、檔案到消費者遷移清單、check-no-new-node-hotpath.js 骨架（基線允許清單）；以非 root 合成自測驗收 |
| P0L | S | P0 | bash scripts/bench-hotpath.sh --stage s0 --check-baseline | no | S0 live 擷取（PM／operator 席前置，2026-12-07）：execsnoop 歸因 795 個 fleet-cli、pin 73829a4f7 後 20 分鐘重量、live payload 擷取；通過線 90% 歸到具名父行程，基線入庫；P1 與 P2 的就緒條件 |
| P1 | S | P0 | bash scripts/bench-hotpath.sh --stage quickwin --check | no | 快速贏不需 Rust（2026-12-06）：dirty-protected-paths 節流前移、whoami 快取三處、owner-question-guard 只讀 tail |
| P2 | L | P0L,P1 | bash scripts/bench-hotpath.sh --stage s1 --check | no | S1 Stop 扇出 22–24 支 node 併成一個 Rust 行程 autopilot-hook stop（2026-12-08） |
| P3 | L | P2 | bash scripts/bench-hotpath.sh --stage s2 --check | no | S2 Pre／Post／UserPrompt／Subagent 事件併成 autopilot-hook <event>，統一 bash lexer（2026-12-10） |
| P4 | XL | P3 | bash scripts/bench-hotpath.sh --stage s3 --check | yes | S3 host 級單一 watcher 常駐 + 事件驅動 dispatch／bus，autostart 預設 OFF（2026-12-13） |
| P5 | M | P0L,P2 | bash scripts/bench-hotpath.sh --stage s4 --check | no | S4 只改熱門 scripts（依 S0 完整程序樹 CPU 排序）（2026-12-15） |
| P6 | M | P0L | bash scripts/bench-hotpath.sh --stage s5 --contract-check | no | S5 patrol 介面與契約（2026-12-17）：本 repo 只出批次查詢介面規格、`LANDING_MISSED` 重播 fixture 與比對器，acceptance 只驗這些契約檔；patrol.js 本體的實作與舊路徑刪除由 pm lane 另單執行（外部依賴：pm repo 與 fleet Rust client） |
<!-- /phases -->

每期共通欄位（每期開工前開單；單號以 `<to-open>` 佔位，不得寫成已存在）：

### P0 / P0L — S0 量測先行（P0 上線日 2026-12-06、P0L 2026-12-07；fleet 單：`<to-open>`）
- 動作（P0 便宜席做 (0)(b)(c)的工具與 fixture 部分；(a)(d) 與 live 擷取屬 P0L，由 PM／operator 席執行）：(0) 建 `scripts/bench-hotpath.sh` 與 `scripts/replay-hook-payloads.js`、產出「檔案到消費者遷移清單」（每個 hook 檔被哪些事件與 aimax 腳本引用，含 file:line）存 `project/evidence/`；(a) `sudo timeout 1200 execsnoop-bpfcc -T`（**需 root，僅 S0 一次，由 PM／operator 席執行或授權，不是便宜席的 acceptance_cmd**）（或 bpftrace `tracepoint:syscalls:sys_enter_execve` 記 pid、ppid、argv）20 分鐘，串回 watcher／hook／seat／dispatch，分配那 795 個 fleet-cli；(b) `hooks/_shared/hook-log.js:112` `recordStat` 加 `process.resourceUsage()`，使每個 hook 自報 CPU 與 maxRSS；(c) 擷取真實 payload（Stop、PreToolUse、PostToolUse、UserPromptSubmit、SubagentStop），每個 payload 成對附一份去識別的最小 transcript 尾段檔（零真 IP、使用者名、家目錄路徑，入庫前跑 leak-guard），脫敏後存為重播 fixture；真實擷取只覆蓋常見分支，所以另以**人工種子的合成 fixture** 覆蓋每個 guard 的攔阻、錯誤、timeout 分支（每 guard 至少各一）；(d) pin 到含 `73829a4f7` 的版本後重取一次 20 分鐘取樣，把殘餘當新基準（舊 residue 500.2 cpu_s/小時不得算成 Rust 收益）。
- 量測工具與指令：`execsnoop-bpfcc -T`；`/usr/bin/time -v`；沿用 2 s /proc 取樣器同口徑 20 分鐘；`node hooks/_shared/hook-log.js report`。
- 計數器：fleet-cli 行程的父行程分佈表；每類別 cpu_s/小時、行程數；每 Stop 的 execve 次數（驗證 22–24）。
- 通過線：P0（便宜席、非 root）＝`--selftest` 以合成輸入證明各工具能跑，且反向案例（故意壞的 fixture、假 node hook）先紅；P0L（PM／operator 席、需 root 與 live）＝795 個 fleet-cli 至少 90% 歸到具名父行程，基準表入庫（`project/evidence/`）。**R1 的各項門檻數字以 P0L 量到的基線定**（PM 裁示），P0L 完成前不凍結 P1 以後的數字門檻。
- 舊路徑刪除與 lint：刪 `hooks/capture-payload.js`；`hooks/_transcript-timing-probe.js` 只在同 commit 把 `hooks/hooks.json:2` 的註解引用改掉之後才刪；`check-no-new-node-hotpath.js` 從 P0 起就啟用，對「現有 node 熱路徑檔」採收縮式基線允許清單（只許減不許增），每期驗收日從清單移除已遷走的檔。

### P1 — 快速贏（2026-12-06；`<to-open>`）
- `hooks/dirty-protected-paths.js:187-207`：現況先跑 `rev-parse`（`:187`）、`status`（`:153`）、`diff --numstat`（`:159`）再於 `:196-205` 查節流；把「節流窗內直接 return」移到所有 git 呼叫之前。
- `fleet whoami` 快取：`hooks/lib/pm-resume.js:40`、`hooks/lease-progress-emit.js:88-90`、`scripts/lib/fleet-task.js:128`（`whoamiSession` 於 `:103`）——以 session_id 為鍵快取到 tmpfs state，TTL 內不再 exec。
- `hooks/owner-question-guard.js:33-60`：`readSettledTranscript` 現為 100 ms 迴圈、每圈整檔 `readFileSync`（最多 20 次）；改為只讀檔尾固定位元組（如 256 KiB）。2 s settle 上限保留（受 Claude Code transcript flush 支配）。
- 量測：`hyperfine --warmup 5 --runs 50`（單次）+ `strace -f -c`（exec 次數）；通過線：節流窗內 git exec 0 次；whoami exec 每 session 每 TTL <= 1 次；transcript 讀取量由 O(檔案 x 20) 降到 O(tail)。重播 decision diff = 0。
- 舊路徑刪除與 lint：被取代的舊分支碼同 commit 刪。

### P2 — S1 Stop 扇出（2026-12-08；`<to-open>`）
- 前置（依賴閘）：Stop 內需要 fleet 查詢的 member（`pm-p0-stop-gate`、`pm-backlog-stop-gate`、`cost-tracker`、`subagent-refill` 等）要在 Rust 內等價執行，且不得 exec fleet CLI，所以 **P2 的就緒條件包含 fleet lane 提供 client crate 或 courier socket 的操作契約**（Open question 1）。Stop 只做**原子切換**：全部 11 個 member 同一天一起併進 `autopilot-hook stop`，不分段、不留兩個 Stop 聚合器（兩個聚合器會讓 MAX_BLOCKS 計次與 safety→consistency→backlog 的理由合併順序失效：同一次 Stop 可能擋 4 次，或因共用 `stop-aggregator/<sid>.json` 的 blocks 被另一個聚合器讀到而錯放行）。契約未到時 P2 整期 waiting_on `task:<fleet lane 單>`，到期日順延，不以舊路徑偽稱完成；期間 P3 的非 Stop 事件仍可依賴契約就緒度各自開工。
- 範圍：`hooks/hooks.json` Stop 11 筆 + `hooks/stop-aggregator-lib.js` 的 11 個 member（`:41-45` 清單、`:326` runMember、`:337` spawn、`:424` Promise.all）的 node spawn + `opt-in-multiplexer.js` 的 `askpm-log.js` + `unmerged-ship-advisory.js:93` 的 `check-unmerged-ship.js`，全併成一個 Rust 行程 `autopilot-hook stop`，共享 stdin、transcript、task、git 資料；**不是**只把 launcher 換 Rust、繼續 spawn node。
- 保留語意：每次必跑的副作用、同輸入每 turn 最多擋 2 次（`stop-aggregator-lib.js:16,365`）、timeout／fail-open、audit、合併輸出；`native-msg-record` 的 Stop 與 PostToolUse 是不同資料流，不當重複刪（`hooks/native-msg-record.js:37`）。**基準以現行 develop 為準**：`pm-p0-stop-gate` 目前是 `MEMBERS` 內的 consistency member，與其他 member 共用 `MAX_BLOCKS` 計次；P2 先對齊這個現況（計次），不在本計畫改成獨立不計次（`2026-12-05-pm-p0-stop-gate.md` 若之後落地，屬另一個行為變更，需先併入並重新擷取基準）。replay 加一條序列：`stop_hook_active=true` 且已存 blocks=2 時僅 pm-p0-stop-gate 命中，須與舊路徑同為放行。
- 量測：
  - 單次延遲：`hyperfine --warmup 10 --runs 100 --export-json latency.json 'bench-replay --impl old --case stop --once' 'bench-replay --impl rust --case stop --once'`，通過線 p95_new <= p95_old / 100（估：整組 300–600 ms → <= 3–6 ms，純邏輯路徑；含外部呼叫者另列 §5 表）。
  - CPU：`systemd-run --user --unit=ap-bench-<impl> -p CPUAccounting=yes -p MemoryAccounting=yes --wait bench-replay --impl <old|rust> --case stop --seconds 1200`，讀 `systemctl --user show … -p CPUUsageNSec -p MemoryPeak`，`cpu_s/h = CPUUsageNSec / 1e9 * 3600 / 秒數`；新舊處理相同事件數；通過線 <= 舊 / 100（Stop 群自體約 48 cpu_s/小時 → <= 0.48）。
  - RSS：`/usr/bin/time -v` 的「程序樹內最大單行程 RSS」口徑；目標 <= 10 MB（舊 50–230 MB，「同時全樹 RSS」未驗證前標「未驗證」，不宣稱）。
  - 行程數：`execsnoop-bpfcc` 每 Stop 22–24 → 1，node hook 0 個。
  - 行為：重播 S0 擷取的 payload，decision diff = 0（含擋停、放行、錯誤、timeout）。
- 驗收當天：刪 `stop-aggregator-lib.js` node spawn 層與被併入的 Stop hook 檔與註冊；lint `check-no-new-node-hotpath.js` 上線。
- 反向對照：故意讓 Rust 少寫一個 member 的決策，重播必須紅。

### P3 — S2 Pre／Post／UserPrompt／Subagent（2026-12-10；`<to-open>`）
- 範圍（hooks.json 全部 16 個事件逐一指派）：SessionStart→`session`、SessionEnd→`session-end`、PreCompact／PostCompact→`compact`、TaskCreated／TaskCompleted→`task`、Notification→`notification`、StopFailure→`stop-failure`、PermissionRequest→`permission`，加上 Stop（P2）與 Pre／Post／PostToolUseFailure／UserPromptSubmit／SubagentStart／SubagentStop；其中 SessionStart 的 `hooks/runs-watch-autostart.js` 在 P3 到 P4 之間與 4 個 SUNSET guards 同列 lint 允許清單（含到期條件＝P4 驗收日），不算違規也不從 Rust spawn；多事件共用的 .js 檔（Stop 內 8 個與其他事件共用者）在**最後一個 hooks.json 註冊遷走的那期驗收日**才刪，而非 P2 就刪；4 個 SUNSET guards 在 fleet writer 上線前以 lint 允許清單（含到期條件）保留為 node，不重寫、不算違規。opt-in-manifest 內每個未刪的 stem 在 P2／P3 以 Rust 原生實作，啟用時不得從 Rust spawn node。
- 範圍：PreToolUse 31 + PostToolUse 19 + UserPromptSubmit 8 + SubagentStop 5 + SubagentStart 3 + PostToolUseFailure 2 筆。Bash 一次工具呼叫現況約 26 個 node 啟動（約 5200 次啟動／小時，fable 估算，S0 以 execsnoop 重算）。改為每事件 1 個 Rust 行程，內建 matcher 與「不適用就零成本返回」，統一一個 bash lexer（替代各 guard 各寫一份解析）。
- 保留：各事件語意；不因檔名相同刪掉不同事件的註冊。
- 量測：同 P2 四項（hyperfine、cgroup CPUUsageNSec、`/usr/bin/time -v`、execsnoop），case=`hooks`；通過線每事件 1 行程、自體 cpu_s/小時 <= 舊 / 100、p95 <= 舊 / 100（估 150–300 ms → <= 1.5–3 ms）；重播 decision diff = 0。
- 驗收當天：刪被併入的 hook 檔與註冊（含 `opt-in-multiplexer.js`、`suggest-compact.js`、`reload-watch.js`／`failure-escalation.js` 獨立註冊，及 `awaiting-owner.js` 在 StopFailure／PermissionRequest 的註冊）；`check-no-new-node-hotpath.js` 已自 P0 起生效，此日把已遷走的檔從基線允許清單移除。刪除清單另補：被併入的全部 `hooks/*.js` 各檔（開工時以 `hooks/hooks.json` 解析出的清單逐檔列 file:line 入單，不用群組寫法）、`hooks/runs-watch-autostart.js`、`src/status/runs-watch.js` 輪詢碼、過渡用的 `scripts/replay-hook-payloads.js`（S1 後換 Rust 子命令）；`scripts/` 無人引用的 7 支**不在本計畫任何期的刪除範圍**，等 Board 在 Open question 3 審過清單才另案。

### P4 — S3 host 級 watcher 與事件驅動（2026-12-13；`<to-open>`）
- 範圍：見 §4 開頭「事件驅動設計」。`autopilot-watchd` 單一 host 級常駐；`gix` 直讀 refs／worktrees 取代 `src/status/runs-watch.js:355` 每次 `git worktree list`；`notify`（inotify）監看 `.exit` 與 refs 變動；`scripts/render-review-page.js:570-578` 週期 spawn `bin/autopilot.js status task` 改為 daemon 內聯；`scripts/dispatch-status.js`（28 procs／20 分鐘）改讀 bus；fleet bus 的事件 schema 與 client 與 fleet lane 對齊（Open question 1），**不 exec fleet CLI**。
- 三問答覆：(1) host 一個 watcher、所有 repo 共用；(2) autostart 預設 OFF，只有檢視端存在才起，操作員只看 fleet 看板的 repo 不起；(3) tick 事件驅動（hook／dispatch 推 bus 事件喚醒，5 s debounce），崩潰偵測才用每分鐘 pid 存活檢查。
- 量測：同 P2 四項，case=`watch`，以 8 projects 重播 idle 與 refs／worktree 變動兩種負載；cgroup `cpu.stat` 每小時；`script:autopilot.js` 170.6 cpu_s/小時 + watcher 側 git <= 1.7；行程 6–8 → 0（無檢視端）或 1。idle 時 execve 計數 = 0（`execsnoop` 10 分鐘）。
- 驗收當天：刪 `hooks/runs-watch-autostart.js` 與 `src/status/runs-watch.js` 輪詢路徑；`status runs --watch --interval` 是對使用者可見的 CLI 選項：**保留選項與語意相容**（`--interval N` 改為「最短 debounce 秒數」，不再是固定輪詢；help 與 CHANGELOG 註明），不做公開介面移除，因此維持 internal-only，無版號變更；只刪輪詢實作，lint 鎖住。
- needs_look = yes：band、review page 與 PM 看板的實際畫面截圖（含彩色截圖）作為使用證據。

### P5 — S4 熱門 scripts（2026-12-15；`<to-open>`）
- 範圍：只動依 S0「完整程序樹 CPU」排序前段者（重複解析、輪詢、CLI 往返）；`scripts/affected-suites.js` 保留 jobs 上限、timeout、process-group 管理與失敗後 serial rerun（`:1253`），其成本是測試負載，改以 `heavy-run` CPUQuota 約束而非改寫（見 §5）。
- 量測：同 P2 四項，case=`scripts`；測試子行程成本分列；通過線 = 自體 CPU <= 舊 / 100；達不到者在 §5 寫實測下限。
- 驗收當天：被取代的 node script 刪除；lint 擴大到 `scripts/` 熱路徑清單。

### P6 — S5 pm patrol.js（2026-12-17；`<to-open>`；只依賴 P0 歸因與 fleet client，不再串在 P4 後面，若 S0 顯示 795 個 fleet-cli 多半來自 patrol.js 就提前）
- 在 S0 歸因確認 `patrol.js`（含 `LANDING_MISSED`）的 fleet 呼叫量後才定實作；改為批次查詢（一次取全量再本地過濾，取代逐單 `fleet` 呼叫），透過 fleet lane 的 Rust client／socket。pm repo 的改動由 pm lane 做；本計畫只出介面與驗收。
- 量測：自體 CPU >= 100x；端到端待 fleet Rust 化後與 fleet-cli 類併驗。
- 驗收當天：舊 `patrol.js` 逐單呼叫路徑刪除。

## 5. Test / validation

- 自動（script-gated）：`scripts/bench-hotpath.sh --stage <s> --check` 重播 fixture、比對決策 diff = 0、讀 hyperfine／cgroup 結果並對通過線判定；`cargo test`（用 `heavy-run`）；`check-no-new-node-hotpath.js` 反向案例（新增一個假 node hook 必須紅）。
- 人工（PM 驗收，human-gated）：<host> 改版前後 Tctl／PPT 對照，加每類別 cpu_s/小時前後表（cgroup CPUUsageNSec + execsnoop，不用 2 s 取樣當證據）。Done = 真實使用者在真實 build 上走過核心路徑：Stop、工具呼叫、band／review page／PM 看板各一次，附一行證據。
- 方法學：新舊交錯跑、固定同機同版本同事件率、cold／warm 分報；不以單一指標代替全部；不確定性逐項列。
- 現有 `scripts/benchmark-hook-latency.js:4` 只量 Read hook，不足以驗收完整 Stop，不作為通過依據。

### 「到不了 100x」表（自體 CPU 與端到端分列）

| 項目 | 自體 CPU 能否 100x | 端到端能否 100x | 實測／已知原因 |
|---|---|---|---|
| 呼叫 `fleet` CLI 的 hook／script（`pm-p0-stop-gate.js:44` 全量 tasks、`pm-backlog-stop-gate.js:74` 1+最多 25 次、`subagent-refill.js:417,436,939,1207,1237`、`lease-progress-emit.js:90,154,176,213`、`cost-tracker.js:59`、`owner-question-rules.js:466`、`claude-home-read-guard.js:221,225`、`pm/patrol.js`） | 能（自身解析與啟動） | **不能**：每次 fleet exec 約 1.65 cpu_s／次（3942.5 cpu_s/小時 ÷ 795 行程／20 分鐘，S0 歸因後修正） | Amdahl：Rust 若仍 fork `fleet` CLI，端到端上限約 1.1–3x；須改接 fleet lane 的 Rust client／socket，或快取（whoami 三處）、批次（patrol） |
| 呼叫 `git` 的 hook（`dirty-protected-paths.js:153,159,187`、`no-op-rerun-guard.js:27`、`unmerged-ship-advisory.js:86`、`runs-watch.js:355`、`src/status/events/sources/{qc,cost,review}.js`） | 能 | 僅當以 `gix` 直讀或節流前移取代 exec 才能；仍 `Command::new("git")` 則 git 約 0.34 cpu_s／次（917 ÷ 894），不能 | 先節流後 git（P1 即可做）；其餘用 `gix` |
| `owner-question-guard` | 能（只讀 tail，28.8 cpu_s/小時 ≈ 0.96 cpu_s／次） | **不能**：`:33` 的 `READ_SETTLE_MS = 2000` 等 Claude Code 把最終回覆 flush 進 transcript，wall time 由外部決定；inotify + tail 讓 CPU 降 100x，但 wall time 不會 | 在表中標「CPU 達標、wall time 不達標」 |
| `affected-suites.js` | 自身協調成本小 | **不能**：本質是測試負載（`--jobs 2 --run` 約 0.8 核）；改寫不改變被測行程 | 以 `heavy-run` 加 CPUQuota（目前只有 CPUWeight=50、IOWeight=50、nice 10，無 CPUQuota）約束，不算 Rust 收益 |
| 依賴 python3／bash／外部 verifier／遠端 API 的 hook（`decision-unbound-stop.js:58`、`decision-gate-guard.js:122`、`pm-backlog-stop-gate.js:220`、`per-turn-gate.js`、`quota-provider-sync.js`） | 能 | 不能（外部程式或網路 RTT 主導） | 先評估能否刪除或改設定檢查；保留者列實測下限 |

判準：若某項「保留工作的成本下限」已超過舊總成本 1%，單換語言無法達 100x，該項回報實測下限與未達標原因，不改寫也不硬湊。

### 5.1 驗收矩陣（階段 × 類別；分母＝該期開工前以 P0 同口徑量到的舊值）
| 指標 | 通過線 | 工具／指令 | 備註 |
|---|---|---|---|
| 自體 cpu_s/小時 | 新 <= 舊 / 100 | cgroup `CPUUsageNSec`（systemd-run，新舊交錯，同事件數） | P2–P6 全期；P4 不用 2 s 取樣當證據 |
| 單次延遲 p95 | 新 <= 舊 / 100（純邏輯路徑）；含外部呼叫者另列下限 | `hyperfine --warmup 10 --runs 100` | 外部 verifier／API／fleet 呼叫的 floor 由 S0 量並寫進 §5 表 |
| 最大單行程 RSS | 絕對 <= 10 MB（合併目標，非 100x） | `/usr/bin/time -v` | 要求決定見 Open question 5 |
| 行程數 | Stop 22–24 → 1；工具呼叫 8–12 → 1；idle watcher 6–8 → 0；node hook 0 | execsnoop（root，僅 S0 與 PM 驗收）／非特權 `strace -f -c -e trace=execve` | 合併計數，不稱 100x |
| 行為 | 重播 decision diff = 0（含擋停、放行、錯誤、timeout、P0-only 序列） | `replay-hook-payloads` | 舊路徑改由「階段前基準 SHA 的唯讀暫時 worktree」跑 `--impl old`，所以當天刪檔不影響比對 |
**各期比對器（decision-diff-zero 的對象依期而異）**：P2／P3＝hook 決策 verdict 與 stdout／exit；P4＝`status runs`／bus 快照逐列 diff = 0（8 projects 重播）；P5＝script stdout、exit code、副作用檔 diff = 0；P6＝patrol 的 `LANDING_MISSED` 與其他告警決策 diff = 0，且逐單 fleet exec 次數 N → 0。每期都要有 hyperfine（延遲）、cgroup CPUUsageNSec（自體 CPU）、`/usr/bin/time -v`（RSS）、strace／execsnoop（exec 次數）四項，P6 不得省略延遲、RSS、exec 計數。
**自體 CPU 與 daemon 側分列**：bench 在沙箱內起確定性的 mock courier（unix socket）與 git fixture，`--impl old` 與 `--impl rust` 都打同一個 mock，所以量到的是各自「自體」CPU，不是 fail-open 快速離開、也不是把工作推到外部 fleet-courierd cgroup；含真實 courier 端的端到端 CPU 另列一欄報告，不與自體混算。
便宜席的 acceptance_cmd 只含非特權項（strace／cgroup／hyperfine／replay）；root 的 execsnoop 由 PM／operator 席在 S0 與各期 PM 驗收時執行。`bench-hotpath.sh` 沙箱 `HOME`、`XDG_STATE_HOME`、`XDG_CONFIG_HOME`、`XDG_RUNTIME_DIR`、`AUTOPILOT_STOP_AUDIT`、`AUTOPILOT_PATROL_NOTICES`、`AUTOPILOT_PATROL_ROLLUP_STATE`，以及 `live-session-lib.js` 的 `liveBase()` tmpfs 基底覆寫，全部指向每次重播的暫時目錄，不碰 live。重播時由 `replay-hook-payloads` 把 fixture 內的 `transcript_path`、`cwd`、`session_id` 改寫到該暫時目錄，並把成對的去識別 transcript 尾段檔實體化在該路徑，否則 transcript 類 guard 會因 ENOENT 直接放行、diff = 0 變成假綠。

### 5.2 部署與回滾
`hooks.json` 改成指向編譯後的 `autopilot-hook`：二進位以 SHA 鎖定放進 plugin pin 的目錄，安裝用原子 rename；單席 canary 以 `CLAUDE_PLUGIN_ROOT` 指向隔離 clone 先跑一席再全面換；每機備份舊 pin 並記 sha16，回滾指令＝換回舊 pin 與舊 `hooks.json`，同時 `autopilot-watchd` 停掉並恢復 node autostart（回滾期間 lint 允許清單臨時放行）。失敗語意**逐字沿用現行 `hooks/stop-aggregator-lib.js:19-25,428-459`（C1）**，不統一成 stop_unknown：member panic／error → 放行並 `notifyPatrol(member_failed)`；safety 類 timeout → 記 unknown、不擋；consistency／backlog 類 timeout → `stop_unknown` 擋，最多 MAX_BLOCKS=2。每個 member 跑在有界 worker 執行緒，deadline 到時 detach 並讓出結果（`catch_unwind` 只接 panic，無法中斷卡住的 I/O，所以 deadline 由外層計時器負責，且必須早於 `hooks.json` 該條 timeout）。
`hooks.json` **不**一律 `onFailure: continue`：現況刻意不帶 `continue` 的 fail-closed 條目（`ask-decision.js:154`、`dispatch-model-guard.js:275`、`run-approval-gate.js:280,442`、`agent-dispatch-shed.js:289`、`depth0-delegate-gate.js:301`、`per-turn-gate.js:626`）併入後在 `hooks.json` 保留獨立的 fail-closed 條目（或外層 fail-closed 政策），不得因合併而改成 fail-open。每個 guard 的 matcher 保留在宣告式表（`rust/autopilot-hook/matchers.toml`），`check-hook-inventory` 擴充成驗該表、`autopilot-hook` 子命令表與 `hooks.json` 三者一致，合併成 `.*` 不會讓 per-guard matcher 消失。

### 5.3 保留 floor：外部 verifier 與 transcript flush
下表每列都已定案處置，不留三選一；單次延遲 p95 的 1/100 門檻**只套「純邏輯路徑」**，下列各列從延遲門檻中扣除、只驗 CPU，其 wall time 由 P0L 量實測下限寫回本表：

| 項目 | 依據 | 處置 | 延遲門檻 |
|---|---|---|---|
| transcript flush 等待（issue #6305；`hooks/hooks.json:2`、`transcript-reader-lib`、`owner-question-guard` 的 `READ_SETTLE_MS=2000`） | 外部決定 | Rust 以 inotify + 只讀檔尾實作等待，沿用現行 settle 上限 | 不套 1/100；只驗 CPU |
| `advisory-relay.js`（`hooks/hooks.json:89`，timeout 70 s） | 遠端／外部等待 | Rust 內建移植，網路呼叫保留 | 不套；量實測下限 |
| `plan-receipt.js`（`hooks/hooks.json:485`，timeout 25 s） | 外部 verifier | Rust 內建移植，外部呼叫保留 | 不套；量實測下限 |
| `per-turn-gate.js`（`hooks/hooks.json:626`，timeout 60 s） | 外部 verifier／python3 | 先查 14 天命中，零命中則刪，否則 Rust 移植 | 不套；量實測下限 |
| 其他 python3／bash／外部 verifier／遠端 API 的 hook（上表第 5 列） | 外部程式主導 | 14 天零命中者刪，其餘保留並列實測下限 | 不套 |

P3 的延遲驗收因此分兩欄：純邏輯 case 套 p95 <= 舊 / 100，carve-out case 只驗 CPU 與「不超過舊值」。

## 6. Risks + inversion

- 什麼會保證失敗：(a) 只把 launcher 換成 Rust、裡面仍 spawn node——以 execsnoop「node hook 0 個」擋；(b) 在沒有歸因下改寫，結果 78% 的 fleet／claude／git 沒動——S0 先行並以此排序；(c) 重播樣本沒涵蓋攔阻案例，Rust 版悄悄放行——fixture 必含擋停、錯誤、timeout，並加反向對照；(d) 兩套並存（node 與 Rust 都留）——每期驗收當天刪舊並以 lint 鎖；(e) 自造一套 fleet client——先問 fleet lane 要 crate／socket；(f) 把 2 秒取樣當成本證據——驗收改用 execsnoop 與 cgroup 計數；(g) 沒人看卻常駐——autostart 預設 OFF 並量 idle 時 execve = 0。
- 風險與緩解：Rust 行程當掉造成 hook 全面失效——保留既有 fail-open 語意，並在 canary 階段用單席先行；matcher 派發與 `hooks.json` 脫節——以 `check-hook-inventory` 與 `check-readme-parity` 在同 commit 校正；fleet lane 的 crate 時程落後——P2／P3 中的 fleet 依賴 member 同樣依賴 fleet client（見 P2 前置）；Stop 不拆段，P2 整期 waiting_on，不聲稱整期完成；gix 對特殊 worktree 佈局的差異——重播含 linked worktree fixture，與 `git worktree list --porcelain` 輸出逐列 diff = 0。

## 7. Out of scope

- fleet 本體的 Rust 重寫、fleet-courierd 穩定 20–25% 單核（已交 fleet lane）。
- claude 程序本身（2203.2 cpu_s/小時）與 git 本體的效能。
- 升版號、改名、轉私有、建 public repo（operator 本人動手）。
- 重做 `73829a4f7`、`46a395d36`。
- 整機 100x 承諾；只做每類別 100x。
- 以 Rust 重寫 SUNSET guards（等 fleet writer 接手後刪）。

## 8. Open questions（只有 Board 能答）

1. （建議：是，並指名窗口與日期）fleet lane 能否提供可共用的 Rust client crate 或 courier socket 協定與事件 schema？需要的是兩類：查詢／stop RPC（tasks、whoami、cost、hook-stop，決定 P2 12-08 與 P3 12-10）與 bus 寫入／訂閱（決定 P4 12-13、P6 12-17）。回覆前相依各期標 waiting_on。
2. （建議：接受「檢視端連線 socket／寫心跳」，不另加看板開關）「有人在看」的判準是否接受「檢視端連線 socket／寫心跳」？或操作員希望在 fleet 看板顯式開關 autopilot watcher？
3. （建議：先附完整清單與引用證據，授權放在清單審過之後；本計畫不把這 7 支列為可執行刪除範圍）`scripts/` 中約 7 支無人引用的 script（fable 清單）是否授權依 14 天零引用規則刪除？
4. （建議：S0、S1 與最後一期各取一次，其餘期用 cgroup 數字）每期 PM 驗收的 <host> Tctl／PPT 對照，由 PM 在每期 live 換版前後各取一次，還是只在 S1 與最後一期取？
5. （建議：RSS 用絕對 <= 10 MB、行程數用合併計數，兩者不計入 100x）請 PM 確認要求決定：RSS 與行程數屬合併目標，100x 只套 cpu_s/小時與延遲 p95。

## Review log

- R0 author：本檔（Fleet-Task 01M93B563GN8K5DKJPWRMJXV0A），由 sonnet 依 fable／astra／neon 三份 digest 與 evidence 起草；本輪由本席直接撰寫（grok 派工軌道未使用，原因：輸入已在手、內容為整理而非實作）。digest 差異裁決見 §3。
- manifest：待 chair 於送審前寫 `project/plans/2026-12-05-rust-hotpath.plan-review-manifest.json`；frozen rubric 路徑待 chair 填。
- Generation 1：2026-12-05，astra＋carbon，CONDITIONAL，9 條 blocking（R1 兩條、R8 兩條＋P0 gate 語意、R6 兩條、R2、R4、R5、R7）、4 條 non-blocking；本檔本輪修訂逐條處置：驗收矩陣 §5.1、fleet 依賴閘 P2 前置與 §6、P0 gate 以現行 develop 計次為基準、`--interval` 保留相容（internal-only）、§5.3 外部 floor、其餘 9 事件與共用檔刪除時機 P3、崩潰偵測 §4 事件驅動、部署回滾 §5.2、bench 用基準 worktree 與非特權驗收、Board 問題附建議、P6 依賴改為 P0。
- Generation 2（終局）：2026-12-06，astra＋carbon，CONDITIONAL（上限代，系統判定需 depth-0 裁定），8 條 blocking（R1、R2、R3、R4、R5、R6、R7、R8 各一）。PM 裁定 A（msg 01M93GC87KJDRJCEC2B4E5VHHP）：到審查上限，P0 量測基線先放行；本輪修掉 8 條，P1 以後等修完且 PM 讀過才開；R1 門檻數字以 P0L 基線定。本檔本輪處置：R1 各期比對器、mock courier 與自體／端到端分列、KR5 改 cgroup 證據；R2 §5.3 floor 表定案；R3 Stop 原子切換、MEMBERS=11、Open question 1 擴成查詢與 bus 兩類；R4 16 事件全列、lint 自 P0 起用收縮基線、刪除清單補齊、7 支 scripts 移出範圍；R5 刪除 run-start 保持 watchd 規則、seat 偵測交 courier；R6 成對去識別 transcript、重播改寫路徑、tmpfs 與 patrol 路徑沙箱、合成 fixture；R7 P0／P0L 拆分、P5 依賴改 P0L,P2、P6 改契約驗收；R8 逐字沿用 C1 失敗語意、fail-closed 條目保留、matcher 宣告表。
- depth-0 disposition：PM 01M93GC87KJDRJCEC2B4E5VHHP 裁 A（見上）；修訂後待 PM 讀過，才開 P1 以後的單。

## M6 scope（新機制閘用）

P0 工具切片落在 managed path 的檔案，id 為 P0；其餘各期開工時以新 id 補進本區塊。

```yaml
scope:
  - { id: P0, repo: autopilot, paths: [hooks/_shared/hook-log.js, scripts/CLAUDE.md, scripts/bench-hotpath.sh, scripts/check-no-new-node-hotpath.js, scripts/hotpath-hook-consumers.js, scripts/hotpath-node-baseline.json, scripts/hotpath-p0l-measure.sh, scripts/lib/tmp-residue-registry.json, scripts/replay-hook-payloads.js] }
```

Lineage：本計畫第 1、2 代審查（astra＋carbon）；trio 欄：審查上限，PM 裁定 01M93H9400ZWXMC9XN197GCGED。
