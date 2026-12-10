# ar-friction：無互動的對話紀錄摩擦點抽取指令

Fleet-Task: 01M9CZ29HP16FZ7TRPPPE5KFGH · PM 派單訊息 01M9CZ29HP16FZ7TRPPPE5KFGH（2026-12-09），範圍更正見單上 scope-add

## ar-friction

問題：PM 看不到各席的流程與系統哪裡在拖慢工作；各席自己跑摘要不可靠，也不該依賴席位自己的 session。

機制：
1. `scripts/ar-friction.js extract` 供 fleet courier 直接呼叫，參數 `--seat` 或 `--transcript`、`--hours`、`--category`、`--question`、`--task`、`--out`、`--dry`。
2. 先機械抽取摩擦事件（wait、retry、gate_block、tool_fail、repeat_manual、worktree_left、asked_known），再只用 `claude -p --model haiku` 寫 40 字內的 desc；haiku 失敗時 desc 留空。
3. 輸出 JSONL、一行 `---`、再接摘要；路徑、主機名、憑證樣式一律過濾，過濾失敗退出碼 4 且 `--out` 與 stdout 都不輸出。
4. `rollup` 彙整多份 JSONL 成前十摩擦點表。
5. 只讀 transcript 的位元組與結構，原始內容不離開主機；測試只用合成夾具與沙箱 HOME。

驗收：`scripts/ar-friction.test.js` 綠；neon 對 tip 1d5a6b589d 審查 SHIP-AS-IS，無 findings（前幾輪 4 條必修已修，signal 殘留子行程為 CUT）。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: ar-friction, repo: autopilot, paths: [scripts/ar-friction.js, scripts/lib/ar-friction-fixtures.js, scripts/lib/claude-spawn-sites.json, scripts/lib/tmp-residue-registry.json] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔）隨之同步。
