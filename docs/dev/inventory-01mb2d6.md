# autopilot 文件盤點（只盤點、不改正文）

- Fleet-Task: 01MB2D6AYW48KN47FSZ5KHF07V
- 盤點日：2026-12-30（HEAD 36a46ff）
- 範圍：`skills/`（34 個）、`AGENTS.md`、`CLAUDE.md`、子目錄規則（`mods/`、`platforms/`、`references/`、`scripts/`、`skills/` 各一對）、`.claude/knowledge/`、`docs/dev/`、`hooks/` 與 `hooks/hooks.json`、`hooks/gates.tsv`、`hooks/gates-registry.tsv`、`.githooks/`。
- 排除：已裁定的 8 處矛盾與計畫搬移（照原訂做，不重讀、不重列）；守門私有層（autopilot-guard）——本席無存取，彙整不到處一律寫「未查到」。
- 本檔只交表：不改正文、不搬檔案、不碰守門檔行為、不碰線上服務。

## 方法與證據限制（先讀）

| 檢查 | 工具／來源 | 結果 |
|---|---|---|
| 掛鉤清單與分級 | `node scripts/check-hook-inventory.js` | rc=0：共 59 條（default-on 43、opt-in 15、disabled 1：`owner-question-guard`） |
| 近 14 天擋案次數 | `node scripts/hook-log-tally.js --days 14` | rc=2「cannot read the log file」——本沙箱無 `~/.local/state/autopilot/hook-log.jsonl`，**全表近 14 天欄一律「未查到」** |
| 技能呼叫次數 | `scripts/usage-daily-report.js` 讀 `skill-usage-<YYYY-MM>.jsonl`（state 目錄） | 本沙箱無 state 目錄，**呼叫頻率全數「未查到」**；§1「很少被叫到」只列結構性候選，不斷言頻率 |
| 本席記憶索引 | `memory/MEMORY.md` | 本席工作區未查到該檔；記憶盤點僅能以 `.claude/knowledge/INDEX.md` 代檢 |
| 事故來源 | `hooks/gates-registry.tsv` 的 incident 欄、`hooks/gates.tsv` 的 post_hoc 欄、`docs/dev/ironlaw-to-gate-map.md`、`docs/dev/hook-gate-classes.md` 的 Retired 段 | 有 incident 單號者引單號；`gates.tsv` 三條 post_hoc 欄自承「未知：M4/M7d 起才有決定紀錄」 |

欄位定義：**真事故**＝有單號或事故敘述的擋案來源；**近14天次數**＝`hook-log-tally.js` 14 天窗內的 block/would_block 筆數；**誤擋次數**＝同窗內經 override/appeal 或事後證明誤擋的筆數；**建議**＝保留／複核／拿掉的盤點建議（拿掉建議只針對「無真事故＋查不到擋案證據」的條目，且不直接改行為）。

---

## 1. 技能：重複與合併建議、很少被叫到的候選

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

### 2.1 主表（`hooks/hooks.json` 接線的 59 條；`gates.tsv` 的 5 條已併入對應列）

真事故欄引 `hooks/gates-registry.tsv` incident 欄或 `docs/dev/ironlaw-to-gate-map.md`；`gates.tsv` post_hoc 欄自承未知的三條在此標「未查到（gates.tsv 自承未知）」。近 14 天與誤擋：**全數未查到**（`hook-log-tally.js` rc=2，無 live log；守門私有層未查到）。建議欄只在「無真事故」時給「複核」或「拿掉候選」，有真事故者一律「保留」。

| 掛鉤／關卡 | 真事故 | 近14天次數 | 誤擋次數 | 建議 |
|---|---|---|---|---|
| `depth0-delegate-gate`（秘密輸出／tmux 預設 server／遞迴 rm） | 01M7KW98HVPK9B9Y73DTDFP251（秘密）；01M9RRCQKPACQR749D8V118C4N（tmux）；遞迴 rm 刪除無 incident（registry incident=無） | 未查到 | 未查到 | 保留；遞迴 rm 子規則單獨複核（無 incident 單號） |
| `dispatch-model-guard` | 花費（registry incident=花費，無單號） | 未查到 | 未查到 | 保留；mechanical-reroute enforce 需按 gates.tsv 註記跑 `mechanical-reroute-report.js --since 7d` 看 overrides（本席未查到該報告） |
| `subagent-budget` | 花費（registry incident=花費，無單號） | 未查到 | 未查到 | 保留；warn 模式只記錄不擋的條目需以 hook-log 區分，現查不到 |
| `stop-aggregator`（Stop 總裁決） | M0 機械化計畫 2026-12-02（gates.tsv） | 未查到 | 未查到 | 保留；稽核靠 `AUTOPILOT_STOP_AUDIT`，本席無 live audit 檔 |
| `claude-home-read-guard` | 01M7YMZ06ZQRH4QAQF30XCMTNZ | 未查到 | 未查到 | 保留（redline 相關，hard_exempt=1） |
| `cn-cli-outbound-guard` | 資料外送（registry incident=資料外送，無單號） | 未查到 | 未查到 | 保留 |
| `commit-secret-scan` | 憑證（registry incident=憑證，無單號）；opt-in | 未查到 | 未查到 | 保留；opt-in 預設關，複核是否應 default-on（需事故頻率證據，現未查到） |
| `exec-boundary`（E1–E4 不可復原操作） | 01MAKP7V4X40WFAHKSXPHECZT1；opt-in | 未查到 | 未查到 | 保留（opt-in）；複核預設關是否符合事故嚴重度 |
| `branch-protection` | 01MAKP7V4X40WFAHKSXPHECZT1；opt-in | 未查到 | 未查到 | 保留（opt-in） |
| `pii-read-guard` | 個資（registry incident=個資，無單號） | 未查到 | 未查到 | 保留 |
| `native-msg-record` | 憑證請求（registry incident=憑證請求，無單號） | 未查到 | 未查到 | 保留 |
| `operator-quote-source-guard` | PM 裁定 01MAKR2MQWD241R4T6S3KGD50Q（提醒類，不擋） | 未查到 | 未查到 | 保留（不擋，誤擋概念不適用） |
| `pm-terminal-call-guard`（show 檢查／id 前綴／後繼旗標） | hook-gate-classes.md C4 記載格式規則已移除；無單號事故 | 未查到 | 未查到 | 保留；C4 已移除格式規則屬過去誤擋收斂的證據，現況規則勿再擴 |
| `class-close-guard`（關閉檢查） | hook-gate-classes.md C4 follow-up；無單號事故 | 未查到 | 未查到 | 保留；前身 `close-dangling-guard` 已於 C4 退役（見 §2.2） |
| `pm-intake-c` | 無（C6 未動） | 未查到 | 未查到 | 複核：無 incident 紀錄且 C1–C5 未動，優先看 hook-log 有無 block 證據再決定 |
| `decision-recall-guard` | 無（C6 未動） | 未查到 | 未查到 | 複核：同上 |
| `decision-gate-guard` | 無（C6 未動） | 未查到 | 未查到 | 複核：同上 |
| `ask-decision` | 無 | 未查到 | 未查到 | 複核：無 incident 紀錄 |
| `fleet-task-now` | 無 | 未查到 | 未查到 | 複核：無 incident 紀錄 |
| `lease-reclaim-guard` | 無（PM ruling 01M99DS50K 點 6 決定 deny-on-unknown） | 未查到 | 未查到 | 保留：deny-on-unknown 是裁定，不是事故驅動；複核 warn/off 使用頻率 |
| `lease-progress-emit` | 無 | 未查到 | 未查到 | 保留（記錄類，非擋案閘門；誤擋不適用） |
| `subagent-refill` | 無（C3 改為提醒類；refill hint 為 opt-in 子旗標） | 未查到 | 未查到 | 保留（提醒類）；opt-in 子旗標 `subagent-refill-hint` 複核開啟率 |
| `context-land-gate`、`inbox-drain-gate` | 無（C2 歸 reminder） | 未查到 | 未查到 | 保留（提醒類）；hook-gate-classes.md 自承其 block 未帶 `evidence_at_ms`，屬待修缺口非拿掉理由 |
| `pm-p0-stop-gate`、`pm-backlog-stop-gate` | 無（C2 歸 reminder，unknown_allow） | 未查到 | 未查到 | 保留（提醒類，不擋 Stop） |
| `per-turn-gate` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `pm-output-cap` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `design-quality` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `test-runner` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `accumulator` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `batch-format` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `bash-workdir-prefix` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `check-console` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `plan-gap-hint` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `reload-watch` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `session-summary` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `work-order-adopt` | 無；opt-in | 未查到 | 未查到 | 複核：opt-in 且無 incident 紀錄 |
| `owner-question-guard` | 無（disabled，1 條） | 未查到 | 未查到 | 拿掉候選：已 disabled 且無 incident 紀錄；刪除前需確認無席位靠它（本席未查到） |
| `advisory-relay` | 無 | 未查到 | 未查到 | 保留（提示轉送，非擋案） |
| `agent-usage-close` | 無 | 未查到 | 未查到 | 保留（記錄類） |
| `askpm-log`、`askpm-remind` | 無 | 未查到 | 未查到 | 保留（記錄／提醒類） |
| `audit-log` | 無 | 未查到 | 未查到 | 保留（記錄類） |
| `awaiting-owner` | 無 | 未查到 | 未查到 | 保留（記錄類） |
| `bg-quiet-sweep` | 無 | 未查到 | 未查到 | 保留（提示類） |
| `context-budget` | 無 | 未查到 | 未查到 | 保留（記錄／提示類） |
| `cost-tracker` | 無 | 未查到 | 未查到 | 保留（記錄類） |
| `failure-escalation` | 無 | 未查到 | 未查到 | 複核：無 incident 紀錄，確認其 block 條件是否仍被觸發 |
| `session-start`、`session-mode-refresh`、`session-mode-end`、`session-handoff`、`session-tasks`、`session-poll-warn`、`runs-watch-autostart`、`version-drift-check` | 無 | 未查到 | 未查到 | 保留（記錄／提示類，非擋案閘門） |
| `state-checkpoint`、`native-msg-flush`、`plan-receipt`、`waiting-on-remind`、`task-boundary-clear`、`unmerged-ship-advisory`、`past-reference-recall`、`rolling-input-record`、`secret-output-redact`、`post-tool-chain`、`opt-in-multiplexer` | 無 | 未查到 | 未查到 | 保留（記錄／轉送類；`secret-output-redact` 屬輸出遮罩，誤擋概念不適用） |
| `dirty-protected-paths` | 無（gates-nongate.txt 列為非閘門） | 未查到 | 未查到 | 複核：名為 gate 但列在 nongate 清單，確認其 Stop 行為是否仍擋 |
| `redo-on-reject` | 無 | 未查到 | 未查到 | 複核：無 incident 紀錄 |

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

## 未做／遞延（本單明確不做）

- 不改正文、不搬檔案、不改掛鉤行為、不碰守門私有層、不推、不併（本單只交一個新檔）。
- 不重列已裁定的 8 處矛盾與計畫搬移。
- 不用模型記憶補近 14 天次數或誤擋次數：查不到寫「未查到」。
- §3 的腳本/技能皆為建議，未在本單建立。
