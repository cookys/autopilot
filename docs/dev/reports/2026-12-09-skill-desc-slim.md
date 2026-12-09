# 2026-12-09 技能 description 縮短

Fleet-Task: 01M9CTTJFYB6DFQ9N4SKTN8EPY

量測工具：`node scripts/measure-seat-injection.js`（description 折行後的 UTF-8 bytes）。只讀本 repo 的 `skills/*/SKILL.md`，沒有讀家目錄下的 Claude 設定或 transcript。

## 每回合固定注入

`--help` 沒有單獨的「量測」子命令。固定注入就是 `measureSkills()` 的 `description_total_bytes`（每個席位每回合注入的技能 description 總量）。`--compare` 用同一形狀的 JSON。

| | description_total_bytes | reachable_floor_bytes |
|---|---:|---:|
| 縮短前 | 8818 | 5214 |
| 縮短後 | 6634 | 4298 |

## 每支 bytes

未改的技能前後相同，表內仍列出。

| 技能 | 前 | 後 |
|---|---:|---:|
| agent-call | 282 | 222 |
| audit | 206 | 206 |
| brainstorm | 300 | 240 |
| ceo-agent | 365 | 264 |
| debug | 194 | 194 |
| dev-flow | 550 | 319 |
| distill | 302 | 222 |
| doc-sync | 247 | 178 |
| engine-onboarding | 235 | 159 |
| finish-flow | 262 | 200 |
| fleet-usage | 143 | 143 |
| handoff | 266 | 210 |
| harness-maintenance | 181 | 181 |
| hetero-review | 273 | 236 |
| l3 | 241 | 203 |
| l4 | 184 | 184 |
| l5 | 194 | 194 |
| l6 | 238 | 192 |
| lead-watch | 153 | 153 |
| learn | 215 | 153 |
| next | 198 | 198 |
| onboard | 313 | 240 |
| profiling | 241 | 162 |
| project-lifecycle | 271 | 231 |
| quality-pipeline | 226 | 191 |
| research-to-ship | 348 | 303 |
| retro | 236 | 160 |
| survey | 224 | 181 |
| team | 146 | 146 |
| test-strategy | 261 | 217 |
| think-tank | 466 | 245 |
| think-tank-dialectic | 857 | 307 |
| **總和** | **8818** | **6634** |

## --check-budget

命令：`node scripts/measure-seat-injection.js --check-budget --max-desc-total 6800 --max-desc-each 320`

縮短前（rc 1）：

- `description_total_bytes 8818 > 6800`
- `skill ceo-agent 365 > 320`
- `skill dev-flow 550 > 320`
- `skill research-to-ship 348 > 320`
- `skill think-tank 466 > 320`
- `skill think-tank-dialectic 857 > 320`

補回路由分界後（工作區，對 6800／320）：總和 6634 ≤ 6800，單支最大是 dev-flow 319 ≤ 320。補回的是 agent-call 英文 `naming a fleet member/pane`（222）、brainstorm 的 `design` 與 `chosen approach/`（240）、dev-flow 的 `pre-code design`（319；第 4 行改成 `Start before code.`）、think-tank 的 `open brainstorming (→ brainstorm)`（245）、think-tank-dialectic 的 `reversible tasks`（307）。`--check-budget` 另有一條「不得超過 HEAD 總量」；HEAD 仍是縮短後的 6522，所以這條在 commit 前是紅，commit 後工作區與 HEAD 同為 6634 才會 rc 0。

## 10 句觸發語

repo 沒有離線的 description 選擇器。`scripts/eval-skill-triggers.js` 與 `evals/run-trigger-test.sh` 都要呼叫 claude。下面 10 句取自 `evals/trigger-prompts/should-trigger.txt`。前後都是同一支目標技能：新 description 仍含該句的關鍵詞。`timeout 300 node --test scripts/tests/eval-skill-triggers.test.js` 縮短前與縮短後都是 rc 0（該測試用假 runner，不讀 description）。

| # | 觸發語 | 目標技能 | 新 description 裡的關鍵詞 |
|---|---|---|---|
| 1 | I'm working on adding WebSocket compression | dev-flow | I'm starting on X（前後都沒有 "working on" 這四個字） |
| 2 | Quick fix for the login bug | dev-flow | quick fix |
| 3 | Continuing from yesterday's refactor | dev-flow | continuing from yesterday |
| 4 | What do others use for compression? Compare zstd vs deflate | survey | what do others use |
| 5 | What are the tradeoffs between approach A and B? | think-tank | tradeoff analysis |
| 6 | This is an irreversible decision and both sides have merit | think-tank-dialectic | irreversible decision；both sides have real merit |
| 7 | CEO mode, get this done: implement the caching layer | ceo-agent | CEO mode；get it done |
| 8 | Handle everything, full authority on the auth refactor | ceo-agent | handle everything |
| 9 | Is this ready to commit? Run the quality checks | quality-pipeline | is this ready to commit?；quality gate |
| 10 | Archive the compression project | project-lifecycle | archive this project |
