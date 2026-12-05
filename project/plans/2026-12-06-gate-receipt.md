# Plan: merge gate writes a receipt for the rollout train

Fleet task 01M93XF0J62B6EE2HVFEETMW8J (PM P0 ruling).

## 目標

收據由 merge gate 寫入，給班車讀：`post-merge-suite.sh` 結束時，不論綠或紅，都用 `scripts/gate-receipt.js` 寫一筆 `{sha, result, time}`，存成 git note（`refs/notes/merge-gate-receipts`，推到 origin）和本機狀態檔。

## 範圍

```yaml
scope:
  - { id: gate-receipt, repo: autopilot, paths: [scripts/gate-receipt.js, scripts/post-merge-suite.sh, scripts/lib/config-keys.json, scripts/CLAUDE.md] }
```

只動上面 4 個檔（另有隨附的測試、inventory 列與 codex 鏡像）。

## 驗收

在測試主機（<host>）對一個真實 develop sha 跑 `post-merge-suite.sh`，讀回 `git notes --ref=merge-gate-receipts show <sha>`，內容為該 sha 的 green 收據，貼在單 01M93XF0J62B6EE2HVFEETMW8J。
