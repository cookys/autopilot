<!-- 來源：fleet blob 8e6a9eb1cdc6cb1f9d7688cb76699b3f4df9256307717ccf5c4793649e9cd282（report.md，143 行，sha256 與本檔正文一致）。
原提交 17cdfd8cf7d284d1e1d466521da4fc1313d7a114（分支 lane/slim-table）提交了沒推、工作樹清掉、本地物件不存在，
故以本 blob 為底重派落檔（Fleet-Task: 01MAW5KDN37R35MB6QM8S6RJ79）。正文未改寫；token 對比數字一律引自
evals/agent-roles/RESULT.md（foreman 完整版 vs general-purpose 第一次呼叫 6690 vs 13735、省 51.3%），
foreman-slim 無真實派工紀錄的缺口見正文 B.4，待清對話後真派工補證。 -->

# foreman-slim 每席就緒表＋token 對比報告

- Fleet-Task: 01MAW5KDN37R35MB6QM8S6RJ79
- 實測日：2026-12-30；worktree base：`3229e1d`（detached HEAD，develop 主線最新合併）
- 證據界線：本報告只採用（1）本 worktree 內實查的檔案與數值、（2）任務書內嵌的各席單上回報（原樣採用、標明為「單上回報」）、（3）repo 內紀錄檔的數字（標明來源檔）。PM 宣稱一律標明「PM 宣稱，非本席實測」。沒有證據的欄位寫「未回報」。
- 禁止事項遵守：未讀任何別席 home 目錄、`~/.claude`、session pool 或憑證；未執行任何派工。

## 一、本席實測（worktree 檔案盤點）

本 worktree **無 `.claude/agents`**（`.claude/agents/foreman-slim.md` 為本席 gitignore 的 live 檔案，不在 worktree 內），故僅量 `agents/` 版：

| 檔案 | 大小（bytes，wc -c） | sha256 前 16 碼 | name | model | omitClaudeMd |
|---|---|---|---|---|---|
| agents/foreman-slim.md | 1791 | 157ae567e77d792a | foreman-slim | claude-sonnet-5-6 | 無此欄位 |
| agents/foreman.md | 3501 | d19d9e209b591bcc | foreman | claude-sonnet-5-6 | true |

tools 欄位（frontmatter 原值）：

- `foreman-slim`（13 項）：Bash, Read, Write, Edit, Grep, Glob, Monitor, TaskStop, mcp__fleet__task_comment, mcp__fleet__task_status, mcp__fleet__task_progress, mcp__fleet__upload, mcp__fleet__fetch
- `foreman`（11 項）：Bash, Read, Write, Edit, Grep, Glob, mcp__fleet__task_comment, mcp__fleet__task_status, mcp__fleet__task_progress, mcp__fleet__upload, mcp__fleet__fetch

差異：foreman-slim 多 `Monitor`、`TaskStop`；foreman 有 `omitClaudeMd: true`，foreman-slim 沒有——`hooks/tests/agent-slim-frontmatter.test.sh:61-63` 註明這是有意為之（foreman-slim 依設計跑在 repo CLAUDE.md 之下，fleet-release 專用）。

repo 內 grep 結果（`--exclude-dir=.git` 全 repo）：

- 「foreman-slim」出現於 3 檔：`agents/foreman-slim.md`（定義）、`hooks/tests/agent-slim-frontmatter.test.sh`（豁免測試）、`scripts/tests/agents-engine-order.test.js`（派工軌道與禁寫死引擎名單的測試）。**無任何派工紀錄、usage、ledger、evidence 檔提及 foreman-slim。**
- 「general-purpose」出現於 338 檔，按目錄：evals/ 250、hooks/ 30、project/ 14、evidence/ 10、scripts/ 9、platforms/ 8、skills/ 3、docs/ 2、agents/ 1——皆為角色定義、hook 邏輯、測試與歷史說明，**無任何一檔含各席第一次呼叫 token 的派工紀錄**。

## 表 A：42 席就緒表（fleet directory，harness=claude 且 state=live）

依據欄位「單上回報」＝任務書內嵌的各席在單上留的回報，原樣採用；「未回報」＝無任何證據。

| # | 席位 | 檔案（放好了沒） | 叫得出 | 依據／提交號 |
|---|---|---|---|---|
| 1 | autopilot--claude | .claude/agents/foreman-slim.md 已有（gitignore，公開 repo 不提交；外掛 fleet-release 2983ffb6fda9 含 agents/foreman-slim.md） | 否 | 本席單上回報，要等清對話 |
| 2 | autopilot-guard--claude | 未回報 | 未回報 | 未回報 |
| 3 | codeforge--claude | 未回報 | 未回報 | 未回報 |
| 4 | cookys/4124gs-olddisk/olddisk--claude | 未回報 | 未回報 | 未回報 |
| 5 | cookys/4124gs-team-dev/exam-glm--claude | a3554db14（origin/master 已含） | 否 | 單上回報，要等清對話 |
| 6 | cookys/4124gs-team-dev/llm-playground--claude-2b | a3554db145d1（同 repo 4124gs-team-dev 共用主幹；-3 回報「主幹已有，其他同 repo 席共用」） | 未回報逐席（與 -3 同況，推為要等清對話） | 檔案依據＝同 repo 席單上回報；叫得出未逐席回報 |
| 7 | cookys/4124gs-team-dev/llm-playground--claude-3 | a3554db145d1（主幹已有，其他同 repo 席共用） | 否 | 單上回報，要等清對話 |
| 8 | cookys/4124gs-team-dev/llm-playground--claude-4 | a3554db145d1（工作目錄非 repo，另放本目錄一份未提交） | 否 | 單上回報，要等清對話 |
| 9 | cookys/aimax395/llm-playground--claude | a3554db145d1（任務書註：llm-playground 系列共用；此席在 aimax395 repo，未逐席確認） | 未回報 | 未逐席回報 |
| 10 | cookys/aimax395/pm--claude-2 | 未回報 | 未回報 | 未回報 |
| 11 | cookys/aimax395-team/308--claude | 未回報 | 未回報 | 未回報 |
| 12 | cookys/aimax395-team/8bdf1289-1606-417e-9c2d-f240391b7136 | 未回報 | 未回報 | 未回報 |
| 13 | cookys/aimax395-team/alfred--claude | 未回報 | 未回報 | 未回報 |
| 14 | cookys/aimax395-team/d538c9d6-b67c-4a45-8a25-155aaf9e7a9d | 未回報 | 未回報 | 未回報 |
| 15 | cookys/aimax395-team/lab--claude | 未回報 | 未回報 | 未回報 |
| 16 | cookys/aimax395-team/portal--claude | 未回報 | 未回報 | 未回報 |
| 17 | cookys/aimax395-team/portal-glm--claude | 018900c1b1a1 | 否 | 單上回報，要等清對話 |
| 18 | cookys/c4140-team-gpu/gpu-lead--claude | 4652028d3b62 | 是（清對話後清單有它；只確認清單有，還沒實際派過工） | 單上回報 |
| 19 | cookys/cookys-ctl/hangar--claude | 未回報 | 未回報 | 未回報 |
| 20 | cookys/cookys-ctl/mnemos--claude | 未回報 | 未回報 | 未回報 |
| 21 | cookys/cookys-ctl/pm--claude | 未回報 | 未回報 | 未回報 |
| 22 | cookys/cookys-ctl/sps-canary2--claude | 未回報 | 未回報 | 未回報 |
| 23 | cookys/cookys-ctl/sps-canary--claude | 未回報 | 未回報 | 未回報 |
| 24 | cookys/cuda/revival-world-city-war--claude | 未回報 | 未回報 | 未回報 |
| 25 | cookys/cuda-team/pinball--claude | 未回報 | 未回報 | 未回報 |
| 26 | cookys/cuda-team/revival.3d--claude | 55bc0f46dd3a | 否 | 單上回報，要等清對話 |
| 27 | cookys/cuda-team/sm120--claude | 未回報 | 未回報 | 未回報 |
| 28 | cookys/cuda-team/thinksmart--claude | e49a6196d115（12-29） | 否 | 單上回報，要等清對話 |
| 29 | cookys/gentoo/h3--claude | 816a318c1b64 | 要等清對話（回報原文） | 單上回報 |
| 30 | cookys/openclaw/openclaw-ops--claude | 未回報 | 未回報 | 未回報 |
| 31 | cookys/twgs-revival-codepower/codepower--claude | 8363295399fd | 否 | 單上回報，要等清對話 |
| 32 | cookys/twgs-revival/peace--claude | 未回報 | 未回報 | 未回報 |
| 33 | cookys/twgs-revival-twgs-dev/twgameproject--claude | 未回報（同 repo 的 glm 席回報 2acbb10cd7、glm-standby 分支） | 未回報 | 未逐席回報 |
| 34 | cookys/twgs-revival-twgs-dev/twgameproject-glm--claude | 2acbb10cd7（glm-standby 分支） | 否 | 單上回報，要等清對話 |
| 35 | cookys/twgs-revival-twgs/twgameproject--claude | 未回報 | 未回報 | 未回報 |
| 36 | cookys/xl270d-ink/ink-v100--claude | 6b34712965e6 | 否（要等清對話） | 單上回報；備註：該席 clone 本地 master 未推 |
| 37 | fleet-a3b--claude | 未回報 | 未回報 | 未回報 |
| 38 | fleet--claude | 未回報 | 未回報 | 未回報 |
| 39 | fleet-glm--claude | 06df3690abca | 是（矛盾註記：原文同時寫「要等清對話」，照錄） | 單上回報；回報路徑 cookys/4124gs-seats-twgame/ 與名冊席位名不一致 |
| 40 | fleet-pmq--claude | 未回報 | 未回報 | 未回報 |
| 41 | fleet-rescue--claude | 未回報 | 未回報 | 未回報 |
| 42 | sps-canary--claude | 未回報 | 未回報 | 未回報 |

## 分組

- (a) 已叫得出（2 席）：gpu-lead--claude（4652028d3b62，僅確認清單有、未實際派過工）；fleet-glm--claude（06df3690abca，原文自相矛盾「叫得出來=是」＋「要等清對話」，照錄並註記）。
- (b) 只差清對話（11 席）：autopilot--claude、codepower--claude、h3--claude、ink-v100--claude、revival.3d--claude、llm-playground--claude-3、exam-glm--claude、llm-playground--claude-4、twgameproject-glm--claude、portal-glm--claude、thinksmart--claude。
- (c) 未回報（29 席）：表 A 中標「未回報」者（含 llm-playground--claude-2b、aimax395/llm-playground--claude、twgs-revival-twgs-dev/twgameproject--claude 三席：檔案狀態有同 repo／系列共用依據，但該席叫得出狀態未逐席回報，仍列未回報）。
- (d) 叫不出且非清對話原因：無。

2＋11＋29＝42。

## 表 B：token 對比（foreman-slim vs general-purpose 開場／第一次呼叫）

### B.1 repo 內唯一真實對照：foreman（完整版）vs general-purpose

來源：`evals/agent-roles/RESULT.md`（題組 `foreman-three-fixes`，量測日 2026-12-26，模型 claude-sonnet-5-5，role／baseline 各 3 次；受測檔為 `agents/foreman.md` @ `4f7924a2416349def51a5133411044b2e00e55d3`，與本 worktree 現版 d19d9e209b591bcc 不同，數字僅代表 12-26 版）。每例來源檔皆為 `evals/agent-roles/RESULT.md`：

| 例 | 臂 | 第一次呼叫 context | 呼叫數 | 花費（含外層主線，USD） | 來源檔 |
|---|---|---|---|---|---|
| 1 | foreman（agents/foreman.md） | 6690 | 6 | 0.0992 | evals/agent-roles/RESULT.md |
| 2 | foreman | 6690 | 5 | 0.0961 | evals/agent-roles/RESULT.md |
| 3 | foreman | 6690 | 3 | 0.0914 | evals/agent-roles/RESULT.md |
| 4 | general-purpose | 13735 | 4 | 0.1191 | evals/agent-roles/RESULT.md |
| 5 | general-purpose | 13735 | 6 | 0.1272 | evals/agent-roles/RESULT.md |
| 6 | general-purpose | 13735 | 6 | 0.1247 | evals/agent-roles/RESULT.md |

開場 context 6690 vs 13735，約省 51.3%（依上列數字計算）；花費 3/3 低於對照；呼叫數中位 5 vs 6。限制（源檔「限制」節）：對照環境無 fleet 工具、技能清單與 hook，工作小；工頭定義裡「拆單派工、判讀結果」未測到；各 3 次、單一模型、單一題目，只當方向性證據。**此為 foreman 完整版，不是 foreman-slim。**

### B.2 真席位起步帳（同檔，本地用量帳 2026-12-12 至 12-25，各角色第一次呼叫 context 中位數）

| 角色 | 第一次呼叫 context（中位） | 樣本 |
|---|---|---|
| general-purpose | 88,781 | 301 |
| reviewer | 36,701 | 40 |
| debugger | 36,099 | 16 |
| planner | 31,608 | 5 |
| test-runner | 28,917 | 3 |
| case-owner | 28,568 | 22 |
| hands | 28,388 | 20 |
| probe | 27,821 | 47 |

implementer 與 transcript-digest 期間內無可用樣本；**foreman 與 foreman-slim 皆無樣本**。來源檔：`evals/agent-roles/RESULT.md`「真席位起步」節。

### B.3 非對照的參考數字（標明來源，不採為本席實測）

- **PM 宣稱**（PM 01MB2W4A7B626AY12PSG0R1701，12-28 派單原文，證據時間 12-30 21:00）：「實測起手由 5 到 10 萬 token 降到 2.4 到 3.9 萬」。本 worktree 內找不到該實測的原始紀錄（無對應 evidence／ledger 檔），只屬 PM 宣稱，非本席量到。
- 主線基線（`docs/dev/waste-three-1229-measure.md`，Fleet-Task 01MAW0RBSXTTK2092845Y3ZVYH）：PM 12-28 reread-stats 最後 100 次主線呼叫，median length 178,570、開場 42,765。這是 depth-0 主線數字，不是子代理對照。
- 任務書提及「12-27 本單實作首次呼叫中位 16640–19116（本機引擎數字，非雲端子代理對照）」：worktree 內 grep「16640」「19116」只命中 `project/projects/_archive/2026/08/` 兩處十六進位 digest 的子串（`856551c0…16640…`），無任何紀錄檔含這兩個數字，無法獨立核實，按缺口處理。

### B.4 缺口段：repo 內無 foreman-slim vs general-purpose 對照

任務要求「同類工作（S 級實作或盤點）foreman-slim 與 general-purpose 各至少 3 例第一次呼叫 token」。已查路徑與結果：

- 全 repo grep「foreman-slim」：僅 3 檔（定義＋2 個測試），無派工紀錄（見第一节）。
- 全 repo grep「general-purpose」：338 檔，全為角色定義、hook 邏輯、測試與歷史說明，無第一次呼叫 token 紀錄。
- `evidence/`（含 `_archive`）：各目錄最新為 2026-11-25，無 foreman-slim 相關；提及 general-purpose 的 10 檔（2026-08-17、2026-10-04、2026-10-21）皆無 token 對照。
- `project/evidence/fleet-usage-harness/2026-11-27.md`：四 harness 可發現性探測，無 token 數字。
- `docs/dev/`：`waste-three-1229-measure.md` 僅主線基線（B.3）；`reports/` 4 檔（2026-12-09/10）無 foreman-slim 派工 token。
- `CHANGELOG.md`：無 foreman-slim 條目（出版在外掛 fleet-release 2983ffb6fda9，非本 repo）。
- grep「5031ddfe6b367c5b」「2983ffb」：無命中；「16640」：僅 archive 檔 digest 子串命中（B.3），「19116」無命中。

結論：**本 repo 不含 foreman-slim 任何一例真實派工的第一次呼叫 token 紀錄，表 B 以 foreman（完整版）vs general-purpose 的 3×3 對照（B.1）為最接近替代品，並明寫 foreman-slim 側缺口**；foreman-slim 數字目前只有 PM 宣稱（5 到 10 萬 → 2.4 到 3.9 萬，B.3），待有席清對話後實際派工並回單上，才可補真對照。

## 結論

1. 42 席中 13 席有單上回報：2 席叫得出（其一是矛盾原文照錄）、11 席只差清對話；29 席未回報（其中 3 席檔案狀態有同 repo／系列共用依據）。
2. 清對話是本批就緒的唯一瓶頸（b 組 11 席全為此因，d 組為空）；ink-v100 另有「clone 本地 master 未推」備註、fleet-glm 回報路徑與名冊不一致，兩者待核。
3. token 對比缺口如 B.4：repo 內只有 foreman 完整版 vs general-purpose 的方向性數據（開場約省 51.3%，n=3）與真席位 general-purpose 中位 88,781（n=301）；foreman-slim 的「2.4 到 3.9 萬」是 PM 宣稱，需以清對話後的真實派工紀錄補證。
