# Plan - 子代理結束即補件（SubagentStop refill）

> Status: draft（待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M8X2FTP0ARGRMMPN3VBSEF4J。依據：PM 裁定 01M8X7FRJ5。

## 1. Problem
本席有可開工單，子代理結束後沒有自動補下一條。

## 2. 探針結果（Claude Code 2.1.334，沙箱 HOME/config，假 API 端點記錄每個請求；前景與背景子代理各一次）
| 掛點與輸出 | 到達子代理 | 到達父 session |
|---|---|---|
| SubagentStop `decision:block` / `additionalContext` / `asyncRewake` rc 2 | 是 | 否 |
| SubagentStop `systemMessage` | 否 | 否 |
| PostToolUse(Agent) `additionalContext` | 否 | 是（前景：子代理完成時；背景：啟動時） |
| 父 session Stop `decision:block` | 否 | 是（背景完成通知那一輪結束時也成立） |

官方文件（code.claude.com/docs/en/hooks，SubagentStop 節）一致：文字給子代理；要給父 session 用 PostToolUse(Agent)。
結論：SubagentStop 不能直接指示父 session。改為「SubagentStop 計算並寫待送檔，父 session 掛點送出」。

## 3. 設計（hooks/subagent-refill.js，一支檔）
- SubagentStop（絕不 block，stdout 空）：送 `fleet patrol floor-event child-stop`；讀 `fleet console --json`；寫或清待送檔（以 session 為鍵）。
- 候選單：本席 `lines[].open` 中 state 為 open/queued 且無 waiting_on、blocked_on。
- 缺額 = 候選數 + `lines[].tasks.running` - 執行中子代理數（`seats[].subagents`，扣掉正在結束的那條）。缺額 > 0 且有候選才寫檔。
- 同一單 10 分鐘內只指名一次；待送檔 10 分鐘過期；送出即刪。
- 送出：父 session 的 PostToolUse（無 agent_id）用 additionalContext；Stop 用 decision:block。
- 失敗（查詢、解析、無席位地址）：放行，記一行 audit。無 fleet 席位時完全靜默。
- 關閉：`AUTOPILOT_SUBAGENT_REFILL=off`。

## 4. 驗收
1. 正向：1 條子代理結束且有缺額，父 session 收到指名單號的指示並開出第二條。
2. 反向（必備）：無缺額、無候選、查詢失敗，皆不輸出、不開。
3. 沙箱端到端（假端點 + 假 fleet）一次；live canary 本席一次，附 child 清單為證。

## 5. 限制
- console 的子代理回報有延遲，缺額可能多算一條；以 10 分鐘去重壓住。
- 單狀態多為 waiting 時沒有候選，不補件（backlog `ready` 目前多為 ready_scan_failed，不採用）。

## 6. 驗收證據（沙箱端到端，真 claude CLI + 假端點 + 假 fleet）
pos-fg／pos-bg：第二條子代理開出（child 請求 2），child-start 帶同一單號。neg-fg／neg-bg：只有 1 條。live canary 需併入並換版後才能做。

## 7. Scope（M6）
```yaml
scope:
  - { id: refill, repo: autopilot, paths: [hooks/subagent-refill.js, hooks/hooks.json, hooks/README.md, scripts/lib/config-keys.json, scripts/lib/tmp-residue-registry.json, scripts/tmp-residue-allowlist.json] }
```
