# Plan - 交件附「給操作員看的話」與自製頁合併後自動重發（operator-line-01mb2zd8）

> Status: draft（待 PM 收據，M6）。Owner: autopilot--claude。Fleet-Task: 01MB2ZD8DQSEMD3KMD8AR3V1C6。上線日：2026-12-31。

## 1. 目標
交件文字附獨立一行的「給操作員看：<一句白話>」，自製頁（showcase）合併後自動重發：有效行寫入 SHOWCASE.json 的 log[0]，無有效行時清除上次寫入的說明且不編造新描述；發佈失敗不擋交件。

## 2. 範圍
- `scripts/lib/operator-line.js`：單行規則——讀取、驗證（擋單號、提交碼、程式名、路徑、dotfile），中文相鄰 token 邊界。
- `scripts/lib/showcase-from-handin.js`：手交件轉 SHOWCASE.json；清除用 sidecar 標記辨識自寫說明，清除改用本次交件其他行重建 log；寫入保留既有 entry/links/visibility；log 須維持 3–5 條才寫入或清除。
- `scripts/lib/land-writeback.js`、`scripts/release-handin.js`：合併後掛接 showcase 刷新與發佈，清除失敗跳過發佈。
- `skills/showcase/`：格式文件同步。
- `platforms/codex/plugin/`：由 `scripts/sync-codex-plugin-skills.sh` 產生的鏡像。
- 不碰：派工路徑、守門檔邏輯、設定目錄與憑證。

## 3. 驗收
1. `node --test scripts/lib/operator-line.test.js scripts/lib/showcase-from-handin.test.js scripts/lib/land-writeback.test.js scripts/tests/release-handin.test.js` 全綠（58 題）。
2. 非作者審查（codex gpt-6.1-terra）全 diff 與五輪增量複審 SHIP-AS-IS。
3. `scripts/sync-codex-plugin-skills.sh --check` 通過，鏡像與原檔逐字相同。

## 4. 限制
只處理交件文字與 SHOWCASE.json，不讀設定目錄、不寫憑證。清除時本次交件其他行少於 3 條則不清除並保留標記，待較完整的交件重試。

## 5. Scope（M6）
```yaml
scope:
  - { id: operator-line-01mb2zd8, repo: autopilot, paths: [scripts/lib/operator-line.js, scripts/lib/operator-line.test.js, scripts/lib/showcase-from-handin.js, scripts/lib/showcase-from-handin.test.js, scripts/lib/land-writeback.js, scripts/lib/land-writeback.test.js, scripts/release-handin.js, scripts/tests/release-handin.test.js, docs/scripts-inventory.md, docs/dev/scripts-index.md, skills/showcase/SKILL.md, skills/showcase/references/publish.md, platforms/codex/plugin/scripts/lib/operator-line.js, platforms/codex/plugin/scripts/lib/showcase-from-handin.js, platforms/codex/plugin/scripts/lib/land-writeback.js, platforms/codex/plugin/scripts/release-handin.js, platforms/codex/plugin/skills/showcase/SKILL.md, platforms/codex/plugin/skills/showcase/references/publish.md] }
```
