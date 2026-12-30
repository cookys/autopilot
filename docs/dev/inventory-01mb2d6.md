# autopilot 文件盤點（只盤點、不改正文）

- Fleet-Task: 01MB2D6AYW48KN47FSZ5KHF07V
- 盤點日：2026-12-30（HEAD 36a46ff）
- 範圍：`skills/`（34 個）、`AGENTS.md`、`CLAUDE.md`、子目錄規則（`mods/`、`platforms/`、`references/`、`scripts/`、`skills/` 各一對）、`.claude/knowledge/`、`docs/dev/`、`hooks/` 與 `hooks/hooks.json`、`hooks/gates.tsv`、`hooks/gates-registry.tsv`、`.githooks/`。
- 排除：已裁定的 8 處矛盾與計畫搬移（照原訂做，不重讀、不重列）；守門私有層（autopilot-guard）——本席無存取，彙整不到處一律寫「未查到」。
- 本檔只交表：不改正文、不搬檔案、不碰守門檔行為、不碰線上服務。

## 方法與證據限制（先讀）

| 檢查 | 工具／來源 | 結果 |
|---|---|---|
| 掛鉤清單與分級 | `node scripts/check-hook-inventory.js` | rc=0：共 **59** 條（default-on 43、opt-in 15、disabled 1：`owner-question-guard`）＋ mods 1（獨立層，不計入）；`knowledge-start` 經 `subagent-start-chain.js` 傳入，不計入此 59 條權威清單 |
| 近 14 天擋案次數 | `node scripts/hook-log-tally.js --days 14` | rc=2「cannot read the log file」——本沙箱無 `~/.local/state/autopilot/hook-log.jsonl`，**全表近 14 天欄一律「未查到」** |
| 技能呼叫次數 | `scripts/usage-daily-report.js` 讀 `skill-usage-<YYYY-MM>.jsonl`（state 目錄） | 本沙箱無 state 目錄，**呼叫頻率全數「未查到」**；§1「很少被叫到」只列結構性候選，不斷言頻率 |
| 本席記憶索引 | `memory/MEMORY.md` | 本席工作區未查到該檔；記憶盤點僅能以 `.claude/knowledge/INDEX.md` 代檢 |
| 事故來源 | `hooks/gates-registry.tsv` 的 incident 欄、`hooks/gates.tsv` 的 post_hoc 欄、`docs/dev/ironlaw-to-gate-map.md`、`docs/dev/hook-gate-classes.md` 的 Retired 段 | 有 incident 單號者引單號；`gates.tsv` 三條 post_hoc 欄自承「未知：M4/M7d 起才有決定紀錄」 |

欄位定義：**真事故**＝有單號或事故敘述的擋案來源；**近14天次數**＝`hook-log-tally.js` 14 天窗內的 block/would_block 筆數；**誤擋次數**＝同窗內經 override/appeal 或事後證明誤擋的筆數；**建議**＝保留／複核／拿掉的盤點建議（拿掉建議只針對「無真事故＋查不到擋案證據」的條目，且不直接改行為）。

---

## 1. 技能：重複與合併建議、很少被叫到的候選

### 1.0 技能總表（34 列；`skills/*/SKILL.md` 實測）

| 技能 | 行數 | description 首句（原文摘要） |
|---|---:|---|
| `agent-call` | 46 | Contact a running coding-agent session via fleet v2. |
| `audit` | 86 | Compare two existing implementations for feature parity and missing items. |
| `brainstorm` | 53 | Pre-code Socratic design exploration; gates coding until approved. |
| `ceo-agent` | 412 | Full delegation — you own the goal end-to-end. |
| `debug` | 106 | Evidence-first debugging for correctness bugs, crashes, and flaky tests. |
| `dev-flow` | 145 | Start before code. |
| `distill` | 262 | Distill recurring procedures into personal skills (never autopilot). |
| `doc-sync` | 143 | Report-only doc-vs-code drift audit. |
| `engine-onboarding` | 266 | Qualify a new model/engine by role. |
| `finish-flow` | 138 | Size-keyed closing checklist for dev-flow's finish node. |
| `fleet-usage` | 75 | 呼叫任何 fleet 工具之前先讀（原文首句較長，此處截斷摘要）。 |
| `handoff` | 57 | Write or resume a mid-work handoff doc. |
| `harness-maintenance` | 61 | Audit or refresh Autopilot harness capability state across Codex, Claude Code, agy, Grok, and peers. |
| `hetero-review` | 50 | Router for dual heterogeneous review on frozen plan rubrics or code diffs. |
| `l3` | 35 | Level 3 CEO front-door: inline autonomy. |
| `l4` | 53 | Terse CEO front-door (Level 4): one background worktree foreman running dev-flow with depth-0 qc. |
| `l5` | 64 | Terse CEO front-door (Level 5): worktree foreman plus heterogeneous implementer via engine implement-review. |
| `l6` | 119 | Level 6 CEO front-door: hetero implementer and verification author. |
| `lead-watch` | 52 | Opt-in for leads only (never workers): proactively check overdue reports or idle members with open work. |
| `learn` | 252 | Record a hard-won fact, or audit MEMORY.md. |
| `next` | 135 | Scan projects, plans, backlog, and proposals to recommend the next highest-priority task. |
| `onboard` | 119 | Detect repo reality and scaffold `.claude/*-config.md`. |
| `profiling` | 105 | Evidence-first profiling for latency, CPU, and memory. |
| `project-lifecycle` | 18 | Bootstrap, organize, or archive project docs and INDEX. |
| `quality-pipeline` | 203 | Pre-commit and pre-merge gates: tests, scan, and review. |
| `repo-hygiene` | 58 | Repo cleanup: 清分支、清 worktree、prune、磁碟與 disk 空間回收（cleanup）。 |
| `research-to-ship` | 107 | Human-gated pipeline: research → plan → rubric review → project → dev-flow. |
| `retro` | 154 | Git-history retrospective: velocity, test ratio, focus. |
| `showcase` | 29 | 把進度表與要給操作員看的成果發到全機隊統一的「成果書架」，用固定網址回報（原文首句較長，此處截斷摘要）。 |
| `survey` | 135 | External tech investigation (researcher + skeptic). |
| `team` | 137 | Decide when to parallelize L/XL tasks, pick team roles, and dispatch safely by dependency. |
| `test-strategy` | 105 | Testing strategy: pyramid, regression scope, flaky tests. |
| `think-tank` | 178 | Multi-role debate for strategic decisions. |
| `think-tank-dialectic` | 30 | Hegelian dialectic for an irreversible stalemate. |

補充：`ls skills/*/SKILL.md` = 34；無「未查到」列。

34 個技能的 `description` 已逐一讀過。重複不是「主題相近」就算，下列只列觸發面真的重疊、或一個技能本質上只是另一個的入口/子集者。

### 1.1 重複／合併建議

| 建議 | 依據（觸發面重疊） | 建議動作 |
|---|---|---|
| `/l3` `/l4` `/l5` `/l6` 四個技能合併為 `ceo-agent` 的 front-door 參數（`--level`），保留舊名為 alias | 四者 description 都是「Level N CEO front-door」，正文都寫「Terse front-door into `autopilot:ceo-agent`」，差異只在姿態（inline／背景 foreman／hetero implementer／hetero 驗證作者）與 startup 預填；`l3/SKILL.md` 已自承「The front-door changes startup ONLY」 | 合併評估：單一技能＋level 參數表；alias 保留一版，避免既有 `/lN` 呼叫斷掉 |
| `think-tank` 與 `think-tank-dialectic` 合併 | 前者「Multi-role debate for strategic decisions」，後者「Hegelian dialectic for an irreversible stalemate」——後者是前者在僵局下的子模式，description 觸發詞（"irreversible decision"）被前者的 "tradeoff analysis" 涵蓋 | dialectic 降為 `think-tank` 的模式旗標；若保留獨立檔，description 必須互斥（dialectic 只接「已宣告不可逆且僵局」） |
| `brainstorm`、`survey`、`research-to-ship` 三者分工寫死在 description | brainstorm＝pre-code Socratic 設計探索（擋 coding）；survey＝外部技術調查（researcher + skeptic）；research-to-ship＝human-gated research→plan→rubric review→dev-flow。survey 是 research-to-ship 的第一段，brainstorm 與 survey 都接「先想清楚再寫碼」 | 不合併；改 description 互斥句：survey 只做外部事實調查不產計畫；research-to-ship 必須有人 gate；brainstorm 只在單一 repo 內設計探索 |
| `debug`、`profiling`、`test-strategy` 的「flaky tests」邊界 | debug 明列 flaky tests；test-strategy 也明列 flaky tests；profiling 與 debug 都是「Evidence-first」起手式 | 不合併；debug 接正確性/崩潰，test-strategy 接測試設計與 flaky 分流（誰先判 flaky 歸 debug，策略歸 test-strategy），profiling 只接延遲/CPU/記憶體 |
| `finish-flow` 與 `quality-pipeline` 邊界 | finish-flow＝dev-flow finish 節點的關閉清單；quality-pipeline＝pre-commit/pre-merge 閘門（tests、scan、review）。兩者都在「收尾前」觸發，容易互相呼叫 | 不合併；finish-flow 只管流程狀態關閉，quality-pipeline 只管閘門證據；互相引用要寫「先 quality-pipeline 後 finish-flow」順序 |
| `learn` 與 `retro` 與 `harness-maintenance` 的知識寫入面 | learn＝記一條 hard-won fact 或稽核 MEMORY.md；retro＝git 歷史回顧（velocity/test ratio）；harness-maintenance＝稽核 harness 跨引擎能力。learn 的 MEMORY.md 稽核與 retro 的歷史回顧都可能產出知識條目 | 不合併；learn 只接「單一事實寫入」，retro 只產報告不直接寫 knowledge，harness-maintenance 只稽核不改 |
| `next`、`onboard`、`project-lifecycle` 的「接手新專案」面 | next＝掃專案/計畫/backlog 推薦下一步；onboard＝偵測 repo 現況並 scaffold `.claude/*-config.md`；project-lifecycle＝bootstrap/organize/archive 專案文件與 INDEX。onboard 與 project-lifecycle 都在 scaffold 文件 | 不合併；onboard 只做偵測＋config scaffold；project-lifecycle 只做文件/INDEX 生命週期；next 只推薦不寫檔 |
| `doc-sync` 與 `distill` 的「掃描再產出」面 | doc-sync＝report-only 的 doc-vs-code drift 稽核；distill＝把重複程序蒸餾成個人技能。兩者都「先掃描再決定做什麼」，但產出物不同（報告 vs 技能） | 不合併；doc-sync 維持 report-only（改正文是另一件事），distill 只接程序蒸餾 |
| `hetero-review` 與 `quality-pipeline` 的 review 面 | hetero-review＝凍結 rubric 上的雙異質審查 router；quality-pipeline 的 review 是合併前閘門的一環 | 不合併；hetero-review 只接「凍結 rubric」審查，quality-pipeline 的 review 若無凍結 rubric 應轉 hetero-review 或明寫為非凍結審查 |
| `handoff` 與 `session-handoff`（hook）／`learn` 的接力面 | handoff 技能＝寫或續接 mid-work handoff 文件；hook `session-handoff` 是 SessionEnd 記錄。名稱相同、層次不同（技能 vs 機械記錄） | 不合併；文件需在盤點表或 `skills/CLAUDE.md` 明寫「技能寫人讀的 handoff，hook 只做機械記錄」，避免同名混淆 |

### 1.2 很少被叫到的候選（呼叫次數未查到）

遙測在 state 目錄（`skill-usage-<YYYY-MM>.jsonl`），本席沙箱無此目錄，**以下不是頻率證據**，只是結構訊號（正文很薄、opt-in、或觸發面窄），供有遙測的席位用 `usage-daily-report.js` 第 2 行「零使用 skill」核對：

| 候選 | 結構訊號 | 核對方式 |
|---|---|---|
| `project-lifecycle` | 18 行（全庫最薄） | usage-daily-report 零使用名單 |
| `think-tank-dialectic` | 30 行，且為 think-tank 子模式 | 同上；若零使用，支持 §1.1 合併 |
| `showcase` | 29 行，單一用途（成果書架） | 同上 |
| `l3`、`l4`、`l5`、`l6` | 各 35–119 行，front-door 薄包裝 | 同上；若四者合計低，支持合併為 ceo-agent 參數 |
| `lead-watch` | description 明寫「Opt-in for leads only (never workers)」，觸發面限 lead | 同上；lead 席位才有意義 |
| `harness-maintenance`、`engine-onboarding` | 觸發面窄（跨引擎稽核／新引擎資格），屬低頻維護型 | 同上；低頻不必然該刪，維護型技能本就稀疏 |
| `fleet-usage` | description 明寫「呼叫任何 fleet 工具之前先讀」——應為高頻，若遙測顯示低，可能是 description 沒被模型讀到而非真沒用 | 反向核對：低頻反而是警訊 |

### 1.3 規則／知識層的盤點附註（不改正文）

- `.claude/knowledge/INDEX.md` 自承「最近學習」上限 10 條，但表內有 11 列（2026-08-25 兩列相鄰），且多條 `last-verified` 慣例未在 INDEX 層強制——屬可機械檢查的漂移，列入 §3。
- `INDEX.md` 的 cross-repo mirror 段落仍寫 `cp ~/projects/...`（主機路徑寫入知識檔），與 pre-commit 門「不寫 home-directory 路徑」精神衝突；本盤點只標記，不改。
- 34 個技能中只有 `fleet-usage` 用中文 description，其餘皆英文——觸發面不一致，屬 §3 的 lint 候選。

---

## 2. 掛鉤與關卡限制逐條

### 2.1 主表（`hooks/hooks.json` + `opt-in-manifest.json` 實測 59 條：default-on 43、opt-in 15、disabled 1）

來源：`node scripts/check-hook-inventory.js`（rc=0，2026-12-30 實跑）。`gates.tsv` 的 5 條（depth0-delegate-gate、dispatch-model-guard、subagent-budget、operator-quote-source-guard 已併入上表對應列；`stop-aggregator` 不在 hooks.json 59 條，移至 §2.5）——併入依據：id 在 hooks.json 59 條清單內。`knowledge-start` 經 `subagent-start-chain.js` 傳入，不計入此 59 條權威清單，列於 §2.5。`gates-registry.tsv` 無條目者真事故欄寫「未查到」，不以舊表敘述補編。近 14 天／誤擋：**全數未查到**（`hook-log-tally.js` rc=2，無 live log）。

**default-on（43）**

| 掛鉤 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|
| `advisory-relay` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `agent-usage-close` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `ask-decision` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `askpm-log` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `askpm-remind` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `audit-log` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `awaiting-owner` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `bg-quiet-sweep` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `claude-home-read-guard` | 01M7YMZ06ZQRH4QAQF30XCMTNZ（registry） | 未查到 | 未查到 | 保留：紅線類，有 incident 單號 01M7YMZ06ZQRH4QAQF30XCMTNZ（registry）；誤擋未查到 |
| `cn-cli-outbound-guard` | 資料外送（registry，無單號） | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `context-budget` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `context-land-gate` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `cost-tracker` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `depth0-delegate-gate` | 子規則：depth0-secret-print 01M7KW98HVPK9B9Y73DTDFP251、depth0-tmux-server 01M9RRCQKPACQR749D8V118C4N、depth0-recursive-delete 無、depth0-live-checkout 01MAKP7V4X40WFAHKSXPHECZT1（registry）；gates.tsv post_hoc 未知 | 未查到 | 未查到 | 保留：紅線類，有 incident 單號 01M7KW98HVPK9B9Y73DTDFP251、01M9RRCQKPACQR749D8V118C4N、01MAKP7V4X40WFAHKSXPHECZT1（registry）；誤擋未查到 |
| `dirty-protected-paths` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `dispatch-model-guard` | 花費（registry，無單號）；gates.tsv post_hoc 未知 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `failure-escalation` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `fleet-task-now` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `lease-progress-emit` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `native-msg-flush` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `native-msg-record` | 憑證請求（registry，無單號） | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `operator-quote-source-guard` | PM 裁定 01MAKR2MQWD241R4T6S3KGD50Q，不擋（gates.tsv） | 未查到 | 未查到 | 保留：有 PM 裁定單號 01MAKR2MQWD241R4T6S3KGD50Q（gates.tsv，不擋）；誤擋未查到 |
| `past-reference-recall` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `pii-read-guard` | 個資（registry，無單號） | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `plan-receipt` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `redo-on-reject` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `rolling-input-record` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `runs-watch-autostart` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `secret-output-redact` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-handoff` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-mode-end` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-mode-refresh` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-poll-warn` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-start` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `session-tasks` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `state-checkpoint` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `subagent-budget` | 花費（registry，無單號）；gates.tsv post_hoc 未知 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `subagent-fleet-task` | 未查到（hooks/README.md 記載 default-on、fail-soft 寫回；registry/gates.tsv 無條目） | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `subagent-refill` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `task-boundary-clear` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `unmerged-ship-advisory` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `version-drift-check` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |
| `waiting-on-remind` | 未查到 | 未查到 | 未查到 | 保留：記錄／提示類或無 incident 紀錄；誤擋未查到 |

**opt-in（15）**

| 掛鉤 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|
| `accumulator` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `bash-workdir-prefix` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `batch-format` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `branch-protection` | 01MAKP7V4X40WFAHKSXPHECZT1（registry） | 未查到 | 未查到 | 保留：有 incident 單號 01MAKP7V4X40WFAHKSXPHECZT1（registry）；誤擋未查到 |
| `check-console` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `commit-secret-scan` | 憑證（registry，無單號） | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `design-quality` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `exec-boundary` | 01MAKP7V4X40WFAHKSXPHECZT1（registry） | 未查到 | 未查到 | 保留：有 incident 單號 01MAKP7V4X40WFAHKSXPHECZT1（registry）；誤擋未查到 |
| `per-turn-gate` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `plan-gap-hint` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `pm-output-cap` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `reload-watch` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `session-summary` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `test-runner` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |
| `work-order-adopt` | 未查到 | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄（未查到） |

**disabled（1）**

| 掛鉤 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|
| `owner-question-guard` | 未查到 | 未查到 | 未查到 | 拿掉候選：disabled 且無 incident |

### 2.2 已退役／已移除（不再是現行限制，列入以防重列）

| 項目 | 狀態 | 來源 |
|---|---|---|
| `close-dangling-guard`（done 關閉文字檢查） | C4 退役，檔與註冊已移除 | `docs/dev/hook-gate-classes.md` Retired 段 |
| `pm-terminal-call-guard` 的格式規則（26 字元 id 強制、必填 `殘餘:` 行） | C4 移除 | 同上 Retired 段 |
| `foreman-guard` | 退役，保留事後複核 | `docs/dev/ironlaw-to-gate-map.md` 第 6 列 |
| `check-loop-convergence.js` gate 1/3、`check-foreman-polling.js` | 機械閘門（非 hooks.json 掛鉤），事故 2026-07-14 codex replay-driver（8 代 artifact、tests_executed 全程 false）與 game-repo-2 `5ca9b104` | `docs/dev/ironlaw-to-gate-map.md`；近14天／誤擋：未查到 |

### 2.3 `.githooks` pre-commit 關卡（非 hooks.json，逐條）

| 關卡 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|
| 寫 home-directory 路徑（`/home/<user>`）入檔即拒 | 無單號紀錄 | 未查到 | 未查到 | 保留（低成本文字掃描）；建議補單號來源 |
| 新暫存目錄前綴未登記 `scripts/lib/tmp-residue-registry.json` 即拒 | 無單號紀錄 | 未查到 | 未查到 | 複核：無事故紀錄，確認有無席位因此被誤擋 |
| 新 `*.test.sh` 未設可執行位（mode 100755）即拒 | 無單號紀錄 | 未查到 | 未查到 | 保留（機械檢查，誤擋成本低） |
| 修改鏡像檔未跑 `scripts/sync-codex-plugin-skills.sh` 即拒 | 無單號紀錄 | 未查到 | 未查到 | 保留（鏡像漂移事故模式明確） |

### 2.4 跨 repo 關卡（`gates-registry.tsv` 中 repo≠autopilot 者）

本席只彙整，不評斷他 repo 事故：`check-merge-review`（fleet，01MAC41PBTWFJYBJ4SAQ2R9Q6Y）、`reopen-sid-check`（hangar，01MAD3WH9H4FGKWFCME0H944AR）、`hangar-lint-k47`（hangar，01MA7THJKPRYSMWEVCX6CRFEJV）、`model-dyno-render-row-gate`（llm-playground，01MA8YFP3D6P5D831R8M7ZXS5X）、`tmux-server-guard-rha-one-line`（hangar，01MAFYD08M0SDPPTJMQZ045ZJD）、`twgame-brand-builds`（twgameproject，01MAKEBFZJK854C6CSSVZQD2D9）。近14天／誤擋：未查到（本席無他 repo log）。

### 2.5 非 hooks.json 59 條的關卡／掛鉤（來源未混入 §2.1）

| 項目 | 身分／來源 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|---|
| `knowledge-start` | 經 hooks.json 的 `subagent-start-chain.js` 傳入（hooks/README.md 記載）；不計入 `check-hook-inventory.js` 的 59 條權威清單 | 未查到（registry/gates.tsv 無條目） | 未查到 | 未查到 | 保留：chain 傳入的 SubagentStart 成員，不屬 §2.1 的 59 條；incident 未查到 |
| `stop-aggregator` | gates.tsv（operator M0 機械化計畫 2026-12-02，`hooks/stop-aggregator.js`）；不在 hooks.json 59 條 | 未查到（gates.tsv post_hoc 僅稽核說明） | 未查到 | 未查到 | 保留；勿宣稱屬 hooks.json 59 條 |
| `pm-terminal-call-guard` | `hooks/_shared/gate-mode.js` RETIRED_LOG_IDS（off）＋ `hooks/fleet-hook-run.sh` 墓碑跳過；`hooks/README.md`／hook-tombstone.test.js 記載退役 | 未查到 | 未查到 | 未查到 | 保留墓碑：退役檔，勿重新接線 |
| `inbox-drain-gate` | `hooks/_shared/retired-hooks.js` RETIRED_STOP_MEMBERS（自 Stop MEMBERS 移除） | 未查到 | 未查到 | 未查到 | 同上：退役 |
| `pm-backlog-stop-gate`、`pm-p0-stop-gate` | `retired-hooks.js`（Removed hooks 01MAKR2MQWD241R4T6S3KGD50Q） | 未查到 | 未查到 | 未查到 | 同上：退役 |
| `pm-intake-c` | `hooks/fleet-hook-run.sh` 墓碑跳過（`drop_intake`）；`hooks/tests/pm-seat-gate-tombstones.txt` 列入；不在 hooks.json 59 條 | 未查到 | 未查到 | 未查到 | 同上：退役／墓碑 |
| `decision-gate-guard`、`decision-recall-guard`、`lease-reclaim-guard` | `hooks/fleet-hook-run.sh` 墓碑跳過清單；`hooks/*.js` 檔仍在，但 hooks.json 59 條無此三者 | 未查到（registry/gates.tsv 無條目） | 未查到 | 未查到 | 複核：確認無其他接線路徑後再定去留（本盤點只標記） |
| `class-close-guard` | `hooks/fleet-hook-run.sh` 墓碑跳過清單；不在 hooks.json 59 條 | 未查到 | 未查到 | 未查到 | 複核：同上 |
| 其他 hooks/*.js 檔但不在 59 條（如 `fleet-stop`、`pm-own-fault-gate`） | `retired-hooks.js`／未查到接線 | 未查到 | 未查到 | 未查到 | 未查到：逐一接線來源未在本盤點範圍內 |

---

## 3. 該做成技能或腳本而沒做的清單

只列本盤點過程中發現「手動查證成本高、且已有現成工具範式可複用」的缺口；已存在的工具不重列（例如 `scripts/check-hook-inventory.js`、`scripts/hook-log-tally.js`、`scripts/usage-daily-report.js`、`scripts/check-claude-md-inventory.js` 已存在）。

| 缺口 | 建議形態 | 依據（本盤點的實際痛點） |
|---|---|---|
| 盤點本身無腳本：34 個技能 description 讀取、59 條掛鉤分級、gates.tsv／registry／hooks.json 三方一致性要人工逐一比對 | 腳本：`scripts/docs-inventory.js`（唯讀），輸出技能描述表＋掛鉤分級表＋三方不一致清單；本檔的 §1/§2 骨架可直接由它生成 | 本次盤點靠手動 python 抽 description、人工對照 gates.tsv 與 registry；`check-hook-inventory.js` 只驗 hooks.json＋manifest，未驗 gates.tsv 的 5 條與 registry 的 incident 欄 |
| `gates.tsv` 三條 post_hoc 自承「未知：M4/M7d 起才有決定紀錄」，但無人定期補 | 腳本：`scripts/gate-posthoc-refresh.js`，從 `hook-log.jsonl` 回填 post_hoc 欄（或標記「仍無資料」），並在 14 天窗內 block=0 時提醒複核 | §2.1 中 `depth0-delegate-gate`、`dispatch-model-guard`、`subagent-budget` 的 post_hoc 欄至今仍是「未知」 |
| 技能呼叫遙測在 state 目錄、repo 內無對應報告入口，導致「很少被叫到」只能靠結構猜 | 技能或腳本：repo 內薄包裝 `scripts/skill-usage-report.sh`，呼叫既有 `usage-daily-report.js` 並在無 state 目錄時明說「未查到」而非靜默零 | §1.2 全數未查到；`usage-daily-report.js` 已有「零使用 skill」第 2 行，但入口在 scripts 深處且無文件指向 |
| `.claude/knowledge/INDEX.md` 的 10 條上限與 `last-verified` 30 天慣例無機械檢查 | 腳本：`scripts/check-knowledge-index.js`，查超過上限、超過 30 天未驗證、INDEX 表列與實際檔案對不上 | 本盤點發現 INDEX 表內 11 列違反上限自訂；多條 last-verified 慣例只寫在文件裡 |
| 技能 description 觸發面重疊無 lint（§1.1 的合併建議靠人工讀） | 腳本：`scripts/check-skill-descriptions.js`，查 description 缺失、重複觸發詞、語言不一致（現 33 英文 1 中文） | §1.1 的 10 組重疊皆人工發現；`eval-skill-triggers.js` 存在但只評估觸發品質，不查互斥 |
| `docs/dev/` 與 `skills/` 的互指（MUST-READ、references 路徑）無壞鏈檢查 | 腳本：擴充既有 `doc-drift-gate.js` 或新增 `scripts/check-doc-refs.js`，查相對路徑失效 | 本盤點讀 `l3/SKILL.md` 時見到 `../../references/routing-tiebreaks.md` 等跨目錄引用，未逐一驗證存在性 |
| 守門私有層（autopilot-guard）與本 repo gates-registry 的 incident 欄之間無匯總入口 | 技能或腳本：`autopilot-guard` 側產出彙總 JSON，本 repo 側唯讀彙總腳本（如 `scripts/guard-incident-rollup.js`），盤點表 §2 直接引用 | 任務明寫「守門私有層由 autopilot-guard 填，你只彙整」——目前無此匯總產物，§2 守門相關欄位全數未查到 |


## 4. AGENTS.md 盤點（只標記、不改正文）

- 實測（2026-12-30）：**7,428 字元**（Python `len(text)`）、7,642 bytes、81 行。任務預設「應為 7,428 字元」經 wc/byte 區分後確認：字元數相符、bytes 不相符，勿混用。
- 章節標題：`# autopilot — Agent Instructions`、`## Project structure`、`## Conventions`、`## Testing / build`、`## PR / contribution`、`## What autopilot gives you (any agent)`、`## Orchestration discipline`、`## Cross-platform notes`。
- 與根 `CLAUDE.md`（38 行）重複／衝突（只標記）：① 嚴重度詞彙兩邊各寫一份（AGENTS.md `## Conventions`、CLAUDE.md 由 skills 引用），未查到版本差異；② 「不寫死 dispatch model/mode、用 `scripts/resolve-dispatch.sh`」兩邊重複；③ AGENTS.md 明寫「規則正本見 CLAUDE.md」，但其 `## Conventions`/`## PR` 仍有 CLAUDE.md 無的分支命名、Conventional Commits、plans 路徑——非衝突，屬 AGENTS.md 獨有，是否應回寫 CLAUDE.md 未查到裁定；④ AGENTS.md 寫 hooks 計數應以 `check-hook-inventory.js --check` 為準，與 §2.1 實測 59 條一致。未查到直接矛盾條文。
- 子目錄規則不一致：五個子目錄 `AGENTS.md` 全為 9 行同版 stub（「Read `<dir>/CLAUDE.md` in full…」），一致；但根 AGENTS.md 的 Project structure 未列 `mods/`、`platforms/` 以外新增目錄，是否過時未查到（未逐一對照目錄樹）。

## 5. 子目錄規則盤點（10 份；只盤點、不改）

| 檔案 | 行數 | 主題（一句） | 與根規則衝突／重複 | 過時／壞鏈 |
|---|---:|---|---|---|
| `mods/CLAUDE.md` | 16 | mod 色彩／emphasis 單一來源與測試沙箱跑法 | 無衝突；補充根規則未載的 mods 專屬約束 | 引用 `../project/plans/2026-10-13-live-pane-design-system.md`、`mods/live/ui.ts`、`hooks/tests/mods-real-claude-guard.test.sh` 皆實測存在 |
| `mods/AGENTS.md` | 9 | stub：指示讀 `mods/CLAUDE.md` | 與根 AGENTS.md 降級指引一致，無重複內容 | 未查到壞鏈 |
| `platforms/CLAUDE.md` | 17 | 跨平台 build、Codex/OpenCode 封裝、版本同步 | 重複根 AGENTS.md「Generated, never hand-edit」與「No build step」，屬有意摘要＋細節，無衝突 | 引用 `references/multi-agent-portability.md` 實測存在；其餘路徑未逐一驗證（未查到） |
| `platforms/AGENTS.md` | 9 | stub：指示讀 `platforms/CLAUDE.md` | 一致，無重複 | 未查到壞鏈 |
| `references/CLAUDE.md` | 32 | depth-0 派工紀律、CI log 讀法、review 慣例 | 根 AGENTS.md `## Orchestration discipline` 明寫以此為正本，無衝突 | 引用 `skills/fleet-usage/SKILL.md` 存在；`project/backlog/BACKLOG.md` 存在性未查到 |
| `references/AGENTS.md` | 9 | stub：指示讀 `references/CLAUDE.md` | 一致 | 未查到壞鏈 |
| `scripts/CLAUDE.md` | 56 | 腳本清單偏好、新增腳本接線、語言選擇、hooks 測試 | 與根 CLAUDE.md「寫新腳本先查清單」重複但有細節，無衝突 | 引用 `docs/dev/scripts-index.md`、`docs/scripts-inventory.md`、`references/evidence-discipline.md` 實測存在 |
| `scripts/AGENTS.md` | 9 | stub：指示讀 `scripts/CLAUDE.md` | 一致 | 未查到壞鏈 |
| `skills/CLAUDE.md` | 11 | 技能演化：童子軍、scorecard-first、機制 vs 指引 | 根 CLAUDE.md 明指此為詳細來源，無衝突 | 未查到壞鏈 |
| `skills/AGENTS.md` | 9 | stub：指示讀 `skills/CLAUDE.md` | 一致 | 未查到壞鏈 |

## 6. 本席記憶盤點（只盤 repo 可見部分）

- repo 內無 `memory/MEMORY.md`：`ls memory` 實測「No such file or directory」。session-store／`~/.claude` 內記憶不在 repo 範圍：**未查到（不在 repo 範圍）**，未讀真 `~/.claude`、未印憑證／金鑰。
- `.claude/knowledge/INDEX.md`：62 行；「最近學習」表 11 列（上限自訂 10 條，**上限違規 +1**）；「知識分類」表 3 列。
- 與實際檔案對不上：`.claude/knowledge/` 實測 5 檔（INDEX.md、architecture.md、debug-patterns.md、git-ref-lifecycle-races.md、vendor-quota-shapes.md），分類表只列 3 檔——`vendor-quota-shapes.md` 雖被最近學習表引用但不在分類表；`git-ref-lifecycle-races.md` 在分類表但無最近學習條目。
- `last-verified`：architecture.md 與 git-ref-lifecycle-races.md 皆 2026-08-23（盤點日 2026-12-30 已逾 30 天慣例）；vendor-quota-shapes.md 無 `last-verified` 第一行（違反慣例）；debug-patterns.md 為 2026-11-09。
- INDEX.md 跨 repo mirror 段仍寫 `cp ~/projects/...` 主機路徑——與 pre-commit「不寫 home-directory 路徑」門衝突（只標記，不改，見 §1.3）。

## 未做／遞延（本單明確不做）

- 不改正文、不搬檔案、不改掛鉤行為、不碰守門私有層、不推、不併（本單只交一個新檔）。
- 不重列已裁定的 8 處矛盾與計畫搬移。
- 不用模型記憶補近 14 天次數或誤擋次數：查不到寫「未查到」。
- §3 的腳本/技能皆為建議，未在本單建立。
