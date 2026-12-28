# skill-gates 計畫

Fleet-Task: 01MATP235J244DG6MBND4PSE1A

## 做什麼

按角色產生 `skillOverrides`：`scripts/skill-gates.js` 讀 `config/skill-gates.json`，以 `--emit --role <foreman|implementer|main>` 輸出該角色的 settings JSON，`--measure` 量出各角色的開場 `<available_skills>` 列印量，`--check` 對照 `skills/` 實際內容驗證設定。foreman 全部 33 個 skill 照印；implementer 全部改 `user-invocable-only`（列印 0 bytes，`/name` 仍可用）；main 只關 9 個僅工人或人用的 skill，生命週期與 PM 邊界 skill 照印（含 `distill`，PM 裁定從 main overrides 拿掉）。

## 怎麼關

預設沒有任何東西自動套用：設定只在手動 `--emit` 後寫入沙箱 config 目錄或 `--settings` 檔，`--emit --out` 拒寫真實 Claude config 目錄（`~/.claude`，以及有設 `CLAUDE_CONFIG_DIR` 時該目錄選到的 profile 目錄；兩者併列保護，不是二選一）。套用端不帶該設定即回原狀，一行：settings JSON 沒有 `skillOverrides` 時，Claude Code 對所有 skill 回到預設全印。

## 怎麼退回

`git revert` 併入 `develop` 的合併提交即可；不改版號、不改任何席位既有設定。

## 不做

- 不把 gate 寫進席位真實 config 目錄、不自動套用、不改版號。
- 不新增嚴重度詞彙或獨立檢查工具。
- 不動 implementer 角色的 overrides；只修正 `name-only` 的列印分類，不擴充其他行為。

## 驗收

- `node --test scripts/tests/skill-gates.test.js` 全綠。
- `node scripts/skill-gates.js --measure` 的數字與 `references/skill-gates.md` 一致；`--check` 為 ok。
- `bash scripts/sync-all.sh` 與 `bash scripts/sync-all.sh --check` 全綠，codex 鏡像同步。
- `scripts/tests/skill-gates.test.js` 全檔不出現家目錄形式路徑字面（`/home/…`、`~/.claude`）。
- `--emit --out` 指向 `CLAUDE_CONFIG_DIR` 選到的目錄時 exit 2，該目錄的 `settings.json` 內容不變（負控制：拿掉 `configDirs` 的併集就轉紅）。

```yaml
scope:
  - { id: skill-gates, repo: autopilot, paths: [config/skill-gates.json, docs/dev/scripts-index.md, project/plans/2026-12-28-skill-gates.md, docs/scripts-inventory.md, platforms/codex/plugin/config/skill-gates.json, platforms/codex/plugin/references/skill-gates.md, platforms/codex/plugin/scripts/skill-gates.js, platforms/codex/plugin/scripts/sync-codex-plugin-skills.sh, platforms/codex/plugin/scripts/sync-manifest.json, references/skill-gates.md, scripts/skill-gates.js, scripts/sync-codex-plugin-skills.sh, scripts/sync-manifest.json, scripts/tests/skill-gates.test.js] }
```
