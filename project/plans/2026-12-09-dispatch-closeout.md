# 派工路徑自帶收尾與審查收據（01M9BD3C4R）

Fleet-Task: 01M9BD3C4R8MSM7APD6ZWPYW6W
狀態：計畫，待 astra 與 neon 各審一輪。
來源：
- PM 01M9BD3C4R（本單）
- PM 01M9BD51D9（單席與機隊分層）
- PM 01M9BDXCT4（派前能力檢查）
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

- **KR1**：真跑一張 XS 單，派工前後 `git worktree list` 和 `git branch --list` 的差都是 0，結果 JSON 的 `zero_residue=true`，`residue_file` 存在。
- **KR2**：真跑一張 M 單：
  - 合併訊息沒有 `Review-Receipt:` 時，被 pre-merge-commit 擋下（附 stderr）；
  - 附上通過的收據後放行。
- **KR3**（拒派負對照）：用 agy runner 派一張需要 shell 的單，在開 worktree 之前就 exit 6，stderr 寫 `capability_missing: agy lacks shell`。
- **KR4**：每台主機都 live pin 到合併 sha，各附 sha16。

## 2.5 Global Constraints

- 遠端分支永遠不刪。
- 本地分支只在 tip 是整合分支的祖先時，才用 `git branch -d` 刪；不用 `-D`。
- 主幹分支（develop、main、master、`release/*`）永遠不刪。
- dirty 的 worktree 保留，寫進 residue.json。
- 收尾和閘門自己出錯時，一律放行並留一行 log；只有「確定是 M 而且確定沒有收據」才擋。
- hook 不連 hub，只讀本機檔案。
- 測試用沙箱 HOME 和暫存 repo，不碰 live 設定。
- Node ≥ 20，只用內建模組。

## 2.6 Change-policy decisions

- **Compatibility impact**：internal-only。
  - dispatch-hetero 的結果 JSON 新增兩個欄位，不改舊欄位。
  - 新增的 exit 6 只在 runner 能力不符時出現；舊呼叫端原本就會在那種情況失敗，只是現在提早。
- **Dependency decision**：existing，沿用 `check-phase-review-receipt.js`、`runner-binary.js` 和 `.githooks/`。

## 3. File-structure map

| 檔案 | 責任 |
|---|---|
| `scripts/dispatch-hetero.sh` | 新增 `closeout()`，結束時和 EXIT trap 都會呼叫；寫 `<run-dir>/residue.json`；新增 `--needs`、`--size`、`--prefetch-ref`、`--integration-ref` |
| `scripts/dispatch-closeout.js`（新） | 依 residue.json 做收尾，只動記錄中的分支和 worktree；刪之前再確認一次祖先關係 |
| `.githooks/post-merge`（新或延伸） | 合併後，依合併進來的 tip 找出對應的 residue.json 並呼叫 closeout |
| `.githooks/pre-merge-commit` | 合併訊息有 `Size: M`（或更大）時，要求 `Review-Receipt:`，再交給 check-phase-review-receipt 檢查 |
| `scripts/lib/runner-capabilities.json`（新） | 能力表的單一來源：每個 runner 的 `network`、`shell`、`git`，可依 engine 覆寫；每列附出處 |
| `scripts/lib/runner-binary.js` | 匯出能力表；topology 解析器讀同一份 |
| brief 範本（dispatch-hetero 內建） | 由派工端自動填 `Size:`，並寫明「refs 已備好，不要 git fetch」 |
| `scripts/fleet/`（新目錄） | 機隊專屬功能，例如回寫 hub 的 residue 摘要；只在 `AUTOPILOT_FLEET=1` 或偵測到 courier 時啟用 |

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | M | - | timeout 300 bash hooks/tests/dispatch-closeout.test.sh | no | closeout()、residue.json、dispatch-closeout.js、post-merge 收尾 |
| P2 | S | - | timeout 120 node --test scripts/lib/runner-capabilities.test.js | no | 能力表加上派前拒派（exit 6）、--prefetch-ref |
| P3 | S | P1 | timeout 300 bash hooks/tests/pre-merge-receipt-size.test.sh | no | 合併入口：Size trailer 加上 Review-Receipt 檢查 |
<!-- /phases -->

P1 和 P2 同一批上線（PM 01M9BDXCT4）。P3 等 P1 上線後再開。

## 5. Test / validation

- **P1 測試**
  - 在暫存 repo 裡模擬 5 種結尾：成功、verify_fail、dirty、no-op、INT。
  - 逐一斷言 worktree 和分支的去留，以及 residue.json 的內容。
  - 負對照：分支 tip 不是祖先，就不能被刪。
- **P2 測試**
  - 能力表 schema 檢查。
  - 負對照：agy 派一張需要 shell 的單，要 exit 6。
  - 能力相符時照常派出。
- **P3 測試**
  - `Size: M` 而且沒有收據 → 擋；有收據 → 放行。
  - `Size: S` → 不查。
  - 讀不到 ledger → 放行並留 log。
- **KR1 到 KR3** 用真的派工單驗，KR4 用 live pin 記錄驗。這幾項由本席執行，不靠腳本判定。

## 6. Risks + inversion

- **誤刪未合併的工作。**
  - 防法：只用 `branch -d`，刪之前再確認一次祖先關係；只動 residue.json 記錄的分支。
  - 負對照測試必備。
- **收尾卡住派工或合併。**
  - 防法：一律放行並留 log，加上 timeout。
- **能力表過時，誤拒派。**
  - 防法：每列附出處；拒派訊息寫出改哪一列。
  - 用 `--needs` 明確指定時，覆寫推得的需求。
- **Size trailer 被漏寫。**
  - 合併樣板自動帶 Size；派工時記下的 size 寫在 residue.json，可交叉核對。
  - 沒有 Size 時不擋（屬於已知缺口，在 P3 驗收裡量測漏寫率）。

## 單席與機隊分層（PM 01M9BD51D9）

| 部件 | 機隊才用 | 單席才用 | 共用 |
|---|---|---|---|
| closeout()、residue.json、zero_residue | | | ✓ |
| post-merge 收尾 | | | ✓ |
| 派前能力檢查與 runner-capabilities.json | | | ✓ |
| 合併入口收據檢查（Size trailer） | | | ✓（單席沒有 Fleet-Task 時，Size 由合併樣板詢問） |
| Fleet-Task trailer；hub 回寫 residue 摘要 | ✓ | | |
| seat.ap_usage_day 統計（01M9BD3RJ1） | ✓ | | |

**對操作員單席使用的影響**
- 每輪會自動收尾，結果寫在看得到的 residue.json；未合併的工作不會被刪。
- M 單合併時要附收據；合併樣板會提示要跑的指令，不需要 hub 或 fleet。

**建議：同一個 repo，分層放。** 不拆成兩個 plugin，也不另開 repo。
- 理由：共用部分超過八成；拆開的話，dispatch-hetero 要維護兩份。
- 機隊專屬的程式放 `scripts/fleet/`，沒啟用時整段跳過，留一行 log。

## 7. Out of scope

- 刪遠端分支。
- 清理既有的 27 個 worktree 和 (d) 類分支（由盤點單 01M9B83S6S 處理）。
- hosted CI。
- 改 reviewer prompt。

## 8. Open questions

無。

## Review log

- R0 作者：autopilot--claude（opus）。計畫審查由 astra（codex）和 neon（agy）各審一輪。
