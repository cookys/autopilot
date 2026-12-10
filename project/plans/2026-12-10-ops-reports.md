# Plan — 兩支唯讀報表腳本（usage-daily-report、operator-asks-page）
> Status: 腳本已實作，單席實作審查（agy/neon）兩支皆 SHIP-AS-IS；本計畫補 M6 所需的計畫與 scope。Owner: neon。Frame: 新機制補計畫，不新增功能。

## 0. Context / thesis
兩支報表腳本都是 PM 席交辦的唯讀工具，先寫完、後補計畫，所以合併閘（M6）擋 no_plan。本計畫只把需求出處、檔案範圍與驗收寫下來，讓兩支腳本帶收據合併；程式碼本身不在此計畫內改動。
需求出處（PM 訊息）：
- 01M9DWW1Q3：usage-daily-report，每日一頁 skill / hook / 派工用量報告（fleet 單 01M9DWW1Q36JCQ6TQKVRPDHSE2）。
- 01M9DWZ67V：operator-asks-page，操作員交辦追蹤頁（fleet 單 01M9DWZ67VWKWR9GSH0HWD0F2R）。
- 01M9DX5D3BQVQ80S4GFF3YY6J6：PM 放行與裁定。內容：兩支腳本屬新機制，補計畫後走 M6 收據合併；原文以該訊息為準，本計畫只引其訊息 ID，不複述成條款。
- 01M9DWW1Q3、01M9DWZ67V 為訊息 ID 前綴（完整 ID 即上列兩張 fleet 單號所對應的派工）；KR 中的規格（頂端固定三行、三區、`--json`）由該兩則需求與腳本檔頭定義，無法回溯到需求的部分屬實作決定。

## 1. Problem
- 操作員看不到每天哪些 hook 擋最多、哪些 skill 從沒被呼叫、哪些 skill 載入成本最高。
- 操作員交辦的事被某席判斷「不做」、PM 接受後，要數小時後才被發現前提錯了；方向改變需要放在頁面最上方。

## 2. OKR / KRs
- KR1：usage-daily-report（`--json` 為布林旗標，結構化輸出到 stdout，不寫檔）一次執行輸出 24 小時與 7 天兩段，頂端固定三行（最多擋的 hook、從未呼叫的 skill、載入成本前三的 skill）；缺資料寫「無資料」，不捏造。
- KR2：operator-asks-page 輸出三區（方向已改變、進行中、已完成附使用證據）與 `--json [path]` 結構化輸出（不帶 path 到 stdout，帶 path 才寫該檔），方向改變區永遠在最上方。
- KR3：兩支皆唯讀、無網路、不讀真正的 Claude 設定目錄，測試各自綠燈。

## 2.5 Global Constraints
- Node >= 20.10，只用內建模組。
- 兩支腳本對系統狀態唯讀：執行期只讀狀態目錄與 fleet CLI 的查詢輸出，絕不寫狀態目錄、不開席位畫面、不讀 transcript、不讀真正的 Claude 設定目錄。唯一會寫檔的是 operator-asks-page 的 `--json <path>`，且只寫使用者明確給的那一個路徑；usage-daily-report 不寫任何檔。測試期則一律用沙箱 HOME 與暫存狀態目錄，不讀 live 狀態。
- 缺資料寫「無資料」，不推測、不補值。

## 2.6 Change-policy decisions
- Compatibility impact: internal-only（新增腳本，不改既有行為）；兩支腳本會鏡像進 platforms/codex/plugin，隨 codex 套件出貨時屬新增內容，不改既有腳本。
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
| P0 | usage-daily-report 腳本、測試、鏡像與登記（分支 feat/usage-daily-report） | S | `timeout 300 nice -n 19 node --test scripts/usage-daily-report.test.js && cmp scripts/usage-daily-report.js platforms/codex/plugin/scripts/usage-daily-report.js && grep -q usage-daily-report docs/scripts-inventory.md && grep -q usage-daily-report docs/dev/scripts-index.md` | 2026-12-10 |
| P1 | operator-asks-page 腳本、測試、鏡像與登記（分支 feat/operator-asks-page） | S | `timeout 300 nice -n 19 node --test scripts/operator-asks-page.test.js && cmp scripts/operator-asks-page.js platforms/codex/plugin/scripts/operator-asks-page.js && grep -q operator-asks-page docs/scripts-inventory.md && grep -q operator-asks-page docs/dev/scripts-index.md` | 2026-12-10 |
<!-- /phases -->
驗收指令都從各自分支的 repo 根目錄執行。

## 5. Test / validation
各自的 node --test 套件、鏡像 cmp 與登記 grep（script-gated，見 §4）；合併前跑 `node scripts/affected-suites.js --base develop --fast --run`；單席異質實作審查（agy/neon）與 M6 收據。測試用沙箱 HOME 與暫存狀態目錄。人工閘門：無。

## 6. Risks + inversion
- 資料來源與預設路徑（宣告，供審查核對）：
  - usage-daily-report：不帶參數時讀本機狀態目錄（`scripts/lib/state-dir` 解析，預設 XDG 執行目錄或 `~/.local/state/autopilot`）內的 skill_usage/1、dispatch_usage/1 列與 `hook-log*.jsonl`，加上每個 `--dir` 目錄（dispatch-usage-push 送來的 bundle）；只讀。skill 載入成本的 SKILL.md 來源是 `--skills-dir`，預設為腳本所在 repo 的 `skills/` 目錄（外掛自己的檔案），不是使用者的 Claude 設定目錄。
  - operator-asks-page：資料來自 `fleet tasks --all --json`（唯讀 CLI；`FLEET_BIN` 可改路徑；`--tasks-json <file>` 以檔案取代這次 CLI 呼叫，`--origin-json <file>` 取代 `fleet tasks --all --json --origin operator` 那次呼叫，測試走檔案這條路）、`--origin operator` 清單的 origin_quote，以及詢問帳本 `askpm.jsonl`（預設狀態目錄內，存在才讀）；「方向已改變」由任務終態、取消、合併、範圍縮減與帳本 supersede 列推得，不靠任何席手動標記；「使用證據」取任務結果行。
  - 來源缺漏時的行為：usage-daily-report 缺資料寫「無資料」；operator-asks-page 的帳本不存在則略過，但 fleet CLI 缺失、逾時、非零結束或回非法 JSON 時以錯誤結束（非零，不降級成空頁）。來源格式改版時報表可能整頁無資料而無人察覺，本計畫不提供格式漂移偵測，列為後續項。
  - 輸出只到 stdout，唯一例外是 operator-asks-page 的 `--json <path>`（使用者明給的路徑）。
- 保證失敗的做法：報表寫了狀態目錄，或讀了真正的 Claude 設定目錄或 transcript。對策：腳本執行期只讀 `--dir`、`--tasks-json` 與狀態目錄內既有檔（讀 live 狀態目錄是設計，寫不是），測試期一律用沙箱目錄。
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
- R0 作者：neon。
- trio 第 2 輪（panel opsplan-trio-g2，審的是第二個 commit）：fable NEEDS-FIX（一項 🟠）、agy/neon NEEDS-FIX（兩項 🟠）、astra 缺席（codex 額度用完）。依 PM/協調席指示不再跑第 3 輪，三項 🟠 已改文字，逐條對照見 /fast/seats-twgame/tmp/gates/m6batch/ops-trio.md。
- trio 第 1 輪（panel opsplan-trio-g1）：fable VERDICT NEEDS-FIX（六項 🟠：出處完整 ID、鏡像與登記驗收、SKILL.md 來源、預設路徑、資料來源、Review log 空白）；agy/neon SHIP-AS-IS；astra 缺席，codex 額度用完（2026-12-11 重置）。全文：/fast/seats-twgame/tmp/gates/m6batch/ops-trio.md。
- 第 1 輪修正：上列六項已改計畫文字（§0、§2.6、§4、§5、§6、本節），不動實作。
- 兩支腳本的單席實作審查：agy/neon 皆 SHIP-AS-IS（審查 JSON 在 gates/m6batch/usagerpt.review.json、opasks.review.json）。
