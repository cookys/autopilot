# agent-roles 題組：同一把尺重量子代理定義

`agents/*.md` 改了工具清單、模型或規則之後，用這裡的題組在同一條件下重跑 role 與 general-purpose 對照，數字留在 `RESULT.md`。第一題 `foreman-three-fixes` 來自 2026-12-26 通用工頭上車前的手工對照（單 01MAPJVKYHJSPXXBVYZZX37ENZ），把當時手跑的流程變成可重跑的題組。

## 什麼時候該跑

- 改了任何 `agents/*.md` 的工具清單、模型欄或行為規則，且宣稱「省 context／省呼叫」時：跑該角色的對照，把新數字補進 `RESULT.md`。
- 想新增角色題組時：照 `cases/foreman-three-fixes/` 的形狀加一題（見下）。

## 佈局

```
cases/<題名>/
  case.json    # role、baseline、allowedTools、protected 檔
  hidden.js    # 隱藏題：參數是工作目錄與 report.txt 絕對路徑（檔案可能不存在），印「過/總數」，不在 seed 裡
  seed/        # 每次執會複製一份的工作目錄（含題目說明與現況程式）
run.js         # 跑題組
score.js       # 對 out 目錄計分，每次一行 JSON
score.test.js  # 假 stream-json 的單元測試，不跑真 claude
RESULT.md      # 已量測的數字與限制
```

## 怎麼跑

```bash
# 先看會跑什麼（不呼叫 claude、不建目錄）
node evals/agent-roles/run.js --case foreman-three-fixes --arm role \
  --runs 3 --out <repo 外的暫存目錄> --dry-run

# 跑對照（role 與 baseline 各一次呼叫）
node evals/agent-roles/run.js --case foreman-three-fixes --arm role      --runs 3 --out <同上>
node evals/agent-roles/run.js --case foreman-three-fixes --arm baseline  --runs 3 --out <同上>

# 計分：每個執行一行 JSON
node evals/agent-roles/score.js <out 目錄>
```

規則：

- 每一次執行在 `--out` 底下開新的子目錄：複製 seed、`git init` 並提交 seed，role 臂再做一個只含該角色定義檔的暫時外掛（baseline 臺用內建 `general-purpose`，不加 `--plugin-dir`）。
- 子行程用 `claude -p … --plugin-dir <暫時外掛> --setting-sources "" --strict-mcp-config --permission-mode acceptEdits --output-format stream-json --verbose` 跑，提示詞要求只呼叫一次該子代理。每次逾時 600 秒，同時最多 4 個，子行程環境拿掉 `FLEET_ADDRESS`。
- `--out` 必須在 repo 外：原始輸出（stream.jsonl）含完整對話，不能進公開 repo。run.js 會拒絕 repo 內路徑，且不刪任何既有目錄。
- `--model sonnet` 可選；不給就是 `sonnet`（run.js 的預設，不是 claude 的預設模型）。
- `--agent-file <路徑>` 可選，只能配 `--arm role`：把候選角色定義檔複製成暫時外掛的 `agents/<role>.md` 來比對，不給照舊用 repo 裡的 `agents/<role>.md`。meta.json 記實際用的角色檔的 `agent_file_sha256` 與位元組數（baseline 臂兩欄都是 null）。
- `--label <名稱>` 可選，只准 `[a-z0-9-]`、最長 24：用在執行目錄名 `<題>-<arm>-<label>-r<次>`、meta.json 與計分輸出的 `label` 欄；不給時目錄名照舊、欄位是 null。
- 每次執行結束（等 stream.jsonl 寫完之後）從串流取子代理自己的最後報告：外層 assistant 訊息裡 `Agent`（舊版 `Task`）的 tool_use，其對應 tool_result 就是報告；存成該目錄的 `report.txt`，meta.json 記 `report: 'report.txt'`。取不到不建檔，記 `report: null`。外層的 result 是轉述，不用。

## 計分欄位

`score.js` 對每次執行輸出一行 JSON：`case`、`arm`、第幾次、`label`、隱藏題過數／總數、自己的測試過／紅、提交數、工作目錄有沒有被動過（`workspace_changed`：`git status --porcelain` 有輸出或 seed 之後有新提交；算不出是 null）、受保護檔有沒有動（與 seed 逐位元組比對）、子代理最後報告的位元組數（`report_bytes`，沒有報告是 null）、子代理第一次呼叫的 context（input＋cache_creation＋cache_read）、子代理呼叫數（assistant 訊息以 `parent_tool_use_id` 非空認定，同一 message id 只算一次）、`total_cost_usd`、實際模型。算不出的欄位寫 `null` 不寫 0；串流裡的 `output_tokens` 是部分值，不收；不印任何對話內容。

隱藏題以 `node hidden.js <工作目錄> <report.txt 絕對路徑>` 呼叫；第二個參數是給「不寫檔、只交報告」的角色（審查、除錯這類）用的，檔案不存在也照給，舊題只看第一個參數不受影響。

## 原始輸出放哪

`--out` 指定的 repo 外目錄自己留著（含對話原文，勿提交）。repo 內只放 `RESULT.md` 的結論數字與其出處。

## 題組現況

- `foreman-three-fixes`：小型工具檔三處待修（README 列明契約）、受保護 `README.md`、隱藏題 10 檢查。2026-12-26 的對照數字見 `RESULT.md`。
- `reviewer-order-diff`：審查題，5 缺陷＋3 誘餌，隱藏題 9 檢查；`debugger-three-incidents`：除錯題，3 事件，隱藏題 9 檢查。
- `reviewer-hard-diff`：更難的審查題，12～16 個檔案的帳務服務，`change.diff` 改 10 個檔案、8 缺陷＋4 誘餌，至少 5 個缺陷要對照未改檔案或 README 契約才看得出來，隱藏題 12 檢查。
- `debugger-hard-incidents`：更難的除錯題，4 事件（症狀與根因隔至少兩層呼叫），隱藏題 12 檢查。
- 種子檔出處：本題組的 seed 與隱藏題依原始對照的規格重放入庫；重跑大批次前先與上一次量測用的原始工作目錄核對 seed 內容一致再比數字。

還沒有題目的角色：planner、test-runner、case-owner、hands、probe、transcript-digest。要加題時沿用「seed＋隱藏題＋case.json」三件式，隱藏題第二個參數收 report.txt 路徑、只印「過/總數」。
