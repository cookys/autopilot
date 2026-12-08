# 派工路徑自帶收尾與審查收據（01M9BD3C4R）

Fleet-Task: 01M9BD3C4R8MSM7APD6ZWPYW6W
狀態：計畫，待 astra 與 neon 各審一輪。
來源：
- PM 01M9BD3C4R（本單）
- PM 01M9BD51D9（單席與機隊分層）
- PM 01M9BDXCT4（派前能力檢查）
- PM 01M9BHCC0W、01M9BHESRG（收尾預設刪已併入的本地分支、文件與行為一致、派前檢查清單）
- 事實依據 FINISH-HISTORY-REPORT.md（25c61bb3f7）

## 0. Context / thesis

收尾和審查收據今天都靠席位記得叫 finish-flow。實際數據：本席 7 天裡 dispatch_hetero 呼叫 153 次，finish-flow 呼叫 0 次。所以這兩件事要直接寫進 dispatch-hetero 和合併入口。

現況，以 25c61bb3f7 的 file:line 為準：

- **每輪留下的東西**
  - dispatch-hetero 每輪開一條分支和一個 worktree：`scripts/dispatch-hetero.sh:6129`、`:6133`。
  - worktree 只有在「成功、乾淨、有新 commit」時才移除（`:8839`–`:8871`）；分支一律留著。
  - verify_fail、dirty、no-op、detach 這幾種情況，worktree 也留著（`:8928`、`:9135`）。
- **刪分支**
  - 2fbaf1afc2 起刪分支改成 opt-in。
  - finish-flow 印出的 close-session 指令沒有帶這個 opt-in（`skills/finish-flow/SKILL.md:63`）。
- **定時清理**
  - 只有 SessionStart 的 residue-auto-reap（`hooks/hooks.json:64`），而且它不刪分支。
  - 沒有任何 timer 或 cron 呼叫 reaper。
- **合併入口**
  - `.githooks/pre-merge-commit:46` 只對新機制（M6）查收據。
  - 一般 M 單的分支沒有收據也能合併。

## 0.5 既有計畫盤點

- **盤點範圍：** 只看 autopilot repo。
  - 盤點對象：`project/plans/`，以及收尾和收據相關的零件：`scripts/repo-residue-sweep.js`、`scripts/reap-dispatch-branches.sh`、`scripts/reap-dispatch-worktrees.sh`、`scripts/scratch-closeout.sh`、`hooks/residue-auto-reap.js`、`skills/finish-flow/SKILL.md:63`、`.githooks/pre-merge-commit`、`scripts/check-phase-review-receipt.js`。
  - 沒有找到進行中、處理同一件事的計畫；`project/plans/` 的命中都是已結案的舊計畫，主題不同。
- **重疊群組：**
  - (a) 收尾：repo-residue-sweep 的 close-session/auto，以及兩支 reap-dispatch 腳本。本計畫的 dispatch-closeout.js 只處理 residue.json 記錄裡的項目，等於是「每輪精確收尾」；sweep 保留，負責兜底舊殘留。
  - (b) 收據：check-phase-review-receipt.js 是唯一的驗證器。本計畫不另寫一份，只在合併入口多加一個呼叫點。
- **要退役的零件：** finish-flow 裡「派工分支收尾要手動跑 close-session」那段（`skills/finish-flow/SKILL.md:63`）改成「已自動，只有 residue.json 寫 kept 時才要手動處理」。reaper 和 sweep 都不退役。

## 1. Problem

殘留每天累積。本 repo 已累積 27 個 worktree，分支盤點表裡有 (d) 類 12 條。M 單合併時，也沒有機器證明它被審過。

## 2. KRs

- **KR1（XS 單，兩個觀察時點）**
  - (a) 派工結束時，結果 JSON 為 `worktree.kept=false`、`branch.state=awaiting_merge`，per-run 記錄檔已存在。
  - (b) 這張單經真正的合併入口（land-branch.js 或 `git merge --no-ff`）併入整合分支後，post-merge 收尾執行完，同一份記錄改為 `zero_residue=true`；以派工前為基準，`git worktree list` 與 `git branch --list` 的差都是 0。
  - 不接受 sealed no-op（`dispatcher_called=false`）當成 KR1 的證據。
- **KR2（M 單）**：同一個派出的 tip，經真的 land-branch.js 各跑一次：
  - 沒有收據 → 被擋（附 stderr）；
  - 附上通過的收據 → 放行。
  - 另外跑一次 fast-forward 推送，pre-push 必須擋下。
- **KR3**：agy 派一張需要 worker 跑 shell 的單，在建立 worktree 前就 exit 6，訊息點名 shell。agy 派一張只需改檔的單，照常成功。
- **KR4**：事先列出目標主機清單（hangar 盤點上每台主機的每個 autopilot 安裝）。每台各自讀回一次，確認合併 sha 前 16 碼；若有新 hook 檔，也確認 `install-hooks.sh` 的 bridge 已建好。缺一台、或任何一台 sha 對不上，KR4 都不算完成。

## 2.5 Global Constraints

- 遠端分支永遠不刪（land-branch.js 既有的 remote-prune 不經本計畫的路徑呼叫）。
- 本地分支只在以下全部成立時才刪，用 compare-and-delete（`git update-ref -d refs/heads/<b> <記錄的 tip>`）：
  - 是本輪記錄擁有的分支；
  - 現在的 tip 等於記錄的 tip；
  - tip 是整合 ref 的祖先；
  - 沒有任何 worktree checkout 它。
  - 一律不用 `-D`，也不用 `worktree remove --force`。
- 永不刪：develop、main、master、`release/*`、目前的 HEAD 分支、`origin/HEAD` 指向的分支、`--integration-ref` 本身。
- dirty worktree、還沒到期的 retention lease、`--reuse-worktree`、detach 移交出去的 worktree：一律保留，寫進記錄並註明原因。
- **預設就刪**（PM 01M9BHCC0W 第 1 點、01M9BHESRG）：派工收尾時，本地分支的 tip 已是整合分支的祖先，就刪，不需要 opt-in。遠端分支和主幹類分支（上一條的名單）一律不刪。這是 PM 在本單把 2fbaf1afc2（11-11）改成 opt-in 的預設改回來；本計畫不讀 `residue.delete_branches`（那是 sweep 的開關，維持原樣），文件裡寫明。
- **說到做到**（PM 01M9BHCC0W 第 2 點）：
  - finish-flow 印出的指令和文件，要跟實際行為一致：寫「會刪」的就真的刪。
  - 保留下來的項目逐條列出原因（dirty、lease、未併入、tip 被移動、有 live pid、受保護名），exit code 非零或在輸出明確印 `kept=<N>`。不准有保留項目卻安靜回 0。
  - `skills/finish-flow/SKILL.md:63` 的 close-session 指令和 `repo-residue-sweep.js close-session` 的預設一起改，兩邊各加一個測試斷言對方的說法。
- **單人使用路徑的預設**：放到「單席與機隊分層」一節一起裁定；裁定前，單人使用路徑的行為不變。
- 收尾和閘門自己出錯時（逾時、node 崩潰、讀不到 ledger），一律放行並留一行 log。只有「確定是 M、而且確定沒有有效收據」才擋。這兩種情況用不同的 exit code 區分。
- hook 不連 hub：新的檢查不呼叫 `new-mechanism-gate.js` 的 fleetRun/notifyPatrol，也不呼叫 `fleet task show`。用錄製 fleet 呼叫的 stub 測試，期望次數為 0。
- 從 git hook 呼叫時，先清掉 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_COMMON_DIR`（比照 new-mechanism-gate.js:55）。
- 測試用沙箱 HOME 和暫存 repo，只用 Node ≥ 20 的內建模組。

## 2.6 Change-policy decisions

- **Compatibility impact**：internal-only。
  - 結果 JSON 新增欄位，舊欄位不變；verify_failed 仍是 exit 3，一般 no-op 仍是 exit 1。
  - 新增 exit 6（能力不符），在建立 worktree 前回報。
  - INT/TERM 不再強刪：從「強刪」改為「保留並記錄」，這是更安全的方向。
- **Dependency decision**：existing。沿用 reap-dispatch-branches.sh 的 exact-tip 刪除、worktree-reap.sh 的 flock 與 live-pid 檢查、check-phase-review-receipt.js Mode A、runner-binary.js、install-hooks.sh 的 bridge。

## 3. File-structure map

| 檔案 | 責任 |
|---|---|
| `scripts/dispatch-hetero.sh` | (1) `abort_dispatch` 的 unmanaged 分支改成不用 `--force`、不用 `-D`：保留 worktree 和 ref，寫記錄。(2) `closeout()` 在 `emit()` **之前**執行，由擁有 worktree 的那個行程跑：inline 模式是本行程，detach 模式是 `detached_main`（以 `declare -f` 序列化）；父行程移交後跳過（比照 `_CONT_WO_PARENT_TRANSFERRED`）。EXIT trap 只做冪等補救。(3) 依 outcome 對照表決定去留：committed、verify_failed、question_suspected、engine_unavailable、failure、boundary_rejected、target_precommit_failed、sealed 或一般 no_op、detach_keep、lease、reuse。(4) 在選定 runner **之後**做能力檢查。 |
| `scripts/lib/dispatch-residue.js`（新） | 每輪一筆記錄，放在 `<git-common-dir>/autopilot/residue/<run-id>.json`，另有一份以 tip sha 為鍵的索引。欄位：run_id、branch、recorded_tip、worktree、size（取自 brief 的 Size:，3862 行既有的解析）、integration_ref、state、reasons、zero_residue。提供 `closeout --run <id>`，沿用 exact-tip、flock、live-pid、清 env 這幾項檢查。 |
| `.githooks/post-merge` 加 `hooks/git/post-merge` | 依 `ORIG_HEAD..HEAD` 新進的 commit 找出索引裡命中的記錄，呼叫 closeout。整合分支改讀記錄裡的 integration_ref，不再寫死 develop/main。fast-forward 也要處理（不要求 `HEAD^2`）。`hooks/git/post-merge` 要轉接到 `.githooks/post-merge`。 |
| `.githooks/commit-msg`（新）加 bridge | 有 `MERGE_HEAD` 時讀 `$1`（最終訊息）。被併入的 tip 若在索引裡記為 M（或沒有記錄但 trailer 寫 `Size: M`），就要求 `Review-Receipt:`。 |
| `scripts/land-branch.js` | 落地入口在 `merge --no-commit` 之後、`commit -F` 之前，用同一個函式驗收據。 |
| `.githooks/pre-push` | fast-forward 的後備檢查：推上整合分支的新 commit 若含索引記為 M 的 tip、又沒有帶收據的合併 commit，就擋。 |
| `scripts/lib/merge-receipt-check.js`（新） | 共用函式。`Review-Receipt: <ledger-dir>#<phase>@<phase-base-sha>`，用 Mode A 檢查被併入的 tip。exit 1 = 確定違規；其他錯誤 = 放行並留 log。 |
| `scripts/lib/runner-capabilities.json`（新）加 `runner-binary.js` 匯出 | 能力分 worker 端（shell、git、network）和 harness 端（wrapper-commit、tip-verify、prefetch）。每列附出處。`--needs` 只能增加需求，不能降低已知需求。 |
| `hooks/lib/brief-header-template.js` | brief 已有 Size:；加一行固定文字「refs 已由派工端備好，不要 git fetch」。 |
| `scripts/install-hooks.sh` | 加上 commit-msg 的 bridge。 |
| `scripts/repo-residue-sweep.js`、`skills/finish-flow/SKILL.md` | close-session 預設刪已併入的本地分支；保留項目逐條列原因，印 `kept=<N>` 並在 N>0 時回非零（§2.5「說到做到」）。 |
| `scripts/dispatch-precheck.js`（新，派前檢查清單） | 見 §5.5。在 dispatch-hetero 建 worktree 前跑，零 LLM、不連 hub。 |
| `scripts/lib/fleet-task-ref.js` 呼叫點（dispatch-hetero.sh:4152） | pm-check 只在機隊模式下強制。機隊模式的判定只看本機：有 `FLEET_SEAT` 環境變數或 courier socket，不連 hub。新設定鍵登錄到 `scripts/lib/config-keys.json` 和 `docs/guide/settings-reference.md`。機隊專屬程式沿用 `scripts/lib/fleet-*.js`，不另開 `scripts/fleet/`。 |

managed paths（`scripts/lib/managed-paths.json`）涵蓋 scripts 和 .githooks，所以合併時需要 M6 收據和 `Plan:` trailer。

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P0 | S | - | timeout 300 bash hooks/tests/dispatch-abort-preserve.test.sh | no | INT/TERM 改為保留並記錄（拿掉 force 和 -D） |
| P1 | M | P0 | timeout 600 bash hooks/tests/dispatch-closeout.test.sh | no | per-run 記錄、closeout()、outcome 對照表、post-merge 收尾 |
| P2 | S | - | timeout 120 node --test scripts/lib/runner-capabilities.test.js | no | 能力表、選定 runner 後的派前拒派、--prefetch-ref |
| P3 | M | P1 | timeout 300 bash hooks/tests/merge-receipt-gate.test.sh | no | commit-msg、land-branch、pre-push 三處收據檢查 |
| P4 | S | P1,P3 | timeout 120 bash hooks/tests/fleet-mode-local.test.sh | no | 單席與機隊判定只看本機；hook 的 fleet 呼叫數為 0 |
| P5 | S | - | timeout 300 bash hooks/tests/residue-sweep-closeout-default.test.sh | no | close-session 預設刪已併入本地分支、保留項目列原因與 kept 計數、finish-flow 文件一致 |
| P6 | S | - | timeout 120 node --test scripts/dispatch-precheck.test.js | no | 派前檢查清單（§5.5 四條，加附錄 D 的 Size→timeout） |
<!-- /phases -->

P0、P1、P2、P5、P6 同一批上線（PM 01M9BDXCT4、01M9BHCC0W）。P3 和 P4 等前一批上線後再開。

```yaml
scope:
  - { id: P0, repo: autopilot, paths: [scripts/dispatch-hetero.sh, hooks/tests/dispatch-abort-preserve.test.sh] }
  - { id: P1, repo: autopilot, paths: [scripts/dispatch-hetero.sh, scripts/lib/dispatch-residue.js, scripts/lib/dispatch-residue.test.js, .githooks/post-merge, hooks/git/post-merge, hooks/tests/dispatch-closeout.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/dispatch-residue.js] }
  - { id: P2, repo: autopilot, paths: [scripts/lib/runner-capabilities.json, scripts/lib/runner-capabilities.test.js, scripts/lib/runner-binary.js, scripts/dispatch-hetero.sh, hooks/lib/brief-header-template.js, platforms/codex/plugin/scripts/lib/runner-capabilities.json, platforms/codex/plugin/scripts/lib/runner-binary.js] }
  - { id: P3, repo: autopilot, paths: [.githooks/commit-msg, .githooks/pre-push, scripts/land-branch.js, scripts/lib/merge-receipt-check.js, scripts/install-hooks.sh, hooks/tests/merge-receipt-gate.test.sh] }
  - { id: P4, repo: autopilot, paths: [scripts/lib/fleet-task-ref.js, scripts/dispatch-hetero.sh, scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/config-keys.json, docs/guide/settings-reference.md, hooks/tests/fleet-mode-local.test.sh] }
  - { id: P5, repo: autopilot, paths: [scripts/repo-residue-sweep.js, skills/finish-flow/SKILL.md, platforms/codex/plugin/skills/finish-flow/SKILL.md, hooks/tests/residue-sweep-closeout-default.test.sh] }
  - { id: P6, repo: autopilot, paths: [scripts/dispatch-precheck.js, scripts/dispatch-precheck.test.js, scripts/dispatch-hetero.sh, docs/scripts-inventory.md, docs/dev/scripts-index.md, scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/config-keys.json] }
```

## 5. Test / validation

- **P0**：INT、TERM 各跑一次，worktree 裡放一個 untracked 檔，加一個沒合併的 commit。斷言檔案、ref 和記錄都還在。
- **P1**：
  - outcome 對照表每一列至少一個案例，另外再測以下狀況：
    - 父行程 TERM 時子行程仍在跑；
    - resume；
    - 尚未到期的 lease；
    - reuse；
    - tip 被移動過；
    - worktree 路徑被重用；
    - 受保護分支；
    - 遠端有同名 ref；
    - 有 live pid 的 worktree。
  - 負對照：tip 不是祖先就不能刪；tip 被移動過就不能刪。
- **P2**：
  - agy 加 shell 需求要 exit 6；codex 加 worker network 需求要 exit 6；agy 只改檔要成功（全部經 dispatch-hetero.sh 跑）。
  - 用 `--needs` 降低需求要被拒。
- **P3**：
  - 索引記為 M、但沒有 Size trailer → 擋；
  - 記為 M、但 trailer 把 size 寫低 → 擋；
  - 收據對應的是別的 tip → 擋；
  - 有效收據 → 放行；
  - ledger 讀不到或 validator 逾時 → 放行並留 log；
  - fast-forward 推送 → pre-push 擋。
- **P4**：裝好的 hook 加上錄製用的 fleet stub，涵蓋 Fix-of 路徑，以及有 courier 的單席環境；期望 fleet 呼叫數為 0。單席沒有 Fleet-Task 時，dispatch-hetero 照常派出。
- KR1 到 KR4 都用真的派工、真的合併、真的主機讀回來驗，由本席執行。

## 5.5 派前檢查清單（PM 01M9BHCC0W 第 4 點）

今天（12-09）實際碰到的派工摩擦，每條一行處置。檢查都在建 worktree 前做，失敗就印出處置指令，不讓派工跑到一半才死。

| 摩擦 | 處置 |
|---|---|
| mission enforce 模式下沒帶 campaign 就拒跑（`precondition_failed`） | 拒跑訊息直接印出兩條路：帶 `--campaign <id>`，或一般 backlog 工作加 `--no-campaign`；PM 01M9BBWQRG 結論頁已記這是最常見的摩擦 |
| 邊界檢查把同一個 repo 的任何 ref 變動都算成「主 checkout 被改」，派工期間在別的 worktree 合併或推送，這一輪就作廢（今天兩輪 boundary_rejected） | 邊界檢查只看派工來源 checkout 自己的 HEAD 和 index，以及派工分支本身；其他 worktree 的 ref 變動只記 log 不作廢。改之前，派前檢查先警告「同 repo 有其他 worktree 正在動 ref 時本輪會作廢」 |
| pre-merge-commit 看不到 `git merge -F` 的訊息，帶了 `Plan:` trailer 還是被擋 | 收據檢查改在 commit-msg 讀最終訊息（§3 已列）；在那之前，文件寫明替代做法：`merge --no-commit` 再 `commit -F` |
| M6 的 no_plan 要到推送才擋（seat-closeout-counts 審了四輪才發現） | 派前檢查：改動路徑落在 managed paths 的新機制、又找不到含它的 scope 計畫檔，就在派工時（以及第一次派審查時）提醒作者缺計畫檔；只提醒不擋 |

## 6. Risks + inversion

- 誤刪：compare-and-delete，只動本輪擁有的項目，必做負對照。
- 收尾卡住派工或合併：一律放行並留 log，加 timeout，用不同 exit code 區分。
- 能力表過時：每列附出處；拒派訊息寫出要改哪一列。
- 繞過合併入口（手動 commit、cherry-pick）：pre-push 做後備；仍會漏掉的情況列為已知缺口，在 KR2 的驗收裡量測。

## 單席與機隊分層（PM 01M9BD51D9）

| 部件 | 機隊才用 | 單席才用 | 共用 |
|---|---|---|---|
| closeout()、residue.json、zero_residue | | | ✓ |
| post-merge 收尾 | | | ✓ |
| 派前能力檢查與 runner-capabilities.json | | | ✓ |
| 合併入口收據檢查（Size trailer） | | | ✓（單席沒有 Fleet-Task 時，Size 由合併樣板詢問） |
| Fleet-Task 強制（pm-check）；hub 回寫 residue 摘要 | ✓ | | |
| seat.ap_usage_day 統計（01M9BD3RJ1） | ✓ | | |

**對操作員單席使用的影響**
- 每輪會自動收尾，結果寫在看得到的 residue.json；未合併的工作不會被刪。
- M 單合併時要附收據；合併樣板會提示要跑的指令，不需要 hub 或 fleet。

**建議：同一個 repo，分層放。** 不拆成兩個 plugin，也不另開 repo。
- 理由：共用部分超過八成；拆開的話，dispatch-hetero 要維護兩份。
- 機隊專屬的程式沿用 `scripts/lib/fleet-*.js`；機隊模式只靠本機判定，沒啟用時整段跳過，留一行 log。

## 7. Out of scope

- 刪遠端分支。
- 清理既有的 27 個 worktree 和 (d) 類分支（由盤點單 01M9B83S6S 處理）。
- hosted CI。
- 改 reviewer prompt。

## 8. Open questions

無。

## 附錄 A：wrapper 加上的限制（PM 01M9BER2FK (c)）

| 限制 | 理由 | 加入日期（commit） | 現在還有效嗎 |
|---|---|---|---|
| worker 的 git 禁遠端協定（`protocol.*.allow=never`，`build_hands_git_env`） | worker 不得自行 fetch/push，避免動到遠端與共用分支 | 2026-09-13（1fc75543d7） | 有效，保留（01M9BER2FK (a)）。實測：astra `git ls-remote` rc128「transport 'ssh' not allowed」 |
| agy 只改檔指令（`agy_edit_only_directive`，禁 shell 與 git） | agy 早期版本長指令轉背景後回合先結束，改檔沒存 | 2026-09-02（fa9b4a64d9） | 已改：預設允許前景 shell 與本地 git，只改檔改成 `--agy-edit-only` 才加（PM 01M9BFCFM3，develop 852fdd8dee） |
| codex 用受管 Codex home + bwrap 沙盒 | 不讓 worker 讀到真實設定與憑證 | 2026-11-09（86cd7ea8e0） | 有效 |
| worker git 不讀全域設定（`GIT_CONFIG_GLOBAL=/dev/null`） | 隔離操作員的全域 git 設定與 hook | 2026-11-27（ecc7f5f21a） | 有效 |
| Strix 量測窗等待（`strix-bench-window`） | 量測期間不讓派工搶資源 | 2026-12-03（8316b38e82） | 範圍過寬，01M9BB6PEJ 改成只對用 Strix 的派工生效 |

## 附錄 B：runner 能力實測（PM 01M9BEPR78，經 dispatch-hetero 實跑，同主機）

| runner | shell | 本地 git | 遠端 git | 出處 |
|---|---|---|---|---|
| codex（astra） | 有（echo rc0） | 有（status rc0） | 無，wrapper 擋（見附錄 A 第 1 列） | probe/cap-astra c16dbd852b |
| agy（neon），帶只改檔指令 | 0 次（指令禁止） | 0 次（指令禁止） | 同上 | probe/cap-neon 65efa2461c |
| agy（neon），拿掉指令 | 有，4/4（跑 node 測試） | 有，4/4（自己 commit） | 同上 | probe/agy-shell-1..5；之後三條真實重套與 bl-0452 修正也由 neon 自跑測試並 commit |

`runner-capabilities.json` 只填這張表的實測值，不抄其他席的回報。

## 附錄 C：分支刪除預設的來源

- 2fbaf1afc2（2026-11-11）把 ordinary reap、automatic reap 和 close-session 刪分支改成 opt-in。
- 源頭是 PM 一則訊息（前綴 01M74DH2FF），內文與理由查不到（PM 01M9BHESRG 已查任務庫、封存、pm repo 歷史與 go 紀錄）。
- PM 在本單把預設改回：派工收尾預設刪已併入的本地分支（§2.5）。

## 附錄 D：依 Size 給 timeout，派前能力表的牆鐘列（PM 01M9BJS2R1）

- 事實：dispatch-hetero 預設 `TIMEOUT="9m"`（`scripts/dispatch-hetero.sh:565`，84ee72f0f5，2026-06-11），所有 runner 共用；預設 effort=low。bl-0452 重套時 neon 跑了 540 秒，剛好撞上 9 分鐘上限，靠 wrapper 存下的候選 commit 才救回來。
- 誰定的：9m 是 84ee72f0f5 首版 dispatch-hetero（v2.15.0，作者 cookys，Claude Fable 5 協作）帶進來的預設。commit 訊息沒寫 9m 的理由，之後也沒有任何 commit 依單的大小調整過（`git log -S 'TIMEOUT="9m"'` 只有這一筆）。
- 規則（P6 派前檢查清單加第五條）：

| brief 的 Size | 預設 `--timeout` | effort | neon（agy） |
|---|---|---|---|
| XS | 9m | low | 可派 |
| S | 20m | high | 可派 |
| M | 45m | high | 不派 neon，或者先拆成 S |
| L 以上 | 不直接派，先拆單 | - | - |

- 沒帶 `--timeout` 而 Size 大於 XS 時，dispatch-precheck 印警告，並且自動套用上表的值，不會靜默用 9m。
- wrapper 存候選 commit 只當保底，不算數：撞到 timeout 一律記為 timed_out，要重新審查，不能當成交件。

## Review log

- R0 作者：autopilot--claude（opus）。
- R1（6517d85e80）：astra 判 NOT-READY（2 Critical、7 Major），neon 判 NOT-READY（5 Critical、多條 Major、1 Minor）。全部 accept-and-fold 進本版：
  - INT/TERM 強刪 → 新增 P0；
  - pre-merge-commit 讀不到合併訊息、fast-forward 會跳過 → 改用 commit-msg、land-branch、pre-push 三處檢查；
  - KR1 的觀察時點 → 拆成兩個時點；
  - detach、lease、reuse 的擁有權 → outcome 對照表；
  - 刪除時的擁有權 → exact-tip compare-and-delete；
  - size 和收據要有本機查表 → per-run 索引，加上 Review-Receipt 語法；
  - hook 連 hub → 測試期望呼叫數為 0；
  - pm-check 擋住單席 → 機隊模式本機判定；
  - KR4 → 主機清單逐台讀回；
  - brief 範本的實際檔案、install-hooks 的 bridge、M6 managed paths → 都寫進 §3。
