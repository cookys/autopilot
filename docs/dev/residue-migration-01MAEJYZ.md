# 殘留程式盤點與遷移報告（01MAEJYZDRT45WT106MRXJZZ9K 第二部分）

## 結論

- **修洞做法（第一部分）**：`scripts/residue-scan.js` 的 `scanWorktrees` 新增 `isRemoteTrackingRef`（先用 `git rev-parse --symbolic-full-name` 解析 ref 是否落在 `refs/remotes/` 下；解析不到的 rev-expression 與未 fetch 的遠端 ref 再以 `git remote` 前綴補判，涵蓋裸遠端名、`remotes/` 前綴、遠端名含斜線與 remote 移除後的孤兒 ref；不用「含斜線」粗判）。`fetch:false` 且 integration ref 為遠端追蹤 ref 時，ancestor 判 unknown（`value:null`、`error:true`、evidence 明說 fetch 被跳過、遠端追蹤 ref 可能過期），worktree 必 kept（`not_ancestor`）。fetch 失敗維持全部 kept、`fetch_failed`；fetch 成功與明確本地 ref（HEAD、本地分支名）照常判祖先。鏡像 `platforms/codex/plugin/scripts/residue-scan.js` 以 `cp` 同步，`diff` 無差異。驗收 `node --test scripts/residue-scan.test.js scripts/residue-list-only.test.js` 全綠（含 fetch 失敗、--no-fetch 遠端 ref、--no-fetch 預設解析、--no-fetch 本地分支、--no-fetch `remotes/` 前綴與裸遠端名五題）。
- **遷移：0 處。** 逐支重新核對後，沒有任何呼叫端同時滿足「純列出（不刪除、不 reap、不刪分支、不改狀態）」且「residue-scan 四種讀數（ancestor、clean、live、--root idle）涵蓋其全部判定維度」。未遷移 16 支（含不存在的 `native/ap-scan` 源檔）逐支原因見下表與「未遷移原因」。未為交差硬遷移；舊程式檔原封不動，無任何檔案被刪除。
- 本報告僅新增此檔；第一部分檔案未混入第二部分（harness 依全域指示統一提交，不由本席 commit）。

## 逐支盤點表

涵蓋欄位：祖先（ancestor）／乾淨（clean）／實際使用（live）／閒置（--root idle）；「不涵蓋」附缺什麼。

| 程式 | 功能一句話 | residue-scan 涵蓋 | 全 repo 呼叫端（live：scripts/、hooks/、src/、.githooks/） | 呼叫端在 autopilot 內 | 改叫 residue-scan 要動 |
|---|---|---|---|---|---|
| `scripts/repo-residue-sweep.js` | repo 全域工作樹＋分支殘留：分類、保留、reap 刪除 | 祖先／部分：有 merge-base 判，但分支層級、未整合分支、lease、最近活動、保護規則（main、fleet/hangar）不在 residue-scan | `scripts/residue-list-only.js:68`（`reap --auto --dry-run --json`）、`scripts/land-branch.js:890`、`scripts/lib/dispatch-residue.js:677`（`require('../repo-residue-sweep.js')`）；config 引用 `scripts/lib/config-keys.json` 多處；測試 `scripts/ap-scan-residue.test.js:13` 等。注意方向：`scripts/repo-residue-sweep.js:349,1958` 是本檔 `require('./lib/dispatch-residue.js')`，屬於 `dispatch-residue.js` 列的呼叫端，不在本列 | 是 | `residue-list-only.js:68`（禁止：見下）；`land-branch.js:890` 含 `--yes` 刪除，不遷移；`dispatch-residue.js:677` 為 require 共享判定，不遷移 |
| `native/ap-scan` | （原生掃描器源檔）Rust 掃描器，src/status/residue.js 預期以外部 binary 呼叫 | 未定：源檔不存在，無法核對 | 無源檔可查；引用：`src/status/residue.js:108-125`（PATH 旁 `ap-scan` 與 `bin/native/ap-scan`）、`scripts/ap-scan-residue.test.js:3,17-20`（`AP_SCAN` 環境變數 / `native/ap-scan && cargo build`）、`scripts/p7-watcher-data.test.js:345`（fake-ap-scan）。查過位置：repo 根 `native/` 不存在、全 repo `find -name 'ap-scan*'` 僅命中測試檔、git 歷史路徑無此目錄 | 是（呼叫端在 repo 內，binary 外部） | 無法動：源檔缺失，不假裝存在；呼叫端 `src/status/residue.js:108-125` 屬狀態面板掃描鏈，不遷移 |
| `scripts/residue-list-only.js` | 僅自動定時跑器：節流 10 分鐘、只 dry-run、寫一行 JSONL 摘要 | 不涵蓋：內部呼叫 sweep `reap --auto --dry-run`，完整判定含分支與租約，非只有三項讀數 | `scripts/dispatch-hetero.sh:1506`（`exec setsid timeout 120 node …/residue-list-only.js --repo`） | 是 | 內部呼叫 `scripts/residue-list-only.js:68`；`dispatch-hetero.sh:1506` 介面按任務明定不改。預設不遷移 |
| `scripts/fast-residue-clean.js` | 快速 fail-closed 清理 stale clone/工作樹，含借用（borrow-root）與 `--since-stamp` 增量 | 祖先／clean／live：部分；不涵蓋借用關係、增量 stamp 窗口、depth、lock | 無 live 呼叫端：僅 `scripts/fast-residue-clean.test.js:12` 測試直呼；`scripts/lib/tmp-residue-registry.json:1696` 僅登記測試暫存前綴 | 無（只有測試） | 無呼叫端可改；測試 `scripts/fast-residue-clean.test.js` 不遷移 |
| `scripts/cleanup-orphan-worktrees.py` | 跨 repo 孤兒工作樹清理，預設 dry-run、`--apply` 刪除/提交 WIP | 部分：clean＋live＋可達性有，但「提交 wip 救 staged 髒檔」與保護清單不在 residue-scan | 無 live 呼叫端：僅 `scripts/leak-guard-registry.json:695`、`scripts/tmp-residue-allowlist.json:1048` 登記 | 無 | 無呼叫端可改 |
| `scripts/reap-dispatch-worktrees.sh` | schema-2 dispatch 工作樹生命週期控制器（scan/check/journal/reap） | 不涵蓋：schema-2 marker、root-run-id 身份、expected-tip、branch inventory、lease | `scripts/lib/worktree-reap.sh:718,727,768,775`（journal/reap）、`scripts/dispatch-hetero.sh:17864`（scan）、`scripts/dispatch-foreman.sh:466`（註解）；config `scripts/lib/config-keys.json:5288` 等 | 是 | `worktree-reap.sh:727,775` 為刪除路徑；`dispatch-hetero.sh:17864` scan 含 schema-2 身份判定，不遷移 |
| `scripts/lib/dispatch-residue.js` | per-run dispatch 殘留記錄與 ticket-aware reclaim/closeout | 不涵蓋：fleet task merge record、租約、借用、run-id 身份、branch 規則 | `scripts/dispatch-hetero.sh:1441,17069`、`scripts/lane-pipe/after-run.sh:229`（closeout）、`scripts/lifecycle-residue-receipt.js:9`、`scripts/repo-residue-sweep.js:349,1958` | 是 | 上述行皆含 ticket/lease 判定；`dispatch-hetero.sh:17069` kept-paths 雖列出，但判定來自本檔，不遷移 |
| `scripts/lib/worktree-reap.sh` | dispatch-hetero teardown 的 shell 函式庫（reap、live 探測、marker、retention） | 不涵蓋：marker grammar、retention 記錄、teardown 預算、刪除動作本身 | `scripts/dispatch-hetero.sh:1328`（source）、`scripts/dispatch-foreman.sh:355`、`scripts/dispatch-ticket.sh:162`、`scripts/reap-dispatch-branches.sh:25`、`scripts/reap-dispatch-worktrees.sh:77` | 是 | source 行本身不改；其呼叫 `safe-delete.js`（`worktree-reap.sh:616`）與 reap-dispatch（727/775）為刪除路徑 |
| `scripts/lib/safe-delete.js` | 自動刪除工作樹/分支的唯一刪除規則：ls-remote 遠端合併、clean、live 三重判定 | 不涵蓋：遠端 ls-remote 合併判定（residue-scan 用本地 integration ref）、pre-delete 重判、刪除本身 | `scripts/lib/dispatch-wt-safe-remove.js:24`、`scripts/lib/worktree-artifacts.js:94`、`scripts/lib/worktree-reap.sh:616`、`scripts/lib/orphan-worktree-dirs.js:15`（註解） | 是 | 皆刪除路徑，不遷移 |
| `scripts/lifecycle-residue-receipt.js` | 生命週期殘留收據：issue 並驗證 branch inventory digest | 不涵蓋：收據簽章、branch inventory digest、dispatch-residue 記錄 | `src/engine/autopilot-engine.js:176`、`src/status/task-runtime.js:17`、`src/status/task-status-input.js:302`（spawn issue） | 是 | 皆收據簽發路徑（改狀態），不遷移 |
| `scripts/check-tmp-residue-registry.js` | 閘門：未登記的 temp 前綴不得入庫 | 不涵蓋：這是 source 靜態掃描，不是殘留判定 | `.githooks/pre-commit:45`、`scripts/preflight-release.sh:376,427` | 是 | 閘門邏輯，不遷移（且任務禁動守門檔行為） |
| `scripts/check-tmp-prefix.js` | lint：暫存檔必須帶工具名前綴 | 不涵蓋：source 命名 lint | `scripts/preflight-release.sh:382,428`、`scripts/sync-manifest.json:24` | 是 | lint，不遷移 |
| `scripts/lib/tmp-residue.js` | 暫存前綴 registry 的讀者（patterns / new-since） | 不涵蓋：registry 分類、stamp 新鮮度、kind 排除 | `scripts/check-tmp-residue-registry.js:34`（`require('./lib/tmp-residue.js')`）、`scripts/repo-residue-sweep.js:373`（`require('./lib/tmp-residue')`）；其餘命中為 `tmp-residue-allowlist.json`／`tmp-residue-registry.json` 命名引用與測試，非程式呼叫 | 是 | registry 讀取，不遷移 |
| `scripts/kimi-clean-dispatch.js` | Kimi 乾淨 brief 派工入口（沙箱、shingle、broker 上送） | 不涵蓋：與殘留判定無關 | 無 live 直呼：僅 `scripts/lib/routing-table.json:406`、`scripts/lib/config-keys.json:844`、`scripts/lib/claude-spawn-sites.json:6` 配置引用；測試 `scripts/kimi-clean-dispatch.test.js:15` | 是（配置內） | 無呼叫端行可改；與殘留無關 |
| `hooks/residue-auto-reap.js` | 已刪 hook 的墓碑（7 行，讀 stdin 後 exit 0） | 不適用：空殼 | 無 live 呼叫端（grep 僅 `src/status/residue.js:12` 歷史註解） | 無 | 無；嚴禁刪檔，原封不動 |
| `scripts/resolve-worktree-teardown.sh` | 解析 worktree-teardown 設定（四層優先序）→ JSON | 不涵蓋：設定解析 | `scripts/lib/worktree-reap.sh:670,673`、`scripts/dispatch-hetero.sh:9139,17881` | 是 | 設定解析，不遷移 |

非 live 引用單列：`platforms/codex/plugin/` 下各檔為鏡像（除 `hooks/residue-auto-reap.js` 無鏡像）；`evals/` fixture 副本與 `.autopilot/` 收據未計入 live 呼叫端。

## 遷移明細

遷移 0 處：無改動，無測試新增。依任務規則找不到合格呼叫端時不硬遷移；本部分 commit 僅含本報告。

## 未遷移原因

- 刪除路徑：`repo-residue-sweep.js`（`land-branch.js:890` 的 `--yes`）、`reap-dispatch-worktrees.sh`（`worktree-reap.sh:775`）、`safe-delete.js` 全部呼叫端、`cleanup-orphan-worktrees.py --apply`、`lifecycle-residue-receipt.js` 收據簽發——residue-scan 是 list-only，取代會丟掉刪除前重判與保護規則。
- 額外判定維度：`dispatch-residue.js`（fleet task merge record、租約）、`worktree-reap.sh` / `reap-dispatch-worktrees.sh`（schema-2 marker、expected-tip、branch inventory）、`fast-residue-clean.js`（借用關係、增量 stamp）、`repo-residue-sweep.js reap --auto`（分支、租約、最近活動）——residue-scan 四讀數涵蓋不了。
- 特例：`scripts/residue-list-only.js` 呼叫 sweep 的 `reap --auto --dry-run`（完整判定），非只有三項讀數，按任務預設不遷移其內部呼叫（`residue-list-only.js:68`）；`dispatch-hetero.sh:1506` 介面不改。
- 非殘留判定：`check-tmp-*`（閘門/lint）、`tmp-residue.js`（registry 讀取）、`resolve-worktree-teardown.sh`（設定解析）、`kimi-clean-dispatch.js`（派工入口）、`hooks/residue-auto-reap.js`（墓碑空殼）。
- 無源檔：`native/ap-scan` 在 repo 內不存在（查過：`native/` 目錄不存在、全 repo `find -name 'ap-scan*'` 僅命中 `scripts/ap-scan-residue.test.js`、測試以 `AP_SCAN` 環境變數或外部 `cargo build` 取得 binary）；不假裝存在、不遷移。

## 已知問題

實跑發現：pid 1 的 cwd 讀取 `EACCES` 會讓 `liveProcessUse` 全部判未知（`use_unknown`），這是 fail-closed 的副作用——大量本可判定的工作樹會被 kept。本單不改 `liveProcessUse` 語義（任務紅線），是否放寬由 PM 定。本機探測（`node -e` 直呼 `liveProcessUse`）時 pid 1 cwd 讀得到、回 `value:true`，表示 EACCES 依執行環境而異；不影響第一部分 ancestor 修法與測試（測試用空 fake procRoot 隔離）。

## 整庫自動模式拿掉之後的兩件附屬工作

- `autopilot-residue-auto.json`：只有非 dry-run 的 `reap --auto` 會寫；主幹上的自動時間點早已是 dry-run（不寫），本分支拿掉該模式後沒有寫入端。讀取端還在（`src/status/residue.js`、`mods/live` 無專案時的 `wt N`、`repo-residue-sweep.js scan` 的大小快取），格式不改、不另產；檔案不存在時視為 0。升級前留下的舊檔會繼續被讀，數字不會再更新。
- 派工分支帳（`autopilot/dispatch-branches.jsonl`）精簡：原本同樣只在非 dry-run 的 `reap --auto` 裡做，主幹上也沒在跑。現在沒有接手者，帳只增不減（本 repo 約 200 KB）；`close-session` 讀得到已不存在分支的列，照現有的分支比對略過。
