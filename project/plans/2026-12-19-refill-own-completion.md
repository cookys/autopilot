# 補位統一第 4 步：Own completion（目標 2026-12-21）

## 範圍與先決條件

PM 選 A：autopilot 擁有完成流程，沿用 D（`scripts/dispatch-refill.sh`）認領、H（`scripts/dispatch-hetero.sh`）鎖及 T（`scripts/ticket-run.sh`）審查／發行紀錄。S 是 `scripts/refill-sweep.sh`。先完成分類收件、prepared spec 匯入及既有 pipeline 的復原／盤點，再啟用新 completion 路徑；非實作類別須有具名接手者，不能被派成實作。這是上線前置條件，不假設已完成。Incident evidence 第 5 點只證明兩次 committed 後缺 branch、未見於凍結的 pipe.result；不能推論永久遺失（`/fast/seats-twgame/tmp/refillplan.md`）。

## 現況（以本 checkout 行號為準）

原計畫的 1317–1633 行號已過時；現行 T 的控制流程是：

- 430–443：T 綁定或透過 `refill-claim.sh acquire` 取得 ticket/version claim；447–462 建立本次 run ID 和 `--out`，未指定時是暫存檔。585–642 的 `write_state` 原子替換輸出、`record_step` 在步驟結束後 flush；這是 run 結果，並非依 task/SHA 可重新取用的佇列。
- 1133 起 `run_impl` 呼叫 H；1400–1423 的 timeout 重派同分支是活著的 T 對特定 timeout 的一次補救。1433–1457 先等待 `run_impl "$BRIEF"` 返回，然後才 `record_step "impl"`；worker commit 後立即死亡時，T 可能未取得結果或尚未記錄 commit，T 自身也死亡時更無後續執行者。commit 可能仍在 branch/ref 中，不能據此宣稱物件必然遺失；失去的是保證可發現、可接續的 handoff，因而可能成為無 pipeline 的孤兒。
- 1460–1492 解析 branch tip 和 diff；1528–1538 選審查座位；1599 起 `run_review`；1844–1889 才實際解析 tip、呼叫 review、記錄 receipt；1919–2059 對 findings 最多進入後續修復與 delta review。這些中間資料不構成可被新執行者可靠重啟的狀態機。
- 2072–2240 在固定 tip 的隔離 worktree 跑 affected suites、記錄結果，紅燈終止；2246–2300 判斷 hot path，失敗拒合，hot 進 train wait。2330–2382 的 known-red 路徑檢查 receipt SHA 並交給 `land-branch`；2436–2653 是另一條 git merge/push 路徑；2655–2678 區分失敗後呼叫 `finish "merged"`。兩條合併路徑都必須繼續在合併當下驗證同一 tip 的審查和 gate。
- 558–582 的 `intake_comment` 失敗只印 stderr、無重試且返回 0。825–836 的 verified writeback 有 ticket/version 和證據讀回，949–966 可在 `AUTOPILOT_DISPATCH_RUNS_DIR` 寫結果；969–1005 的 `finish` 只在指定 `--live` 時檢查 pins，失敗改 `live_not_met`，之後交件／writeback／寫狀態；不能把一個已 merged 狀態或 best-effort comment 當成已確認交件。死在任何兩步之間仍可能缺 receipt、通知或可續跑狀態。

## 設計契約

- **儲存與鍵**：沿用 T 的 `--out`／D 的 `AUTOPILOT_DISPATCH_RUNS_DIR` 慣例，在該持久 state 目錄下建 `completion/`，不可退回 `mktemp` 作唯一來源；沒有可寫持久目錄則 fail closed。每列唯一鍵 `(task, full commit SHA)`，安全編碼成路徑；同一 SHA 在同一 task 只有一列、一次 pipeline。原子建立及同目錄 temp + fsync + rename（含目錄同步），不覆寫既有列。保留 T 原有結果檔及消費契約。
- **欄位**：schema_version、task、ticket_version、attempt_id、repo、branch、base_sha、commit_sha、created/updated_at、stage、revision、owner_token/fencing_generation、lease_until、review `{sha, verdict, receipt}`、gate `{sha, status, receipt}`、hot/train wait、merge `{sha, destination, receipt}`、live pins/readback proof、handin `{idempotency_key, payload, ack, attempts, next_retry_at, last_error}`、repair `{rejected_sha, class_key, attempt_id, status, result_sha}`、failure `{kind, detail, retryable}`、各步 operation id 與結果。不得保存秘密。
- **狀態**：`committed → reviewed → gated → merged → readback → handed_in`；每次轉移先持久記錄 intent，成功後記 receipt，重啟先查外部結果再重試。release 必須提供 live pins，readback 驗證成功與送件確認後才結單；非 release 亦要送件確認，readback 使用明確 `not_required` 證據而非假成功。`review_failed`、`gate_red`、`merge_failed`、`readback_pending`、`handin_pending`、`train_wait`、`blocked` 保留原因及重試條件；不可從失敗態跳至完成。push/merge 成功但 receipt 未寫時查目的 ref 的 ancestry 與 operation receipt，禁止重複合併；不確定即 blocked。送件先寫 durable outbox，再以 `(task,sha,handin)` 冪等鍵送並讀回確認；超時等未知結果先讀回再重送，通知失敗亦保留 payload、退避時間及錯誤，由 sweep 重試，直到確認或明確升級，不能關單。
- **關閉 commit 空窗**：派工前持久保存 attempt、task、base、預定 branch/ref 與 repository 身分；要求 H 在清理 worktree/ref 前保留候選 ref。啟動及每次 sweep 掃描未結案 attempt 的 retained branch/ref、H manifest/result 與 git commit trailer，對 base 後屬於該 attempt 的每個候選 SHA 冪等補列；歧義、不可讀或缺 ref 必須持久 blocked 並阻止 cutover，不能默默算零孤兒。這包括 commit 完成但 worker 和 T 均被 SIGKILL、任何 enqueue 前的空窗。以固定 attempt 對帳，而不是掃描全部 repo 並猜測歸屬。
- **互斥與復原**：沿用 `scripts/refill-claim.sh acquire --ticket <task> --version <version> --seat ... --run ... --executor <pid>`、`bind`／`hold`／`release`（T 430–443）延長認領至整個 completion；同 task 的所有入口及恢復程序必須走同一 claim。現有 claim 是 ticket/version 而非 SHA 鎖，實作需以同一持久 store 對 `(task,sha)` 增加原子唯一列及 CAS fencing generation；每個副作用前檢查有效 token/generation，舊 owner 不得在 lease 到期後繼續寫入。不可只依 TTL 判死：PID 存活或 liveness 不明時不得奪取，先 reconcile；確認死亡後重新 acquire 並沿用 attempt。claim 不可用時 fail closed。H 的 digest 鎖可能在無法使用時繼續（H 6091–6125），不能單獨作此保證。
- **autopilot 內實作**：regate 與 QC 在 `scripts/ticket-run.sh` 的 affected suites 流程及 `scripts/land-branch.js` 的 `main`／合併流程接續，沿用 `scripts/affected-suites.js`；以 receipt 綁定 SHA，兩條合併路徑都重新核對。hot-path 證據沿用 `scripts/lib/hot-path.js` 判斷及 `scripts/ticket-run.sh` 的 hot-path 流程，持久保存結果與 train wait。類別修復與衝突修復新增於 `scripts/completion-repair.js`；沿用 `scripts/land-branch.js` 的 `conflictPaths` 辨識衝突，並接 `scripts/gate-verify.js` 的 `builtinNoConflictMarkers` 檢查。修復在隔離 worktree，拒絕殘留衝突標記；以 `(task,rejected_sha,class_key)` 原子持久預留一次類別修復，未知結果先查 operation_id，不能再派一次。新 SHA 建新列並重新 review、重跑全部 gate；舊列標記 superseded 並連結新 SHA。合併前核對現行 tip = review SHA = 全部綠 gate SHA，任何過期、紅燈或未確認 receipt 均零合併；hot 保留 train wait。

## 要 fleet 交的介面欄位

無；D、H、T 沿用本 repo 既有介面，不新增 Fleet 介面欄位。

## 拆單與後續驗收

以下命令及測試檔是**待實作的契約**，本計畫不宣稱已存在或已執行。各單先做紅色負對照，再跑所列 done_when；引擎使用 `scripts/resolve-dispatch.sh` 的 implementer 角色解析，避免在計畫中固定模型。每單測試均使用隔離 fixture、stub 外部 Fleet，不觸碰真票或真合併。

1. **分類收件及復原前置**（依賴上游 spec 與 consumer inventory）。檔案：`scripts/dispatch-refill.sh`、`scripts/refill-sweep.sh`、`scripts/dispatch-refill-own-completion.test.js`（新增）。D 消費版本化 spec：task/class/revision/role/route/base/verify/consumer；prepared revision 優先，未知分類停 triage。匯入既有 attempt、未送件和 branch/ref，缺漏停切換。done_when：`heavy-run -m 2G -- node --test scripts/dispatch-refill-own-completion.test.js`，exit 0，fixture 報 57 筆中 18 實作候選、39 非實作均有 owner 且 0 launch；舊 pipeline 每筆有唯一匯入列或明確 blocked。負對照：拿掉一個非實作 owner 或漏掉一個 retained ref，測試 exit 非 0。引擎：解析 implementer。
2. **持久佇列和死後接手**（依賴 1）。檔案：`scripts/ticket-run.sh`、`scripts/refill-claim.sh`、`scripts/refill-sweep.sh`、`scripts/ticket-run-completion-recovery.test.js`（新增）。done_when：`heavy-run -m 2G -- node --test scripts/ticket-run-completion-recovery.test.js`，exit 0；fixture 在 git commit 後、enqueue 前 SIGKILL worker 與 T，再啟動兩個 recovery，斷言每 SHA 恰好一列、一條 pipeline、孤兒 0，活著或未知 owner 不被奪取，失效 token 無法發生副作用。負對照：關閉 ref 對帳或 fencing，測試 exit 非 0。引擎：解析 implementer。
3. **審查／閘門／修復與合併協定**（依賴 2）。檔案：`scripts/ticket-run.sh`、`scripts/land-branch.js`、`scripts/affected-suites.js`、`scripts/lib/hot-path.js`、`scripts/gate-verify.js`、`scripts/completion-repair.js`（新增）、`scripts/ticket-run-completion-gates.test.js`（新增）。在本 repo 實作 regate、QC、hot-path 證據、類別修復與衝突修復；兩條合併路徑均 fail closed；持久 train wait、每 rejected tip/class 一次。修復在隔離 worktree 執行，拒收殘留衝突標記；新 SHA 重新審查並重跑全部閘門。done_when：`heavy-run -m 2G -- node --test scripts/ticket-run-completion-gates.test.js`，exit 0；並行和重啟 fixture 顯示每 rejected tip/class repair ≤1、stale review 或 red gate 的 merge count=0。負對照：繞過 SHA 檢查或移除 repair reservation，測試 exit 非 0。引擎：解析 implementer。
4. **讀回、outbox 與切換**（依賴 1–3）。檔案：`scripts/ticket-run.sh`、`scripts/refill-sweep.sh`、`scripts/dispatch-hetero.sh`、`scripts/ticket-run-completion-handoff.test.js`（新增）、`scripts/dispatch-ticket.sh`、`docs/dev/scripts-index.md`、`docs/scripts-inventory.md`。done_when：`heavy-run -m 2G -- node --test scripts/ticket-run-completion-handoff.test.js`，exit 0；fixture 的 readback 失敗、送件失敗及送件成功後回覆遺失均不結單，重啟後查回或重試成功僅一個 ack；雙 sweep 只有一 owner、0 舊路徑啟動，所有匯入項有 lease、terminal receipt 或 wait。負對照：忽略 ack／允許 readback 失敗結單，測試 exit 非 0。引擎：解析 implementer。

## M6 scope

- `project/plans/2026-12-19-refill-own-completion.md`：定義 completion 責任、交付與驗收。
- `scripts/dispatch-refill.sh`：分類收件與匯入既有工作。
- `scripts/refill-sweep.sh`：復原、outbox 重試及單一 owner 切換。
- `scripts/ticket-run.sh`：持久 completion、審查閘門、讀回及送件。
- `scripts/refill-claim.sh`：延長 claim 與 fencing 的整合。
- `scripts/dispatch-hetero.sh`：保留候選 ref 並改接單一完成路徑。
- `scripts/dispatch-ticket.sh`：移除繞過 owner 的直接啟動入口。
- `scripts/land-branch.js`：合併時核對審查與 gate SHA，回報衝突。
- `scripts/affected-suites.js`：支援固定 SHA 的 QC／regate 證據。
- `scripts/lib/hot-path.js`：提供固定 SHA 的 hot-path 判斷證據。
- `scripts/gate-verify.js`：供修復後拒收衝突標記。
- `scripts/completion-repair.js`（新增）：隔離 worktree 的類別與衝突修復。
- `scripts/dispatch-refill-own-completion.test.js`（新增）：驗證分類及匯入。
- `scripts/ticket-run-completion-recovery.test.js`（新增）：驗證死後接手及互斥。
- `scripts/ticket-run-completion-gates.test.js`（新增）：驗證修復、重審及閘門。
- `scripts/ticket-run-completion-handoff.test.js`（新增）：驗證讀回、送件與切換。
- `docs/dev/scripts-index.md`：登錄新增修復腳本。
- `docs/scripts-inventory.md`：記錄新增修復腳本的用途與契約。

## 同次切換與退役清單

新路徑先以 inactive/shadow 部署；分類、復原及讀回可用後，凍結該 seat 新 intake，盤點並排空或逐筆匯入 claims、spec、未接 pipeline commit 與待交件；同一次 fleet 推送切唯一 owner，未能對帳則不放行。autopilot 保留 D、S 和 H 供單一 owner 呼叫，不能把它們本身誤列為舊工具；但必須停用／改接所有能繞過新 owner 的入口：`scripts/dispatch-ticket.sh` 的直接 detached T 啟動、H 的 `--after-run` 任意舊 closeout hook 接入，以及 H `AUTOPILOT_AUTO_REFILL=1` 與 S 啟動 D 時的舊直接完成路徑，這些入口須統一經 D claim 和 durable queue，且不得有第二個 completion consumer。保留共享的 `autopilot-refill-sweep.timer`；不得停止整個 courier 的 timer。Fleet 的 B、`after-run.sh`、`pipe4.sh`、`ca-auto.sh`、`conflict-fix.sh` 由 fleet 席在同一次推送關閉；本計畫只提供讀回證據。上線前對實際啟用的呼叫者做 inventory，未能證明已改接的入口保持關閉。

回滾：任何雙 owner／舊路徑啟動、匯入項未計入或 dispatch 無 receipt 即暫停該 seat admission、保存 ledger，先讓每個 in-flight attempt 完成或帶 receipt 釋放，再以整體切回單一舊 owner；不得兩套同時執行。實際 Fleet 推送及跨 repo 部署均不屬本計畫。
