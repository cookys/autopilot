# swe34 題庫外洩掃描工具（一頁計畫）

Fleet-Task: 01M919GWA3GH86NVRKPPQZTG07

## 目標

`scripts/swe34-leak-scan.js` 掃描 SWE34 評測工作區，題庫的 task_id 或 gold patch 的新增行出現在受測者看得到的檔案裡就回報（exit 1），輸入不可掃就拒絕（exit 2）。判定只此一份；測試 `scripts/swe34-leak-scan.test.js` 含反向案例（改壞偵測必須轉紅）。

## 範圍

腳本、測試、codex 鏡像 `platforms/codex/plugin/scripts/swe34-leak-scan.js`、`docs/scripts-inventory.md` 與 `scripts/CLAUDE.md` 各一列。不接 hook、不改既有 gate。

## 審查與收據方法

三輪 codex 審查，發現 5 → 5 → 2：`review-1796418331-4178660-ef9a`、`review-1796418885-271121-0354`、`review-1796419275-511678-41d8`。第三輪仍判 FIX-THEN-SHIP，已到世代上限，由 PM 裁決併入（PM-Ruling 01M91GKYA0CAMVFPGG3ZA9BAD7，這是裁決，不是審查者通過）。收據走 `scripts/m6-receipt.sh --pm-adjudicated`（generation 3，follows 01M919GWA3GH86NVRKPPQZTG07），審查 JSON 原樣保存。

## 拆出的後續（不在本次範圍）

- 01M91GM3N8TMNKCQVMSPPAM7BH：symlink 目標被靜默當乾淨。
- 01M91GM3PTV0ETKGDS9250CP5T：task_id 從路徑與診斷訊息洩漏。

## 上線與驗收

上線日：2026-12-05，併 develop 後隨班車。驗收：對含 task_id 的假工作區跑一次，exit 1 且報出檔名；對乾淨工作區 exit 0。

## Scope

```yaml
scope:
  - {id: swe34-leak-scan, repo: autopilot, paths: [scripts/swe34-leak-scan.js, scripts/swe34-leak-scan.test.js, platforms/codex/plugin/scripts/swe34-leak-scan.js, docs/scripts-inventory.md, scripts/CLAUDE.md]}
```
