# send-review
目標：手動送審做成一次呼叫（單 01MAYTB7W5ZSGPVS2T8K2JFXVD 第 3 項；PM 准併 01MAZJYBR1BK0DGWA8433NCS1A）。
檔案：scripts/send-review.js 與測試、codex 鏡像、腳本索引、暫存白名單。
驗證：`node --test scripts/send-review.test.js`、`bash scripts/sync-all.sh --check`。
回退：`git revert -m 1 <合併提交>`。
```yaml
scope:
  - { id: send-review, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/send-review.js, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/send-review.js, scripts/send-review.test.js, scripts/tmp-residue-allowlist.json] }
```
