# 席位摩擦抽出與彙整

`scripts/ar-friction.js` 把一份 Claude Code 對話紀錄（JSONL）收成不含原文的摩擦列，再把多席的檔案彙成前 N 名。給控制主機看各席前十個摩擦點用。Node 20，只用內建模組。

## 用法

```sh
node scripts/ar-friction.js extract \
  --transcript session.jsonl \
  --seat <席位> \
  --since 2026-12-09T00:00:00.000Z \
  --out seat.jsonl \
  --task <上游單號>

node scripts/ar-friction.js rollup seat-a.jsonl seat-b.jsonl --top 10
node scripts/ar-friction.js rollup seat-a.jsonl seat-b.jsonl --top 10 --json
```

`extract` 兩段：

1. 機械抽取，不經模型。只看 `--since` 之後的列。耗時是前後 `timestamp` 的差（分鐘）。
   - `wait`：同一段 `sleep`、`watch` 或含「等待」的指令，兩次之間的時間。
   - `retry`：同一工具、同一正規化輸入，在 30 分鐘內再次出現。
   - `gate_block`：`tool_result` 含 `hook error`、`BLOCKED` 或 `PreToolUse`。閘門名稱取結果裡的連字名稱。
   - `tool_fail`：`is_error: true`，或 Bash 結束碼不是 0。已判成閘門阻擋的不算失敗。
   - `repeat_manual`：至少三個工具呼叫的相同序列再出現一次。
   - `worktree_left`：有 `git worktree add` 或 dispatch-hetero，其後同一段紀錄沒有 `git worktree remove`。
   - `asked_known`：機械步驟不產生此類；沒有原文就不猜。
2. 摘要只走 Claude haiku：`claude -p --model haiku`，提示從 stdin 進去，stdout 讀 JSON。送給模型的只有類別、工具名、閘門名、次數、分鐘，沒有對話原文。測試用 `AR_FRICTION_LLM_CMD` 指到 stub。找不到指令或呼叫失敗時，該列仍寫出，`desc` 空字串，`verdict` 為 `unknown`。

`rollup` 以 `category` + `gate` 分組，次數是各列 `count` 的和，總分鐘是 `minutes` 的和，席數是不同 `seat` 的個數。依總分鐘由高到低，預設前 10。文字一列是 `類別 閘門 次數 總分鐘 席數`（空閘門印成 `-`）。`--json` 印出陣列。

## 欄位

每一列 JSON 只能有這些鍵：

| 欄位 | 意義 |
|------|------|
| `ts` | 事件時間（ISO） |
| `seat` | `--seat` |
| `task_id` | `--task`，省略則空字串 |
| `category` | 上面七類之一 |
| `minutes` | 耗時，分鐘 |
| `turns` | 這件事跨了幾次工具呼叫 |
| `gate` | 閘門名稱；沒有則空字串 |
| `verdict` | `right`、`wrong` 或 `unknown`（只有 `gate_block` 會被模型判斷擋對或擋錯） |
| `count` | 這件事的次數 |
| `desc` | 最多 40 字的事實描述 |

多出來的鍵整列丟棄。`desc` 超過 40 字就截斷。只要描述裡有引號（「」"'`）、含 `/` 的路徑、主機名樣式，或 `scripts/lib/ar-redact-rules.js` 會打到的憑證樣式，整段 `desc` 清空。

## 隱私

原始對話留在來源主機，不進摘要、不進彙整檔。跨主機只送抽出後的 JSONL。摘要模型只用 Claude haiku，不呼叫其他引擎。模型失敗時寧願留下空描述，也不要把原文補回去。
