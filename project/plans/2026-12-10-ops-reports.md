# Plan — 兩支唯讀報表腳本（usage-daily-report、operator-asks-page）
> Status: 腳本已實作並審查，本計畫補 M6 所需的計畫與 scope。Owner: neon。Frame: 新機制補計畫，不新增功能。

## 0. Context / thesis
兩支報表腳本都是 PM 席交辦的唯讀工具，先寫完、後補計畫，所以合併閘（M6）擋 no_plan。本計畫只把需求出處、檔案範圍與驗收寫下來，讓兩支腳本帶收據合併；程式碼本身不在此計畫內改動。
需求出處（PM 訊息）：
- 01M9DWW1Q3：usage-daily-report，每日一頁 skill / hook / 派工用量報告（fleet 單 01M9DWW1Q36JCQ6TQKVRPDHSE2）。
- 01M9DWZ67V：operator-asks-page，操作員交辦追蹤頁（fleet 單 01M9DWZ67VWKWR9GSH0HWD0F2R）。
- 01M9DX5D3B：PM 放行與裁定（兩支腳本走 M6 收據合併，不再等額外計畫輪次）。

## 1. Problem
- 操作員看不到每天哪些 hook 擋最多、哪些 skill 從沒被呼叫、哪些 skill 載入成本最高。
- 操作員交辦的事被某席判斷「不做」、PM 接受後，要數小時後才被發現前提錯了；方向改變需要放在頁面最上方。

## 2. OKR / KRs
- KR1：usage-daily-report 一次執行輸出 24 小時與 7 天兩段，頂端固定三行（最多擋的 hook、從未呼叫的 skill、載入成本前三的 skill）；缺資料寫「無資料」，不捏造。
- KR2：operator-asks-page 輸出三區（方向已改變、進行中、已完成附使用證據）與 `--json` 結構化輸出，方向改變區永遠在最上方。
- KR3：兩支皆唯讀、無網路、不讀真正的 Claude 設定目錄，測試各自綠燈。

## 2.5 Global Constraints
- Node >= 20.10，只用內建模組。
- 兩支腳本唯讀：不寫 live 狀態、不開席位畫面、不讀 transcript、不讀真正的 Claude 設定目錄。
- 缺資料寫「無資料」，不推測、不補值。

## 2.6 Change-policy decisions
- Compatibility impact: internal-only（新增腳本，不改既有行為）。
- Dependency decision: none（內建模組，無新套件）。

## 3. File-structure map
| 檔案 | 責任 |
|---|---|
| scripts/usage-daily-report.js | 每日用量報告主程式 |
| scripts/usage-daily-report.test.js | 其測試 |
| scripts/operator-asks-page.js | 操作員交辦追蹤頁主程式 |
| scripts/operator-asks-page.test.js | 其測試 |
| platforms/codex/plugin/scripts/usage-daily-report.js、platforms/codex/plugin/scripts/operator-asks-page.js | codex 平台鏡像 |
| docs/scripts-inventory.md、docs/dev/scripts-index.md | 腳本登記 |

## 4. Phases
<!-- phases:v1 -->
| # | label | size | acceptance_cmd | 上線 |
|---|---|---|---|---|
| P0 | usage-daily-report 腳本、測試、鏡像與登記（分支 feat/usage-daily-report） | S | `timeout 300 nice -n 19 node --test scripts/usage-daily-report.test.js` | 2026-12-10 |
| P1 | operator-asks-page 腳本、測試、鏡像與登記（分支 feat/operator-asks-page） | S | `timeout 300 nice -n 19 node --test scripts/operator-asks-page.test.js` | 2026-12-10 |
<!-- /phases -->

## 5. Test / validation
各自的 node --test 套件（script-gated）；合併前跑 affected-suites；異質審查一輪（agy/neon）與 M6 收據。人工閘門：無。

## 6. Risks + inversion
- 保證失敗的做法：報表讀了真正的 Claude 設定目錄或 live 狀態。對策：腳本只讀 `--dir`、`--tasks-json` 與狀態目錄內既有檔，測試用沙箱目錄。
- 載入 token 為估計值（SKILL.md 位元組 / 4 * 呼叫數），報表內明寫估計，不當成實測。

## 7. Out of scope
排程自動執行、寄送或發佈頁面、改動 fleet 或 hook 本身。

## 8. Open questions
無。

## 十、Scope（M6）
```yaml
scope:
  - { id: usage-daily-report, repo: autopilot, paths: [scripts/usage-daily-report.js, scripts/usage-daily-report.test.js, platforms/codex/plugin/scripts/usage-daily-report.js, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
  - { id: operator-asks-page, repo: autopilot, paths: [scripts/operator-asks-page.js, scripts/operator-asks-page.test.js, platforms/codex/plugin/scripts/operator-asks-page.js, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## Review log
- R0 作者：neon。trio 一輪結果見下（合併前補記）。
