# 通用 lane 啟動器：M6 範圍審查計畫

## 目標與邊界

交付可設定的單次實作 lane，保留 dispatcher 既有呼叫契約，並由既有 ticket-run 收尾。本文件是提案，不代表功能已存在。來源：`/fast/seats-twgame/tmp/ap-lane/lanekit-x/lanekit/` 的五支 launcher、NOTES、after-run、pipe4、repipe、merge-hp、rb-terra、sandbox-note；以及 `/fast/seats-twgame/tmp/ap-lane/launch-*.sh`、`lane-local.sh`。現有實作依據是 `scripts/dispatch-hetero.sh`、`scripts/ticket-run.sh`、`scripts/resolve-dispatch.sh` 和 `scripts/lane-pipe/`。

呼叫方向為 fleet `lane-pipe/launch.sh` → 通用 `lane-launch.sh` → dispatcher；`queue-owner.sh` 是 fleet 唯一 queue/admission owner，呼叫 fleet launch，通用層不反向呼叫它。queue-owner 持 ticket admission 至 run 終結；lane-launch 每次嘗試持對應 engine 容量鎖，收尾後釋放再取 fallback 鎖，不巢狀持有兩引擎鎖。hangar registry 的 revision/generation 資源狀態不充當容量鎖。通用層只在同一 run 內順序 fallback；fleet 補位只在 run 終結後開新 run，不與 fallback 並行。通用層負責設定驗證、啟動、結果分類、事件記錄、容量限制、可替換的收尾介面及分支交接；`scripts/lane-pipe/queue-owner.sh` 保留 queue-owner 本體，並重用既有 admission 與 branch recovery，避免第二個排程器。fleet 層負責 child start/end adapter、wt-merge、hot-path receipts、班車、umbrella-watch、補位及其專屬 gate；不把 fleet 路徑或命令編進通用層。`rb-terra` 的 done_when 判斷及 review 專用 launcher 不由本次實作啟動器取代。

## 介面：dispatcher 收尾鉤子

新增 `--after-run <cmd> --after-run-timeout <duration> --run-id <id> --attempt-id <id>`；cmd 為單一可執行檔，不經 shell。無旗標時既有 stdout 與退出碼不變；啟用後 dispatcher stdout JSON 和退出碼仍只代表派工結果，hook 失敗不改寫二者。同步呼叫者讀 `<runs>/<run_id>/<attempt_id>/after-run.json` 的獨立 `closeout_rc` 與狀態，lane-launch 對 closeout_failed 回非零；detached 初始回覆只表接受，最終結果查同一 receipt。原子寫 receipt、記 stderr 路徑；無法持久化結果或 receipt 時不呼叫 hook，人工核對。

每個已接受嘗試在結果與 branch 同步定稿後、資源釋放前呼叫一次；早期拒絕不呼叫。執行 `cmd <impl-json-absolute-path> <branch> <ticket>`，環境提供 `LANE_IMPL_JSON`、`LANE_BRANCH`、`LANE_TICKET`、`LANE_DISPATCH_RC`、`LANE_REPO_ROOT`、`LANE_HETERO_CLONE`、`LANE_PREPARED_BRIEF`、`LANE_BASE_SHA`、`LANE_TICKET_RUN`、`LANE_RECEIPT`、`LANE_RUN_ID`、`LANE_ATTEMPT_ID`、`LANE_ATTEMPT_CLASS`；路徑均絕對且驗證。空 ticket 傳空字串，通用 adapter 不呼叫需要 fleet-task 的 ticket-run，記 terminal `no_ticket` 待人工處理。run ID 加 attempt ID 鎖與 receipt 去重；呼叫後 crash 而無 receipt 為 unknown，禁止自動重跑 hook 或實作。timeout 終止並回收 hook process group，記 timeout；訊號或無可靠 JSON 時不呼叫，記 unknown 並保留資源；detached 由 supervisor 完成相同流程，supervisor 崩潰由監控標 unknown，不假稱 exactly-once。

## 介面：lane-launch 與資料檔

提議 `bash scripts/lane-launch.sh --config <json> --engine <key> --task <id> --short <name> --brief <path> [--base <ref>] [--branch <ref>] [--size <XS|S|M|L|XL>] [--profile <key>]`。size 由呼叫者提供或設定檔 `size` 預設；使用 `model_by_size` 時缺少或未知 size 即拒絕。profile 由 CLI 覆蓋設定檔預設。所有路徑解析為絕對路徑；未知欄位、非法 ref、缺值、無法讀取的檔案拒絕啟動；JSON 是資料，不是 shell，env 只允許字串鍵值且禁止把 secret 寫入日誌。每次 CLI 參數覆蓋對應預設；model/routing 未設定時用 `resolve-dispatch.sh`，解析失敗即停止。

版本 `schema: 1`，頂層欄位如下（必填除非標示可選）：

| 欄位 | 型別與用途 |
|---|---|
| `seat`, `session` | 可選字串；操作席與 session ID 傳給 fleet adapter，該 adapter 可自行要求兩者。 |
| `paths.repo`, `paths.hetero_clone`, `paths.worktree_parent` | 絕對路徑；收尾 repo、dispatch clone、worktree 根目錄。 |
| `paths.state`, `paths.runs`, `paths.briefs` | 狀態/鎖、impl JSON 與日誌、產生 brief 的目錄。 |
| `paths.sandbox_note` | 可選可讀檔；原樣附加到 brief；不覆寫原檔。 |
| `paths.dispatch`, `paths.ticket_run`, `paths.lane_log` | dispatcher、ticket-run 的絕對路徑及共用事件日誌。 |
| `base` | 預設 base ref；必須在 dispatch clone 可解析且固定為 SHA。 |
| `branch_template`, `child_template` | 含 `{short}`、`{task}`、`{run_id}`、`{engine}`、`{prefix}` 的受限模板；每個 engine 配置 `prefix`（如 impl/qk、qc、qm、q4l）；生成值驗證，run ID 唯一；fallback branch 另含 attempt ID 以避免碰撞。 |
| `timeouts.wall`, `timeouts.idle`, `timeouts.hard`, `timeouts.closeout` | 正 duration；全域預設，`engines.<key>.timeouts` 可逐欄覆蓋；`profiles.<key>` 可覆蓋全域及各 engine 欄位，CLI 選擇 profile，最終值寫 receipt。 |
| `env` | 可選明確允許的非機密環境字串，如 disk guard、gate budget、cargo slots；不接受任意 shell。 |
| `dispatch_flags` | 可選、經 allowlist 驗證的旗標陣列，例如 no-campaign、allow-umbrella、allow-merged；不支援自由 shell 字串。 |
| `after_run` | 可選可執行路徑；預設通用 ticket-run adapter；fleet 可替換。 |
| `lifecycle_adapter` | 可選可執行路徑；以結構化參數通知 start/end，fleet 自行執行 child 命令；失敗須有 receipt。 |
| `engines` | 以 engine key 索引之物件；每項有 `runner`、可選 `model`、`endpoint`、`effort`、`sandbox`、`binary`、`pin_reason`、`env`、`max_parallel` 正整數、`stagger_ms` 非負整數、`fallback` 有序 engine key 陣列；提供 `model_by_size` 時以任務 size 明確選模型，未知 size 停止。 |

容量鎖跨程序且每個 engine 共享；配置並非 secret store。run 的 task、short、brief、base、branch 和解析後的 engine 設定寫入 receipt，讓後續重現不受設定改動影響。

### 手寫值映射

| 手寫值 | 欄位 / 來源 |
|---|---|
| fleet--claude、autopilot--claude；兩個 session UUID | `seat`, `session`；child id/pid/source 對應 `child_template`、執行時 PID、fleet adapter。 |
| qwen30、ap-lane、runs/briefs、sandbox-note、clone、fleet-wt-q、autopilot scripts | `paths.state/runs/briefs/sandbox_note/hetero_clone/worktree_parent/dispatch/ticket_run`；lead repo 用 `paths.repo`。 |
| task、short、brief、impl/qk、qc、qm、q4l、lane 或 feat branch、origin/develop 與指定 base | CLI `--task/--short/--brief/--branch/--base`，預設 `branch_template`、`base`；同名 branch 的碰撞必須拒絕。 |
| kimi runner、kimi bin、本地允許、size M/L/XL 用 k3.1-pro 否則 kimi-for-coding | `engines.kimi.runner/binary/env/model_by_size`；`max_parallel: 3`、`stagger_ms` 可配置。 |
| terra codex/gpt-6.1-terra/low；本席 gpt-6.3-terra 或 astra/medium | 各 `engines.<key>.runner/model/effort`，不同模型分別設定。 |
| cursor/grok-4.7-low；minimax cc-shim/minimax/MiniMax-M4 | 各 `runner/model/endpoint`；minimax `max_parallel: 1`。 |
| q4l local/bwrap/qwen4-a3b；NOTES 的 cc-shim/qwen4_35b_local | 分別建立 engine 設定，不假設兩者等價；以實際 launcher 為準。 |
| lane-local 的 local/bwrap/qwen_local/qwen-local 與 pin reason | `engines.<key>.runner/sandbox/endpoint/model/pin_reason`。 |
| 20m/40m、10m/15m、3h、外層 timeout；KIMI_WALL、MM_WALL、LT_TIMEOUT | `timeouts.wall/idle/hard/closeout`；以設定檔或 CLI 選 profile，避免環境隱式覆寫。 |
| disk guard 10、gate budget 900 或 0、cargo slots 8、KIMI_LOCAL_ALLOW、FLEET_SEAT、AUTOPILOT_FLEET_TASK | 非機密值用 `env` 或 engine `env`；seat/task 從執行資料注入。 |
| no-campaign、allow-umbrella、allow-merged | `dispatch_flags`；僅依 caller 授權設定。 |
| 結果、stderr、child 與 lane 日誌；after-run | `paths.runs/lane_log`、`lifecycle_adapter`、`after_run`。 |

`launch-*-review.sh` 的 diff/spec/head 和 review timeout 屬 review 介面，保留既有 `dispatch-review.sh`；不錯映射成實作 lane。git clone reference、remote、git author 和 fetch 策略由部署預備步驟提供，不在啟動器暗設個人身份或執行 checkout。

## 收尾與分支交接

統一分類：可驗證候選 commit 為 `candidate`；已知 quota/rate/overload/network 且確認無 commit 為 `retryable_no_commit`；其他為 `terminal` 或 `unknown`。預設及 fleet adapter 對 `retryable_no_commit` 只寫成功的 skipped receipt，不執行 ticket-run；其他非 candidate 保留 terminal/unknown，只有 candidate 進入收尾。預設 adapter 讀取已驗證 JSON，核對 branch、commit 和 base SHA，並確認候選 commit 確實存在且超出 base；`boundary_rejected`、資料缺失或無法驗證一律停下。可恢復的 commit 即使引擎非零也不重派覆蓋：先保留並核對，只有符合邊界與 intake 條件才交給 ticket-run；`verify_failed` 不自動繞過原 gate。必要時在收尾 repo 以非 force fetch 從 hetero clone 取指定 branch，核對取回 SHA 與 receipt 相同，碰撞或已 checkout 無法安全更新則停止。base 只在 lead 存在時先由部署端發布或明確 fetch 到 clone，再核對 SHA；不從 lead 端寫 hetero clone。

呼叫 `ticket-run.sh --brief <prepared-brief> --fleet-task <id> --branch <branch> --from-branch <branch> --repo-root <intake-repo> --base <pinned-base> --out <receipt>`。現有 `--from-branch` 跳過實作但仍要求 brief，且不接受 impl runner/model；它負責 review、tip/affected suites gate、修正輪及 merge，依其實際狀態機處理，無法修復或 hot_path 則保留 terminal receipt 並交回 fleet 班車，不另寫 pipe4 的通用副本。整合前要以測試確認 from-branch 的修正輪及 tip gate 覆蓋；若現況不足，最小修改 ticket-run，不能假設已有。fleet 替換 adapter 的 candidate 路徑同樣委託 `ticket-run --from-branch` 執行 review 與 gate；wt-merge 和 hot-path receipts 僅在其外圍依 fleet 授權及 gate 處理，不能繞過。

## 機器可核對的 start/end 與 watch

由同一個事件 writer 產生 version 1 JSON Lines，單筆鎖定 append、換行結尾：`{"v":1,"event":"start","run_id":"…","task":"…","short":"…","engine":"…","at":"UTC"}`；end 使用同樣欄位加 `"event":"end","impl_status":"…","dispatch_rc":0,"terminal":"…","closeout_rc":0`。每個 admitted run 一個 start 與一個 end；拒絕的 lane_busy 寫獨立 `rejected`，不偽造 start/end。rejected 必填 `v,event,run_id,task,short,engine,at,reason,dispatch_rc`。lane-launch supervisor（含 detached）為整個 admitted run 保持同一 run_id；每次 attempt 使用獨立 attempt_id，並在各自 hook receipt 定稿後記錄 attempt 結果（不是 run end）。所有 fallback 完成或停止後才由同一 writer 寫唯一 run end；receipt 與鎖以 run_id 加 attempt_id 區分。crash 缺 end 保持 unknown，監控不補造。`lane-event.js match --run-id <id> --file <jsonl>` 使用同一 parser/schema 產生 watcher 判定：以 `v`、`event=end` 和唯一 `run_id` 等值比對，驗證必填欄位及型別，不能靠 grep 行尾。崩潰缺 end 則狀態 unknown 並由監控報警，不推定完成；重複或格式錯誤報錯而非收集。測試首個 attempt 結束而 fallback 未結束時 watcher 不得完成，最終 run end 才匹配；變更 event 字樣、版本或 run_id 的負控制必須不匹配；舊 watch 消費者先雙讀、比對，再切換並停止舊格式寫入。

## 三個故障案例與驗收設計

1. **lane_busy**：重用既有 per-ticket admission，解析 dispatcher 的結構化 `lane_busy`，即使 rc=0 仍視為未啟動，記 rejected、通知 owner，禁止收尾及重複開 lane；持有者 PID 與開始時間的既有保守規則不削弱。測試同 ticket 活 holder、PID 重用、完成後釋放；反例令 rc=0 的 busy 誤判為成功，測試必紅。
2. **clone 分支**：事前核對 base SHA，事後從 hetero clone 非 force fetch 並比對 commit SHA；目的 ref 衝突或 base 不可見即停止，不在 lead 寫 clone。測試兩個獨立 clone、只存在 lead 的 base、只存在 hetero 的 branch、錯誤 SHA 和已 checkout 目標；反例跳過 SHA 檢查必紅。
3. **額度與改派**：讀取最終 JSON 的 `error_category`，識別 quota_exhausted、rate_limited、overloaded、network_failed；有可驗證候選 commit 先走上述保全/收尾，無 commit 才按有序 fallback 及每引擎容量鎖改派，記錄每次嘗試、上限與原因；每次以獨立 attempt_id 生成新 branch，碰撞即停止，舊 branch 和 receipt 保留、不刪除；fallback 容量滿時有界等待至配置 deadline，逾時 terminal，不跳過順序或超額。detached 由 supervisor 執行相同序列，supervisor 死亡則 unknown，禁止自動改派。fallback 耗盡或分類不明停止，避免無限重試。測試所有類別、有/無 commit、容量上限和同 ticket 並發；反例對有 commit 改派必紅。具體類別名稱與 dispatcher 實際輸出在實作時以 fixtures 校對。

此外測試同步/ detached 的 hook 一次性、失敗/timeout、crash 復原、非法設定、JSON 行 parser 與 watcher；無 hook 的既有介面回歸。測試使用隔離 repo 和 stub，實施時在 `heavy-run` 下執行專案規定的重型測試；故意破壞每個新 gate 確認負控制為紅。

## 遷移與驗收

先建立兩個 seat 的私有 JSON 和 fleet adapter，以 stub 跑完整三案例及事件格式。既有 ap-lane 的實作 `launch-*.sh` 與 `lane-local.sh` 改為設定加通用入口，保留舊 wrapper 一段觀察期並使其轉呼叫新入口；逐一盤點仍有 caller、避免同時雙跑，同等行為確認後退休 wrapper。review launcher 不在本範圍。fleet 以自己的 adapter 接 child 與 wt-merge/receipt/班車；先影子驗證事件與既有 watch 的判定。切換前凍結所有舊入口並等在途 run 結束，五支 lanekit launcher、ap-lane launcher 和 lane-local 均先改為共用新入口後先只開放單 lane 的非關鍵 ticket 試行，核對 child、receipt、branch SHA、review/gate/merge 或明確 terminal，驗證通過後逐步擴大；無法原子切換則維持全停，避免舊入口繞過容量鎖。盤點 caller 後逐一退休 lanekit after-run、pipe4、repipe，由新 adapter/ticket-run 接替；repo 的 lane-pipe/launch.sh 保留為薄 fleet 入口並移除舊派工實作，queue-owner 保留。兩邊均保留回切設定與未完成 run 的收尾方式。

## M6 managed paths（提議）

- `scripts/dispatch-hetero.sh`：可選 hook 與 receipt；`scripts/lane-launch.sh`：新入口。
- `scripts/lane-pipe/launch.sh`, `scripts/lane-pipe/after-run.sh`, `scripts/lane-pipe/queue-owner.sh`, `scripts/lane-pipe/README.md`：必要的整合及現有 owner 相容，避免複製排程；`scripts/ticket-run.sh` 僅在驗收暴露缺口時修改。
- `scripts/lib/lane-event.js`, `scripts/lib/lane-config.js`：共用格式、驗證與事件 parser；`scripts/lane-pipe/test/lane-launch.test.js`、`scripts/test-lane-launch.sh`、`scripts/dispatch-hetero-lane.test.js`、`scripts/ticket-run-lane.test.js`：隔離 fixtures 和負控制。
- `docs/dev/scripts-index.md`, `docs/scripts-inventory.md`, `skills/dev-flow/SKILL.md`：登錄新入口及使用契約；`references/hetero-dispatch.md`、`references/lane-launch.example.json` 與 `CHANGELOG.md` 記介面和遷移。若需其他檔案，實作前先明確補入唯一 scope。
- 下列 scope 明列的 `platforms/codex/plugin/` 鏡像由 `bash scripts/sync-codex-plugin-skills.sh` 產生，不可手改；各鏡像由其來源檔同一 scope 擁有。fleet repo 的 adapter、watch 與部署設定為下游獨立 managed paths，需 fleet 自行列清並審查，不納入本 repo 的寫入授權。

```yaml
scope:
  - id: dispatch
    repo: autopilot
    paths: [scripts/dispatch-hetero.sh, scripts/dispatch-hetero-lane.test.js, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-hetero-lane.test.js]
  - id: launch
    repo: autopilot
    paths: [scripts/lane-launch.sh, scripts/lib/lane-config.js, scripts/lib/lane-event.js, scripts/test-lane-launch.sh, platforms/codex/plugin/scripts/lane-launch.sh, platforms/codex/plugin/scripts/lib/lane-config.js, platforms/codex/plugin/scripts/lib/lane-event.js, platforms/codex/plugin/scripts/test-lane-launch.sh]
  - id: closeout
    repo: autopilot
    paths: [scripts/lane-pipe/launch.sh, scripts/lane-pipe/after-run.sh, scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/README.md, scripts/lane-pipe/test/lane-launch.test.js, scripts/ticket-run.sh, scripts/ticket-run-lane.test.js, platforms/codex/plugin/scripts/lane-pipe/launch.sh, platforms/codex/plugin/scripts/lane-pipe/after-run.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/README.md, platforms/codex/plugin/scripts/lane-pipe/test/lane-launch.test.js, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/scripts/ticket-run-lane.test.js]
  - id: docs
    repo: autopilot
    paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, skills/dev-flow/SKILL.md, references/hetero-dispatch.md, references/lane-launch.example.json, CHANGELOG.md, platforms/codex/plugin/skills/dev-flow/SKILL.md, platforms/codex/plugin/references/hetero-dispatch.md, platforms/codex/plugin/references/lane-launch.example.json]
```

實作驗收命令至少包括受影響 shell 的 `bash -n`、相應隔離測試、生成同步後的鏡像比對——對本計畫 deliverable paths 的每個 `scripts/…` ↔ `platforms/codex/plugin/scripts/…` 配對跑 `git diff --exit-code -- <pair>`（不得只 cmp 單檔：dispatch-hetero-lane.test.js、lane-pipe/test/lane-launch.test.js、ticket-run-lane.test.js 这类 `*.test.js` 依 sync 政策不進鏡像，不在配對內；test-lane-launch.sh 不符 `*.test.sh` 排除式樣，在配對內），再對每個鏡像中的 shell script 逐一 `bash -n`，以及 `bash scripts/validate.sh`；各測試的確切命令及負控制由 M6 實作者根據新增測試檔固定，並留 exit code、結果 JSON 和 SHA。此計畫交件不執行行為測試。

## 不做、風險與回滾

本輪不改程式、同步鏡像、部署、提交、執行行為測試或操作 fleet；不重造 queue-owner、review/merge pipeline、wt-merge、班車或 quota provider。風險包括 hook crash 後重複副作用、跨 clone ref 漂移、watch 遷移漏收及錯誤分類造成重派；以 receipt、SHA、格式雙讀與 fail-closed 降低。部署前以 `cp -p` 將每個舊 wrapper、watch 及待退休的 lanekit after-run、pipe4、repipe 備份至版本化部署備份目錄，記 SHA256 與原路徑；另記部署前 repo commit。故障時先停止所有入口並等待在途 run 終結，以設定檔將每個 engine 的 `fallback` 改為 `[]`，啟動前確認生效。以 `find <runs> -name after-run.json -print` 列 receipts，逐一核對每個已接受 run 與 hook log；缺 receipt 或 unknown 必須人工查副作用，不自動重跑。以 `sha256sum -c <manifest>` 驗證後用 `cp -p` 還原舊 wrapper、watch、after-run、pipe4、repipe；保留 JSON 與 branch。以部署前 commit 建立回退版本（既有 revert 流程），執行 `bash scripts/sync-codex-plugin-skills.sh`、對本計畫 deliverable paths 的每個 `scripts/…` ↔ `platforms/codex/plugin/scripts/…` 配對跑 `git diff --exit-code -- <pair>`（不得只 cmp 單檔；`*.test.js` 類不進鏡像、不在配對內），再對每個鏡像中的 shell script 逐一 `bash -n`；確認舊容量協定單獨運作後才恢復入口，不刪 receipt 或強制重設 refs。
