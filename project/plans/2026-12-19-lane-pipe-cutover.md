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

- **目標水位補位**：`dispatch-refill.sh` 只有事件觸發與 `--task` 單票，沒有「維持席上 N 條 active」語意；quota 狀態機在私有 `queue-owner.sh`。
- **修正家族升級**：`pipe4.sh:18` 以名稱 pattern 計數，不跨家族、不持久、升級無承接單。
- **重啟恢復**：中途 crash 後「接回哪一步」無文件化路徑，依賴前置 01MA5P31X7。
- **切換度量**：observe 窗口量什麼、門檻多少、在哪讀，未定義。

## 2. 補位做法：選 (C)

候選（synthesis「Split」）：(A) 合併後掛 hook 觸發；(B) courier 管租約、lane 釋放時補位；(C) 目標水位吸收進共用補位腳本。

**選 (C)：`dispatch-refill.sh --target N`（fable 形態）為主幹，吸收 neon 旗標面（`--slots --dry-run`）；astra 的 `--gate-slots` 只在 sweep 側讀閘門；不移植 queue-owner 的 watch 進程。**

- 理由：synthesis 共識「Extend existing; no new script families」；`refill-sweep.sh` 已由 courier timer 週期驅動、有單執行個體鎖（不輪詢的既有答案）；eligibility 已共用 `scripts/lib/dispatch-skip.js`。
- 不選 (A)：hook 是事件源不是水位控制器，漏發無對帳點（`dispatch-hetero.sh:3008-3013` 鏈式遞迴）。不選 (B)：改 courier 租約契約超出範圍（courier 寫入量是獨立例外單）。

契約（u1）：

- **單發**：`dispatch-refill.sh --target N [--slots S] [--dry-run]` 嚴格單發，無常駐、無 watch、無 sleep 迴圈；不提供 `--once`。每次啟動數 ≤ `min(max(0, N − active − reserved), S)`，`S` 缺省取 `max_start_per_round`。
- **單一准入**：所有自動補位入口（refill-sweep、finished-row hook `AUTOPILOT_AUTO_REFILL`、手動）一律走同一 `--target` 路徑，於 per-seat flock 內重算 active（六 signals + digest locks）與 reserved，再 claim 並持久化預留（reserved 寫入 census 列，啟動或釋放後清除）。不經此路徑的舊 hook 在 u1 移除。
- **census 記錄**：每輪寫 `<state>/refill-census.jsonl` {at,seat,target,active,reserved,eligible,cap,started,reason}；`refill-sweep-starts.jsonl` 沿用。無 eligible 時 started=0 合法。
- `refill-sweep.sh` 加 `--gate-slots`，水位來源改為 `fleet task list --assignee <seat>`。
- queue-owner 的 quota/ready/blocked/alert 併入；repo 的 `queue-owner.sh`、`queue-owner-sup.sh` **切換時不啟動**：u1 改為 hard-fail stub（rc=2、指向 `--target`），u5 驗無 caller 後刪除；不做轉發。
- 測試（u1）：`target-last-slot-race-timer-vs-hook`（兩入口同搶最後一格 → active ≤ N）、`target-slots-min-semantics`、`target-no-resident`（無殘留進程）、`target-claim-conflict`、`target-no-eligible`、`target-below-target`、`qo-stub-hard-fails`；test-qo 既有斷言移植進 `scripts/tests/dispatch-refill.test.sh`（owner.sh 只留 stub 斷言）。

## 3. 審查與修正迴圈

**唯一權威**：`scripts/ticket-run.sh --from-branch` 是 post-implement review/gate/fix 的唯一實作，持有持久修復計數與跨家族 fallback。`pipe4.sh` 縮為薄 wrapper（regate/review/QC 步驟呼叫 ticket-run），移除 `fix_round()` 與 `OWNER_MODE` 分支；`after-run.sh` candidate 路徑已呼叫 `ticket-run.sh --from-branch`，即正式入口。

規則（u2）：

- **計數**：原始候選為第 0 輪（不算修復）；修復輪 1、2 允許；第 2 輪必須同時換審查者家族與 implementer 引擎；第 3 輪禁止預留。每票修復總上限 2，跨 class（`review`、`regate`、`conflict`）合計。
- **升級**：第 2 輪失敗、或無合格異家族 reviewer／implementer（`resolve-dispatch.sh` 解析，不寫死模型；`REVIEWERS` 為有序對）時，立即寫 typed `waiting_on=needs_review_escalation` 並停止重派；`dispatch-skip.js` 視該 waiting_on 為不可派（refill-sweep 與 `--target` 共用）。
- **持久**：計數存 run state（`--out`／`AUTOPILOT_DISPATCH_RUNS_DIR`），重啟不歸零；每輪新 worktree、新 SHA 新列、舊列 superseded；與 `completion-repair.js` 預留原子建檔對接（見 2026-12-19-refill-own-completion.md §3），不另建計數。
- 測試（u2）：`fixcap-three-candidates-then-escalate`（A、B、C 三候選，C 後禁 D）、`fixcap-round2-switches-family`、`fixcap-no-second-family-escalates`、`fixcap-count-survives-restart`、`fixcap-class-total-2`、`skip-needs-review-escalation`、`from-branch-integration`（以 `after-run.sh` 為入口，隔離整合，證明上限與 fallback 在正式路徑生效）。

## 4. 重啟恢復（u3）

依賴 **01MA5P31X7**：committed tip 保留、child 租約持久化（identity/epoch）。

1. **對帳先於租約處置**：重啟後先按 task/version 對帳 committed tip、未結 completion 列、持久化 child identity，再處置租約（`dispatch-refill.sh --target` 前置步驟，同一 per-seat flock）。四向來源：`STATE/runs/`、`pipe.result`、`refill-sweep-starts.jsonl`、git refs。
2. **共用占位謂詞**（`--target` 與租約回收同用，`dispatch-skip.js`）：有 committed tip 或未對帳 run 列的票占一格 active，不得新派 implement；唯一續跑是 completion 佇列對 `(task, SHA)` 的 review/gate/merge。標 blocked 仍占格，直到 typed `waiting_on` 釋放。只有「死亡 attempt 無 committed tip 且無存活 child」才可重新 acquire implement 租約。
3. **租約不憑 raw PID 判死**：以 child identity/epoch 驗證；不明或存活不奪取（沿用 `refill-claim.sh`）；確認死亡才 archive 再 acquire。
4. **續跑呼叫點**：`refill-sweep.sh` 每輪先呼叫 completion runner（01MA5P31X7 的補列掃描）→ `ticket-run.sh --from-branch` 處理未結 `(task, SHA)`；再跑 `--target` 補位。
5. **queue-owner-sup 退役**：watch 死亡的補丁不再需要；下輪 timer sweep 自然接回。退役路徑寫在 `scripts/lane-pipe/README.md`。
- 測試（u3）：`recover-commit-before-completion-row`（commit 後、補列前崩潰：不重派 implement，接回一次）、`recover-blocked-keeps-slot`、`recover-no-tip-reacquires`、`recover-live-child-not-seized`、`recover-reconcile-before-archive`。

## 5. 切換步驟（u4 交付 runbook，操作閘不屬單位）

1. **前置合併**：01MA5P31X7、01MA5N8HHN；u1–u4 已合併。
2. **停私有排程（開共用前的強制閘）**：停 `sched.sh`、`refill.sh`、私有 `queue-owner*`、`pipe.sh`、`pipe2.sh`、`pipe3.sh`、`pipe4.sh`、`pipe-queue.sh`、`repipe.sh`（清單與 §6 私有刪除集一致）及其 timer/cron；drain 或終止在途私有 pipe 子進程；驗證上列進程數 0、`sched.log` 位元組不再增長；私有目錄改名封存；之後才啟用共用 sweep／`--target`。repo `queue-owner*.sh` 不啟動。
3. **24 小時含一次不排空重啟**：全程只跑共用路徑；重啟演練＝在候選 commit 已存在、合併前，殺掉一條在途 pipe 並重啟席位，不先 drain；記錄重啟前後 task、SHA、child identity。
4. **Go/No-Go 表**（單一來源；任一 No-Go 即回滾）：

| 指標 | 讀取來源 | 門檻 |
|---|---|---|
| 呼叫數／token 中位數 | usage ledger（`AUTOPILOT_DISPATCH_RUNS_DIR`） | ≤ 基準 14 次、465 萬（量法見 01M9JRP5TH85W6NATP2DBSAT2N） |
| 超額 | `refill-census.jsonl` | max(active+reserved) ≤ target；零超額 |
| 補位收斂 | census | eligible>0 且 active+reserved<target 時，當輪或下一輪 started≥1（滯後 ≤1 輪）；eligible=0 時 started=0 合法 |
| redispatch_count | starts.jsonl、runs、`pipe.result` | = 0（同票同 version 不二次 implement） |
| orphan_count | git refs 對 completion 佇列 | = 0 |
| dual_run_process_count | process/timer 稽核 + `sched.log` delta | = 0、delta = 0 |
| 修復迴圈 | `pipe.result`、run state | 修復輪 >2 為 0；cap 到達皆有 escalation；escalation 後重派 0 |
| 重啟對帳 | 同上 | matched_rows == injected_crash_count ≥ 1，且 implement 重派 0 |
| 讀回 | repo-residue-sweep 輸出 | needs_human = 0、自動結掉率 ≥ 80% |

   樣本下限：窗口內合併／終態單 ≥ 5，否則不判 go（延長窗口）；分母為合併單數；無樣本的列視為 No-Go。
5. **判 go**：表內全數通過才執行 u5；否則回滾。
6. **回滾順序**：(a) 凍結該席共用 timer 與 hook 的新准入（census 無待啟動 reserved）；(b) 對帳並交接在途工作（§4）；(c) 驗證共用排程進程與 timer 為 0；(d) 才還原封存目錄、重啟私有排程。雙向互斥（共用停＝私有起之前、私有起之後共用不得啟動）的 live 證據只在 24h 操作閘收集；u4 僅以 fixture 謂詞測試（`runbook-rollback-mutual-exclusion`，含違反順序須判 No-Go 的負對照）。
- 測試（u4，`scripts/lane-pipe/test/runbook.sh`）：表內各 jq/讀取謂詞對 fixture 跑，含負對照（造一筆超額、一筆 redispatch、空樣本，皆須判 No-Go）。

## 6. 刪除清單（observe 通過後，u5 與操作閘）

- **repo 內（u5）**：`scripts/lane-pipe/queue-owner.sh`、`queue-owner-sup.sh`、`test/owner.sh`（含 codex 鏡像）；同步改 `install.sh` drift 檢查、`README.md`、`docs/scripts-inventory.md`、`docs/dev/scripts-index.md`；先驗無 caller。
- **autopilot repo 外**（`fleet-hetero-clone/tools/`、qwen30 scratch）：不在本 M6 scope；刪除另開 fleet 單、各自 scope，且須先完成 courier 與所有席的 caller 稽核（`tools/refill/` classify/replay 是否仍被引用）才可刪任何路徑。集合：`queue-owner*`（含 `tools/queue-owner/` 與 test-qo-*）、`pipe*.sh`、`pipe-queue.sh`、`repipe.sh`、`refill.sh`、`sched.sh`、連帶 `rewt`、`sweep-unpiped`、`cleanbr`、`reap-children`、`conflict-fix`、`premerge`、政策退役 `ca-auto.sh`、`merge-all-nogate`、`unified-gate`。
- 封存為非 repo 操作：整體改名 `<dir>.retired-<date>`（切換步驟 2 已做）；未合併工作先推遠端或打 `archive/<branch>` tag。

## 7. 單位切分

| 單位 | 交付物 | Size | 依賴 |
|---|---|---|---|
| u1 | §2：`--target` 單一准入、census 記錄、`--gate-slots`、queue-owner stub、test-qo 斷言移植 | M | 前置 |
| u2 | §3：ticket-run 持久 fix cap＋跨家族＋escalation skip；pipe4 縮 wrapper；整合測試 | M | 前置 |
| u3 | §4：對帳＋占位謂詞＋續跑呼叫點＋退役文件 | M | u1、u2 |
| u4 | §5：runbook（README）＋ `test/runbook.sh` 謂詞測試；純 repo 交付 | S | u1、u2、u3 |
| u5 | §6 repo 內退役＋文件／INDEX/CHANGELOG 收尾 | S | u4 合併＋24h 操作閘通過 |

每單位一個可驗收交付物；測試隔離 fixture、stub 外部 Fleet，不觸真票真合併。

## 8. M6 scope

```yaml
scope:
  - { id: lane-pipe-cutover-u1, repo: autopilot, paths: [scripts/dispatch-refill.sh, scripts/dispatch-hetero.sh, scripts/refill-sweep.sh, scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/queue-owner-sup.sh, scripts/lane-pipe/test/owner.sh, scripts/tests/dispatch-refill.test.sh, scripts/tests/refill-sweep.test.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/refill-sweep.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner-sup.sh, platforms/codex/plugin/scripts/lane-pipe/test/owner.sh] }
  - { id: lane-pipe-cutover-u2, repo: autopilot, paths: [scripts/ticket-run.sh, scripts/lane-pipe/pipe4.sh, scripts/lane-pipe/after-run.sh, scripts/lane-pipe/test/pipe.sh, scripts/lib/dispatch-skip.js, scripts/lib/dispatch-skip.test.js, scripts/tests/ticket-run-fixcap.test.sh, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/scripts/lane-pipe/pipe4.sh, platforms/codex/plugin/scripts/lane-pipe/after-run.sh, platforms/codex/plugin/scripts/lane-pipe/test/pipe.sh, platforms/codex/plugin/scripts/lib/dispatch-skip.js] }
  - { id: lane-pipe-cutover-u3, repo: autopilot, paths: [scripts/dispatch-refill.sh, scripts/refill-sweep.sh, scripts/refill-claim.sh, scripts/lib/dispatch-skip.js, scripts/lib/dispatch-skip.test.js, scripts/lane-pipe/README.md, scripts/tests/refill-claim-mustfix.test.sh, scripts/tests/lane-pipe-recover.test.sh, platforms/codex/plugin/scripts/dispatch-refill.sh, platforms/codex/plugin/scripts/refill-sweep.sh, platforms/codex/plugin/scripts/refill-claim.sh, platforms/codex/plugin/scripts/lib/dispatch-skip.js, platforms/codex/plugin/scripts/lane-pipe/README.md] }
  - { id: lane-pipe-cutover-u4, repo: autopilot, paths: [scripts/lane-pipe/README.md, scripts/lane-pipe/test/runbook.sh, platforms/codex/plugin/scripts/lane-pipe/README.md, platforms/codex/plugin/scripts/lane-pipe/test/runbook.sh] }
  - { id: lane-pipe-cutover-u5, repo: autopilot, paths: [scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/queue-owner-sup.sh, scripts/lane-pipe/test/owner.sh, scripts/lane-pipe/install.sh, scripts/lane-pipe/test/install.sh, scripts/lane-pipe/README.md, docs/scripts-inventory.md, docs/dev/scripts-index.md, CHANGELOG.md, project/projects/INDEX.md, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner-sup.sh, platforms/codex/plugin/scripts/lane-pipe/test/owner.sh, platforms/codex/plugin/scripts/lane-pipe/install.sh, platforms/codex/plugin/scripts/lane-pipe/test/install.sh, platforms/codex/plugin/scripts/lane-pipe/README.md] }
```

（鏡像以 `scripts/sync-codex-plugin-skills.sh` 為準：`tests/` 目錄與 `*.test.js`／`*.test.sh` 不進 codex 套件（PM 01M7XRRV），故 `scripts/tests/*`、`dispatch-skip.test.js` 無鏡像；`test/*.sh`（lane-pipe 內）與腳本本體有鏡像，已列。fleet repo 與 qwen30 不在 scope。實作前仍以 sync 腳本實際配對核對。）

## 9. 前置與依賴

- **01MA5P31X7（收尾契約）**：committed tip 保留、child 租約（identity/epoch）持久化、pre-commit 拒收 build 目錄、completion 佇列補列掃描。§4 與 u3 依賴；未合併前本計畫只審文件不動工。
- **01MA5N8HHN（lane-launch kimi 引擎）**：engine registry 完備，第二席才能零編輯跑每個引擎；24h 切換依賴。
- **DAG**：前置 → u1 ∥ u2 → u3（依 u1、u2）→ u4（依 u1、u2、u3）→ 24h 操作閘（第二席切換、停止證據、封存，記在 fleet 單，不屬 u4）→ u5。24h 操作閘須在 u1–u4 全部合併後才開始收集第二席停止與互斥證據。
