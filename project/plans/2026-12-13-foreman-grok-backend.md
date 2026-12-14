# 計畫 — dispatch-foreman.sh 支援 grok 4.7 low 當工頭（kimi 保留為例外）

Fleet-Task: 01M9P56FG0XV72KH8MPW7R43WS
Frame：只寫計畫，本次不改任何腳本、hook 或文件（除了這一份）。行號以本 repo 現況（2026-12-13，分支 `docs/foreman-grok-plan`）為準。

## 1. 現況：kimi 綁定點（`scripts/dispatch-foreman.sh`，734 行）

| 綁定點 | 位置 | 現況 |
|---|---|---|
| 模型選擇 | `:126`、`:200-220` | develop ae5246cd37 起 `MODEL=""`、`--model` 必填；kimi 需 `AUTOPILOT_FOREMAN_ALLOW_KIMI=1`；非 kimi 一律拒（本計畫要把這裡換成後端分派） |
| 預設 binary ＋ CLI 縫 | `:128`、`:152` | `KIMI_BIN="kimi"`；`--kimi-bin` 是唯一測試縫 |
| 結果 JSON 的 `runner` 與 audit 註記 | `:185` | `"runner":"kimi"` 與 `audit_note` 都寫死字面 |
| kimi 停權閘 | `:220` | `lib/kimi-local-stop.js check`：沒有 `AUTOPILOT_KIMI_LOCAL_ALLOW=1` 就 `precondition_failed`（grok 路徑不需要這道） |
| CN 守門呼叫 | `:222` | 固定 `--runner kimi --endpoint kimi`（d-1dfcf757 註記：本軌永遠是 Kimi） |
| binary 存在檢查 | `:225` | `command -v "$KIMI_BIN"`，錯誤訊息寫死 "kimi binary not found" |
| resume 前置條件文案 | `:265` | 以 kimi 探針 p6（異 cwd 拒 resume）為理由保留 worktree |
| 事件流 runner 欄位 | `:121` | `agent_event_emit_init "foreman" "kimi"` |
| 工具計數（stream 解析） | `:488-500` | 只認 kimi 的 `{role:"assistant",tool_calls:[…]}` 與 `{role:"meta",type:"session.resume_hint"}` |
| 回合啟動 argv（setsid 路徑） | `:538`、`:540` | `exec setsid env -i … "$KIMI_BIN" "$@"` |
| 回合啟動 argv（cgroup 路徑） | `:576` | 同一條 argv，包在 `systemd-run --user --scope` 裡 |
| 首回合 argv | `:652` | `-m "$MODEL" -p "…" --output-format stream-json` |
| `--resume`／解答回合 argv | `:649` | `-c -p "…ANSWER.md…" --output-format stream-json` |
| 強制交接回合 argv | `:660` | `-c -p "…Write HANDOFF.md…" --output-format stream-json`，cap 5 |
| 失敗文案 | `:705`、`:707` | "kimi exited N"、"kimi exited 0 but wrote no REPORT.md" |

對照面（不改，供設計依據）：`scripts/dispatch-hetero.sh:8539-8582` 的 grok 臂、`scripts/dispatch-review.sh:2253-2312` 的 grok 臂、`hooks/tests/dispatch-foreman.test.sh:52-84` 的 kimi stub。

## 2. 關鍵限制：grok 無頭不能自己跑指令 ⇒ rail 代跑 hands

已知事實（`dispatch-hetero.sh:8545-8547`、`dispatch-review.sh:2256-2262`）：grok 的 headless 實作臂靠 `--always-approve` 自動批准工具；review 臂刻意不給，因為純判讀不需要工具。工頭只做判讀與決策，所以工頭回合**比照 review 臂，不給 `--always-approve`、不用任何工具**；派 hand、等結果、讀 git 全由 rail 代跑。

因此回合協定改成「工頭只出結構化決策，rail 代執行、把結果回餵」：

**輸入（rail 每回合把下列內容內嵌進 `<run_dir>/turn-<n>-prompt.md`，以 `--prompt-file` 傳入；工頭不讀檔）**
- `<run_dir>/protocol.md`（後端無關版，見 §5）、`brief.md`、`plan.md`
- 上一回合的 `<run_dir>/turn-<n-1>-result.json`（rail 執行結果，含 rc、stdout 尾、hand 結果）
- 已派出的 hand 清單與目前 HEAD（rail 從 git 現算）

**輸出（只在最終訊息，由 `--output-format json` 的 envelope 帶回）**：一份 decision JSON；rail 從 envelope 取出、驗 schema，再由 rail 寫成 `<run_dir>/decision-<n>.json` 供稽核
```json
{"schema":"foreman-decision/1","turn":2,
 "actions":[{"type":"run","id":"a1","argv":["node","scripts/wait-dispatch-results.js","--ledger","<run_dir>/hands.ledger","--expect","u1.implement"],"timeout_s":500},
            {"type":"write","id":"a2","path":"<run_dir>/REPORT.md","text":"…"}],
 "next":"continue|escalate|finish","question":"","handoff":""}
```
- `type` 只有 `run` 與 `write`。`run` 的 `argv` 是字串陣列（rail 不經 shell 執行，免 `sh -c` 注入面）；`write` 只准寫 `<run_dir>/` 底下。
- 白名單（逐字比對 argv[0]，rail 一律不經 shell）：`scripts/dispatch-hetero.sh`、`scripts/dispatch-review.sh`；`node` 只准 `node scripts/wait-dispatch-results.js …` 與 `node scripts/qc-panel.js …`（argv[1] 必須逐字是這兩支之一，`-e`／`-p`／其他腳本一律拒）；`git` 只准唯讀子命令 `status`、`log`、`diff`、`show`、`rev-parse`、`branch --list`（push、fetch、commit、reset、checkout、worktree 等一律拒）。其他一律 `decision_rejected`，該回合不算失敗，把拒因回餵下一回合。
- `next:"finish"` 且 `REPORT.md` 已寫 → `completed`；`next:"escalate"` 且 `ESCALATION.md` 已寫 → `escalated`；`handoff` 非空 → 寫 `HANDOFF.md`。

**回合數與結束條件**：`--max-turns`，預設 12（新旗標）。結束條件依序：工頭 `next:"finish"`／`"escalate"`／tool cap（見 §3 計數）／deadline／`--max-turns` 用盡。用盡或 cap 命中 → 一次強制交接回合（協定同 §2，prompt 換成「寫 HANDOFF.md」），cap 5 個 action，rail 絕不自己代寫。

**為什麼不選「工頭直接跑指令」為主路**：那要 grok 的 `-p` 自由工具迴圈，但 grok headless 沒有 stream-json 逐回合事件（見 §3），cap 只能靠 kill 進程、不能靠回合邊界，等於把 ironlaw #6 從「回合制」退化成「撞死線」。代跑制讓每一回合有明確邊界，cap 是動作數、可稽核。

## 3. 後端抽象：`--model` 前綴選後端

`--model` 前綴決定後端（沿用 `dispatch-hetero.sh:4088-4119` 的家族比對語感）：`grok*|composer*` → `grok`；其餘（含 `kimi*`）→ `kimi`；`--model` 必填、無預設（fix/foreman-kimi-gate 已改）。優先序只有一種：有給 `--foreman-backend kimi|grok` 就以它為準；沒給才看 `--model` 前綴（`grok*|composer*` → grok，其他 → kimi）；沒給 `--model` → `precondition_failed`。**kimi 只在 `AUTOPILOT_FOREMAN_ALLOW_KIMI=1` 下可選**：例外檢查以**解析後的後端**為準（kimi 前綴與 `--foreman-backend kimi` 一視同仁），`--model <id>` 仍必填；解析為 kimi 而沒有這個環境變數 → `precondition_failed`，訊息點名該變數（不是「不支援」）。grok 前綴不需任何例外變數。

每個後端要實作的函式（放在 `scripts/lib/foreman-backend.sh`，source 自 foreman rail）：

| 函式 | kimi | grok |
|---|---|---|
| `foreman_backend_preflight` | `kimi-local-stop.js check`＋binary 存在 | binary 存在（`runner_bin_fallback`）＋ `grok_effort_clamp low <model>`＋CN 守門**必跑**，帶 hetero grok 臂同一組 runner／endpoint（不是 `--runner kimi --endpoint kimi`） |
| `foreman_backend_argv <kind>` | `-m M -p <短prompt> --output-format stream-json`；continuation `-c -p …` | `--prompt-file <run_dir 內絕對路徑> --cwd <WT> --model M --reasoning-effort low --no-alt-screen --output-format json`（**不給 `--always-approve`**：工頭不用任何工具，決策 JSON 放在最終訊息、由 rail 從 json envelope 取出並寫成 `decision-<n>.json`；輸入全部內嵌進 prompt 檔）；continuation 加 `--resume <session-id>` |
| `foreman_backend_count <stream>` | 數 `role:assistant` 的 `tool_calls[name=Bash]`（現行） | 數 decision JSON 的 `actions[]` 個數＋`type:run` 的 argv 白名單命中率；stream 只做稽核，不做計數 |
| `foreman_backend_session <stream>` | 讀 `session.resume_hint` | rail 自己在首回合前鑄 UUID，傳 `--session-id`（同 `dispatch-hetero.sh:8577`） |
| `foreman_backend_continue` | `-c`（同 cwd 可續，探針 p8） | `--resume <uuid>`（ hetero 已驗證的唯一 runner，`:4818-4822`）；續不上就把上一回合 result 塞進新 session 的 prompt 檔 |
| `foreman_backend_handoff` | `-c`＋cap 5 | 新回合＋`--resume`＋cap 5 個 action，同一份 decision schema |
| `foreman_backend_report_fields` | `runner:kimi`、audit 註記指向 `~/.kimi-code/` | `runner:grok`、audit 註記指向 grok 的 session store |

`emit()`（`:175-192`）的 `runner`、`audit_note` 改成吃後端變數；`agent_event_emit_init`（`:121`）同理。

## 4. 測試

grok stub（新檔 `hooks/tests/fixtures/foreman-grok-stub.sh`，或直接在 `dispatch-foreman.test.sh` 加一個 stub 目錄）：照 kimi stub 的形狀（`:52-84`）——記 argv/env/cwd/pid，模式由 `GROK_STUB_MODE` 驅動：`decision_ok`（stdout 輸出一份 json envelope，最終訊息是合法 decision；stub 不寫任何檔）、`decision_bad`（schema 錯）、`hang`、`escalate`、`handoff`、`fail`。decision 檔一律由 rail 從 envelope 取出後寫成 `decision-<n>.json`，stub 只負責 stdout。

新增案例（掛在 `hooks/tests/dispatch-foreman.test.sh` 新 section）。既有 kimi 案例已在 ae5246cd37 改為帶 `--model kimi-code/k3` 與 `AUTOPILOT_FOREMAN_ALLOW_KIMI=1`，本計畫不再改它們的預期：
1. `--model grok-4.7`（rail 不轉發 effort，固定送 `low`，見 §3 與 §6 風險 3）→ argv 含 `--reasoning-effort low`、不含 `--always-approve`、`--output-format json`、`--cwd <WT>`。
2. 合法 decision → rail 代跑白名單 argv、結果回餵下一回合、`next:finish` → `completed`。
3. decision 白名單外 argv → `decision_rejected` 且不執行（stub 的 argv log 裡沒有那條指令）。
4. 無 `AUTOPILOT_FOREMAN_ALLOW_KIMI=1` 時 `--model kimi-code/k3`、以及 `--model <任意> --foreman-backend kimi` → 都 rc 2，訊息點名變數名；設了則走原 kimi 路徑（既有案例不破）。
6. grok 路徑拿掉 CN 守門呼叫 → 本案紅（stub 記錄 CN 守門被以 grok 的 runner／endpoint 呼叫一次）。
5. `--max-turns` 用盡 → 交接回合 happened、`handoff_written` 可為 false。

**負對照**（每條都要先紅再綠）：(a) 拿掉後端選擇（把前綴比對改成常數 `kimi`）→ 案例 1 紅；(b) 拿掉 `AUTOPILOT_FOREMAN_ALLOW_KIMI` 守門 → 案例 4 紅；(c) 拿掉 argv 白名單 → 案例 3 紅；(d) 加回 `--always-approve` → grok stub 的 argv 斷言紅。

## 5. 範圍檔案清單

- `scripts/dispatch-foreman.sh`（後端分派、decision 迴圈、`--max-turns`、`--foreman-backend`、`--grok-bin`）
- `scripts/lib/foreman-backend.sh`（新；§3 的七個函式＋decision schema 驗證）
- `hooks/tests/dispatch-foreman.test.sh`（新 section＋grok stub）、`hooks/tests/dispatch-foreman-cgroup.test.sh`（cgroup 路徑的 grok argv）
- `references/hetero-dispatch.md:1224-1251`（「A non-Claude foreman」段：後端表、decision 協定、kimi 例外變數）
- `skills/l5/references/hetero-impl-loop.md:28-33`、`:330-331`（「kimi-only」與「非 Claude (kimi) foreman」兩處字樣改成後端可選）
- `docs/scripts-inventory.md`、`docs/dev/scripts-index.md`（新 lib 一列）
- 鏡像：`platforms/codex/plugin/scripts/dispatch-foreman.sh` 與 `…/scripts/lib/`（由 `scripts/sync-codex-plugin-skills.sh` 重生，不手改）
- 文件：本檔 `docs/plans/2026-12-13-foreman-grok-backend.md`

**不做**：不改 kimi 現有行為（含 `kimi-local-stop` 這道閘）；不改 `dispatch-hetero.sh`／`dispatch-review.sh`；不動 `foreman-guard.js` 的 cap 旋鈕語意；不加 hosted CI；不改版號；不動 `~/.claude` 與任何憑證；不把 grok 設成預設以外的強迫（操作員仍可顯式選 kimi）；不做 grok 的 effort 階梯（見 §6 風險）；不做多工頭並行（clone-per-unit 現況不變）。

## 6. 風險與讀數

風險（依嚴重度）：
1. **工頭不得自己跑 shell**：argv 不給 `--always-approve`，工頭只出決策、rail 照白名單代跑；若日後要給工具，需另審——現有 kill／指紋／push 封鎖蓋得住，但 `env -i` 允許清單（`:441-452`）只放 `KIMI_*`／`AUTOPILOT_*`，grok 需要 `XAI_API_KEY`／`GROK_API_KEY`／`XAI_BASE_URL`／`GROK_BASE_URL`（對照 `dispatch-hetero.sh:7961-7966`）。做法：`:441-452` 的共用 `env -i` 清單**不動**；這四個變數只在啟動 grok 工頭子行程那一處另外傳入，不進 rail 代跑的 action 子行程、不寫進任何 prompt 檔或 run_dir。
2. **grok headless 沒有 stream-json**：只有 `--output-format json`（單份 envelope，hetero 用）與 `plain`（review 用）。所以 cap 不能靠串流即時數，只能在回合邊界數 action；回合中卡死只能靠 deadline kill。這條限制是代跑制的主因，實作時不要假設可以逐事件計數。
3. **effort**：`grok-effort.sh` 的頭註明說 enum 每模型會變；本計畫固定送 `low`（4.6+ 都收），不做 5 級映射。若操作員要 high/xhigh，另開單。
4. **decision schema 由弱模型產出**：schema 錯、白名單外、路徑跳出 `<run_dir>` 都要回餵而不是失敗，否則 grok 一個錯字就整輪作廢。

讀數（實作完成後量，不在本計畫內）：控制主機用本 rail 派一路——工頭 grok 4.7 low、實作 qwen4-a3b（`--runner local`）——要求：有提交（`foreman_commits` 或 hands 分支有 head）、`main_checkout_boundary: verified`、status `completed`、不被任何守門擋（CN 守門對 xai 家族應放行；`kimi-local-stop` 不適用）。對照組：主線當工頭的一路，記主線呼叫數（以對照那一路實測為準，不預設數字），與 grok 工頭的 action 回合數、wall、escalation 次數並列。兩邊都失敗就不算過。

## 7. 驗收（本計畫本身）

- 本檔 ≤150 行、正體中文、六節齊備（現況／協定／抽象／測試／範圍／讀數）。
- 不改任何程式：`git status` 只顯示這一份新檔。