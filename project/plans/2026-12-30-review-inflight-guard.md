# review-inflight-guard（工頭自動產生 M6 計畫）

Fleet-Task: 01MB2836SB2DA7K4PZH9HFE3HG
來源：工頭自動產生（plan 頁路線，先例 aa147669；單為 PM 訊息非 task，無法走 --task）
Size: S
Impl-Engine: local

## 問題
dispatch-review 同單同 head 在途或已審時未被擋下，可重複派審查浪費配額；guard 檢查與首個 manifest 寫入未序列化，guard 鎖開啟時 stderr 被永久導去 /dev/null。

## 做法
在 `scripts/dispatch-review.sh`（與 `platforms/codex/plugin/scripts/dispatch-review.sh` 副本）加入 review-inflight-guard：同 task+head 在途（live pid）或已審時拒絕（exit 3）；guard 檢查與首個 manifest 寫入以 task+head flock 序列化；guard 鎖開啟時存還 stderr。新增 `scripts/lib/review-inflight-guard.js`（及 platforms 副本）與 `scripts/review-inflight-guard.test.js`；`config-keys.json` 登記新鍵；文件索引同步。

## 不做
不修改 scope 以外的檔案；不改動 M6 閘門規則。

## 驗收
```bash
node --test scripts/review-inflight-guard.test.js
scripts/affected-suites.js --base origin/develop --fast --run
```

## 撤銷
撤銷：revert 該分支合併 commit。

```yaml
scope:
  - { id: review-inflight-guard, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/review-inflight-guard.js, scripts/dispatch-review.sh, scripts/lib/config-keys.json, scripts/lib/review-inflight-guard.js, scripts/review-inflight-guard.test.js] }
```
