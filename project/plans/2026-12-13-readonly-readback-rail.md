# 計畫 — 唯讀讀回 rail（本機模型代跑讀回，主線只收結論）

Fleet-Task: 01M9P828VZBR934MBYR05SVS6K
Frame：只寫計畫，本次不改任何腳本、hook 或文件（除了這一份）。行號以本 repo 現況（2026-12-13，分支 `docs/readonly-readback-plan`）為準。

## 1. 問題與現況

各席名下約九成未結單是等讀回、交讀數、等裁定、等他席、主機操作——派不出去，因為 `scripts/dispatch-hetero.sh` 只有一種形狀：在隔離 worktree 改程式並提交，且沙箱連不到 courier、跑不了 fleet 命令（`scripts/dispatch-hetero.sh:159`「Read-only rails are not this script」）。讀回這一大類沒有 rail。

既有可借的機制（全部唯讀、已上軌）：

| 機制 | 位置 | 借什麼 |
|---|---|---|
| review rail 的姿勢 | `scripts/dispatch-review.sh:1-33` | 唯讀 sibling rail 的立場理由：輸入當 TEXT 內嵌進 prompt、空／壞輸出 fail-closed（`no_verdict` 絕不當成放過） |
| 代跑協定 | `project/plans/2026-12-13-foreman-grok-backend.md` §2（已合 develop） | 「模型只出結構化決策、rail 照白名單代跑命令、結果回餵下一回合」；argv 用字串陣列不經 shell；白名單外 `decision_rejected` 回餵不算失敗 |
| 本機席註冊 | `scripts/lib/local-sandbox-endpoints.json` | `qwen4_35b_local`（models 含 `qwen4-a3b`）已登記；本機守門只認這份名冊 |
| x-lane 規則 | `references/hetero-dispatch.md:955` | 經 `<gateway>` 只有 `local` 路徑帶 x-lane；手寫 cc-shim 不帶會 401——新 rail 必須沿用 `--runner local` 的解析路徑 |
| fleet 讀命令 | `fleet task show <id> --json`、`fleet task done-when <id> show`、`fleet task accept <id> --check` | 全部唯讀、有現成 CLI；`accept --check` 的 `check: would_accept / would_refuse reason=<code>` 可當 done_when 核對的機械讀數 |

## 2. 形狀：新 rail `scripts/dispatch-readback.sh`（不選 hetero 新模式）

選新 rail，理由：
1. 先例一致：唯讀判讀類 rail 的立場就是 sibling 而非 mode（`dispatch-review.sh:2`「sibling of, NOT a mode of, the write-oriented dispatch-hetero.sh」）。
2. hetero 的 precondition 面全與本任務互斥：`--branch` 必填、tip-verify 無 source 拒絕（`:5688`）、結果契約以 `committed/no_op/...` 記提交；讀回無 commit、無 verify-tip、無 worktree 生命週期。塞新模式等於在同一支 10816 行的腳本裡養第二套前置條件。
3. 白名單執行器、回合迴圈、結果 schema 都與 hetero 無共用程式碼可省；真正共用的只有「本機席解析」，以 library 抽取共用（`scripts/lib/readback-gate.js`，見本節範圍清單）。

範圍檔案（實作時）：`scripts/dispatch-readback.sh`（新）、`scripts/lib/readback-gate.js`（新；白名單＋runner 守門，供測試直接打）、`hooks/tests/dispatch-readback.test.sh`（新）、`docs/scripts-inventory.md`＋`docs/dev/scripts-index.md` 各一列、`references/hetero-dispatch.md` 一段、codex 鏡像由 `scripts/sync-codex-plugin-skills.sh` 重生。

## 3. 協定（代跑迴圈，模型零工具）

```
dispatch-readback.sh --task <26碼ULID> [--repo <dir>] [--max-turns 6] [--timeout 5m]
                     [--endpoint <名>] [--model <名>] [--json-out <path>]
```

1. **引擎與守門（PM 改定 2026-12-13，ask a-2aa196c8）**：核對引擎預設 `gpt-6.1-terra`（codex runner），不限本機；必填 `--implementer-family <family>`，rail 拒絕與實作者同家的核對者（a3b 實作 → terra 核；terra 實作 → 本機 a3b 或 grok 核），違反 → `precondition_failed`。雲端核對者照既有邊界：prompt 只放單號與 rail 代跑的唯讀讀數中**欄位白名單**內的欄位（標題、狀態、done_when 文字、證據 ref、合併 sha），單內文、席位畫面、transcript、憑證值一律不進；欄位白名單外的內容只給單號，由模型以 §3.4 唯讀命令經 rail 代讀，rail 回餵前同樣過欄位白名單與 `data-class-policy.js check-lane`。本機核對者可收全文。
2. **第一回合**：rail 先代跑固定讀數——`fleet task show <id> --json`、`fleet task done-when <id> show`——本機核對者內嵌輸出原文（截斷上限各自 32 KiB）；雲端核對者只內嵌欄位投影（§3.1 欄位白名單：從 `--json` 取標題、狀態、done_when 文字、證據 ref、合併 sha，其餘欄位丟棄），之後每回合回餵的代跑結果也照同一投影，不回餵原文；模型用 `--tools ""`（全工具關，同 `dispatch-review.sh` cc-shim 臂的 READ-INTENT 降面），cwd 是 scratch 目錄，不建 worktree。
3. **回合迴圈**：模型每回合回一份決策 JSON（schema `readback-decision/1`）：要更多唯讀命令（`requests[]`，argv 字串陣列）或給最終結論。白名單逐字比對（見下）；命中 → rail 代跑（exec 形式 `timeout 30 -- <argv...>`，不經任何 shell），stdout/stderr/rc 回餵下一回合。白名單外 → `decision_rejected`：不執行、拒因回餵、該回合不算失敗。回合上限 N 含收斂回合：第 N 回合（或 deadline 前最後一次呼叫）就是收斂回合，prompt 明說只准出 `readback-verdict/1`；該回合即使回了 `requests[]` 也不執行，不合法 verdict → `status:no_verdict` 並附已得讀數。上限到了就停，不追加回合。
4. **白名單（整條 argv 形狀逐槽比對，無多餘槽位）**：`fleet task show <id> --json`、`fleet task done-when <id> show`（`<id>` 釘死為 `--task` 值）、`git merge-base --is-ancestor <ref> <ref>`、`git log --oneline -n <1..50> <ref>|<ref>..<ref>`、`git rev-parse <ref>`、`sha256sum <path>`、讀版本檔 `<path>`（rail 自讀，前 64 KiB）。`<ref>` 限 `^[A-Za-z0-9._/@^~-]{1,200}$` 且不得以 `-` 開頭；`<path>` 為 repo 相對路徑，realpath 後必須在 repo root 內，否則拒。git 一律 `git -C <repo>`。槽數不符、多帶參數或選項、或任何名單外 argv 一律拒、不執行。因為 rail 在沙箱外代跑模型給的 argv，這張逐槽白名單就是唯一防線，不以「模型沒有工具」免除。
5. **收斂**：模型出 `readback-verdict/1`（§4 schema）。rail 驗證 schema；空／不可解析，或收斂回合仍未出合法 verdict → `status:no_verdict`（學 `dispatch-review.sh` 的 fail-closed：絕不預設「對得上」）。

## 4. 輸出 schema（固定 JSON，一個物件印 stdout）

```json
{"schema":"readback-verdict/1","task":"01M9…","status":"verdict|no_verdict|precondition_failed",
 "turns":N,"commands_run":[{"argv":["…"],"rc":0,"tail":"…≤40行"}],"rejected_requests":[{"argv":["…"],"why":"not_in_allowlist"}],
 "criteria":[
   {"n":1,"text":"<done-when 原文>","reading":"<判讀引用的讀數原文（逐字）>","matches":true,
    "missing_step":null,
    "recommend":{"action":"deliverable|send_back|keep_waiting",
                 "waiting_on":null}}}
 ],
 "summary":{"deliverable":0,"send_back":0,"keep_waiting":0,"named_waits":["task:01M9…@merged"]}}
```

- `reading` 必須是讀數的逐字引用或明確標 `unparsed`；模型改寫讀數視為 schema 違反。
- `recommend.waiting_on` 用 fleet typed 格式：`task:<26碼>[@merged]`、`card:d-xxxxxxxx`、`person:<addr> msg:<id>`、`resource:…`、`external:…`（同 `fleet task progress … waiting --waiting-on <typed>` 的語法）。`action:"keep_waiting"` 而 `waiting_on` 為空 → schema 拒絕，回餵重出。
- rail 本身不寫任何單狀態、不發任何訊息；主線拿這份 JSON 據以結單或改掛具名等待。

## 5. 界線

1. 不寫檔（輸出只有 stdout＋可選 `--json-out` 一處，由呼叫端決定落點）、不發訊息、不做任何終態動作：不跑 `fleet task result/progress/close`，交件、驗收由主線下。白名單本身不含任何 fleet 寫子命令。
2. 不碰憑證與 `~/.claude`：child 的 HOME 指向本次 scratch（同 hetero 的 throwaway config dir 做法），只給 `ANTHROPIC_BASE_URL/AUTH_TOKEN`（resolve-endpoint 解析，rail 不印值）。
3. 單的內文只進本機模型；雲端核對者只收欄位白名單內的欄位（§3.1），且在模型呼叫前把整份 prompt 過一遍 `scripts/lib/data-class-policy.js check-lane`，被擋即 `precondition_failed`，零模型呼叫。
4. 沙箱連不到 courier 不影響本 rail：fleet 命令全部由 rail 在沙箱外代跑。另一條先行的最小修正（PM 改定第一件，分支 `fix/dispatch-fleet-readonly-c`）讓 `dispatch-hetero.sh --fleet-readonly` 的沙箱經外部唯讀 broker 跑白名單 fleet 讀命令——真 courier socket 不進沙箱（直綁時沙箱內可繞過包裝送寫入）；兩者只共用 fleet 讀命令那兩條（`fleet task show <id> --json`、`fleet task done-when <id> show`）的形狀定義；git、sha256sum、讀版本檔只在本 rail 的讀回專用名單，broker 永不載入，避免沙箱多出讀 repo 檔的通道。

## 6. 測試（stub 模型，負對照先行）

stub：仿 `hooks/tests/dispatch-hetero-local-default.test.sh` 的假 `/v1/messages` server＋假 claude argv 記錄（`:95` 記 argv 的手法），模式由環境變數驅動：`verdict_ok`、`verdict_bad_schema`、`request_outside_allowlist`、`request_local_only_refused`、`empty`。

案例（每條先紅再綠）：
1. 正常回合：stub 先要 `git rev-parse develop` → rail 代跑、argv 記錄檔有該命令、結果回餵；第二回合出合法 verdict → stdout JSON 的 `criteria[]` 齊、`commands_run[]` 含三條（§3.2 兩條固定讀數＋這條）。
2. 白名單外：stub 要 `fleet task result <id> done "x"`、`sha256sum a b`（多槽）、`git rev-parse ;id`（ref 格式不符）、`sha256sum ../../x`（跳脫 repo） → rc 非零、`rejected_requests[]` 有記錄且 stub 側 argv 記錄檔顯示**未執行**、拒因已回餵下一回合 prompt。
3. 同家核對：`--implementer-family qwen` 配本機 a3b 核對者 → `precondition_failed`；雲端核對者的 prompt 不含欄位白名單外的單文（stub 記錄的請求內文比對）；被拒案例 stub server 收到 0 個請求。
4. fail-closed：stub 回空 → `status:no_verdict`，絕不輸出 matches:true。
5. 回合上限：stub 每回合都要命令 → `--max-turns 2`：第 1 回合的命令被代跑、第 2 回合（收斂回合）的命令不執行（argv 記錄檔只有 3 條：兩條固定讀數＋第 1 回合那條）、輸出 `status:no_verdict`、`turns:2`。
6. 雲端投影：雲端核對者的每個請求內文都不含 `--json` 原文中欄位白名單外的鍵（stub 記錄比對），本機核對者則含原文。

**負對照**：(a) 拿掉同家守門或欄位白名單 → 案例 3 紅；(b) 拿掉白名單（任何 argv 都跑）→ 案例 2 紅；(c) 拿掉 verdict schema 驗證（直接印模型原文）→ 案例 4 紅。三條都要先看到紅再修到綠。

## 7. 讀數（實作完成後量，不在本計畫內）

PM 改定：PM 席把交件待驗的十三張用這條路派 terra 核對（terra 做的那幾張改派本機或 grok），交出每張的核對輸出，PM 據此收或退。另記同批主線呼叫數對照主線逐張自讀的呼叫數。主線覆核翻案 >2/13 則這條線退回，不改名硬推。

## 8. 評估段（不實作）：主機操作類

主機操作單（換版、備份、reap）今天卡在主線親自跑。可能的延伸是同一個代跑協定放大：模型出決策、rail 只准呼叫**已審過的腳本＋固定參數**（如 `scripts/sync-version.js`、`scripts/reap-dispatch-worktrees.sh` 的既定 argv 形），決策白名單從「唯讀命令」換成「腳本路徑×參數形狀」。前提：每支入選腳本要有自己的 negative control 與邊界聲明（CLAUDE.md「Every new or modified check ships a negative control」同律）；風險：參數組合爆炸與「腳本內部副作用」不可逐行審——所以第一版只收冪等、可回滾、有 dry-run 的腳本，且終態動作（push、live 換版）永遠留在白名單外由人下。本節只記方向，實作另開單。

## 9. 驗收（本計畫本身）

- 本檔 ≤150 行、正體中文、九節齊備（問題／形狀／協定／schema／界線／測試／讀數／評估／驗收）。
- 不改任何程式：`git status` 只顯示這一份新檔（含 INDEX.md 登記列）。
- 實作派本機引擎、核對派非同家；計畫送非 Claude 家族審查。