# Plan - 唯讀瘦身前後首輪 token 對照（slim-first-round-compare）

> Status: draft（待 PM 收據，M6）。Owner: autopilot-b。Fleet-Task: 01MATP235J244DG6MBND4PSE1A。上線日：2026-12-30。

## 1. 目標
新包換上、各席重開後，從用量紀錄讀首輪 token 一次產出瘦身前後對照，只讀數字不讀對話。實作子代理從帳本 `dispatch-usage-*.jsonl` 的 `per_request_tokens[0]` 取首輪；主線只吃數字樣本檔案。

## 2. 範圍
- `scripts/slim-first-round-compare.js`：唯讀對照。`--cutoff` 切前後；`--ledger`/`--first-round` 可重複；內建排除 mnemos、phone-lab、openclaw-ops、alfred、城之戰、revival.3d、twgameproject；TSV/JSON 輸出、`--out` 寫檔、`--json`；主線在前、實作子代理在後排序；run_id 跨帳本去重（last-row-wins）；`--out` 解析後與任一輸入檔同一路徑或同一 inode（硬連結）時拒絕寫入並回傳 2。
- `scripts/slim-first-round-compare.test.js`：node:test 覆蓋 a–e 情形、壞引數 exit 2、--out、排序、JSON 形狀、跨帳本去重、--out 等於輸入檔、硬連結回歸。
- `docs/scripts-inventory.md`、`docs/dev/scripts-index.md`：僅登錄用，不增新行為。
- `platforms/codex/plugin/scripts/slim-first-round-compare.js`：由 `scripts/sync-codex-plugin-skills.sh` 產生的鏡像。
- 不碰：派工路徑、守門檔邏輯、設定目錄與憑證；不讀對話內容。

## 3. 驗收
1. `node --check` 兩檔通過；`node --test scripts/slim-first-round-compare.test.js` 全綠（14 題）。
2. `scripts/sync-codex-plugin-skills.sh --check` 與 `scripts/check-claude-md-inventory.js` 綠；鏡像與原檔逐字相同。
3. 本席真帳本跑一次：seats=21 both=4 before_only=17 excluded=4，排除席位零命中。
4. 上線後收件（另行）：主線與實作子代理各 ≥5 席前後數字、還原一次成功。

## 4. 限制
只讀帳本與數字樣本，不讀對話內容、不寫設定目錄。帳本缺欄位或壞行不崩，跳過並計入統計。

## 5. Scope（M6）
```yaml
scope:
  - { id: slim-first-round-compare, repo: autopilot, paths: [scripts/slim-first-round-compare.js, scripts/slim-first-round-compare.test.js, docs/scripts-inventory.md, docs/dev/scripts-index.md, platforms/codex/plugin/scripts/slim-first-round-compare.js] }
```
