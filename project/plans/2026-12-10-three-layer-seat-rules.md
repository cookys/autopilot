# 三層席位規則設計與單席試驗方案

- Fleet-Task: `01M9DXE3YYNRQH17EPPPARR4XQ`
- 範圍：僅限 `autopilot` repo（不讀也不動外部 `~/.claude`；不動既有憑證保護掛鉤、不刪任何操作員規則內容）
- 狀態：實作完成並通過沙箱單席試驗；預設關閉（opt-in 白名單），先在一席試用後再決定是否擴大

---

## 一、背景與問題

目前每席啟動時常駐載入的規則未依角色與使用頻率分層：

1. **根規則檔過重且跨角色混塞**：`CLAUDE.md`（10,204 B／約 2,916 tok @ 3.5 B/tok，CJK 加權 3,337 tok）與 `AGENTS.md`（10,226 B／約 2,922 tok）把紅線、PM／Lead 編排紀律、分支合併程序、版本升版、CN gate 等全部常駐於每席。
2. **`SessionStart` 基礎模板未依角色拆分**：`src/hooks/handlers/session-start.js` 的 `buildBaseContext()` 對所有席位一律注入 `Agent brief first lines:`（含 `FABLE_OPUS_COST_LINE` 與 `Model-Reason:` 共 9 行），連不派子代理的一般席與實作席也每輪支付。
3. **程序細節常駐化**：大量只在合併、換版或派工時才用到的步驟被直接塞進常駐入口，墊高每席冷啟與清除後首輪固定開銷。

---

## 二、三層架構設計

以機器可讀清單 [`references/seat-rules/manifest.json`](../../references/seat-rules/manifest.json)（`schema: "seat-rule-layers/1"`）統一管理三層邊界、每層位元組上限、必保錨點與跨角色禁詞：

| 層級 | 載入時機 | 目標與邊界 | 檔案位置 | 單檔上限 |
|---|---|---|---|---:|
| **L1 核心原則** | 人人常駐（每席起席與派工皆載入） | 只留極短通用紅線與不可退讓底線：憑證與 `~/.claude` 隔離、沙箱測試、禁 `force-push`、無 hosted CI、證據優先與負對照、四級嚴重度詞彙、`[待決回覆]`／`show` 工具、L3 按需索引指標。 | `references/seat-rules/core.md` | 1,200 B |
| **L2 角色專屬** | 起席（`SessionStart`）或派工時依角色載入 | 僅載入該角色真正需要的命令、權責邊界與工作規範；以 `forbidden_anchors` 機械禁止跨角色規則外洩（例如一般席／實作席／審查席禁止出現 `open-decision.js open` 或 `Model-Reason:`）。 | `references/seat-rules/roles/{pm,lead,member,implementer,reviewer,research}.md` | 1,200 B |
| **L3 程序細節** | 用到時才讀（常駐為 0 B） | 完整工作流 SOP、合併／worktree 清理細節、完整派工標頭與深度 0 編排背景、目錄規則與長篇參考規範；由 L1／L2 的精簡指標按需導引。 | `references/seat-rules/procedural/{branch-and-merge,dispatch-and-review}.md` 及既有目錄規則／參考檔共 12 檔 | 無（按需） |

### 既有規則歸層對照

| 原有區段（`CLAUDE.md`／`AGENTS.md`／`SessionStart`） | 改後歸層 | 說明 |
|---|---|---|
| 憑證隔離、沙箱測試、禁 `force-push`、無 hosted CI、負對照、四級嚴重度、`[待決回覆]`／`show` | **L1**（`core.md`） | 所有席位共同紅線，完整保留，受 `required_anchors` 閘門保護。 |
| `open-decision.js open`、PM 排程／換版 go、不手寫產品碼 | **L2**（`roles/pm.md`） | 僅 PM 席載入。 |
| `request-decision.js send`、深度 0 委派、派工標頭與 `Model-Reason:`、合併整合 | **L2**（`roles/lead.md`） | 僅 Lead／Foreman 席載入。 |
| `fleet task` 狀態回寫（`task_progress running`、`fleet child start`、`waiting_on`）、XS 自修與分支衛生 | **L2**（`roles/member.md`） | 僅一般席載入。 |
| 派工 worktree 邊界、負對照、沙箱測試、鏡像同步、WIP 提交 | **L2**（`roles/implementer.md`） | 派工實作席依角色載入。 |
| 唯讀獨立審查、diff 實證、四級嚴重度綁行號 | **L2**（`roles/reviewer.md`） | 派工審查席依角色載入。 |
| 唯讀探索、結論綁檔名行號、spike before assert | **L2**（`roles/research.md`） | 派工調研席依角色載入。 |
| 完整 Worktree／孤兒清理／`affected-suites.js`／`check-phase-review-receipt.js`／live pin／CN gate | **L3**（`procedural/branch-and-merge.md`） | 開分支、合併或換版時才讀。 |
| 完整派工標頭範本、深度 0 編排 DAG／喚醒／`grep FAIL`／`pipefail`、跨平台技能觸發索引 | **L3**（`procedural/dispatch-and-review.md` 與 `references/CLAUDE.md`） | 派工或編排多階段任務時才讀。 |
| `{scripts,skills,references,platforms,mods}/CLAUDE.md`、`token-discipline.md`、`versioning.md`、`blind-dispatch.md`、`hetero-dispatch.md`、`evidence-discipline.md` | **L3**（既有檔案直接納管） | 維持單一正本，不重複複製。 |

---

## 三、載入機制（起席與派工）

### 1. 共用解析與載入模組（`scripts/lib/seat-rule-layers.js`）

- **開關與單席白名單（預設全關）**：
  - `AUTOPILOT_RULE_LAYERS=0`：最高優先強制關閉。
  - `AUTOPILOT_RULE_LAYERS_SEATS`：逗號分隔白名單（如 `canary-member--claude`），覆寫設定檔。
  - `~/.autopilot/config.json`：`{ "rule_layers": { "seats": ["canary-member--claude"] } }`（預設空陣列＝全關）。
- **角色解析**：依序讀取顯式參數／`AUTOPILOT_RULE_LAYER_ROLE`／`rule_layers.role` → 席位位址（`pm--claude`→`pm`、`*-lead--claude`／`infra-repo--claude`→`lead`、其餘→`member`）→ `scripts/lib/team.js` fallback。
- **快取前綴穩定性**：渲染出的 `[Autopilot Seat Rules — L1 Core + L2 Role:<role>]` 不含絕對路徑、時間戳或 session id，跨不同 session 與工作目錄維持 **100% byte-identical**。

### 2. 起席接線（`hooks/session-start.js` + `src/hooks/handlers/session-start.js`）

- 不新增掛鉤註冊（不動 `hooks/hooks.json`，符合 G1(b) 換 pin 即生效，免全機隊冷重開）。
- 只有命中白名單的席位才會收到三層注入塊，取代原本混塞跨角色模板的 `buildBaseContext`；其餘未列白名單的席位維持 **0 byte 改動**。
- `source === 'compact'` 時完整保留 `[Autopilot State Recovery — Post-Compaction]`，不遺失恢復狀態。
- fail-open：若規則檔讀取或解析異常，自動退回原 `SessionStart` 路徑，不中斷起席。

### 3. 派工與治理 CLI（`scripts/seat-rule-layers.js`）

- `node scripts/seat-rule-layers.js render --role <role> [--layer core|role|both] [--json]`：供派工端依角色載入 L1／L2 規則塊。
- `node scripts/seat-rule-layers.js measure [--divisor 3.5] [--json]`：機械量測改前與三層分項 bytes／token 數字。
- `node scripts/seat-rule-layers.js check [--json]`：驗證檔案存在、L1／L2 `max_bytes` 預算、`required_anchors` 零遺漏、`forbidden_anchors` 零跨角色外洩與 L3 索引路徑有效。
- `node scripts/seat-rule-layers.js pilot --seat <fleet-address> [--role <role>] [--json]`：於隔離沙箱實跑 `hooks/session-start.js`，驗證試驗席開啟、跨 session byte-stability 與非白名單席位零影響。

---

## 四、分項 Token 數字（機械實測）

量測命令：`node scripts/seat-rule-layers.js measure`（沿用 `scripts/measure-profile-context.js` 之 `divisor = 3.5 B/tok`，並附 `est_tokens_cjk = ceil(ascii/4 + nonAscii*1.5)` 避免中文低估）。

### 4.1 改前常駐基準

| 項目 | Bytes | est_tokens (B/3.5) | est_tokens_cjk |
|---|---:|---:|---:|
| `CLAUDE.md`（每席常駐） | 10,204 | 2,916 | 3,337 |
| `AGENTS.md`（非 Claude 席常駐） | 10,226 | 2,922 | 2,605 |
| `SessionStart` 靜態底線（default） | 959 | 274 | 275 |
| `SessionStart` 靜態底線（slim） | 795 | 228 | 234 |
| 技能描述總計（32 支，另軌已瘦身） | 6,634 | 1,896 | - |
| **Claude 席改前規則常駐合計（`CLAUDE.md` + `SessionStart slim`）** | **10,999** | **3,144** | **3,571** |

### 4.2 改後三層各元件

| 層級 | 檔案／對象 | Bytes | 上限 | est_tokens (B/3.5) | est_tokens_cjk |
|---|---|---:|---:|---:|---:|
| **L1 核心** | `references/seat-rules/core.md` | 1,025 | 1,200 | 293 | 415 |
| **L2 PM 席** | `references/seat-rules/roles/pm.md` | 862 | 1,200 | 247 | 313 |
| **L2 Lead 席** | `references/seat-rules/roles/lead.md` | 1,066 | 1,200 | 305 | 413 |
| **L2 一般席** | `references/seat-rules/roles/member.md` | 883 | 1,200 | 253 | 329 |
| **L2 實作席** | `references/seat-rules/roles/implementer.md` | 866 | 1,200 | 248 | 356 |
| **L2 審查席** | `references/seat-rules/roles/reviewer.md` | 582 | 1,200 | 167 | 267 |
| **L2 調研席** | `references/seat-rules/roles/research.md` | 436 | 1,200 | 125 | 203 |
| **L3 程序細節** | 12 檔按需合計（起席常駐 0） | 333,889 | - | 95,403 | 84,886 |

### 4.3 各角色起席常駐合計（`L1 + L2`）對照改前

| 角色 | L1 Bytes | L2 Bytes | 常駐合計 Bytes（含標頭） | est_tokens (B/3.5) | est_tokens_cjk | 降幅（vs `CLAUDE.md`+SS slim） | 降幅（vs `AGENTS.md`） |
|---|---:|---:|---:|---:|---:|---:|---:|
| `pm`（PM 席） | 1,025 | 862 | 1,935 | 553 | 741 | **-82.4%**（-9,064 B） | **-81.1%** |
| `lead`（Lead 席） | 1,025 | 1,066 | 2,141 | 612 | 841 | **-80.5%**（-8,858 B） | **-79.1%** |
| `member`（一般席） | 1,025 | 883 | 1,960 | 560 | 758 | **-82.2%**（-9,039 B） | **-80.8%** |
| `implementer`（派工實作席） | 1,025 | 866 | 1,948 | 557 | 786 | **-82.3%**（-9,051 B） | **-81.0%** |
| `reviewer`（派工審查席） | 1,025 | 582 | 1,661 | 475 | 696 | **-84.9%**（-9,338 B） | **-83.8%** |
| `research`（唯讀調研席） | 1,025 | 436 | 1,515 | 433 | 632 | **-86.2%**（-9,484 B） | **-85.2%** |

> 註：在單席試跑階段，根 `CLAUDE.md` 與 `AGENTS.md` 尚未全面裁剪（避免未試驗前影響全體席位），因此本階段 `SessionStart` 內呈現的是「單席開啟 L1+L2 取代舊靜態模板」的真實行為驗證；當單席試跑滿觀察窗並經 PM 核准進入全量階段，將根 `CLAUDE.md`／`AGENTS.md` 收斂為指向 L1+L2 的薄殼時，上述 -80.5%～-86.2% 的常駐節省即全額兌現。

---

## 五、單席試跑方案（先在一席試）

### 啟用方式（僅對目標單席生效）

在目標試驗席的 `~/.autopilot/config.json` 寫入（或透過該席啟動環境變數 `AUTOPILOT_RULE_LAYERS_SEATS=<seat-member>`）：

```json
{
  "slim_prefix": true,
  "rule_layers": {
    "seats": ["<target-canary-seat--claude>"]
  }
}
```

### 驗收指標（48 小時觀察窗）

1. **前綴穩定性**：目標席連續兩次 `clear`／`startup` 的 `SessionStart` 前綴 `sha16` 一致，第 2 次呼叫快取命中率無退化。
2. **無副作用隔離**：同主機未列白名單的其他席位 `SessionStart` 輸出與改前 100% 相同。
3. **違規率不升**：目標席 48 小時掛鉤違規擋停率增幅 < 10%，憑證保護掛鉤攔截行為零退化。

### 立即回滾指令

移除 `config.json` 中的 `rule_layers.seats`（改為 `[]`），或設環境變數 `AUTOPILOT_RULE_LAYERS=0`，下一次 `SessionStart` 即刻恢復舊行為，不需重建任何二進位。

---

## 六、未做與後續項

- **未在此單裁減根 `CLAUDE.md`／`AGENTS.md`**：依「先在一席試」原則，保留根檔完整以免影響非試驗席與既有規則錨點；待單席試跑觀察通過並取得 PM go 後，再進入第二階段裁剪根檔與接線外部派工腳本預設旗標。
- **未動外部 `~/.claude/CLAUDE.md`**：受安全紅線與 repo 邊界限制，全域規則檔由後續 operator／infra-repo 流程比對同步。

## 七、Phases
<!-- phases:v1 -->
| # | label | size | acceptance_cmd | 上線 |
|---|---|---|---|---|
| P0 | 三層規則檔、解析模組、治理 CLI、起席接線（預設關，單席 opt-in）、codex 鏡像與登記（分支 feat/lane-01M9DXE3YY-r3） | M | `timeout 300 nice -n 19 node --test scripts/tests/seat-rule-layers.test.js && cmp scripts/lib/seat-rule-layers.js platforms/codex/plugin/scripts/lib/seat-rule-layers.js && cmp scripts/seat-rule-layers.js platforms/codex/plugin/scripts/seat-rule-layers.js && grep -q seat-rule-layers docs/scripts-inventory.md` | 2026-12-11 |
<!-- /phases -->
驗收指令從分支的 repo 根目錄執行。上線後先只在一席 opt-in（見第五節），預設關閉；回滾為移除該席設定。

## 八、Change-policy decisions
- Compatibility impact: internal-only。起席接線只在 AUTOPILOT_RULE_LAYERS_SEATS 或 rule_layers.seats 列到的席位生效；未列入的席位注入內容與改前位元組相同。
- Dependency decision: none（內建模組）。
- 需求出處：PM 派工 fleet 單 01M9DXE3YYNRQH17EPPPARR4XQ（交出設計與分項 token 數字，先在一席試）。

## 九、Scope（M6）
```yaml
scope:
  - { id: three-layer-seat-rules, repo: autopilot, paths: [docs/dev/reports/2026-12-10-three-layer-seat-rules-pilot.md, docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/session-start.js, platforms/codex/plugin/references/seat-rules/core.md, platforms/codex/plugin/references/seat-rules/manifest.json, platforms/codex/plugin/references/seat-rules/procedural/branch-and-merge.md, platforms/codex/plugin/references/seat-rules/procedural/dispatch-and-review.md, platforms/codex/plugin/references/seat-rules/roles/implementer.md, platforms/codex/plugin/references/seat-rules/roles/lead.md, platforms/codex/plugin/references/seat-rules/roles/member.md, platforms/codex/plugin/references/seat-rules/roles/pm.md, platforms/codex/plugin/references/seat-rules/roles/research.md, platforms/codex/plugin/references/seat-rules/roles/reviewer.md, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/seat-rule-layers.js, platforms/codex/plugin/scripts/seat-rule-layers.js, platforms/codex/plugin/src/hooks/handlers/session-start.js, project/plans/2026-12-10-three-layer-seat-rules.md, references/seat-rules/core.md, references/seat-rules/manifest.json, references/seat-rules/procedural/branch-and-merge.md, references/seat-rules/procedural/dispatch-and-review.md, references/seat-rules/roles/implementer.md, references/seat-rules/roles/lead.md, references/seat-rules/roles/member.md, references/seat-rules/roles/pm.md, references/seat-rules/roles/research.md, references/seat-rules/roles/reviewer.md, scripts/lib/config-keys.json, scripts/lib/seat-rule-layers.js, scripts/seat-rule-layers.js, scripts/tests/seat-rule-layers.test.js, src/hooks/handlers/session-start.js] }
```
