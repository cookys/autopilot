# 共用 lane-pipe 切換：任何席一條迴圈取代 fleet 私有排程（M6 scope 草稿）

Fleet-Task: 01MA5P35TD47ZYS64P6YQDVNYV

本文件是提案（trio 共識 synthesis 的 Merged top-5 第 5 名），供 trio 審查定案後實作；不代表功能已存在、已部署或已驗證。來源：`/fast/seats-twgame/scripts-trio/synthesis.md`（2026-12-19，3/3 席）、`scripts/lane-pipe/` 現行檔頭、fleet 席私有腳本目錄盤點（`/fast/seats-twgame/tmp/qwen30/`、`fleet-hetero-clone/tools/`）。行號以本 checkout（lane/lanepipeplan @ 5d1ce1dfe8）為準。

## 1. 現況與對應表

### 1.1 repo 已有的（scripts/lane-pipe/ 及共用工具）

| 檔 | 現職 |
|---|---|
| `install.sh` + `common.sh` | 席設定（SEAT/SESSION/REPO/HETERO_CLONE/STATE/LANE_TARGET/REGATE_CMD 等）與 drift 檢查 |
| `launch.sh`、`launch-terra.sh` | 薄入口（per-ticket admission lock，`launch.sh:6` 起）；實際派工實作依 2026-12-18-lane-launch 計畫轉由 `scripts/lane-launch.sh` 承接 |
| `after-run.sh` | closeout 適配器（HOOK 模式，`after-run.sh:7-33`）：candidate → `ticket-run.sh --from-branch`；retryable_no_commit → skipped receipt；terminal/unknown → 終態 receipt |
| `pipe4.sh` | regate → review → hotpath QC；`fix_round()`（`pipe4.sh:11-18`）以名稱 pattern 計數、上限 2 後 fail，非持久、不看家族 |
| `regate-affected.sh` | 信賴 affected-suites 閘（timeout `REGATE_TIMEOUT_S`，預設 900） |
| `queue-owner.sh` | 私有排程核心：flock + inotify + 狀態機 + quota（`LANE_TARGET`，`queue-owner.sh:39-40`）；`--once/--dry-run/--since` |
| `queue-owner-sup.sh` | watch 死亡重啟 supervisor |
| `rewt.sh` | 重建退役 worktree（含 build 產物拒收，`rewt.sh:10-15`） |
| `cand-sandbox.sh` | candidate 隔離沙箱 |

共用工具（不在刪除範圍）：`scripts/lane-launch.sh`（通用啟動器，engine registry 依前置 01MA5N8HHN）、`scripts/ticket-run.sh`（派工→審查→閘→合併全流程）、`scripts/dispatch-hetero.sh`（`--after-run` hook；`AUTOPILOT_AUTO_REFILL=1` 時 finished-row 背景觸發 dispatch-refill，`dispatch-hetero.sh:3000-3015`）、`scripts/dispatch-refill.sh`（`--task/--slots/--dry-run/--foreground`）、`scripts/refill-sweep.sh`、`scripts/refill-claim.sh`（ticket/version 原子 claim + fencing）、`scripts/refill-adapter.sh`（courier 租約轉接層）。

### 1.2 fleet 席私有腳本 → 共用工具與旗標

| 私有腳本（qwen30 scratch / fleet tools） | 共用替代 |
|---|---|
| `sched.sh`（守 `sleep 60` 輪詢迴圈維持 LANE_TARGET _active） | `refill-sweep.sh`（courier timer 驅動的週期 sweep）+ `dispatch-refill.sh --slots N`；不移植輪詢 |
| `refill.sh`（flock 保活 LANE_TARGET runs、pop todo.txt、sweep 死後 hook） | `refill-sweep.sh` + `refill-claim.sh`（claim 取代 flock/todo）+ lane-pipe `after-run.sh` hook（closeout 取代 log-sweep） |
| `pipe.sh` / `pipe2.sh` / `pipe3.sh` / `pipe4.sh` / `pipe-queue.sh` | repo `scripts/lane-pipe/pipe4.sh`（regate+review+QC 迴圈，fix cap） |
| `queue-owner.sh` / `queue-owner-sup.sh`（私有版） | repo `scripts/lane-pipe/queue-owner.sh` 的狀態機併入 `dispatch-refill.sh --target N`（第 2 節選定案）；supervisor 刪除（見 §4 重啟恢復） |
| `repipe.sh` / `rewt.sh` / `sweep-unpiped.sh` / `cleanbr.sh` | repo `scripts/lane-pipe/rewt.sh` + 前置 01MA5P31X7 收尾契約（dispatch-hetero closeout 保留 worktree 至合併後、pre-commit 拒收 build 目錄） |
| `ca-auto.sh`、`merge-all-nogate`、`unified-gate` | 政策退役（synthesis「Retire by policy」）：intake 收 check Class-Analysis、單一 central gate-reuse/batch 政策 |
| `conflict-fix.sh`、`premerge` | wt-regate 結構化衝突 rc + 有界修復輪（synthesis top-5 #4；autopilot 側對應 `scripts/completion-repair.js`，前置 01MA5P31X7 契約） |

### 1.3 缺哪些步驟

- **目標水位補位**：`dispatch-refill.sh` 現為事件觸發（finished-row）＋ `--task` 單票模式，沒有「維持席上 N 條 active」的目標語意；`queue-owner.sh` 的 quota 狀態機在私有腳本，未共用化。
- **修正家族升級**：`pipe4.sh:18` 的上限計數用名稱 pattern（`gf-|fx-`），不跨引擎家族、不持久、升級無承接單。
- **重啟恢復契約**：lane-pipe 中途 crash／席位重啟後「接回哪一步」無文件化路徑；依賴前置 01MA5P31X7 的收尾契約（committed tip 保留、child 租約持久化）。
- **切換度量**：private scheduler 關掉後的 observe 窗口（量什麼、在哪讀）未定義。

## 2. 補位做法：選 (C) 的合併形态

三個候選（synthesis「Split」段）：

- **(A) 合併後掛 hook 觸發 dispatch-refill**：把補位掛在合併事件上。
- **(B) courier 管租約、lane 釋放時補位**：courier 持 lease，lane 結束時釋放並補位（現行 `refill-adapter.sh` + `refill-sweep.sh` 形态）。
- **(C) 目標水位吸收進共用補位腳本**：fable＝`dispatch-refill.sh --target N` 吸收 queue-owner 狀態機；astra＝`refill-claim.sh` 加 `--gate-slots --watch`；neon＝`dispatch-refill.sh` 加 `--cap --once --dry-run`。

**推薦：(C)，以 `dispatch-refill.sh --target N`（fable 形态）為主幹，吸收 neon 的旗標面，astra 的 `--gate-slots` 只在 sweep 側作閘門讀取，不移植 queue-owner 的 watch 進程。**理由：

1. synthesis 共識「Extend existing; no new script families」：`--target N` 讓水位語意落在既有、已有 claim/fencing（`refill-claim.sh`）與 eligibility 模組（`scripts/lib/dispatch-skip.js`，`queue-owner.sh:31` 與 `refill-sweep.sh:1266` 已共用同一定義）的腳本裡；queue-owner 的狀態機（quota 計數、ready/blocked 佇列、alert）併入後即可刪除。
2. `refill-sweep.sh` 已由 courier timer 週期驅動、有單執行個體鎖與 per-seat 上限，就是「不輪詢」的既有答案；(C) 只需讓 sweep 的呼叫帶上 `--target`，不需要新觸發面。
3. **不可輪詢規則**：等待只用 fleet watch、背景完成通知或單上帶型別的 waiting_on；不用 session 排程、sleep 迴圈。(A) 若以「合併 hook 链式觸發」（現行 `AUTOPILOT_AUTO_REFILL` 递归形态，`dispatch-hetero.sh:3008-3013`）實作，補位正確性掛在「每次合併恰好一次 hook  fires」上——crash 在 hook 前就漏補，且链式递归沒有目標水位收斂點；(B) 把席位水位交給 courier 租約層，courier 是跨席共用基礎設施，改它的語意超出本計畫邊界（synthesis 已把 courier 寫入量列為獨立例外單）。

**另兩個為何不選**：

- **(A) 不選**：合併 hook 是事件源之一，不是水位控制器。事件漏發（席位重啟、hook 超時、terminal 分類）時沒有對帳點；要修復就得再加 sweep，等於把 (C) 的 sweep 重寫一遍。hook 路徑保留為「觸發源之一」（現行 AUTOPILOT_AUTO_REFILL 已存在），但水位正確性由 `--target` 的對帳迴圈保證，不依賴 hook 恰好 fires。
- **(B) 不選**：租約語意正確（courier 已有 lease transfer），但「lane 釋放時補位」假設每個釋放點都有呼叫者——私有 `refill.sh` 正是因為 after-run 不總跑才存在的 log-sweep 补丁。把補位責任上移 courier 等於改共用基礎設施的契約，範圍外；courier 側保留現行 `refill-adapter.sh --task` 單票轉接即可。

實作契約（u1 單位）：`dispatch-refill.sh --target N [--slots N] [--once] [--dry-run]`——`--target` 讀席上 active 計數（六 signals + digest locks，與 sweep 同一 census），差額逐一 claim 補位直到水位或無可派單；`--once` 單輪不常駐；`--dry-run` 只印命令。`refill-sweep.sh` 增加 `--gate-slots`（每席每輪上限沿用 `max_start_per_round`）並把水位來源從私有 todo.txt 改為 `fleet task list --assignee <seat>` 既有讀取（`dispatch-refill.sh` 頭註的兩段 fallback）。全程無 sleep 迴圈：週期觸點只有 courier timer 與 hook 事件。

## 3. 審查與修正迴圈

現行：`pipe4.sh` 的 `fix_round()` 上限 2 次（名稱 pattern 計數），cap 到達即 `record "fix-cap reached"` 並回 1，整個同步迴圈 fail（`pipe4.sh:16-18`）；OWNER_MODE=1 時提前 return，交由 owner 管理。

目標契約（u2 單位）：

- **上限 2 輪後升級**：同一 `(task, class)` 的修復輪上限 2；第 3 個候選 SHA 出現前必須升級——升級動作是「寫帶型別的 waiting_on（`needs_review_escalation` 或具名接手單）＋停止自動重派」，不是無限换引擎重试。計數持久化在 run state（沿用 ticket-run `--out` / `AUTOPILOT_DISPATCH_RUNS_DIR` 慣例）， Seat 重啟不歸零。
- **跨家族 fallback**：第 1 輪修復失敗（同一家族第 2 次被拒）後，第 2 輪改用**不同模型家族**的審查者重審＋不同 implementer 引擎重做；家族清單由 `scripts/resolve-dispatch.sh` 解析，不寫死模型（repo 規則）。審查者順序沿用 `lane-pipe` 設定 `REVIEWERS`（runner:model 有序對）。
- 每輪修復在隔離 worktree、新 SHA 新列、舊列標 superseded；與 01MA5P31X7 收尾契約的 repair 預留原子建檔（`completion-repair.js`，見 2026-12-19-refill-own-completion.md §3）對接，不另建第二套計數。

## 4. 重啟恢復

依賴前置 **01MA5P31X7** 的收尾契約：committed tip 保留（dispatch-hetero closeout 不在合併前砍 worktree）、child 租約持久化（child identity 跨重啟可辨識）。在此契約上，lane-pipe 的恢復路徑：

1. **崩潰點對帳**：席位重啟後，`queue-owner.sh`（或併入後的 `dispatch-refill.sh --target`）以 flock 單執行個體重啟；先對帳 `STATE/runs/`、`pipe.result`、`refill-sweep-starts.jsonl` 與 git refs：每個有 committed tip 的 attempt 要嘛已在 completion 佇列有列（01MA5P31X7 契約的補列掃描），要嘛被 sweep 列為 blocked＋原因。不默默算零孤兒。
2. **租約不憑 TTL 判死**：沿用 `refill-claim.sh` 語意——liveness 不明或 PID 存活時不奪取，先 reconcile；確認死亡才 archive＋重新 acquire。
3. **queue-owner-sup 刪除**：supervisor 補的是 inotify watch 死亡，屬私有形態的補丁；共用路徑的重啟觸點是 courier timer（週期 sweep）＋ hook 事件，兩者都不依賴長駐 watch。watch 死了下一輪 sweep 自然接回，不需要重啟進程。
4. **中途 crash 的迴圈接回**：pipe4 迴圈中斷的 worktree，其 candidate commit 在 branch/ref 中（closeout 契約保證保留）；恢復時由 completion 佇列的 `(task, SHA)` 鍵續跑 review/gate/merge，不重派 implement。

## 5. 切換步驟

1. **前置合併**：01MA5P31X7（收尾契約）、01MA5N8HHN（lane-launch engine registry 含 kimi）先合併（見 §9）。
2. **第二席關私有排程**：停 `sched.sh`、`refill.sh`、私有 `queue-owner*`、`pipe-queue.sh`（以 `fleet child stop`／kill 進程＋停對應 timer/cron 為準確實作時盤點）；私有腳本目錄先改名封存（不刪），保留回滾路徑。
3. **跑 24 小時含一次重啟**：第二席全程只跑共用路徑（lane-launch → after-run → ticket-run → refill-sweep/dispatch-refill --target）；期間安排一次席位重啟（重啟前先讓在途 run 到終態或帶 receipt 釋放），驗證 §4 的對帳路徑。
4. **量什麼、在哪讀**：
   - 呼叫數／token 中位數：usage ledger（`scripts/lib/dispatch-usage.js` append 的 runs 目錄，`AUTOPILOT_DISPATCH_RUNS_DIR`）與 seat usage 報表，對比 milestone 基準（本席 12-09～12-11 共 71 段：14 次、465 萬含快取讀取，量法見單 01M9JRP5TH85W6NATP2DBSAT2N）。
   - 補位正確性：`<state>/refill-sweep-starts.jsonl`（每 start 一列 {at,seat,task,log,pid}）對 `pipe.result`／completion 佇列——24 小時內每張合併單恰好一次補位、零孤兒。
   - 迴圈健康：`pipe.result` 的 fix-cap／blocked 列、升级事件（waiting_on 帶型別）計數。
   - 讀回：`repo-residue-sweep` needs_human 與已合併單讀回自動結掉率（≥80% KR）。
5. **判 go**：24 小時窗口內零雙跑（私有排程進程不存在、無舊路徑啟動）、零孤兒、重啟後對帳全數收斂；任一不成立即回滾（恢復封存目錄、重啟私有排程），本計畫不執行刪除清單。

## 6. 刪除清單（observe 通過後）

fleet 私有（qwen30 scratch 目錄與 `fleet-hetero-clone/tools/`）：

- `queue-owner.sh`、`queue-owner-sup.sh`（含 `fleet-hetero-clone/tools/queue-owner/` 私有副本及其 test-qo-*）
- `pipe.sh`、`pipe2.sh`、`pipe3.sh`、`pipe4.sh`（私有版）、`pipe-queue.sh`、`repipe.sh`
- `refill.sh`（私有版；`tools/refill/` classify/replay 先檢查是否仍被 courier 引用，synthesis 刪除數以 fleet 席盤點為準）
- `sched.sh`（含 sched.log/sched.out 停寫）
- 連帶（synthesis「After upstream fixes」，由前置單或本計畫確認後跟刪）：`rewt`、`sweep-unpiped`、`cleanbr`、`reap-children`、`conflict-fix`、`premerge`
- 政策退役：`ca-auto.sh`、`merge-all-nogate`、`unified-gate`

封存規則：私有腳本目錄（qwen30 scratch）整體改名封存（如 `<dir>.retired-<date>`）而非逐檔刪除；未合併工作先推遠端或打 `archive/<branch>` tag（tier 1）。`test-qo-queue-owner` 等測試的斷言先移植進共用 suite（`scripts/lane-pipe/test/`）再刪。

repo 側不刪任何共用工具：lane-pipe 全目錄保留（它就是替代品）；`queue-owner.sh` 在狀態機併入 `dispatch-refill.sh` 後於 repo 內退役（實作時決定：保留薄轉發或刪除，刪除前先確認無外部 caller）。

## 7. 單位切分

| 單位 | 交付物 | Size |
|---|---|---|
| u1 | 共用補位水位：`dispatch-refill.sh --target N --once --dry-run` ＋ `refill-sweep.sh --gate-slots` 接線；queue-owner 狀態機（quota/ready/blocked/alert）併入；隔離測試＋負對照（水位不足、claim 冲突、無可派單三案例） | M |
| u2 | 修正迴圈契約：fix cap 2 持久計數＋跨家族 fallback（resolve-dispatch 解析）；pipe4 fix_round 改讀持久狀態；測試釘「第 3 輪前必升級」 | M |
| u3 | 重啟恢復對帳：崩潰點對帳（runs/pipe.result/starts.jsonl/git refs 三向對帳）＋租約 reconcile 測試；queue-owner-sup 退役路徑文件化 | S |
| u4 | 切換 runbook＋刪除清單準備（observe 通過後才執行刪除，刪除在 u5）：§5 步驟寫成可執行 checklist、observe 度量腳本（讀 usage ledger／starts.jsonl／pipe.result）、封存與回滾指令；fleet 席私有排程停開證據 | S |
| u5 | 刪除執行：observe 通過後刪私有清單、移植 test-qo 斷言、封存目錄、`git worktree prune`；INDEX/CHANGELOG 收尾 | S |

每單位一個可驗收交付物；測試一律隔離 fixture、stub 外部 Fleet，不觸碰真票真合併（沿用 refill-own-completion 計畫的測試紀律）。

## 8. M6 scope

```yaml
scope:
  - { id: lane-pipe-cutover-u1, repo: autopilot, paths: [scripts/dispatch-refill.sh, scripts/refill-sweep.sh, scripts/lane-pipe/queue-owner.sh, scripts/dispatch-refill.test.sh, scripts/tests/refill-adapter.test.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/refill-sweep.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh] }
  - { id: lane-pipe-cutover-u2, repo: autopilot, paths: [scripts/lane-pipe/pipe4.sh, scripts/lane-pipe/test/pipe.sh, scripts/ticket-run.sh, scripts/lib/lane-event.js, platforms/codex/plugin/scripts/lane-pipe/pipe4.sh, platforms/codex/plugin/scripts/lane-pipe/test/pipe.sh, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/scripts/lib/lane-event.js] }
  - { id: lane-pipe-cutover-u3, repo: autopilot, paths: [scripts/dispatch-refill.sh, scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/queue-owner-sup.sh, scripts/lane-pipe/test/owner.sh, scripts/refill-claim.sh, scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner-sup.sh, platforms/codex/plugin/scripts/lane-pipe/test/owner.sh, platforms/codex/plugin/scripts/refill-claim.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh] }
  - { id: lane-pipe-cutover-u4, repo: autopilot, paths: [project/plans/2026-12-19-lane-pipe-cutover.md, scripts/lane-pipe/README.md, scripts/lane-pipe/observe.sh, platforms/codex/plugin/scripts/lane-pipe/README.md, platforms/codex/plugin/scripts/lane-pipe/observe.sh, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
  - { id: lane-pipe-cutover-u5, repo: autopilot, paths: [scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/queue-owner-sup.sh, scripts/lane-pipe/test/owner.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner-sup.sh, platforms/codex/plugin/scripts/lane-pipe/test/owner.sh, CHANGELOG.md, project/projects/INDEX.md] }
```

（鏡像配對以 `scripts/sync-codex-plugin-skills.sh` 為準：`tests/` 目錄與 `*.test.js`／`*.test.sh`／`*.test.mjs` 一律不進 codex 套件（PM 01M7XRRV），故 u1 新增的 `scripts/dispatch-refill.test.sh` 與既有 `scripts/tests/refill-adapter.test.sh` 沒有鏡像檔、不列入鏡像 paths；u2–u5 涉及鏡像的腳本（`pipe4.sh`、`ticket-run.sh`、`queue-owner*.sh`、`test/owner.sh`、`refill-claim.sh`、`dispatch-hetero.sh`、`dispatch-refill.sh`、`refill-sweep.sh`、`lane-pipe/README.md`）都已在本 scope 各單的鏡像 paths 內（含 u4 新增的 `observe.sh`，若實作最終改走 README 內嵌指令而非獨立腳本，該路徑隨之移除）；實作前仍以 sync 腳本的實際配對為準。）

## 9. 前置

- **01MA5P31X7（收尾契約）**：committed tip 保留、child 租約持久化、pre-commit 拒收 build 目錄、completion 佇列補列掃描。本計畫 §4 的對帳路徑、§2 的補位正確性、u3 全部依賴它；未合併前本計畫只審文件不动工。
- **01MA5N8HHN（lane-launch kimi 引擎）**：engine registry 完備（kimi filed ＋ qwen/terra/astra/grok/glm），第二席才能零編輯跑每個引擎；u4 的 24 小時切換依賴它。
- 兩者合併後才實作 u1–u5；u1/u2 可平行開工（不同檔），u3 依賴 u1 的 owner 形態，u4/u5 順序執行。