# 席位摩擦抽出與彙整

`scripts/ar-friction.js` 把 Claude Code 對話紀錄（JSONL）收成不含原文的摩擦列，並在同一段 stdout 給出前十個摩擦點。給控制主機看各席用。由 fleet courier 以目標席所在 OS 帳號的 UID 與 HOME 直接呼叫，無互動，不依賴該席自己的 session。Node 20，只用內建模組。

## 用法

```sh
node scripts/ar-friction.js extract \
  (--seat <ns/courier/member> | --transcript <jsonl>) \
  [--hours N] \
  [--category <c>]... \
  [--question "<一句>"] \
  [--task <26碼>] \
  [--dry]

node scripts/ar-friction.js rollup seat-a.jsonl seat-b.jsonl --top 10
node scripts/ar-friction.js rollup seat-a.jsonl seat-b.jsonl --top 10 --json
```

`--hours N` 是窗口（預設 24，從現在往回算）。`--since <ISO>` 仍可當窗口起點的相容別名。`--category` 可重複，只留這些類別。`--task` 寫進每一列的 `task_id`。`--out <jsonl>` 仍把列寫進檔案（給舊呼叫）；沒有 `--out` 時列印在 stdout。

`--seat` 時，腳本只在本機這個帳號裡找紀錄：根目錄是 `AR_FRICTION_TRANSCRIPT_ROOT`，預設 `$HOME/.claude/projects`。讀下一層目錄裡的 `*.jsonl`，留下修改時間在窗口內、且任一行的 `fleet` 身分（字串或 `member`／`seat`／`name`／`identity`）或第一行 `metadata` 對得上位址最後一段（例如 `autopilot--claude`）的檔。對不到任何檔就 exit 2，stderr 一行說明。不讀別的 HOME，不跟著符號連結走。

`--dry` 只列出將要讀的檔，一行一個 JSON：`{"file":"<basename>","bytes":N,"mtime":"ISO"}`。只給檔名，不給完整路徑，不抽事件，不呼叫 haiku，exit 0。沒有可讀的檔仍是 exit 2。

`extract` 兩段：

1. 機械抽取，不經模型。只看窗口內的列。耗時是前後 `timestamp` 的差（分鐘）。
   - `wait`：同一段 `sleep`、`watch` 或含「等待」的指令，兩次之間的時間。
   - `retry`：同一工具、同一正規化輸入，在 30 分鐘內再次出現。
   - `gate_block`：`tool_result` 含 `hook error`、`BLOCKED` 或 `PreToolUse`。閘門名稱取結果裡的連字名稱。
   - `tool_fail`：`is_error: true`，或 Bash 結束碼不是 0。已判成閘門阻擋的不算失敗。
   - `repeat_manual`：至少三個工具呼叫的相同序列再出現一次。
   - `worktree_left`：有 `git worktree add` 或另一條開 worktree 的指令，其後同一段紀錄沒有 `git worktree remove`。
   - `asked_known`：機械步驟不產生此類；沒有原文就不猜。
2. 摘要只走 Claude haiku：`claude -p --model haiku`，提示從 stdin 進去，stdout 讀 JSON。送給模型的只有類別、工具名、閘門名、次數、分鐘，沒有對話原文。有 `--question` 時，多要一句兩百字以內的回答。測試用 `AR_FRICTION_LLM_CMD` 指到 stub。找不到指令或呼叫失敗時，該列仍寫出，`desc` 空字串，`verdict` 為 `unknown`。

沒有 `--out` 時，stdout 先是一事一列的 JSONL，再一行 `---`，然後是摘要。摘要預設是前十名，欄位與 `rollup` 的文字列相同（`類別 閘門 次數 總分鐘 席數`）。有 `--question` 時，`---` 之後改成該回答。

`rollup` 以 `category` + `gate` 分組，次數是各列 `count` 的和，總分鐘是 `minutes` 的和，席數是不同 `seat` 的個數。依總分鐘由高到低，預設前 10。文字一列是 `類別 閘門 次數 總分鐘 席數`（空閘門印成 `-`）。`--json` 印出陣列。

## 退出碼

| 碼 | 意義 |
|----|------|
| 0 | 成功（含 `--dry` 列出了檔） |
| 2 | 參數錯，或找不到對得上的紀錄 |
| 4 | 輸出過濾失敗。stdout 什麼都不印 |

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
| `bytes_in` | 這一列所屬紀錄檔讀入的原始位元組數 |

多出來的鍵整列丟棄。`desc` 超過 40 字就截斷。寫進 `--out` 時，描述裡若有引號（「」"'`）、含 `/` 的路徑、主機名樣式，或 `scripts/lib/ar-redact-rules.js` 會打到的憑證樣式，整段 `desc` 清空。走 stdout 時，同一類描述不過濾就整次 exit 4，且 stdout 為空。

摘要段（前十名或 `--question` 的回答）同樣擋引號、路徑、主機名樣式與憑證樣式。不過就整段換成 `(summary withheld)`，這時仍 exit 0。回答先截到 200 字。

## 隱私

原始紀錄不離開該席所在的主機。跨主機只送抽出後的 JSONL 與摘要。摘要模型只用 Claude haiku，不呼叫其他引擎。模型失敗時寧願留下空描述，也不要把原文補回去。courier 以目標帳號的身分呼叫，腳本只讀該帳號 HOME 下的紀錄根目錄。
