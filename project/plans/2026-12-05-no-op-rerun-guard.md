# 空轉重跑攔截（一頁計畫）

Fleet-Task: 01M90P27MG6F5FSGVVGADXYGSM
對齊：fleet `01M90NZQ2Z6QGZSXECWNB8MVZB`（gate 端警告）。判定只此一份：`scripts/lib/no-op-rerun.js` 的 `decideNoOpRerun(input)`。hook 與 gate 都呼叫它，不各寫一套。狀態檔在 tmpfs（`$XDG_RUNTIME_DIR`，否則 `/dev/shm`）`autopilot-noop-rerun/<sha256>.json`。鍵 = `realpath(worktree)` + `HEAD` + 指令正規化（`hooks/lib/bash-lexer.js` 的 `lex()`：去 wrapper、去引號、壓空白、分段以 `&&`/`||`/`;` 切開後取測試段）。不進 repo、不寫 `~/.claude`。

## 目標

席位重複做「結論不會變」的事時，hook 當場擋或警告，不靠 CLAUDE.md 文字。背景：2026-12-04 全套已綠後又開第二輪全套，拖住班車。

## 三種偵測

| | 資料來源 | 判定 | 動作 |
|---|---|---|---|
| (a) | PostToolUse 在測試指令 exit 0 時寫入綠紀錄；下次 PreToolUse Bash 查同一鍵 | 同 worktree、同 HEAD、同正規化指令已綠又再跑 | 擋。原因固定「已綠，結果不會變」 |
| (b) | 同上，外加受影響範圍收據（相對 merge-base 的路徑清單已有綠紀錄） | 範圍已綠，合併前指令是全套（無路徑過濾的 `npm test` / `bun test` / quality-pipeline 全跑） | 擋。同一句原因 |
| (c) | 本回合已送訊息的正文雜湊 + task id（Stop，或 fleet send/reply 的 PreToolUse） | 同回合同 task，正文相同，或沒有新證據行（無新 sha／無新指令 rc） | 警告，不擋。原因仍含「已綠，結果不會變」 |

綠紀錄只在該次指令 exit 0 且 HEAD 未變時寫。非測試指令、讀檔、編輯不進鍵。

## hook-hits（沿 `hooks/_shared/hook-log.js`）

每命中一行 JSONL：`hook=no-op-rerun-guard`、`rule=a|b|c`、`decision=block|warn`、`intercepted`（擋為 true、警告為 false）、`tool`、`at`，另加 `key`、`head`、`reason`。hook id 先登記 `hooks/gates.tsv`。擋走既有 exit 2；警告走 stderr 一行。

## 反向測試（建置主機；每種：應擋、不應擋、HEAD 變了放行）

- (a) 同鍵已綠再跑 → 擋。不同指令 → 放行。`git commit` 改 HEAD 後同指令 → 放行。
- (b) 範圍收據已綠再跑全套 → 擋。仍跑受影響子集 → 放行。HEAD 變後跑全套 → 放行。
- (c) 同回合同 task 再送同一正文或無新證據 → 警告。正文多一行新 sha → 放行。HEAD 變後再送同一正文 → 放行。

測試直接打 `decideNoOpRerun`，再各走一條 hook 假 stdin。改壞判定必須轉紅。

## 上線與驗收

上線日：2026-12-06（計畫裁定後實作，併 develop 後隨班車）。驗收：live 反向探針三條——(a) 同 worktree 同 HEAD 再跑已綠指令被擋且 hook-log 有 `rule=a`；(b) 範圍已綠時全套被擋；(c) 同回合重送只警告、工具仍執行。探針 rc 與 log 行寫進該次 evidence。本檔只是計畫，不含實作。

## Scope

```yaml
scope:
  - {id: noop-rerun, repo: autopilot, paths: [hooks/no-op-rerun-guard.js, hooks/no-op-rerun-guard.test.js, hooks/hooks.json, hooks/gates.tsv, hooks/README.md, hooks/_shared/hook-log.js, scripts/lib/no-op-rerun.js, scripts/lib/no-op-rerun.test.js, scripts/lib/config-keys.json, scripts/CLAUDE.md]}
```
