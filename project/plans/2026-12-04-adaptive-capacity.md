# Plan - [capacity] 機隊依讀數自動調整產能

> Status: draft（待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M901GE438MHQRPZCS4YZG4XH。上線日：01M901GE438MHQRPZCS4YZG4XH 獲 PM 收據後才換版；計畫日 2026-12-04。依據：trio 結論（不可用未結單數或 running child 數觸發開席），PM 已裁。Branch: feat/adaptive-capacity-plan。logical_plan_id: adaptive-capacity。

## 0. Context / thesis
產能不夠時，過去用拆席補。讀數顯示瓶頸在收件匣合流、等待堆積、逐張等 go、以及班車，不在席位算力。本計畫讓控制器只吃 floor 一口徑，先建議、後才自動做席內補位與依能力轉派。開分身是第二階段。

## 1. Problem
機隊要依讀數自動調整產能，不再用拆席解決。觸發量必須是可開工葉單與實際在動的條數，不是未結單數，也不是 running child 數。

## 既有計畫盤點
- 範圍：本 repo 的 `project/plans/2026-12-04-fill-all-startable.md`（`[fill]` 清單消費）與 `hooks/subagent-refill.js` 已讀的 `fleet patrol floor --all --json`；fleet repo 的 lease、能力路由、准入不在本 repo，列為外部依賴。
- 重疊群組：fill 區塊與本控制器都讀同一份 floor。fill 負責「喚醒當下把可開工單開成 worker」；本控制器負責「每 120 秒的席內條數、轉派與准入」。兩者不互相改寫對方的解析器。
- 要退役的零件：無。本計畫不取代 `[fill]`，也不刪 refill。拆席流程不在本 repo，不在此退役。

## 2. 契約（floor 一口徑與 fleet 介面）
控制器每 120 秒讀三個來源。三次讀數任一失敗（指令非 0、超過 8 秒、JSON 無法解析），整輪 `read_failed`、不補位、不轉派、不准入。floor 沒有頂層 `seats`；沒有 `couriers` 陣列視同這次 floor 讀數失敗。

1. `fleet patrol floor --all --json`。頂層是 `couriers`。每個 courier 有 `namespace`、`courier`、`seats`。每席只有 `seat`、`startable`、`productive`、`subagents`、`jobs`、`idle_workers`、`unbound`、`capped`、`startable_tasks`、`read_at_ms`、`age_ms`、`stale`、`no_productive`。`startable_tasks` 元素有 `task_id`、`title`、`budget_capped`。floor 沒有 `active`、`age_s`、`arrived_6h`、`completed_6h`、`five_hour_pct`、`seven_day_pct`、`pool_reading`。席一律從 `couriers[].seats[]` 讀。
2. `fleet tasks --json`。`scripts/quota-wait-sweep.js` 的 `readFleetTasks` 接受頂層陣列或 `{tasks:[]}`，腳本實際讀到的名稱是 `task_id`（否則 `id`）與 `state`（否則 `status`）。本契約採用的列欄位是 `task_id`、`state`、`assignee`、`queue_ms`、`work_ms`、`done_at_ms`、`observed_at`、`first_progress_at`、`last_progress_at`。建立時間不在這份清單，`quota-wait-sweep.js` 也沒有讀過建立時間欄名。來源待 fleet 補欄位。在該欄出現前不另造名稱、不把建立時間算進 F_net 或 Q_age。
3. `fleet seats --quota --json`。讀法沿用 `scripts/lib/pool-mech-route.js` 的 `poolReading` / `claudeFiveHour` / `claudeSevenDay`：只留 `kind === "seat"`、`harness === "claude"`、`pool` 等於自己池的列；`five_hour_pct` 與 `seven_day_pct` 各自取該欄為有限數字、且 `quota_written_at_ms` 最新的一筆。別池的數字不用。讀不到（無 fleet、逾時、壞 JSON、自己池沒有數字、null）視為無餘裕。

每席由這三份讀數算出五個量。缺欄或非整數則該量為 `missing`，該席本輪不補位、不轉派：

| 量 | 算法 |
|---|---|
| S | 該席 `startable_tasks` 中 `budget_capped` 不為 true 的列數。這些列就是可開工葉單。席從 `couriers[].seats[]` 來。不用 `startable` 整數、不用未結單數。陣列缺席則 S 為 `missing`。 |
| A_eff | 該席 `productive`（實際在動的條數，不含等待中）。值是整數才採用。`subagents` 與 `jobs` 只做交叉檢查：寫進建議報表，不單獨當輸入，與 `productive` 不合也不改 A_eff。缺 `productive` 或非整數則 A_eff 為 `missing`。禁止用未結單數或 running child 數代替。 |
| F_net | 近 6 小時內 `done_at_ms` 落在窗內、且 `assignee` 為該席的結單數，減去近 6 小時內 `first_progress_at` 落在窗內、且 `assignee` 為該席的新進數。時間戳缺席或非整數的列不入該側，該側可以是 0。建立時間來源待 fleet 補欄位，不計入新進。tasks 這次讀數失敗則整輪 `read_failed`，不把 F_net 寫成 0。只進建議報表，不用來開席。 |
| Q_age | 該席可開工單（`startable_tasks[].task_id` 對上 fleet tasks 的 `task_id`）的 `queue_ms` 的 p90（最近秩，向上取）。`queue_ms` 缺席或非整數的列不入樣本；沒有可用樣本則 `missing`。`observed_at` 減建立時間這條，建立時間來源待 fleet 補欄位，在欄位出現前不用。不用 floor 的 `age_ms`。 |
| P_head | 自己池 claude 席的 `five_hour_pct` 與 `seven_day_pct`（讀法見上面第 3 點）。兩者都讀到且都是小於 85 的數字才算有餘裕。讀不到、非數字、或任一大於等於 85，視為無餘裕。有餘裕時池可負擔條數等於 S；否則為 0。 |

補位目標條數 = `min(S, 池可負擔條數)`。只在 S 與 A_eff 都是整數、S 大於 A_eff、且池有餘裕時才考慮補位。`stale: true` 或 `capped` 為 `budget` 的席本輪跳過。`idle_workers` 為大於 0 的整數才表示該席有空槽；缺席或非整數則沒有空槽。轉派的空槽還要同時滿足 S 大於 A_eff 且池有餘裕。

fleet 實作下列介面（本 repo 只呼叫，不實作）。單號占位：lease、能力路由、准入各待 PM 開給 fleet 線，本文件不發明 26 碼。錯誤碼是穩定字串，印在 stderr 一行 `capacity: <code>`。同一持有者重送同一請求必須得到同一結果（冪等）。

預留（補位前的原子預留）：
- 呼叫：`fleet task reserve --task <id> --holder <seat> --ttl-s 600`
- 成功：stdout 一行 JSON `{ok:true, token, task_id, holder}`
- 錯誤碼：`reserve_held`（409，別的持有者）、`reserve_missing`（404）、`reserve_stale`（412）
- 冪等：同一 holder 在 TTL 內重送，回同一 `token`，不另占一格

轉派：
- 呼叫：`fleet task reroute --task <id> --to <seat> --cap <cap>`
- 任務欄位 `required_caps`：陣列，元素只允許 `ro-diag`、`code-wt`、`ops-rollout`、`ops-root`
- 成功：`{ok:true, task_id, to, reroute_count:1}`
- 錯誤碼：`reroute_once`（已轉過）、`reroute_started`（已開工）、`reroute_cap`（目標席能力不含該 cap 或沒有空槽）、`reroute_needs_root`（`required_caps` 含 `ops-root`）
- 冪等：同一張單第二次轉派回 `reroute_once`，指派不變

准入：
- 呼叫：`fleet task admit --task <id>`
- 完成鍵：`env_id`、`version`、`verify_condition` 三者全等的讀回，第 2 張起寫 `subscribes: <第一張 task_id>`，不另開 worker
- 成功（新鍵）：`{ok:true, action:"open"}`；成功（訂閱）：`{ok:true, action:"subscribe", subscribes}`
- 錯誤碼：`admit_no_done_when`（缺完成條件，退回原席，不開新單）、`admit_key_incomplete`（三鍵缺一）
- 冪等：同一張單重送，已是 subscribe 則回同一 `subscribes`

第二階段才用的租約（b 的前置，fleet 實作）：CAS 的 `lease_epoch`、`ttl_s`、心跳延長 TTL、單調 `fencing_token`。錯誤碼：`lease_conflict`、`lease_expired`、`fence_rejected`。另兩項前置的綠燈名稱：`resource_lock`、`seat-conformance`。分身只取母席能力子集，不新發憑證。

## 2.5 Global Constraints (copied verbatim into every dispatch)
- 控制器預設唯讀建議。`AUTOPILOT_CAPACITY_MODE` 缺席、空字串或無法辨認時視為 `advise`。只有字面 `act` 才可執行 a 與 c。
- 讀 floor、`fleet tasks --json`、`fleet seats --quota --json` 三次讀數任一失敗（指令非 0、超過 8 秒、JSON 無法解析、floor 沒有 `couriers` 陣列）時不補位、不轉派、不准入，stderr 一行 `capacity: read_failed`。失敗方向是不動作。
- 不新發憑證，不擴大權限，不開新席。分身（b）在本計畫的第一階段不執行。
- 禁止用未結單數或 running child 數當作開席或補位的輸入。
- 公開文件與測試夾具不寫真實位址、主機名或家目錄。席位以 `<seat>` 表示。
- Node >= 20.10，只用內建模組。新腳本走 stderr 與退出碼。

## 2.6 Change-policy decisions
- Compatibility impact: `internal-only`。預設 `advise` 不改變 refill、不發 fleet 寫入。`act` 是換版後、24 小時建議對照完成、PM 在單 01M901GE438MHQRPZCS4YZG4XH 上點名才打開的行為。
- Dependency decision: `none`。不新增套件。lease、轉派、准入的寫入在 fleet，本 repo 只留呼叫端。

## 3. 設計與檔案地圖
控制器是一次一輪的 `node scripts/capacity-tick.js --once`。它不睡眠、不常駐。呼叫端每 120 秒叫一輪；若上一輪成功讀數寫進報表的 `observed_at`（控制器自己的時間，不是 floor 欄位）距現在小於 120 秒，本輪只寫 `capacity: skip_interval` 並退出 0。間隔由既有的 floor 喚醒鏈負責，不在本 repo 新增長駐程序。

模式：
- `advise`（預設）：算五個量，寫建議報表，退出 0，不呼叫 reserve、reroute、admit。
- `act`：在建議之外執行 a 與 c。d 的呼叫同樣只在 `act`。b 永不在 `act` 裡執行。
- `off`：不讀 floor，退出 0，一行 `capacity: off`。

建議報表路徑由參數 `--report <檔>` 指定（測試夾具）。每輪覆寫，內容是 JSON：`{schema:"autopilot.capacity-advice/1", mode, observed_at, seats:[{seat, S, A_eff, F_net, Q_age, P_head, advice}]}`。`advice` 只允許 `none`、`fill`、`reroute`、`hold_read_failed`。影子期至少連續 24 小時的報表交給 PM 對照，此期間模式保持 `advise`。

a. 席內補位（僅 `act`）：S 大於 A_eff 且池有餘裕時，對最舊的、尚未被活 worker 涵蓋的可開工列，補到 `min(S, 池可負擔條數)`。每一張在呼叫 refill 既有的開 worker 途徑之前，先做兩段原子預留：（1）以 `wx` 建立 `capacity-fill.lock`（目錄由既有 state 目錄解析，測試以夾具目錄注入）；（2）`fleet task reserve` 成功才算預留完成。鎖已存在且年齡小於 120 秒則本輪不補。閒置滿 600 秒（預留後 `fleet tasks` 的 `last_progress_at` 沒有更新）則呼叫 `fleet task reserve --release --token <token>` 並刪除鎖。同一輪不得補兩次：鎖檔是同一席的互斥。

c. 依能力轉派（僅 `act`）：`required_caps` 不含 `ops-root` 的讀回與擷取，從帶 `ops-rollout` 的席轉到有空槽且能力相符的席。只轉 `started` 不為 true 的單。每張最多一次。空槽的定義是目標席 `idle_workers` 為大於 0 的整數，且 S 大於 A_eff，且池有餘裕。驗收讀數（建議報表對 ops 席的 6 小時窗，來源是 `fleet tasks --json`）：新進（`first_progress_at` 落在窗內）由 11 降到小於或等於 6，結單（`done_at_ms` 落在窗內）由 5 升到大於或等於 11。此讀數是上線後的對照，單元測試用夾具斷言呼叫形狀，不假裝已有線上數字。建立時間來源待 fleet 補欄位，不拿來當這條驗收的新進。

d. 准入（僅 `act`，呼叫 fleet）：同一 `env_id`、同一 `version`、同一 `verify_condition` 的讀回，第 2 張起訂閱第 1 張，不另開單。缺完成條件的單退回原席（`admit_no_done_when`），控制器不重試開單。

b. 自動開分身（`ops-N`、`fleet-N`）不在 `act`。P6 只實作一道閘：1 至 4（控制器影子、a、c、d）都已有讀數，且仍有可分片葉單的 Q_age 超過閘值（夾具寫死 6 小時）、且外部前置全綠，閘才印 `clone_eligible`。前置未綠則印 `clone_blocked` 並退出 0。閘不建立分身、不新發憑證。分身日後只取母席 `required_caps` 的子集。

環境旋鈕登錄在 `scripts/lib/config-keys.json` 的 `entries`（實作階段才改檔，本計畫不改）：
- `AUTOPILOT_CAPACITY_MODE`：`kind: env`，`audience: internal`，`class: experiment_flag`，`default: "advise"`，`readers: ["scripts/capacity-tick.js"]`，`needle: "AUTOPILOT_CAPACITY_MODE"`。允許字面 `advise`、`act`、`off`。
- 測試夾具路徑用既有的測試 seam 命名（`AUTOPILOT_TEST_` 前綴），不另開使用者旋鈕。
- `audience: user` 的條目才要寫進設定參考；這顆是 internal，不寫使用者文件。實作時跑 `node scripts/check-config-docs.js`。Codex 鏡像依既有的鏡像步驟重生，不手改鏡像。

| 檔案 | 責任 |
|---|---|
| `scripts/lib/capacity-metrics.js`（新，P1） | 由 floor（`couriers[].seats[]`）、`fleet tasks --json`、quota 三份 JSON 算出 S、A_eff、F_net、Q_age、P_head；缺欄與讀數失敗的分類 |
| `scripts/lib/capacity-metrics.test.js`（新，P1） | 夾具：`couriers[].seats[]` 正常、`productive` 缺欄或非整數、三次讀數任一失敗不動作、禁止用未結單數 |
| `scripts/capacity-tick.js`（新，P1） | 一輪控制器：模式、120 秒間隔、建議報表、失敗不動作 |
| `scripts/capacity-tick.test.js`（新，P1） | 預設 advise 不發寫入；讀數失敗不動作 |
| `scripts/lib/capacity-reserve.js`（新，P2） | `wx` 鎖與 reserve 呼叫；600 秒收回 |
| `scripts/lib/capacity-reserve.test.js`（新，P2） | 同時兩次只有一次成功；閒置收回 |
| `scripts/lib/capacity-reroute.js`（新，P3） | c 的挑選與一次轉派 |
| `scripts/lib/capacity-reroute.test.js`（新，P3） | 不含 root 才轉；第二轉為 `reroute_once`；已開工不轉 |
| `scripts/lib/capacity-admit.js`（新，P4） | d 的呼叫端 |
| `scripts/lib/capacity-admit.test.js`（新，P4） | 第二張訂閱；缺完成條件退回 |
| `scripts/lib/capacity-act-gate.js`（新，P5） | `act` 只有在報表目錄累積滿 24 小時且模式字面為 `act` 時才呼叫 a 與 c |
| `scripts/lib/capacity-act-gate.test.js`（新，P5） | 不滿 24 小時即使模式為 `act` 也不寫入 |
| `scripts/lib/capacity-clone-gate.js`（新，P6） | b 的前置閘，不建立分身 |
| `scripts/lib/capacity-clone-gate.test.js`（新，P6） | 前置缺一則 `clone_blocked`；全綠只印 `clone_eligible` |
| `scripts/lib/config-keys.json`（改，P1） | 登錄 `AUTOPILOT_CAPACITY_MODE` |
| `scripts/CLAUDE.md`、`docs/scripts-inventory.md`（改，P1） | 登錄新腳本 |

```yaml
scope:
  - { id: metrics, repo: autopilot, paths: [scripts/lib/capacity-metrics.js, scripts/lib/capacity-metrics.test.js, scripts/capacity-tick.js, scripts/capacity-tick.test.js, scripts/lib/config-keys.json, scripts/CLAUDE.md, docs/scripts-inventory.md] }
  - { id: reserve, repo: autopilot, paths: [scripts/lib/capacity-reserve.js, scripts/lib/capacity-reserve.test.js, scripts/capacity-tick.js] }
  - { id: reroute, repo: autopilot, paths: [scripts/lib/capacity-reroute.js, scripts/lib/capacity-reroute.test.js] }
  - { id: admit, repo: autopilot, paths: [scripts/lib/capacity-admit.js, scripts/lib/capacity-admit.test.js] }
  - { id: act-gate, repo: autopilot, paths: [scripts/lib/capacity-act-gate.js, scripts/lib/capacity-act-gate.test.js, scripts/capacity-tick.js] }
  - { id: clone-gate, repo: autopilot, paths: [scripts/lib/capacity-clone-gate.js, scripts/lib/capacity-clone-gate.test.js] }
```

## 4. Phases
先後與阻塞：
1. ST 線 F1–F5（fleet 單 `01M8ZSS130`）先綠。它修的是停滯，floor 在它綠之前不算可對照的讀數。本 repo 的 P1 可以用夾具開發；對真 floor 的影子期在 `01M8ZSS130` 結案後才起算 24 小時。
2. P1 影子期跑滿 24 小時，模式保持 `advise`。PM 對照報表。
3. P2、P3、P4 的程式在 P1 之後可寫，但 `act` 的寫入要等 P5，且 fleet 的預留、轉派、准入介面要先有（單號占位，未開之前呼叫端以假指令測試）。
4. P5 打開 a 與 c。d 隨 P4 的呼叫在同一模式開關下生效。
5. P6 只在 1 至 4 都有讀數、可分片葉單仍長期超齡、且 lease、`resource_lock`、`seat-conformance` 全綠之後才允許印出 `clone_eligible`。三項有一項不綠，b 不做。

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | node --test scripts/lib/capacity-metrics.test.js scripts/capacity-tick.test.js | no | 五個量與預設建議模式 |
| P2 | M | P1 | node --test scripts/lib/capacity-reserve.test.js | no | a 席內補位與原子預留 |
| P3 | M | P1 | node --test scripts/lib/capacity-reroute.test.js | no | c 依能力轉派呼叫端 |
| P4 | M | P1 | node --test scripts/lib/capacity-admit.test.js | no | d 准入訂閱呼叫端 |
| P5 | S | P2,P3,P4 | node --test scripts/lib/capacity-act-gate.test.js | yes | 24 小時對照後才執行 a 與 c |
| P6 | S | P5 | node --test scripts/lib/capacity-clone-gate.test.js | yes | b 開分身前置閘 |
<!-- /phases -->

每階段的反向（拿掉該機制後測試必須失敗）：
- P1：拿掉「缺 `productive` 或非整數則 A_eff 為 missing」→ 夾具沒有 `productive` 時測試期待不補位，若改去數未結單數或本機 child，斷言失敗。另有一夾具：floor、`fleet tasks --json`、quota 三次讀數任一失敗時期待 `read_failed` 且零次寫入；拿掉這條就會在壞讀數上補位。
- P2：拿掉 `wx` 鎖 → 兩次並行補位都成功，測試期待恰好一次 `reserve`。
- P3：拿掉 `reroute_once` → 同一張單第二次轉派成功，測試期待錯誤碼且指派不變。
- P4：拿掉訂閱 → 同一鍵的第 2 張回 `action:open`，測試期待 `subscribe`。
- P5：拿掉 24 小時閘 → 模式 `act` 但報表不足 24 小時仍發 reserve，測試期待零次寫入。
- P6：拿掉前置檢查 → lease 不綠仍印 `clone_eligible`，測試期待 `clone_blocked`。

## 5. Test / validation
單元測試用夾具 JSON 與假 `fleet` 執行檔，不連真機隊。`node --test` 的退出碼 0 為綠。

線上對照（P5 之前，人看報表，不自動寫入）：影子期 24 小時的建議報表與 floor 原文可對上 S，以及該席 `startable_tasks` 裡 `budget_capped` 不為 true 的列數。`01M8ZSS130` 未結案則這 24 小時不起算。

c 的線上讀數（P5 打開且 fleet 轉派上線之後，數字來自 `fleet tasks --json`）：ops 席 6 小時新進（`first_progress_at` 落窗）小於或等於 6（對照起點 11），結單（`done_at_ms` 落窗）大於或等於 11（對照起點 5）。未達到只回報，不自動開席。

## 6. Risks + inversion
- 讀數短暫失敗被當成「該補位」：floor、fleet tasks、quota 三次任一失敗，整輪不動作。反向即 P1 的 `read_failed` 夾具。
- 兩輪同時補同一席：預留鎖與 `reserve` 的冪等。反向即 P2。
- 用未結單數或 running child 數開席：五個量的定義拒絕這兩個輸入。保證失敗的改法是把 S 改成未結單數；P1 夾具鎖住列數來源。
- `act` 在 PM 對照前打開：P5 用報表時間戳閘住。保證失敗的改法是只看環境變數。
- b 在 lease 未綠時建分身：P6 只印字、不建分身。保證失敗的改法是閘直接呼叫建立分身。
- 憑證被順便發出：介面沒有發證呼叫。任何新增憑證參數都算偏離本計畫。

## 7. Out of scope
fleet repo 裡的 lease、`resource_lock`、`seat-conformance`、轉派與准入的伺服器端實作（本文件只寫介面與單號占位）。F1–F5 的停滯修正本身（單 `01M8ZSS130`）。拆席、新席、新憑證。取代 `[fill]`。b 的分身建立（P6 只做閘）。INDEX 登錄列留到審查前另一次只改索引的提交（本任務只交這一份計畫）。

## 8. Open questions
無需 Board 另答。floor 沒有 `active`、`age_s`、`arrived_6h`、`completed_6h`、`five_hour_pct`、`seven_day_pct`、`pool_reading`，也不拿這些名字算五個量。建立時間來源待 fleet 補欄位；補上之前 F_net 的新進只計 `first_progress_at`，Q_age 只用 `queue_ms`。

## Review log
- R0：作者 grok-4.7，2026-12-04。logical_plan_id `adaptive-capacity`。manifest 與 rubric 在審查開始時才寫到計畫旁，本任務不另建檔。
- INDEX：`node scripts/check-plan-graduation.js --register-template 2026-12-04-adaptive-capacity` 的列在審查前貼上，Version `active`。本任務規定不改其他檔，故此列尚未貼。

## 自檢
- 範圍：控制器、a、c、d、b 的第二階段、旋鈕、失敗方向、F1–F5 的先後、外部介面，各自對上 P1–P6 或 §2。
- 沒有留下要之後再想的實作步驟。單號占位是明文「待 PM 開」，不是空白。
- 依賴：`01M8ZSS130` 阻塞真讀數的 24 小時；P2–P4 依賴 P1；P5 依賴 P2–P4；P6 依賴 P5 與三項外部前置。
- 相容與依賴決策在 §2.6。
