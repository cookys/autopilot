# 各席各模型 token 用量統計腳本

Fleet-Task: 01M9G8JNCT3QD587VH07MRY6XX（PM P0，第 4 項二選一的「審過的統計腳本」路線）

## 問題
PM 要一行印出控制主機各席、各模型、每天或每小時的 token 用量。操作員卡 d-d031e0de 允許唯讀他席 transcript 的用量數字欄位，但 read-guard 不放行任何讀取，也沒有現成工具可用。

## 做法
- 新增 scripts/seat-usage-by-model.js：掃 $HOME 設定目錄的 projects/*/*.jsonl 與 */subagents/*.jsonl，只取 timestamp、message.model、message.usage、sessionId、isSidechain 五個欄位；依席位、主線或子代理、模型、時間桶加總。
- 參數：--hours、--by hour|day、--json。

## 不做
不讀 message.content，也不讀任何其他欄位；不放寬 read-guard；不寫檔。

## 驗收
scripts/seat-usage-by-model.test.js 全綠，含「content 標記字串不得出現在輸出」的反向測例；在真資料上跑通。

## Scope（M6）
```yaml
scope:
  - { id: seat-usage-by-model, repo: autopilot, paths: [scripts/seat-usage-by-model.js, scripts/seat-usage-by-model.test.js, docs/scripts-inventory.md] }
```

## Review log
- 本機 Qwen4 實作；grok-4.7 medium 審一輪 SHIP-AS-IS，0 條（/fast/seats-twgame/tmp/gates/p0nc/a-rv.out）。
