# 自動壓縮成本曲線補壓縮後實測代價 compaction-cost.js

Fleet-Task: 01M9DCRR2B98R7TBRQ3D60407N（PM 01M9DCRK62；審查依 PM 01M9FA97A8 前例，單席 grok 整段差量）

## 問題
成本曲線只有壓縮前的讀數，沒有壓縮後多付的輸入量，最低點與平坦區間算不準。

## 做法
- scripts/compaction-cost.js `--dir <目錄> [--json] [--recursive]`：每行只讀 type、subtype、timestamp、message.model、message.usage 四個用量欄位，不讀也不印內容。
- 每次 compact_boundary：壓縮後 5 個助理回合的輸入側 token 總和，減去壓縮前 5 回合；任一側不足 5 回合就略過並計數。
- 只輸出彙總：事件數、略過數、中位數、p25、p75、分模型中位數；不印檔名、不印逐筆。
- PM 在控制主機對 PM 席自己的 session 跑一次，結果檔回本席併進曲線；283k 到 400k 差距不到 5% 就寫「差不多，維持現值」。

## 不做
不讀他席內容，不改壓縮門檻（350k 由操作員定）。

## 驗收
- 測試 tests/compaction-cost.test.js：已知數字算出準確中位數；不足 5 回合略過；含內容欄位的行不出現在輸出（負對照：會回印內容的版本被測紅）。
- 上線讀數：PM 席與一般席各一條，各交最低點與平坦區間。

```yaml
scope:
  - { id: compaction-cost, repo: autopilot, paths: [scripts/compaction-cost.js, tests/compaction-cost.test.js, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- R0 qwen4 實作（c22c2ae107）；R1 grok-4.7 單席審整段差量：SHIP-AS-IS，無發現。
