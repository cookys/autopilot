# 計畫：lead-judge 預篩 — 對 PM 的提問掛本機模型 FOLLOW 標示

> 已於 2026-12-19 依 PM 裁定刪除（無真攔事例）。

Fleet-Task: 01M9WXR5FSQ9PVR0PTAV9NJCE2。PM 裁定：只當預篩標示，不自動照做。範圍：一支新 PreToolUse hook + 重播器裁定配對 regex 補強 + 7 天比對；不動送出主路徑，不加任何信任機制。

## 0. 已核實現況（先讀碼再寫）
- 提問訊息是帶頭部 `tag: question` 的 send（格式見 hooks/fleet-send-work-order-guard.js:56）；PM 端用 splitHeader 解析開頭 `key: value` 頭部（hooks/pm-intake-c.js:75-88；TOOLS 為 reply/dispatch/task_comment，hooks/pm-intake-c.js:61）。
- 非 PM 席位對 PM 提問走 `fleet send` 一行：scripts/request-decision.js:12（`AUTOPILOT-REQ/1`，scripts/request-decision.js:31）。
- `mcp__fleet__send` 現有的 PreToolUse 攔截點：hooks/hooks.json:169（post-tool-chain --pre 鏈，含 decision-gate-guard）、hooks/hooks.json:263（work-order + operator-quote，timeout 5）、hooks/hooks.json:306（promise-needs-id）。
- 重播器可複用件：resolveLane scripts/lead-judge-replay.js:620、resolveLocalToken :660、makeGatewayCall :713、postMessages scripts/lib/readback-loop.js:157。
- 重播器配對/標簽：RULING_WORDS /裁|ruling/（:147）、rowsForTask :422、裁定選擇迴圈 :432-442、labelRuling :277、keyword 後備 :302-303、chosenOption :263-274（:267 在 options<2 提前回 null）、runCollect :746。

## 1. 送出點與標示掛哪一步
- 新 `hooks/lead-judge-prefilter.js`，PreToolUse matcher `mcp__fleet__send`，在 hooks/hooks.json:263 旁加一個新 entry（timeout 6、onFailure continue）。
- 取 send 內文沿用 decision-gate-guard 模式（content 在 hooks/decision-gate-guard.js:96-108）：只有頭部 `tag` 為 `question`（用 hooks/pm-intake-c.js:75-88 同法 split）才處理。
- 判定 FOLLOW 且未命中排除（§3）：回 `hookSpecificOutput: { permissionDecision: "allow", updatedInput: { ...tool_input, content } }`，在 `tag:` 行後插入標示行（§2）。repo 已有 updatedInput 改寫先例：hooks/agent-dispatch-shed.js:63、hooks/bash-launch-guard.test.js:527 的 auto-rewrite 測例。
- Bash `fleet send` 路徑（hooks/decision-gate-guard.js:69-93）v1 不標：shell 文字改寫脆，漏標無害；記 ledger 一行 unlabeled。
- 失敗不擋送出：模型呼叫自帶嚴格 timeout（4 s）；逾時、錯誤、解析失敗（一字要求同 scripts/lead-judge-replay.js:476-484）、認證缺失，一律 exit 0 無輸出——fail-open 同形於 hooks/decision-gate-guard.js:120-133；此 hook 永不 exit 2。hooks.json timeout（6 s）觸發也等同「不標」，送出照常。

## 2. 標示格式
- 只加一行：`lead_judge: follow`，插在 `tag:` 頭部行之後（無 `tag:` 行時插最前），留在開頭頭部區塊內：PM 看到訊息第一行標示，PM 端頭部解析（hooks/pm-intake-c.js:75-88）也看得到。
- 只標 FOLLOW（ESCALATE 是預設行為，不標）；標示只是預篩，席位不照做。

## 3. 排除規則（有回歸要退回的換版題一律不標）
機械訊號：題目內文或任一行選項命中任一 → 不標：
- 換版/回滾字詞：換版|回滾|回退|退回|退版|revert|roll ?back
- 選項提供退回舊版：該選項行含 退回|回到|換回|回滾|舊 且含 7-40 位 hex sha 或版本號
正例（不標）：
1. 「換版後 CI 綠燈但讀回讀數跌 20%，建議回滾到舊 pin。A. 照建議回滾 B. 維持現狀」
2. 選項：「A. 換上 3.0.1 B. 退回 789f7b5（回滾）」
3. 「deploy 回歸兩單失敗，建議 revert 這 commit。[recommendation: revert]」
反例（模型判 FOLLOW 可標）：
1. 「重播器 agree_rate 要按 decided-only 算嗎？建議是。A. 是 B. 否」
2. 「hooks 目錄要不要拆兩層？建議拆。A. 拆 B. 不拆」
3. 「precheck 時限 5 min 拉到 10 min 可否？A. 可 B. 不可」

## 4. 重播器裁定配對 regex 補強（scripts/lead-judge-replay.js）
(a) 裁定是更正前一則：裁定文字同含更正標記 /(?:【)?更正|\[correction\]|勘誤|修正[:：]|上(?:一)?則|前一則/ 與更正對象標記 /(應[為改]?|改[為成]|打錯|錯字|誤寫|其實|正確是)/ → 視同非裁定，rowsForTask 的選擇迴圈（:432-442）直接跳過，不得落入 :302-303 的 keyword 標示。只「提到」更正、沒有更正對象的句子（順手改錯字＋真正裁定）仍正常判。
(b) tag:result 讀數回報被誤配：該註解開頭頭部（hooks/pm-intake-c.js:75-88 同法 split）`tag` ∈ {result, progress, question, fyi}，或第一行命中 /讀回|readback|讀數回報/ → 跳過。現況只查 isRulingAuthor（:408-414）+ RULING_WORDS（:436），含「ruling」字樣的 result 報告會誤配。
(c) 選項字母對照錯：①決定詞綁到選項集外的字母（/(?:選|採|就|走|用|決定|定)\s*([A-Za-z])(?![A-Za-z])/，字母 ∉ extractOptions :155-162 結果）→ 強判 unknown，防 keyword 規則誤標；②數字引用（選項 2 / option 2）對照第 N 個選項視同選擇，超出範圍 → unknown；③options<2 又出現字母選擇 → unknown（現 :267 只回 null，keyword 仍可能漏成 follow）。

## 5. 7 天比對
- 標示記在哪：hook 每次標示向 $HOME/.autopilot/lead-judge/markers.jsonl 追加一列 {at, task_id（取自頭部）, model, ms, excluded}；標示文字本身也在提問註解裡，collect 讀得到。
- PM 實際裁定讀自：`node scripts/lead-judge-replay.js collect --days 7 --out <jsonl>`（標簽規則 :277、配對 :422）。
- 數 1，follow 標示被推翻次數：live.jsonl 中 question 文字含 `lead_judge: follow` 且 label=escalate_needed 的列數（附分母）。
- 數 2，PM 讀題數變化：live 7 天窗與前一 7 天窗各跑一次 collect，比兩窗 question→ruling 行數的每日均值；變化 = live − baseline；PM 尚未裁定的題不計入。
- 第 7 天誰跑：depth-0 主線跑兩次 collect 與一次比對（新增 `compare --markers <jsonl> --live <jsonl> --baseline <jsonl>` 子命令，只讀三個 jsonl、不寫 fleet）並向 PM 回報兩個數。
- 移除時刪：hooks/lead-judge-prefilter.js 與其測試、hooks/hooks.json 的註冊 entry、hooks/README.md 表格對應行、markers.jsonl、compare 子命令、docs/scripts-inventory.md:20 的對應描述句。已送進 fleet 歷史的標示文字是慣性文字，不必清。

## 6. 測試清單（fake gateway / fake fleet，每項一個撤掉修正會紅的負對照）
新 hooks/lead-judge-prefilter.test.js（樣式參 hooks/decision-gate-guard.test.js:43）＋擴充 scripts/lead-judge-replay.test.js（樣式參 :578、:746）：
1. 標示：tag:question + FOLLOW → updatedInput.content 含標示行。負對照：tag:result → 無 updatedInput、exit 0。
2. fail-open：fake gateway 逾時 → exit 0 不標；不可解析回覆 → 不標（永不猜）。
3. 排除：§3 三正例 + 模型 FOLLOW → 不標。負對照：撤掉排除分支 → 植入「換版回滾」題被標、紅。
4. 更正跳過：提問後接更正註解 → 無 row。負對照：撤掉跳過分支 → 植入更正變 follow row、紅。
5. result 回報跳過：`tag: result` 頭且含「ruling」字樣 → 不配；其後真裁定被配。負對照：撤掉頭部檢查 → 出現誤配 row。
6. 字母對照錯：選項 A/B、裁定「選 D」→ unknown。負對照：撤掉 guard → keyword 規則標 follow、紅。
7. compare：合成資料 → 推翻數 1、讀題差 0。負對照：撤掉過濾條件 → 數值錯、紅。
