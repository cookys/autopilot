# autopilot 未合併分支對帳與收斂報告（2026-12-10）

- **任務單號**：`Fleet-Task: 01M9B83S6SS0DZ6NQYF1VPF40S`
- **比對基準**：`origin/develop`（`3a90196b39`）
- **比對範圍**：本 clone 現存全部 refs 中非 `origin/develop` 祖先者，共 **71 條**（本地 10 條、遠端 `origin/*` 61 條，已排除 `origin/HEAD` 與 `origin/main`）。本回合離線作業，未執行 `git fetch`，未刪除任何分支。
- **同步修正**：修復 `scripts/branch-reconcile.js`（與 Codex 鏡像）未指定 `--base` 時誤用落後本機 `develop`、以及 `--include-remote` 未過濾基準分支與 `origin/main`／`origin/master` 的缺陷；並將 `origin/fix/conn-lifecycle-fable` 內未入庫的診斷證據原樣收錄至 [`2026-12-09-conn-lifecycle-fable-evidence.md`](2026-12-09-conn-lifecycle-fable-evidence.md)。

---

## 一、前次分流（`branch-triage.md`）9 條 c3 分支逐條核對

前次分流基準為 `origin/develop` `2d16347f6c`。重對現今 `origin/develop`（`3a90196b39`）後，9 條 c3 分支中有 **7 條已落地**、**1 條改歸 c1（已被 PM 裁定方案取代）**、**僅 1 條仍有未合入程式**。

| 分支 | Tip | 單號 | 現況判定 | 證據與處置說明 |
|---|---|---|---|---|
| `origin/fix/cap-recheck-all-gens-g2` | `28731b3fb3` | `01M9BE2Y5H` | **已落地（cherry 等價）** | `git cherry HEAD` 回 `-`；三條 astra g1 必修已由 `76127d38b0` 合入 `origin/develop`，無殘差。可封存。 |
| `origin/feat/hooklog-fields-g2` | `638948eb93` | `01M9CSAF62` | **已落地（祖先）** | `git merge-base --is-ancestor` 為真，已由 `4e2df453f3` 併入 `origin/develop`。可封存。 |
| `origin/fix/dispatch-closeout-p2-g2` | `bebf310450` | `01M9BD3C4R` | **已落地（祖先）** | `git merge-base --is-ancestor` 為真，已由 `85d31805c5` 路線併入 `origin/develop`。可封存。 |
| `origin/fix/qc-gate-archive-refs` | `12227991d5` | `01M9BD3C4R` | **已落地（cherry 等價）** | `git cherry HEAD` 回 `-`；已由 `94bbf11614` 重套並補上 g1 必修 `72954a3c4f`。可封存。 |
| `origin/feat/cn-clean-endpoint-g3` | `e3c16552e8` | `01M99NQP8Z` | **已落地（cherry 等價）** | `git cherry HEAD` 回 `-`；已由 `d34105a9ab` 併入 `origin/develop`。可封存。 |
| `origin/docs/controller-seat-plan` | `b291d4afb6` | `01M963A61F` | **已落地（祖先）** | `git merge-base --is-ancestor` 為真，計畫檔與 scope block 均已在 `origin/develop`。可封存。 |
| `feat/ar-friction-g3` | `2363d8c738` | `01M9CZ29HP` | **已落地（後代合併）** | 已由 `feat/ar-friction-g5-r` 合併 `9e0015724e` 落地（`scripts/ar-friction.js` 與測試均已在 `origin/develop`）。可封存。 |
| `origin/fix/m6-pm-adjudicated-g2` | `e419d9356c` | `01M9BE33R2` | **改歸 c1（已被取代，不可合併）** | 屬 12-09 06:34–12:56 的方案 A（在 `new-mechanism-gate.js` 新增約 480 行 code-review ledger chain 驗算）。同單後續於 13:13–14:01 依 PM `01M9CK1VYT` 裁定改採方案 B `fix/m6-at-cap-pm-msg-3`（合併 `2a3faaa25c`，移除到上限強制 convergence 的兩行）。兩方案互斥，不可疊回方案 A。**勘誤**：`docs/dev/backlog/autopilot-open-tasks.md:25` 誤記「`2a3faaa25c`（含 `2e842d8aba`、`e419d9356c`）」，實際上該兩筆並非 `2a3faaa25c` 的祖先。 |
| `origin/feat/pm-go-send` | `b8375444b8` | `01M99ZEN2K` | **唯一剩餘未合 c3 程式分支** | 含 `scripts/pm-go.js`（170 行）、`scripts/pm-go.test.js`（136 行）與 inventory 條目，末筆帶 `QC-Verdict: PASS`（2026-12-08）。**本回合不直接合入原因**：(1) 新增 `scripts/pm-go.js` 落入 `scripts/lib/managed-paths.json` 受管路徑，會觸發 M6 閘門 `new_file`（`no_plan`），目前 `project/plans/` 無對應計畫與 M6 收據；(2) 分支中間提交 `6e1dcbdf6b` 登記了 11 筆過時的 `leak-guard-registry.json` host 豁免，不可原樣搬入；(3) 現有 `scripts/pm-act.js` 與 `scripts/pm-ledger.js` 同屬 PM 動作腳本，建議由 PM 在 `01M99ZEN2K` 決定：補一頁 M6 計畫後只重套 `a31dff5f01` + `b8375444b8`（並改寫 `docs/dev/scripts-index.md`），或改歸檔收掉。 |

---

## 二、4 條 c4 分支（待 PM 裁定去留）

| 分支 | Tip | 日期 | 單號 | 內容與裁定重點 |
|---|---|---|---|---|
| `origin/chore/seat-token-baseline-2` | `6ed64c7923` | 2026-12-09 | `01M98G60E7` | 單一報告 `docs/dev/reports/2026-12-09-seat-token-baseline.md`，`develop` 沒有；待 PM 決定是否留存報告。 |
| `origin/docs/cn-cloud-routing-table` | `0dc9d5867b` | 2026-12-09 | `01M99NQP8Z` | 單一文件 `docs/dev/reports/2026-12-09-cn-cloud-routing-table.md`，`develop` 沒有；待 PM 決定是否留存決策表。 |
| `origin/feat/rust-hotpath-plan` | `44e0953d96` | 2026-12-06 | `01M93B563G`、`01M8YNB1YX` | P0L 量測腳本已入 `develop`（`d45e4df5e3`）；剩餘 6 份計畫／審查檔（含「合併 gate 瘦身與超時自動開單」一頁計畫），待 PM 決定是否補收。 |
| `origin/feat/scrub-apply` | `0e71b98766` | 2026-12-03 | `01M8WMA6MK` | 改動 4970 檔的大規模 `scrub --apply`，與白名單公開匯出路線（`tools/release/export-public.js`）重疊；待 PM 裁定直接封存。 |

---

## 三、其餘遠端非祖先分支總帳（共 55 條；含第一節 2 條未重複計入者與第二節 4 條，合計 61 條）

### 3.1 已落地／已被取代（cherry 等價 10 條 + 後續合併／重套 19 條，共 29 條，可封存）

- **cherry 等價（`plus=0`，10 條，含第一節已對帳之 3 條）**：
  - `origin/feat/cn-clean-endpoint`（`8882fc5f5e`）、`origin/feat/cn-clean-endpoint-g2`（`f848c83b66`）、`origin/feat/cn-clean-endpoint-g3`（`e3c16552e8`，已列第一節）
  - `origin/fix/bl-0452`（`6f9046457c`）、`origin/fix/cap-recheck-all-gens-g2`（`28731b3fb3`，已列第一節）、`origin/fix/gate-slow-tests`（`1906edcbe3`）、`origin/fix/pm-tool-defects`（`b086cda85a`）、`origin/fix/qc-gate-archive-refs`（`12227991d5`，已列第一節）
  - `origin/qualify/k31-beam-longcat-20261026`（`f54581286d`）、`origin/terraimp`（`bcf1f3c693`）
- **功能已由後續合併／重套落地（19 條；另 `origin/fix/m6-pm-adjudicated-g2` 已列第一節）**：
  - `origin/chore/bl-0504`（`317ef1c161`）→ `bb01c945c0` 重套
  - `origin/chore/bl-marks`（`09025c87f3`）→ `43b2e0cff3` 等併入
  - `origin/docs/s10-seat-slim`（`8d4203152f`）→ 實作已入 `6f0d2c8582`，僅舊計畫檔未入
  - `origin/docs/suite-cpu-cap-plan`（`004e2f6239`）→ 實作已入 `d8fe00f0a0`，僅舊計畫檔未入
  - `origin/eval/p0-m-plan-review`（`1a80901657`）、`origin/eval/p0-m-plan-review-land`（`e877c98e9e`）→ `68090dfa2b`（`land2`）併入
  - `origin/feat/lc-b`（`cc65e15e8b`）、`origin/feat/loop-convergence`（`340efa8a21`）→ 已由 `ee7b39d5d5`（`conv-wire`）與 `fa57721f0e`（`fix/lcb-gaps-g2`）落地缺口 1–3
  - `origin/feat/plan-to-tasks`（`4379c9f697`）→ 功能已由 `44bb9c53bb`、`fecfb858f0` 落地，僅舊計畫檔未入
  - `origin/feat/slim-scripts-claude-md`（`d064b326db`）→ `78d62cc6c6`（`fix/slim-scripts-land-r2`）落地
  - `origin/fix/bl-0497-v1-guard`（`11f72f428f`）→ `4e0456bd86` 併入（`review-author-endpoint-v1-suffix.test.sh` 已具 `0755` 執行位元）
  - `origin/fix/blr-code`（`86b00efe7e`）→ `c04db43ef8` 等併入
  - `origin/fix/local-slot-env-precedence-local`（`297d6a3a4a`）、`origin/fix/local-slot-env-precedence-test`（`ab2aa8b6bf`）→ `99d8a14a33`、`7f568d1ddb` 落地
  - `origin/fix/m6-pm-adjudicated-code-review`（`2e842d8aba`）→ 方案 A g1，同 `g2` 已由 PM 裁定 B `2a3faaa25c` 取代
  - `origin/fix/pane-send-r3`（`d0ac8a6b67`）→ `da023e23ef`、`aac0d50665` 落地
  - `origin/fix/post-merge-suite-timeout`（`e29da78eea`）→ `e984b402e5` 落地（`--max-min` 已在 `scripts/post-merge-suite.sh`）
  - `origin/fix/refill-hub-unknown-tail`（`18580d57f3`）→ 同目標已由 `fix/refill-hub-offline` 落地
  - `origin/fix/residue-bl`（`652f25f190`）→ `8dfd1d24f8` 重套

### 3.2 放棄／暫緩／盤點中間世代／證據／探針／封存前綴（共 26 條）

- **封存前綴（b 類，1 條）**：`origin/archive/fix/suite-cpu-cap`（`a48723c9fd`，`01M8XZ2F9P`）
- **盤點報告鏈與一次性草稿（8 條）**：`origin/chore/unmerged-branch-inventory`（`1a40dad042`）、`origin/chore/unmerged-branch-inventory-g2`（`00fea2cda2`）、`origin/chore/unmerged-branch-evidence`（`f5a7915452`）、`origin/chore/unmerged-branch-evidence-g2`（`584443017b`）、`origin/chore/unmerged-semantic-check`（`049194b936`，其 `conn-lifecycle-fable` 證據已收錄於本回合）、`origin/chore/finish-history-report`（`25c61bb3f7`）、`origin/chore/unsure-classify`（`8e64644ed6`）、`origin/chore/xs-triage`（`4f45826ccc`）
- **已明確暫緩／不移植／無活單實驗（6 條）**：
  - `origin/feat/flow-p2`（`42678e0b84`）、`origin/feat/flow-p2-r4`（`b3c77716c8`）、`origin/plan/fleet-stage-graph`（`3d1083d6fc`）：P1/P3 已落地，P2 依 `BL-0553`（`ac5f54f723`）暫緩。
  - `origin/fix/pm-d134`（`1bf3331ed7`）：PM `01M9CTTF2M` 裁定不移植、只封存。
  - `origin/feat/tool-retry-stats`（`c9823901d6`，2026-11-25，`01M895DH0Z`）：舊量測腳本、無活單，原分流已歸 c2。
  - `origin/evidence/glm-requalify-2026-11-20`（`f805171d5b`，`01M7VTPMHN`）：11-20 考核證據，封存後刪。
- **證據便條（已救出，1 條）**：`origin/fix/conn-lifecycle-fable`（`6dde458895`，`01M97E3EZV`）→ 唯一檔案 `NEW-EVIDENCE-FROM-PARENT.md` 已原樣收錄至 [`2026-12-09-conn-lifecycle-fable-evidence.md`](2026-12-09-conn-lifecycle-fable-evidence.md)（SHA-256 `57b9dcebc62bce0c15da7c5b9dfd8991ad01cd3aac5a2338d294bfca16fec727`），分支可安全封存。
- **探針與測試殘留（9 條）**：`origin/probe/agy-shell-1`～`5`（結論已入 `852fdd8dee`）、`origin/probe/cap-astra`（`c16dbd852b`）、`origin/probe/cap-neon`（`65efa2461c`）、`origin/probe/local-impl-glm_local`（`b8a6cf70b5`）、`origin/work`（`42730337d1`）。
- **進行中車道遠端鏡像（1 條）**：`origin/docs/seat-chores-plan`（`1e906ec8e9`，2026-12-10，`01M9DVCVWD`），同下節本地在途車道。

---

## 四、本地非祖先分支（10 條，屬 2026-12-09／10 在途車道或已落地收據）

| 分支 | Tip | 日期 | 單號 | 說明 |
|---|---|---|---|---|
| `docs/m6-ctx` | `1a2d2df86e` | 2026-12-09 | `01M9CY737K`、`01M9D1VRFJ` | M6 收據分支（`implementer-ctx-stats` 等） |
| `docs/m6-recon` | `0f538e92f2` | 2026-12-09 | `01M9CY737K` | M6 收據分支（`branch-reconcile`，已以 `672b41f02e` 落地） |
| `docs/rules-three-tier` | `52599f5340` | 2026-12-10 | `01M9DXE3YY` | 在途計畫車道（規則三層 r2） |
| `docs/seat-chores-plan` | `1e906ec8e9` | 2026-12-10 | `01M9DVCVWD` | 在途計畫車道（席位代辦 §3.11） |
| `feat/bookkeeping-census` | `374a18e26f` | 2026-12-10 | `01M9DV1DPS` | 在途實作車道 |
| `feat/cn-e2e-minimax-run` | `da03595ee8` | 2026-12-10 | `01M99NQP8Z` | 在途實作車道 |
| `feat/ctxlife-s4-resident-floor` | `f0630c8a44` | 2026-12-10 | `01M9DQ3Q9C` | 在途實作車道 |
| `feat/opasks-fleet-report` | `0efab58cb1` | 2026-12-10 | `01M9DWZ67V` | 在途實作車道 |
| `fix/context-land-gate-n4a` | `ba199a9057` | 2026-12-10 | `01M9E236J4` | 在途測試修正車道 |
| `fix/env-whitelist-drift` | `2bdf5009f1` | 2026-12-09 | `01M9CY737K` | 在途測試修正車道 |

---

## 五、盤點工具缺陷修復摘要

前次盤點出現 84 條假陽性 `c?`，根因為 `scripts/branch-reconcile.js` 未指定 `--base` 時一律採本機 `develop`，即便本機 `develop` 明顯落後 `origin/develop`（或本機沒有 `develop` 分支）。本次同步修正：

1. 未顯式傳入 `--base` 時，若本機 `develop` 不存在或為 `origin/develop` 的嚴格祖先，自動改用 `origin/develop` 並於 stderr 記錄提示；若兩者分歧則維持 `develop` 並於 stderr 警示；若本機 `develop` 領先則維持 `develop`。
2. 顯式傳入 `--base develop` 時尊重呼叫端參數，但若本機 `develop` 落後 `origin/develop` 仍在 stderr 警示。
3. `--include-remote` 同步排除已選定的基準 ref、`origin/main` 與 `origin/master`，與本地分支過濾一致。
4. 測試 `scripts/branch-reconcile.test.js` 補上 4 個測例（含修正前 3 項紅燈負對照），並透過 `scripts/sync-codex-plugin-skills.sh` 同步 Codex 鏡像。
