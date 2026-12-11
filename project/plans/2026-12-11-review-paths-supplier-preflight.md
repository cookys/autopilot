# 四條審查路徑送出前先跑供應商預檢

Fleet-Task: 01M9FY073N6G3DER1JHV9SMA88

## 問題
dispatch-hetero 派工前會檢查 lane 與供應商是否登記，但 review、consult、anthropic-review、panel 這四條審查路徑沒有，未登記或受限的供應商可以直接收到 repo 內容並花錢。

## 做法
- scripts/lib/review-path-lane.js：lane 取 --lane，否則 AUTOPILOT_REVIEW_LANE，否則呼叫端 repo origin（與 dispatch-hetero check-lane 同推導）。
- scripts/lib/review-supplier-preflight.sh：shell 路徑共用，呼叫 supplier-preflight，拒絕即 exit 3 並回 status refused、reason supplier_preflight、step。
- 四個入口在花錢前呼叫；空 --lane 一律 exit 2；dispatch-review.sh 把推導的 lane 往下傳給 anthropic 路徑；panel 對 Claude CLI 別名以 claude-<別名> 查家族。

## 不做
不改 supplier-preflight 本身的步驟與登記檔內容；不加略過旗標。

## 驗收
scripts/review-paths-supplier-preflight.test.js 修前 0/4、修後 8/8；dispatch-panel、dispatch-consult 測試全綠。

## Scope（M6）
```yaml
scope:
  - { id: review-paths-supplier-preflight, repo: autopilot, paths: [scripts/lib/review-path-lane.js, scripts/lib/review-supplier-preflight.sh, scripts/dispatch-review.sh, scripts/dispatch-consult.sh, scripts/dispatch-anthropic-review.js, scripts/dispatch-panel.js, scripts/review-paths-supplier-preflight.test.js, hooks/tests/dispatch-consult.test.sh, schemas/review-result.schema.json, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- neon g1 FIX-THEN-SHIP（空 --lane fail-open、推導 lane 未下傳）→ grok g2 修 → neon g2 SHIP-AS-IS。
- 本席 g3（dispatch-consult fixture 登記 MY_EP）SHIP-AS-IS；g4（panel Claude 別名家族）SHIP-AS-IS。
