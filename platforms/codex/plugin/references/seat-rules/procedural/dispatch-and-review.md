# 程序細節（L3・派工標頭、深度 0 編排與審查）

> 按需載入（Layer 3）：僅在派工子代理、執行 hetero 審查迴圈、或作為深度 0 控制器調度多階段任務時讀取，不常駐每席。

## 1. Agent 派工簡報標頭（完整範本）

```text
Engine: <model> (intentional: <why>)
Role: <role>
Lane: <slug>
Size: XS|S|M|L|XL
Used-by: user|e2e|n/a <reason>
refs 已由派工端備好，不要 git fetch
要等事情用 fleet watch --block <條件>，不自己寫 sleep 迴圈
Cost: 最貴的模型，會燒光共用池；只做最難的判斷，讀檔、搜尋、整理一律派 haiku/sonnet subagent
Model-Reason: <why>
```

- `Cost:` 與 `Model-Reason:` 是派 `opus` / `fable` 的標頭；沒寫 `Model-Reason:` 時 `dispatch-model-guard` 直接改用 `sonnet` 放行（寫了才照原模型），中價 `sonnet` 視需要提示機械讀檔可轉 `haiku`。
- 禁止在 skill 內寫死派工模型／模式，一律以 `scripts/resolve-dispatch.sh` 解析角色對應設定。
- 禁止於文件寫「手動檢查 TODO/FIXME」，一律呼叫 `scripts/completeness-scan.sh`；審查禁止語句檢查呼叫 `scripts/check-redispatch-prompt.sh`。

## 2. 深度 0 編排紀律（摘要，完整事件背景見 `references/CLAUDE.md`）

- 來源計畫的 `P0..PN` 章節不是執行階段；正規化為有界交付 DAG（預設最多 8 個交付項），測試、審查席、修補代數與文件同步屬交付項內閘門。
- 失敗須在原交付項內修補，禁止新增假階段掩飾重試；未結案 Mission 不得以新分支／新單／新模型重開譜系或預算。
- 環境變數與消費指令須寫在同一 shell 呼叫；git 狀態操作前鎖定絕對路徑或 `cd <repo-root> &&`，重入 worktree 前確認 `git worktree list`。
- 等待子席完成時交叉核對 dispatcher 狀態查詢（不採信停泊代理自述），再顯式喚醒收成與推進。
- 判讀失敗測試僅以 runner 的 Summary 區段（`❌ N / M test files FAILED:`）或單檔 `PASS` 行為準，禁止對 log 做 `grep FAIL`。
- GitHub Actions `run:` 步驟預設無 `pipefail`，含管線測試命令須顯式指定 `shell: bash` 或 `set -o pipefail`。

### 工頭怎麼等、何時回報

派通用子代理（不是 `agents/implementer.md`、`agents/test-runner.md`、`agents/case-owner.md`、`agents/foreman.md` 四種定義，它們的規則清單已帶這節第 1～4 點）時，把這節第 1～4 點寫進任務書。

工頭指帶背景工作的子代理。工頭優先用 `autopilot:foreman`（`agents/foreman.md`）；其他引用工頭子代理型別的地方以這裡為正本。主線不適用：主線照舊結束回合，用 `fleet watch` 等。

1. 只有四種情況才收尾回報：交件、被擋、要主線裁定、有期限會趕不上。其餘不單獨收尾。同一時間到的背景通知一次處理完，回報合成一則。
2. 沒有別的事可做、只能等背景行程時，用一次前景阻塞指令等：`timeout 590 waitpid <pid>`（util-linux 內建，不耗 CPU；工具逾時設 600000 毫秒）。逾時（rc=124）就先處理手上其他事，再等一次。同時等多個用 `timeout 590 waitpid -c 1 <pid> <pid>`，有一個結束就回來。背景指令不給 pid 時，不要用 `pgrep` 猜，照這一行啟動：`(nohup bash -c '(<指令>); echo $? > <rc 檔>' > <紀錄檔> 2>&1 < /dev/null & echo $! > <pid 檔>)`。這樣啟動的工作沒有完成通知，只能用 `waitpid` 等。
3. `waitpid` 回 rc=1 且訊息是 `No such process`，才算行程已經結束，可以去讀結果。其他 rc=1（pid 檔是空的、權限不足、核心不支援等）是等待失敗：查原因，不可以去讀結果。等多個時，只要有一個早已結束就立刻回 rc=1，其他可能還在跑：讀完它的結果，從清單拿掉，再等其餘的。rc=0 或已經結束都不代表成功，成敗看 rc 檔或結果內容。
4. 不可用 `sleep` 或 `until` 迴圈、`tail --pid`、`tail -f /dev/null` 硬等。主機沒有 `waitpid` 時，改用工具內建的背景執行（會通知），不要用上面的 `nohup` 寫法，然後結束回合等通知。

## 3. 派工鐵軌與審查規範指標

- 異質派工選型表與鐵軌：`references/hetero-dispatch.md`（`scripts/dispatch-{consult,explore,review,batch,foreman,author,hetero}.sh`、`dispatch-{discuss,plan-review}.js`）
- 狀態查詢與等待：`node scripts/dispatch-status.js`、`node scripts/wait-dispatch-results.js`
- 盲測與驗證者隔離：`references/blind-dispatch.md`、`skills/hetero-review/SKILL.md`
- 審查證據紀律：`references/evidence-discipline.md`、`docs/dev/adr/0001-verification-over-attestation.md`
