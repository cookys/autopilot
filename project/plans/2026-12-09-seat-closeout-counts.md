# seat-closeout-counts：各席收尾與派工計數（01M9BBWQRG）

Fleet-Task: 01M9BBWQRG9Z37N9MVQP7E7FQ5
狀態：計畫（最小版，PM 01M9BGM9Z0 裁定 A：當用量統計 01M9BD3RJ1 的校對基準，走正常 M6 收據）

## Scope

```yaml
scope:
  - { id: seat-closeout-counts, repo: autopilot, paths: [scripts/seat-closeout-counts.js, scripts/seat-closeout-counts.test.js, scripts/sync-codex-plugin-skills.sh, platforms/codex/plugin/scripts/sync-codex-plugin-skills.sh, docs/scripts-inventory.md, docs/dev/scripts-index.md] }
```

## 它數什麼

`scripts/seat-closeout-counts.js --dir <本席 session 目錄> [--days 7] [--now ISO] [--seat <席名>] [--header]`，唯讀，輸出一行 TSV，只有計數。

- **範圍**：只讀 `--dir` 下第一層的 `*.jsonl`。事件時間戳落在 `[now - days, now]` 的才算。
- **sessions**：期間內至少有一個事件的檔案數。
- **技能**：`Skill` 工具呼叫，先去掉 plugin 前綴（`autopilot:`）。
  - dev-flow、finish-flow、quality-pipeline、hetero-review、handoff 各一欄；
  - 其餘技能併入 `skill_other`。
- **subagents**：`Agent` 或 `Task` 工具呼叫次數。
- **指令**：`Bash` 指令內出現下列字樣，每次呼叫各欄最多計 1：
  - `dispatch-hetero`
  - `dispatch-author`
  - `wt-merge`
  - `git … merge`（以 git 子指令判定，排除 merge-base、merge-tree）
  - `git … worktree add` 與 `git … worktree remove`
  - `repo-residue-sweep`、`scratch-closeout`、`finish-hygiene-check`
  - `reap-dispatch-(branches|worktrees)`
  - `engine implement-review`
  - `session-mode.js set --level`
- **lines_bad**：無法解析成 JSON 的行數。

## 怎麼判定一次「收尾」或「審查」

- **收尾**：指令裡出現 `repo-residue-sweep`、`scratch-closeout`、`finish-hygiene-check`、`reap-dispatch-*` 任一個，或 `git worktree remove`，或叫了 `finish-flow` 技能。只數有沒有叫到，不判斷成功與否。
- **審查**：叫了 `hetero-review` 或 `quality-pipeline` 技能。派工路徑的審查算在 `dispatch_*` 和 `engine_implement_review`，這兩欄不區分實作和審查。
- **L5 入口**：`engine implement-review`，以及 `session-mode.js set --level`。

## 已知數不到的情況

- 子目錄內的 session 檔不讀。子代理的 jsonl 如果放在子目錄，不計入 sessions，它們的工具呼叫也不計。
- 沒有 shell 引號模型：
  - 引號內的分隔符號會切開 segment；
  - git 選項中的變數或陣列展開（例如 `git "${a[@]}" merge`）會中止子指令掃描，那次 merge 不計。
- 只看工具呼叫字面。透過其他腳本間接叫到的收尾（例如被 wrapper 包起來）數不到。
- 只算呼叫次數，不算結果（失敗的呼叫也算一次）。

## 驗收

- `timeout 120 node --test scripts/seat-closeout-counts.test.js`：假 jsonl 夾具，含隱私斷言（輸出不含對話文字）和負對照。
- 真實使用：本席、infra-repo、ops 已用它回報 7 天計數（01M9BBWQRG 單上）。
