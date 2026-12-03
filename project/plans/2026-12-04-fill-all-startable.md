# Plan - [fill] 清單消費（lease-fill 的 autopilot 半邊）

> Status: approved（PM 核准訊息 01M8YRBA3BNBY9TP35YTTER2WH）。Owner: autopilot lane。Fleet-Task: 01M8YECCBY1D3TY3K26JRCZN6H。依據：fleet 計畫 2524f424b（lease-fill-all-startable）、PM 裁定 01M8YP5Q51。

## 1. Problem
fleet 的租約回收會在 subagent-floor 喚醒訊息附 `[fill]` 區塊，列出本席所有可開工單。autopilot 端沒有人解析它：refill 只指名一個單、subagent-budget 的「同時最多 3 條」提醒與 `lane_dispatch_max` 擋住有積單時要開滿的需求。

## 2. 契約（courier 端）
```
[fill] seat=<member> startable=<N> pool_reading=<ok|missing> five_hour_pct=<int|->
fill: <26 碼 task_id> <標題前 60 字>
```
每單一行，最舊在前。pool 達 85% 時標頭為 `startable=<N> braked=pool_85`，沒有 fill 行；fill_all=false 時整個區塊不存在。已綁活 worker 的單不列。`pool_reading: missing` 仍然開 worker。

## 3. 設計
- `scripts/lib/fill-block.js`：唯一的解析器（`parseFillBlock`、`latestFromTranscript`、`ceilingOf`，CLI `parse|ids|claim|transcript`）。格式錯誤的行忽略；標頭錯誤整塊視為不存在；transcript 內區塊超過 30 分鐘視為過期。
- `hooks/subagent-refill.js`：transcript 有有效區塊時，以清單取代 console 候選；一次指名所有未被活子代理涵蓋的單，每單一條，brief 開頭帶 `Fleet-Task: <id>`；SubagentStart 逐單回報 `fleet patrol floor-event child-start`。braked、過期、無有效行、無區塊維持原本的單單補件。
- `hooks/subagent-budget.js`：區塊有效且有 fill 行時，不套 `lane_dispatch_max`，並行提醒門檻＝清單條數；braked、過期、無有效行、無區塊維持原上限。
- `scripts/dispatch-hetero.sh --fill-file <檔>`：沒有明確單號（--fleet-task、環境變數、brief 的 Fleet-Task 行）時，認領清單中最舊且未被認領的單。
- 新腳本登錄：`scripts/CLAUDE.md`、`docs/scripts-inventory.md`；行為說明寫進 `hooks/README.md`。

## 4. 驗收
1. 反向：無區塊、braked、過期、只有格式錯誤行 → 舊上限與單單補件不變（`hooks/tests/subagent-budget-fill.test.sh`、`hooks/subagent-refill.test.js`）。
2. 正向：有 fill 行 → 天花板解除、提醒門檻＝條數、每單一條 worker、`--fill-file` 逐單認領（`scripts/lib/fill-block.test.js`、`hooks/tests/dispatch-hetero.test.sh` 5f3）。
3. 換版後 live 讀回：本席收到含 `[fill]` 的喚醒訊息，開出清單條數的 worker。

## 5. Scope（M6）
```yaml
scope:
  - { id: fill, repo: autopilot, paths: [scripts/lib/fill-block.js, scripts/lib/fill-block.test.js, hooks/subagent-refill.js, hooks/subagent-refill.test.js, hooks/subagent-budget.js, hooks/tests/subagent-budget-fill.test.sh, scripts/dispatch-hetero.sh, hooks/tests/dispatch-hetero.test.sh, platforms/codex/plugin/scripts, scripts/CLAUDE.md, docs/scripts-inventory.md, hooks/README.md] }
```
