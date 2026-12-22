# subagent-refill 補單提醒關閉交件報告

## 變更前後對照

`hooks/subagent-refill.js` 本身維持 **Tier A（default-on）**，保留 `PreToolUse(Agent|Task)` 登記 brief 的 `Fleet-Task`、`SubagentStart` 排 `fleet child start`、`SubagentStop` 排 `fleet child end`。僅將「補滿／補單提醒」（`SubagentStop` 計算 refill、排進 advisory queue，以及 `PreToolUse(Agent|Task)` 交付殘留 pending refill／pressure stop 為 `additionalContext`）移至 opt-in 子開關 `subagent-refill-hint`（登記於 `hooks/opt-in-manifest.json` 的 `opt_in_sub_stems`，預設關）。

| 事件 | matcher | 變更前 | 變更後 |
|---|---|---|---|
| PreToolUse | `Task\|Agent\|mcp__fleet__dispatch` | 直接註冊，預設開（含 refill/pressure 交付） | 直接註冊，預設開（僅登記 brief 的 `Fleet-Task`；refill/pressure 交付改由 `subagent-refill-hint` 控制） |
| SubagentStart | `""` | 直接註冊，預設開（排 `fleet child start`） | 直接註冊，預設開（維持不變） |
| SubagentStop | `""` | 直接註冊，預設開（排 `fleet child end` + 計算並排進 refill advisory） | 直接註冊，預設開（排 `fleet child end`；refill 計算與 advisory 排隊改由 `subagent-refill-hint` 控制） |

關閉前執行 `node scripts/hook-member-stats.js --days 14 --json`（腳本取自 `feat/hook-member-stats`）。呼叫數與擋停數均無記錄，耗時樣本 0 筆，中位數與 p95 無記錄。

統計區間：2026-11-25T07:09:12.815Z 至 2026-12-09T07:09:12.815Z (UTC)

## 掛回指令

單行永久啟用（寫入 `~/.autopilot/config.json` 的 `hooks["subagent-refill-hint"]: true`）：

```bash
node -e 'const fs=require("fs"),p=require("path").join(require("os").homedir(),".autopilot","config.json"),c=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")):{};c.hooks={...c.hooks,"subagent-refill-hint":true};fs.mkdirSync(require("path").dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n")'
```

（單一 session 臨時掛回可用環境變數：`export AUTOPILOT_HOOK_SUBAGENT_REFILL_HINT=1`。）

## 本 repo 改掉的舊句清單

| 檔案:行 | 改前 | 改後 |
|---|---|---|
| `hooks/subagent-refill.js:6-13` | `SubagentStop writes a pending refill and delivers it at once as a hint in the parent session's advisory queue ... A pending file still present at the next PreToolUse(Agent|Task) is delivered there as additionalContext ...` | 改明載 Default-on (Tier A) 只負責 `Fleet-Task` 登記與 `fleet child start`/`end` outbox 回報；refill 計算、advisory 排隊與 PreToolUse 交付改由預設關的 opt-in 子開關 `subagent-refill-hint` 控制 |
| `hooks/subagent-refill.js:529` | `` `[補位提醒，不擋停] ${text}` `` | `` `[可開工提醒] ${text}` `` |
| `hooks/subagent-refill.js:887` | `` `請先開 P0 子代理（不計 8 槽）：${p0list}。` `` | `` `優先確認可開工的 P0 單：${p0list}。` `` |
| `hooks/subagent-refill.js:894` | `` `子代理剛結束，[fill] 清單尚有 ${pending.deficit} 條可開工單未開。請為清單上每個單各開一條子代理，共 ${ids.length} 條：${list}。` `` | `` `${dispatchRule} [fill] 可開工清單：${list}。` ``（`dispatchRule` = `子代理上限 8，只為可開工的工作開，不補滿，沒有每回合補單閘。`） |
| `hooks/subagent-refill.js:898` | `` `子代理剛結束，本席可開工缺額 ${pending.deficit}。請立刻開下一條子代理處理 backlog READY 列 ${pending.task_id}（${title}）。` `` | `` `${dispatchRule} backlog READY 候選單 ${pending.task_id}（${title}）。` `` |
| `hooks/subagent-refill.js:900` | `` `子代理剛結束，本席可開工單缺額 ${pending.deficit}。請立刻開下一條子代理處理單 ${pending.task_id}（${title}）。新子代理的 brief 開頭帶 Fleet-Task: ${pending.task_id}。` `` | `` `${dispatchRule} 候選單 ${pending.task_id}（${title}）。新子代理的 brief 開頭帶 Fleet-Task: ${pending.task_id}。` `` |
| `hooks/subagent-refill.js:1696-1698` | `` `本席可開工 ${n} 張...、在跑 ${running} 條 subagent，缺 ${gap} 條。` `` / `'請每張缺的單開一個 subagent，brief 裡寫一行 Fleet-Task，或交件。'` / `` `缺的單（前 ${shown.length} 張）：\n${listed}` `` | `` `本席可開工 ${n} 張...、在跑 ${running} 條 subagent。` `` / `dispatchRule` / `` `候選單（前 ${shown.length} 張）：\n${listed}` `` |
| `hooks/subagent-refill.js:1858` | `` `本席有 ${n} 張可開工...、在跑 ${running} 條，缺 ${gap} 條,請當回合開 subagent` `` | `` `本席有 ${n} 張可開工...、在跑 ${running} 條，${dispatchRule}` `` |
| `hooks/subagent-refill.js:1884` | `` `本席有 ${named.length} 張可開工...、在跑 ${running} 條，缺 ${gap} 條,請當回合開 subagent：${list}` `` | `` `本席有 ${named.length} 張可開工...、在跑 ${running} 條，${dispatchRule}：${list}` `` |
| `hooks/README.md:5` | `the 20 opt-in ones **self-gate default-OFF**` | `the opt-in hooks **self-gate default-OFF**` |
| `hooks/README.md:124` | `SubagentStop records a refill and queues it as a hint in the parent's advisory queue; PreToolUse(Agent|Task) queues a brief Fleet-Task and hands over a leftover refill; SubagentStart reads local files only and queues child-start in the write outbox` | 改為區分 Default-on（`Fleet-Task` 登記、`fleet child start`/`end` outbox）與 opt-in 子開關 `subagent-refill-hint`（refill 計算／advisory／PreToolUse 交付，預設關） |
| `hooks/README.md:278` | `**Default-on.** ... On SubagentStop ... reads fleet console, writes a pending refill and delivers it at once as a hint ... On PreToolUse(Agent|Task) it queues the brief's Fleet-Task and hands over any pending refill or pressure stop` | `**Default-on (reporting); opt-in sub-stem subagent-refill-hint (refill hints, default-off).**` 並明列 `Fleet-Task` 登記與 `child start`/`end` 為 default-on，refill 計算、advisory 與 PreToolUse 交付由 `subagent-refill-hint` 控制 |
| `hooks/README.md:382` | `Note: pm-dispatch-plan-guard is an opt-in sub-stem ... leaves the wired hook total at 49 (31 default-on, 18 opt-in).` | 補列 `subagent-refill-hint` 與 `pm-dispatch-plan-guard` 同為 `opt_in_sub_stems`，並修正為 `88 (70 default-on, 18 opt-in)` |
| `references/multi-agent-portability.md:307` | `Seat child-start report (hooks/subagent-refill.js PreToolUse queue + SubagentStart child-start + UserPromptSubmit floor nudge).` | `Seat child-start report (hooks/subagent-refill.js default-on PreToolUse queue + SubagentStart child-start + SubagentStop child-end; refill hint opt-in via subagent-refill-hint).` |
| `references/multi-agent-portability.md:309` | `The prompt nudge and the PreToolUse queue can run on a native Grok hook file; the child-start/stop pair is a gap.` | `The PreToolUse queue can run on a native Grok hook file; the child-start/stop pair is a gap.` |
| `references/multi-agent-portability.md:313` | `Stop-fill block (hooks/subagent-refill.js Stop, AUTOPILOT_STOP_FILL). ...`（原 6 行 Stop-fill block 條目） | `Subagent concurrency is capped at eight. Start children only for ready work. Seats can finish a turn with unused capacity. The refill hook has no Stop registration.` |
| `docs/dev/hook-gate-classes.md:37` | `subagent-refill (refill gap) \| ... \| reminder \| no longer on Stop, UserPromptSubmit or PostToolUse; the refill is a hint; an unreadable console writes one audit line and no hint; SubagentStart reads local files only \| C3` | `subagent-refill (child start/end report + opt-in subagent-refill-hint) \| ... \| reminder (refill hint opt-in) \|` 明載 `child start`/`end` 與 `Fleet-Task` 登記維持 Tier A 預設開，refill 計算、advisory 與 PreToolUse 交付改由預設關的 `subagent-refill-hint` 控制 `\| C3 + subagent-refill-hint opt-in` |
| `hooks/subagent-refill.js:67-76` | `Stop-block is a Claude Code decision:"block" on the Stop event ... PreToolUse queue and the prompt nudge can run` | 與 `references/multi-agent-portability.md` 同步：明載子代理上限 8、不擋 Stop、預設僅跑 Tier A 回報與 opt-in `subagent-refill-hint`，刪掉 `prompt nudge` 與 `Stop-block` 舊敘述 |
| `scripts/lib/config-keys.json:78`（含 Codex 鏡像） | `AUTOPILOT_LIVE_CHILD_IDLE_MIN`: `... in the refill gate.` | `... when the default-off opt-in sub-stem subagent-refill-hint computes hints.` |
| `scripts/lib/config-keys.json:6758`（含 Codex 鏡像） | `AUTOPILOT_AGENT_CHILD_REPORT`: `... skips the PreToolUse pending-start queue and the UserPromptSubmit seat-floor nudge ... Unset keeps both on.` | 改明載只跳過 PreToolUse pending-start queue（`UserPromptSubmit` 已退場且為 no-op） |
| `scripts/lib/config-keys.json:7701`（含 Codex 鏡像） | `AUTOPILOT_STOP_FILL`: `... Unset keeps the stop-fill gate on (at most two blocks per turn).` | 改明載為未註冊 Stop 舊程式碼中的 legacy no-op knob，Stop 永不擋停（上限 8、無每回合補單閘） |
| `scripts/lib/config-keys.json:7922`（含 Codex 鏡像） | `AUTOPILOT_SUBAGENT_REFILL`: `off, 0 or false skips the subagent-stop refill hook. Unset keeps it on.` | 改明載關閉整支 `hooks/subagent-refill.js`（含 Tier A 回報）；未設時僅維持 Tier A 回報，補單提醒預設關（`subagent-refill-hint`） |

## fleet repo 建議 patch

唯讀檢索（基線 commit `65a5ea8805`，未修改 fleet repo）：

```bash
grep -rn -E "補滿|補單|補位|開滿|填滿|缺額|補到|請立刻開|請開.*subagent|再補|叫醒補|下一張" <fleet-repo>/ \
  --exclude-dir=.git --exclude-dir=.claude --exclude-dir=node_modules --exclude-dir=target --exclude-dir=dist --exclude-dir=build --exclude-dir=gen --exclude-dir=docs --exclude=CHANGELOG.md --exclude=CHANGES.md
```

命中需要調整的規則句子在 `CLAUDE.md:9` 與 `CLAUDE.md:33`（另於 `courier/crates/courierd/src/watch_wiring.rs:2355` 查到 runtime 通知字串 `"補單:{task_id}\n子代理已結束，你名下還有可開工的單；請接這張。"`，因 `courier/crates/courierd/src/tests/subagent_floor.rs` 直接斷言 `補單:` 前綴，若要調整 courier 端補單叫醒文字需另開 fleet 單連同測試一併變更）。

以下為 `CLAUDE.md` 建議 unified diff：

```diff
--- a/CLAUDE.md
+++ b/CLAUDE.md
@@ -6,7 +6,7 @@
 - 現況: 已有：訊息、派工、工作狀態、狀態同步、巡查規則、鎖、決策卡、檔案交付（隨 F4 上線）。只做到一部分：非 Claude 的 agent 能回報的狀態有限、沒有全 fleet 的巡查視圖（目前由 PM 自己巡）、原生 Windows 每次都晚一版。
 - Current milestone: 第四代 PM 系統 A 到 G 上線（fleet 單 01M7RH3YQECDY7N0BSEX4CG0MN；凍結計畫 `docs/plans/2026-11-19-pm-inbox-issue-model.md` §13.4、§13.13，台北時間）：A 止通知風暴（S1、S3、S4）11-20；B 凍結寫入契約（S13 寫入段、`fleet event emit`）11-21；C 執行入口（S2 11-20、S13 writer 11-21、S11 11-22）；D 舊資料與決策鏈（S5、S6 11-21，S9 11-22）；E 收件與成本（S7 infra-repo 11-20、其餘 11-21，S8 11-22）；F 共用查詢與接續（S10、S13 讀取段、S14）11-22；G 退役並證明使用（S12）11-22。每段的完成 = 已合併、live 已 pin、有使用證據。
 - 班車 SLO（PM 01M9170331）：merge 到全 fleet live p50 <= 15 分、p90 <= 30 分；一班車從 go 到收尾 <= 10 分。`deploy/train-slo.sh` 每小時巡一次最近 3 天，p90 超標開一張單、回到標準內就取消。
-- 開工規則：非 P0 子代理同時條數 = min(可開工, 池, 負載, 8)，P0 不計。一條做完，同一輪就補下一張。收到補位提示(hook 或 courier 的 [fill])就直接開，不必先讀單：brief 寫表頭和 `Fleet-Task: <id>`，再加一句『先讀單再做』，讀單是子代理的工作。
+- 開工規則：非 P0 子代理同時上限 8（受可開工、池、負載限制），P0 不計；只為可開工的工作開，不補滿，沒有每回合補單閘。開子代理時 brief 寫表頭和 `Fleet-Task: <id>`，再加一句『先讀單再做』，讀單是子代理的工作。
 - Not goals now: §13.4 以外的新項目、hosted CI、NATS 這類重型基礎設施、舊 v1 系列、對外 production。
 - Source: 出處：操作員 11/5 的回覆、操作員 card-12 定案（2026-11-05）；第四代計畫凍結版 020bf43f（PM 在上限處定案 g2）；PM 工單 01M7VA4X（操作員直接交辦，2026-11-20）。
 
@@ -30,7 +30,7 @@
 - **前景不跑超過 30 秒的指令**（PM 裁示 2026-11-24，原因：前景跑 cargo test 2 分 33 秒，同時 7 則訊息排在後面）：測試、建置、gate、rollout、任何預期超過 30 秒的指令一律 `run_in_background`（或交給子代理／`fleet watch`），等完成通知，這段時間繼續處理收件；不要用 `sleep` 或反覆讀輸出檔輪詢。
 - **自派單紀律**（P0 01M95V17XV 自我診斷）：
   - `running` 只在有活的子代理、且同一輪已 `fleet child start` 時才寫；沒有就不要寫 running，也不要寫空的或不帶型別的 waiting_on。
-  - 單上已有 PM 的 go（approval 或 go id）就直接開工，不再問 PM；每輪先挑有 go 且沒有活 worker 的單，補到至少 8 條子代理。
+  - 單上已有 PM 的 go（approval 或 go id）就直接開工，不再問 PM；只為有 go 且沒有活 worker 的可開工單開子代理（上限 8，不補滿）。
   - 等別人只指向真正要做那件事的單（`fleet task wait <id> --on-new` 開子單），不指向傘形讀回單，也不指向 `[event:` 機制列；沒有真實事件就不要批量掛 `time:`。
   - `result_reported` 的單以及自己是 requester 的單，當輪驗收或 reopen，不留著等人催。
   - 每次改 waiting_on 前，目標單先用 `fleet task show` 確認仍是開著的。
```
