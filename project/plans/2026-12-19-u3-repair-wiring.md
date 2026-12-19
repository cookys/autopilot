# u3 repair 接線：refill 重派路徑呼叫 completion-repair

Fleet-Task: 01MA5W02MYSEETXQCZ0JQA920E
上游計畫：project/plans/2026-12-19-refill-own-completion-u3.md（PM 裁：接到 refill 的重新驅動路徑）

## 現況
- `scripts/completion-repair.js` 的 `reserve`/`repair` 只有測試呼叫；live 唯一入口是 `ticket-run.sh` 的 `check-merge` 預檢。
- refill 重派的唯一程式位置是 `scripts/dispatch-refill.sh`（`refill-adapter.sh`、`refill-sweep.sh` 都經它）：租約（admission lease）取得、`--dry-run` 出口之後、寫 brief 與派出 ticket-run 之前。

## 接線
- 新增 `scripts/refill-completion-redrive.js`：讀 `completion/<task>/` 的 rows，挑「superseded_by 空、merge 空、repair 空，且 stage=committed 或帶 failure（被拒）」的 row；
  從 `active/<task>/*/claim.json` 取現行 claim 的 version 與 fencing token；對每個候選呼叫 `completion-repair.js repair`。
- `repair` 動詞內部已做原子 reserve（O_EXCL），所以接線只呼叫 `repair`；先單獨呼叫 `reserve` 再 `repair` 會讓第二步撞 already_reserved（exit 6）。預留檔因此在 `completion/repairs/<task>/` 生出，成功時舊 row 寫 `superseded_by`。
- class_key = row.failure.kind（無則 `committed_unmerged`）；class 指令取 `REFILL_REPAIR_CLASS_CMD`（有設才跑 `repair`）；未設走預設（見下「預設 class 命令」）。
- `dispatch-refill.sh` 在非 dry-run 的派出前呼叫該腳本（`REFILL_COMPLETION_REDRIVE=0` 可關）；dry-run 不修。

## 預設 class 命令（選 a：重派本身就是修復）
- 問題：原版未設 class 命令即什麼都不做；live 主機沒人設，上線後 `completion/repairs/` 恆 0 列。不得靠主機設定才生效。
- 選 a 不選 b 的理由：`committed` 無 merge 的單沒有可通用的「改碼修復」——內容修復只有該 ticket 的重跑能做，repo 內預設腳本只能空轉（`repair` 對 class 命令零改動回 no_change，不生新 sha）。重派的 ticket-run 才是產生新 sha 的人。
- 行為：未設 class 命令時，hook 對每個卡住的 row 呼叫 `completion-repair.js reserve`（原子 O_EXCL；寫 operation_id、rejected_sha、class_key），不改 row、不跑任何命令。同一 (task, rejected_sha, class_key) 再重派回 6（already_reserved），不重複預留。
- 收尾：重派的 ticket-run 對該 task enqueue 新 sha 的 row 後，下一次 hook 對「有預留（status=reserved）且無 repair 紀錄、且存在 created_at 晚於預留的他 sha row」的舊 row 寫 `superseded_by=<新 sha>` 與 `repair{status:redriven, result_sha, operation_id}`；新 tip 因為是 superseded_by 而不被再重派。
- 有設 `REFILL_REPAIR_CLASS_CMD`／`--class-cmd` 時行為不變（`repair`）。
- 判準讀回：live 重派一次後 `completion/repairs/<task>/` 恰一個檔。

## 失敗處理
- 任何 repair 非 0（fenced 3、store 不可讀 4、殘留衝突標記 5、已預留 6、修復失敗 7）：只記 stderr JSON，不寫 row、不合併；派出仍繼續，因為合併前的 `check-merge` 預檢仍是閘門。
- indeterminate（dest ref 不可讀）不在此處理：沿用 ticket-run 的 fail closed，blocked、不合併。
- superseded 舊 tip 不合併：沿用 u3（repair 已把 branch 移到新 sha，舊 row 不再轉換）。
- already_reserved（6）= 同一 (task, rejected_sha, class_key) 已修過或結果未知：不重派修復，查 operation_id。

## 測試
- `scripts/refill-completion-redrive.test.js`：沙箱 HOME + REFILL_CLAIM_STORE 暫存目錄。
  正例：重派後 `completion/repairs/<task>/` 恰一個預留檔、舊 row 的 superseded_by 為新 sha；第二次重派 6 → 不再生預留檔。
  負對照：`REFILL_COMPLETION_REDRIVE=0`（拿掉接線）→ 無預留檔，同一斷言紅。
- 預設模式（未設任何 env）：`scripts/refill-completion-redrive.test.js` 三例——重派 committed/merge null 單生預留檔、第二次回 6、新 sha 出現後舊 row 被 supersede；負對照 `REFILL_COMPLETION_REDRIVE=0` 無預留檔。`hooks/tests/dispatch-refill-redrive.test.sh` 案例 5 走整條 dispatch-refill。
- 同步 `platforms/codex/plugin/scripts/` 鏡像。
