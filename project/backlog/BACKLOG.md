# autopilot — BACKLOG

<!-- next-id: BL-0550 -->

One entry = one index row per [`references/backlog-entry.md`](../../references/backlog-entry.md); evidence lives at
the row's `Pointer` (a plan, a project, or a sidecar under `docs/backlog/`). Gate:
`node scripts/check-backlog-entries.js --backlog project/backlog/BACKLOG.md` (config `.claude/backlog-config.md`, `mode: block`;
residual debt in `.claude/backlog-debt.json` ratchets down only). Migrated 2026-09-14 by
`scripts/migrate-backlog-entries.js` (manifest `project/backlog/MIGRATION-2026-09-14.json`).

**FIRED queue (order, as of 2026-09-14)** — rows whose trigger has fired are worked in this order:

1. ~~`chatgpt-tunnel-host` (E)~~ SHIPPED v2.36.32 · 2. ~~`openclaw` main claim~~ v2.36.28 · 3. ~~`<host>` four defects~~ v2.36.33 ·
4. ~~foreman rail Shape B~~ v2.36.34 · 5. ~~`308-db` (a) residue sweep~~ v2.36.35 · 6. ~~2026-09-12 dogfood four defects~~ v2.36.36 ·
7. ~~backlog entry schema Phases 1–4~~ v2.36.38–39 · 8. ~~disposition resume~~ v2.36.41 · 9. ~~ledger flag burns a grant~~ v2.36.42 · 10. ~~reviewer no_verdict releases the claim~~ v2.36.43. Next: operator-named work, or the 308-8f dispatch-hetero reports.

### dispatch 產生的建置輸出留在 worktree／repo 裡未清理也未忽略
- **Id**: BL-0473
- **Status**: open
- **Since**: 2026-11-20
- **Origin**: peer
- **Reporter**: gpu-lead
- **Report**: 01M7RYFP
- **Reply**: none
- **Problem**: dispatch-hetero 產生的建置輸出留在 worktree 與 repo 裡，既沒有清掉也沒有加入忽略清單。
- **Impact**: 殘留產物會污染 worktree 狀態並干擾後續 dispatch-hetero 與檢查。
- **Trigger**: 下次修改 dispatch-hetero 清理或 worktree 衛生檢查時處理
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED gpu-lead 2026-11-20
- **Pointer**: none

### token-seat 守衛擋下 cc-shim 席位
- **Id**: BL-0474
- **Status**: open
- **Since**: 2026-11-20
- **Origin**: peer
- **Reporter**: PM
- **Report**: 01M7S303
- **Reply**: none
- **Problem**: token-seat 守衛擋下 cc-shim 席位，但 cc-shim 應該放行。
- **Impact**: 合法的 cc-shim 席位無法通過 token-seat 守衛正常派發。
- **Trigger**: 下次修改 token-seat 守衛放行 cc-shim 的邏輯時處理
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: PEER-REPORTED PM 2026-11-20
- **Pointer**: none

### engine-qualify 未將 AUTOPILOT_TASK_* 環境變數傳給被考的 runner
- **Id**: BL-0475
- **Status**: open
- **Since**: 2026-11-20
- **Origin**: peer
- **Reporter**: PM
- **Report**: 01M7S33V
- **Reply**: none
- **Problem**: engine-qualify 沒有將 AUTOPILOT_TASK_* 環境變數傳遞給被考的 runner。
- **Impact**: 受測 runner 在 engine-qualify 時拿不到 AUTOPILOT_TASK_* 上下文，導致測試失真或失敗。
- **Trigger**: 下次修改 engine-qualify 傳遞 AUTOPILOT_TASK_* 的派發邏輯時處理
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED PM 2026-11-20
- **Pointer**: none

### dispatch-hetero 的測試缺少哨兵 PATH，失誤時可能叫起真的 CLI
- **Id**: BL-0476
- **Status**: open
- **Since**: 2026-11-20
- **Origin**: peer
- **Reporter**: autopilot
- **Report**: n/a
- **Reply**: none
- **Problem**: dispatch-hetero 的測試缺少哨兵 PATH，失誤時可能會叫起真的 CLI。
- **Impact**: dispatch-hetero 測試失敗時可能因 PATH 未隔離而產生真實外部呼叫與額外費用。
- **Trigger**: 下次修改 dispatch-hetero 測試套件並補上哨兵 PATH 時處理
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED autopilot 2026-11-20
- **Pointer**: none

### gitconfig 圍堵把 ops 合法改的 core.sshCommand 還原掉
- **Id**: BL-0479
- **Status**: open
- **Since**: 2026-11-20
- **Origin**: peer
- **Reporter**: twgameproject
- **Report**: 01M7T72M
- **Reply**: 2026-11-30 develop-d267be97c
- **Problem**: gitconfig 圍堵把 ops 合法修改的 core.sshCommand 還原掉，建議告警並列出 restored_keys 且加上鎖檔。
- **Impact**: ops 在 gitconfig 合法設定的 core.sshCommand 會被靜默還原，導致遠端操作失敗。
- **Trigger**: 下次修改 gitconfig 圍堵並為 core.sshCommand 加上 restored_keys 告警時處理
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED twgameproject 2026-11-20
- **Pointer**: none

### 三支測試套件只在負載下紅，單獨跑綠
- **Id**: BL-0414
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: self
- **Problem**: plan-review-roster-admission 與 runner-binary 在負載高時紅；foreman-eval-sandbox 在 11/6 全套平行時紅。單獨跑都是綠；review-server 另列為 BL-0425。
- **Impact**: 全套平行時出現假紅，真壞掉會被當成雜訊放過。
- **Trigger**: next full-suite run, or the next touch of these suites
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: full-suite runs 2026-11-06
- **Pointer**: project/backlog/flaky-under-load-suites.md

### fleet lane 文字沒有清掉
- **Id**: BL-0415
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: self
- **Problem**: fleet 相關的 lane 文字還留在 repo 裡，沒有清乾淨（參照 2b1d4711）。
- **Impact**: 舊文字會誤導之後讀文件的人和 agent。
- **Trigger**: ready；next docs lane
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: fleet lane residue, ref 2b1d4711
- **Pointer**: project/backlog/fleet-lane-text-and-task-due.md

### dispatch-hetero 每一輪都誤判主 checkout 被改
- **Id**: BL-0416
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: revival.3d
- **Report**: fleet 01M6RX2ZRM (revival.3d, 2026-11-06)
- **Reply**: unknown
- **Problem**: 原推測「fingerprint 把 --branch 的分支算進去」已實測推翻，該分支本來就被排除；真正原因未明。拒收訊息現在列出變動項目，等下次被拒再判斷。
- **Impact**: 受影響的專案每輪都被拒，只能手動繞過。
- **Trigger**: revival.3d 下次被拒時，把新的拒收訊息貼回來
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED revival.3d 2026-11-06
- **Pointer**: project/backlog/dispatch-hetero-fingerprint-branch-ref.md

### fleet task 派工時能否帶 next_evidence_due
- **Id**: BL-0417
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: owner
- **Problem**: PM 要求另排一項：派工時能不能順便帶上下次證據到期時間；hub 79000b8 會丟掉 task_result 的 until，已排在 fleet 的 BL-0014。
- **Impact**: 沒有到期時間，PM 看不出一個任務何時該有新證據。
- **Trigger**: fleet BL-0014 unfreezes on 2026-11-10
- **Trigger-Type**: date:2026-11-10
- **Effort**: S
- **Source**: PM fleet 01M6RQYG00 (2026-11-06)
- **Pointer**: project/backlog/fleet-lane-text-and-task-due.md

### seedclean g3 其餘加固：trap 還原、fork 後的空窗、review 路徑 timeout -k
- **Id**: BL-0421
- **Status**: open
- **Since**: 2026-11-07
- **Origin**: self
- **Problem**: account 路徑還原 trap 時是重設而非存回原本的；trap 要放在 fork 之前；要用不回應信號的替身驗 137；review 的 cc-shim 缺 -k；review 的 account 路徑缺 timeout -k（76f11d50）。
- **Impact**: 極端時序下憑證副本或子程序可能殘留。
- **Trigger**: next touch of the account rails seeding code
- **Trigger-Type**: event
- **Effort**: S
- **Source**: seedclean g3 review (adb8f4b0, de92deb9, 76f11d50)
- **Pointer**: project/backlog/docsz6-hardening-notes.md

### panel 一次送多張卡時 claim 依序執行，掛掉時整批卡很久
- **Id**: BL-0423
- **Status**: open
- **Since**: 2026-11-07
- **Origin**: self
- **Problem**: 一次送多張卡時，認領是一張接一張，每張最多重試約 30 秒；courier 掛掉時整批會卡很久。
- **Impact**: courier 故障時操作員要等好幾分鐘才看到結果。
- **Trigger**: panelclaim is wired onto $.process
- **Trigger-Type**: event
- **Effort**: S
- **Source**: panelclaim hand report (2026-11-07)
- **Pointer**: project/backlog/docsz6-hardening-notes.md

### bl-ap-streamjson：json 與 stream-json 的 result 位元組是否一致
- **Id**: BL-0372
- **Status**: open
- **Since**: 2026-11-04
- **Origin**: self
- **Problem**: 還不知道真實 dispatch 下 json 與 stream-json 兩種輸出格式的 result 位元組是否一致；這是 G40 agent lane 被動觀測的前提。要用真實 dispatch 量測，PM 目前停車中。
- **Impact**: 前提沒確認就做被動觀測，兩種格式若不一致，觀測到的結果會對不上。
- **Trigger**: 3.0.0 之後；Tasks 0-3 已於 05a70bf82 合併；Tasks 4-5（約 70 次 haiku 呼叫）等已註冊的 alias（d-74c79fc4（已完成，2026-11-11；接手 d-2a19fdb5））；兩層都 PASS 才切 G40 P2 旗標；PM 追蹤 bl-ap-sj45
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-04 ordering message
- **Pointer**: project/backlog/bl-ap-streamjson-result-bytes.md

### G40 mirror 鎖的 perl 備援在 macOS 上沒驗證過
- **Id**: BL-0381
- **Status**: open
- **Since**: 2026-11-04
- **Origin**: self
- **Problem**: mirror 鎖優先用 flock 指令，沒有時改用 perl；標準 macOS 沒有 flock 指令，perl 這條路徑沒在 macOS 上跑過。
- **Impact**: macOS 主機上若 perl 路徑壞掉，mirror 寫入會失敗並在 status 顯示 lock_helper，不會寫壞資料。
- **Trigger**: 3.0.0 之後；第一次在 macOS 主機跑 G40 mirror 時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: BL-0374 結案時留下的後續（cd7f28002）
- **Pointer**: project/backlog/g40-mirror-oslock-macos-perl-unverified.md

### develop 上五支測試套件在 base 就是紅的
- **Id**: BL-0366
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: self
- **Problem**: 五支測試套件在主線的基準點就失敗，不在已知紅名單裡，也不知道從哪個提交開始紅；驗收時在基準與修改後各跑一次，失敗相同。
- **Impact**: 完整套件跑出紅燈，真正的新壞掉會被這五支蓋住。
- **Trigger**: next touch of runs-watch, the status CLI or the review rail, or the full-suite run before the 3.0.0 release
- **Trigger-Type**: event
- **Effort**: M
- **Source**: sealbase acceptance runs cv1 and cv2, 2026-11-01
- **Pointer**: project/backlog/four-suites-red-on-develop-base.md

### 專案路徑解析的後續兩點
- **Id**: BL-0367
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: self
- **Problem**: 專案根目錄預設取目前所在目錄，在子目錄執行檢查會失敗而且訊息沒說用了哪個根；另有一個測試的讀取計數在走正規路徑時會漏算。
- **Impact**: 使用者在子目錄執行會看到不明原因的失敗；漏算的計數讓測試可能假綠。
- **Trigger**: next edit to graph-check, graduation or doc-drift-gate, or a report of a failure caused by running from a subdirectory
- **Trigger-Type**: event
- **Effort**: S
- **Source**: planpath acceptance, 3b39f9077, 2026-11-01
- **Pointer**: project/backlog/planpath-follow-ups.md

### 封存基準檢查在搬檔時太慢
- **Id**: BL-0368
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: self
- **Problem**: 封存基準的改寫檢查對每筆清單條目都重掃全部約四千六百筆，一次檢查要算約兩千一百萬次路徑對應；結果正確但很慢。
- **Impact**: 搬檔階段每次跑檢查都要等很久。
- **Trigger**: P1 file-move lane uses check-rewrite and finds it slow
- **Trigger-Type**: event
- **Effort**: S
- **Source**: sealbase review, 6b31d2a67, 2026-11-01
- **Pointer**: project/backlog/seal-baseline-filledbymove-slow.md

### live pane 在來源沒變時仍顯示「資料過舊」
- **Id**: BL-0365
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: peer
- **Reporter**: openclaw fleet session
- **Report**: 01M6BK2FVVCH6BHAJJPE095XEQ
- **Reply**: 2026-11-01 01M6BK34N1Z70RKBGGVJRX9X2J
- **Problem**: 即時面板在沒有新變化時，也會跳出資料過舊、發佈者沒在發佈的提示，連 watcher 已正常結束的情形都算在內。使用者打字到一半也會被這則提示打斷。
- **Impact**: 沒有新變化被誤報成過期，打字時畫面還跳動，使用者不知該不該處理。
- **Trigger**: planpath and sealbase (migration plan P1 prerequisite lanes) merged; owner must approve before/after real-terminal screenshots before merge
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED openclaw 2026-11-01 (fleet msg; operator quote in sidecar; reply sha owed to the fleet session after merge)
- **Pointer**: project/backlog/live-pane-stale-text-when-nothing-changed.md

### 回合被判定主工作目錄被改動，但分支位置其實沒動
- **Id**: BL-0285
- **Status**: open
- **Since**: 2026-10-23
- **Origin**: peer
- **Reporter**: hangar
- **Report**: 2026-10-23 bundle docs/hangar-harvest-2026-10
- **Reply**: none
- **Problem**: 有一次實作回合被判定為主工作目錄被改動而整輪作廢，但紀錄證明分支位置沒動，只有系統自己的簿記參照變了；原因還沒重現。
- **Impact**: 可能無故作廢一輪已完成的實作與其花費。
- **Trigger**: next edit to main-checkout-boundary.sh or the lifecycle-roots writer, or a third unexplained main_checkout_mutated rejection
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED hangar 2026-10-23 (bundle docs/hangar-harvest-2026-10 ea8b40a95); session d12f8e4c 2026-09-19, hypothesis, unreproduced
- **Pointer**: project/backlog/main-checkout-mutated-with-no-head-movement.md

### mods Now tab: a background row may never end after a session resume
- **Id**: BL-0002
- **Status**: open
- **Since**: 2026-10-12
- **Origin**: self
- **Problem**: mods 的 Now 分頁上，session 離開再 resume 後，原本的背景工作不會再送完成通知，那一列可能永遠掛著；對話紀錄裡也沒有 resume 標記可判斷。
- **Impact**: 最壞是畫面上殘留一列已不存在的背景工作，屬於顯示問題；先實測再決定要不要修。 (draft)
- **Trigger**: a stale 背景指令 or 監看 row is seen, or a session is resumed after quitting with background work running
- **Trigger-Type**: event
- **Effort**: S
- **Source**: feat/mods-activity review, 2026-10-12 (UNVERIFIED live behavior)
- **Pointer**: project/backlog/mods-activity-row-never-ends.md
- **Context**: Half fixed in b36936691: a retained background row is dropped when the transcript is unreadable and the session id changed. Left: resume; probe quitting mid `sleep 600`, find a transcript signal.

### Cross-repo dispatch has no worktree or handoff rule
- **Id**: BL-0004
- **Status**: open
- **Since**: 2026-10-12
- **Origin**: self
- **Problem**: 一個專案的工作要派到另一個專案的程式庫去做時，目前沒有規則說明該用哪個專案的工作樹、標記檔與交接文件。當初規劃工作樹位置規則時，刻意把這一項延後。 (draft)
- **Impact**: 跨專案派工時各 session 可能各做各的、交接位置不一致；平常很少遇到。 (draft)
- **Trigger**: 3.0.0 之後；the first real cross-repo dispatch that goes wrong (worktree, marker or handoff location disagrees)
- **Trigger-Type**: event
- **Effort**: M
- **Source**: worktree-placement gap 5, deferred by the plan (D12), 2026-10-12
- **Pointer**: project/backlog/worktree-and-handoff-placement-has-no-rule.md
- **Context**: Owner 2026-10-17: keep as is, set no rule now; decide when a real case appears. Rails resolve placement from their own --from repo root; nothing says which repo root, marker or handoff a cross-repo run uses.

### PEER-REPORTED (hangar): register preview/review servers with lab-ingress instead of ad-hoc 0.0.0.0 ports
- **Id**: BL-0018
- **Status**: open
- **Since**: 2026-10-05
- **Origin**: peer
- **Reporter**: hangar（hangar--claude-2）
- **Report**: 01M45R3JWAVVZ5WDTQ4M89A503
- **Reply**: 2026-10-05 01M45R4M3V0999MB5HEV8E7R84
- **Problem**: hangar 的 claude 工作階段反映：預覽與審查伺服器應向 lab-ingress 登記，而不是各自開 0.0.0.0 的臨時埠。目前審查伺服器只綁本機 127.0.0.1，沒有登記機制。 (draft)
- **Impact**: 其他機器想看預覽時只能自己想辦法；原定版本已不會出貨，需擁有者重訂時程並與 hangar 確認。 (draft)
- **Trigger**: 3.0.0 之後；mods shipped with 3.0.0 AND hangar lab-ingress v2 `lab preview` decided
- **Trigger-Type**: peer
- **Effort**: M
- **Source**: fleet `01M45R3JWAVVZ5WDTQ4M89A503` from hangar--claude-2 (2026-10-05, on cookys' request); replied `01M45R4M3V0999MB5HEV8E7R84`
- **Pointer**: project/backlog/lab-ingress-preview-integration.md
- **Context**: review server self-registers; a PreToolUse hook (not skill text) routes ad-hoc previews to `lab preview` with a LAN-bound registered fallback; registry format co-defined with hangar.

### agy `--input-format stream-json` raises the payload ceiling but does NOT remove it — and above it the failure is SILENT
- **Id**: BL-0021
- **Status**: open
- **Since**: 2026-09-11
- **Origin**: peer
- **Reporter**: <host>
- **Report**: 2026-09-11 peer
- **Reply**: 2026-09-11 session 587b795f:2936
- **Problem**: <host> 回報：agy 改用 stream-json 輸入雖提高了內容上限，但超過上限後會無聲失敗而不報錯。我方已在本機驗證屬實，目前仍保留硬性上限檢查。 (draft)
- **Impact**: 若有人移除上限檢查，超長內容會無聲出錯；現行檢查已擋住，只需保留該原則。 (draft)
- **Trigger**: 3.0.0 之後；the next agy-rail dispatch refused by `agy_argv_ceiling_assert`, or any work that proposes routing `dispatch-review.sh` / `dispatch-hetero.sh` / `dispatch-author.sh` through stream-json.
- **Trigger-Type**: event
- **Effort**: S
- **Source**: peer report from <host> 2026-09-11, re-derived locally the same day with four probes; the since-removed `lib/agy-argv-ceiling.sh` guard, callers at…
- **Pointer**: project/backlog/agy-input-format-stream-json-raises-the-payload-ceiling-but-does-not-remove-it-a.md
- **Context**: agystdin 0221af27e: stdin stream-json shipped fail-closed (170000 B cap, empty-response and token-ceiling checks). Stays open: lifting the cap safely needs a per-host measurement or a tail-nonce self-check.

### No route for external field experience contributed INTO autopilot itself
- **Id**: BL-0085
- **Status**: open
- **Since**: 2026-08-25
- **Origin**: self
- **Problem**: 在其他專案使用 autopilot 學到、屬於 autopilot 的專案知識，沒有路徑回灌：學習技能只寫到該專案，提煉技能又排除 autopilot。同儕回報的流程（先回覆、再登 BACKLOG）不涵蓋這類知識。
- **Impact**: 其他專案學到的教訓會流失，autopilot 本身讀不到；目前只有一個案例（n=1），所以只是登記，還沒動工。
- **Trigger**: 3.0.0 之後；A second instance of a lesson learned while using autopilot on another project that belongs in autopilot's own skills/references and has nowhere to go.
- **Trigger-Type**: event
- **Effort**: S
- **Source**: knowledge-routing fix set, foreman first-pass review (2026-08-24)
- **Pointer**: project/backlog/no-route-for-external-field-experience-contributed-into-autopilot-itself.md
- **Context**: Owner 2026-10-18: project knowledge, separate from peer reports; tied to the codeforge/mnemos ecosystem (codeforge is the first Mnemos source, a memory daemon). The route likely belongs with its project-knowledge flow.

### `peer-coordination` skill — ruled in, blocked on a spike sweep
- **Id**: BL-0086
- **Status**: open
- **Since**: 2026-08-25
- **Origin**: peer
- **Reporter**: <host>（推定）
- **Report**: 2026-08-24 peer
- **Reply**: 2026-08-25 session 61892959:1108
- **Problem**: 其他專案經 peer 通道要求新增「同儕協調」技能，讓多個 session 互相派工、溝通有統一做法。兩輪異質審查已裁定要做，但要先在各機器跑完實測才能動工。 (draft)
- **Impact**: 沒有此技能時，各 session 自行摸索協調方式，容易踩重複的坑。 (draft)
- **Trigger**: 3.0.0 之後；The R5 spike list below comes back with dated, per-machine results. Do not author the
- **Trigger-Type**: event
- **Effort**: M
- **Source**: cross-repo request via peer relay, 2026-08-24/25; ruled by two-round heterogeneous panel
- **Pointer**: project/backlog/peer-coordination-skill-ruled-in-blocked-on-a-spike-sweep.md
- **Context**: autopilot models subordinates (`team`, `l3`–`l6`) and future-self (`handoff`) but has

### mods P5 proxy-decision reminders (writer first)
- **Id**: BL-0110
- **Status**: open
- **Since**: 2026-10-04
- **Origin**: owner
- **Problem**: 擁有者要求 mods 介面能顯示「代理替你做的決定」提醒。目前沒有任何地方記錄這類決定，所以介面無從顯示；要先做記錄寫入，再做監看，最後才是顯示。 (draft)
- **Impact**: 擁有者想看到代理的決定卻看不到；屬新功能，排在 mods 隨 3.0.0 發布之後。 (draft)
- **Trigger**: 3.0.0 之後；after mods ship with 3.0.0
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: owner request and C4 research, 2026-10-04
- **Pointer**: project/backlog/mods-p5-proxy-decision-reminders.md
- **Context**: no live decision ledger exists and nothing writes proxy-decision rows, so the live band cannot show them yet; writer, then watcher sidecar, then display.

### mods/live recent conversation: groups expand by mouse only
- **Id**: BL-0123
- **Status**: open
- **Since**: 2026-10-12
- **Origin**: self
- **Problem**: mods/live 介面的「最近對話」區塊，群組只能用滑鼠點開；在 tmux 裡用鍵盤無法移到群組並展開，按 Enter 反而觸發前面的切換分頁按鈕。 (draft)
- **Impact**: 只用鍵盤或 ssh 的使用者無法展開群組；擁有者若要用鍵盤才需處理。 (draft)
- **Trigger**: 3.0.0 之後；Claude Code 支援 pane 內非分頁 Button 的鍵盤焦點或 hotkey 時
- **Trigger-Type**: peer
- **Effort**: S
- **Source**: now-recent-turns screenshot run, merge `82d34da4`, 2026-10-12
- **Pointer**: project/backlog/mods-live-recent-groups-keyboard.md
- **Context**: 2026-10-17 measured on Claude Code 2.1.301: in-pane Button hotkey draws its prefix but keys go to the input box; focus stays on top tabs only. Host blocks it; reported to Claude Code.

### autocompact: users never learn to set autoCompactWindow; T2 still says STOP
- **Id**: BL-0124
- **Status**: open
- **Since**: 2026-10-12
- **Origin**: owner
- **Problem**: 使用者通常不知道要設定自動壓縮視窗（autoCompactWindow），偵測功能和 T2 新提示文字都已完成，剩下是在下一版發布標題寫出這個設定，讓使用者知道要設。 (draft)
- **Impact**: 使用者會被不必要地要求停下重開；擁有者已驗證 Claude Code 的摘要夠用，改文字屬指引，需評測證據。 (draft)
- **Trigger**: next alpha or 3.0.0 release cut
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: context reset cost analysis, 2026-10-12
- **Pointer**: evidence/2026-10-12-context-reset-cost/README.md
- **Context**: detection and T2 wording shipped (BL-0124 merge, ON/OFF eval evidence/2026-10-14-t2-wording-onoff/). Left: name autoCompactWindow in the next release heading so users learn to set it.

### Move exam registration to llm-playground; autopilot reads one JSON
- **Id**: BL-0194
- **Status**: open
- **Since**: 2026-10-15
- **Origin**: owner
- **Problem**: 考試登記機制要全部搬到 llm-playground，不維護多份；由 dyno 產出一份 JSON 給 autopilot 綜合評估，至少含每小時解題數、資格、通過率、花費。
- **Impact**: 兩邊各記一份會不一致，排席位時看到的數字對不上。
- **Trigger**: 3.0.0 之後；llm-playground 回報 intake 流程後，由 owner 確認新的 P5–P7 範圍。
- **Trigger-Type**: peer
- **Effort**: M
- **Source**: owner, 2026-10-15
- **Pointer**: project/plans/2026-10-16-bl0194-qualification-registry-move.md
- **Context**: Exam moves to llm-playground intake after SWE34, via engine-qualify headless. Trust auto/confirm/off (default auto). P5–P7; P3 optional, off; P4b is a residual pull.

### 依功能把 autopilot 分成 hetero engine、flow、lab 三塊（拆法未定）
- **Id**: BL-0206
- **Status**: open
- **Since**: 2026-10-18
- **Origin**: owner
- **Problem**: autopilot 同時含異質引擎（panel、discuss、plan review、code review）、軟體開發流程、實驗性功能，使用者難分辨哪些是核心。拆法還沒定。
- **Impact**: 不分組只是說明與目錄較雜，沒有功能影響；使用者要分辨用途時較費力。
- **Trigger**: 3.0.0 之後；owner 重新提起分組，或新增的技能與腳本再次難以歸類
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: owner, 2026-10-18（放棄 tier 欄位時順帶提出，以後再說）
- **Pointer**: project/backlog/split-autopilot-into-hetero-engine-flow-lab.md
- **Context**: 拆法未定（候選深度見 sidecar）；owner 2026-10-18 說以後再說，不主動推進。

### roundtable Phase 1 - the /roundtable skill, distilled from several manual rooms
- **Id**: BL-0216
- **Status**: open
- **Since**: 2026-09-19
- **Origin**: owner
- **Problem**: 圓桌第一階段要把幾場手動開過的討論整理成可重複使用的技能，目前只有書面計畫，技能還沒寫。
- **Impact**: 每次討論仍得手動組場，前面幾輪累積的做法無法沉澱成固定流程。
- **Trigger**: 3.0.0 之後；three more manual rooms run under the Phase 0 protocol, each with an evidence dir, OR the owner asks for the skill by name
- **Trigger-Type**: owner
- **Effort**: L
- **Source**: original operator 2026-09-19 Phase 0 ("值,先詳細寫成 plan 留 backlog,我們應該多經歷幾輪再來繼續"); restored 2026-10-19; dropped by 5f3aa3b1d
- **Pointer**: project/plans/2026-09-19-roundtable.md
- **Context**: Room-log: utterances append to room.jsonl; windows only read it. Windows A and B built and owner-approved 2026-10-19. Fleet transport excepts hetero discussion; review stays hetero. Skill still waits on its trigger. Detail is in Pointer.

### Openclaw leftover side effects: a refusal keeps a live lease, and verify PATH is a precondition miss
- **Id**: BL-0218
- **Status**: open
- **Since**: 2026-09-12
- **Origin**: peer
- **Reporter**: openclaw
- **Report**: 2026-09-12 fleet
- **Reply**: none
- **Problem**: 主訴求已出貨。還剩兩件：拒絕時回報已釋放，持久狀態卻仍留有效租約，下次啟動會撞上未關租約；驗證指令繼承的搜尋路徑缺工具，找不到命令應算前置條件失敗。
- **Impact**: 下次啟動被未關租約擋住；缺工具被當成驗證失敗，分不清是環境還是產品。
- **Trigger**: a refusal reports released while durable state keeps a live lease, or verify_cmd inherits a PATH missing the operator tool
- **Trigger-Type**: peer
- **Effort**: S
- **Source**: openclaw fleet relay 2026-09-12; restored 2026-10-19; dropped by 5f3aa3b1d; audit evidence/2026-10-19-backlog-deletion-audit/
- **Pointer**: project/backlog/peer-reported-openclaw-an-active-l5-marker-deadlocks-the-bounded-campaign-l5-its.md
- **Context**: Main claim shipped in v2.36.28. Original effort label was Fix. (a) may be partly covered by v2.36.71, unconfirmed.

### Per-hook by per-harness support matrix with verification dates
- **Id**: BL-0231
- **Status**: open
- **Since**: 2026-09-07
- **Origin**: owner
- **Problem**: 掛鉤與執行環境支援表各格多數仍未以實際觸發驗證（證據檔只有一筆打包紀錄，沒有實際觸發）。另需 owner 決定：表只收我們自己註冊的掛鉤，grok 與 agy 的原生事件證據是否擴充進來。
- **Impact**: 矩陣上的「支援」多數仍未被實際觸發證明；原生事件層也沒有證據列，grok 與 agy 的掛鉤支援只能靠散文記載。
- **Trigger**: 3.0.0 之後；the next hook registered on a second harness, a harness-maintenance run that finds a hook-event claim older than 60 days, or the owner deciding whether the matrix should accept native-event (grok/agy) evidence rows
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: owner 2026-09-07 dirty-tree hook; restored 2026-10-19; dropped by 061cc11c7; audit evidence/2026-10-19-backlog-deletion-audit/
- **Pointer**: project/backlog/per-hook-per-harness-support-matrix-with-verification-dates-hook-inventory-that.md
- **Context**: Old id BL-0026. 2cdefb419 wired only the 60-day advisory into preflight. Left: most cells unverified (no fired evidence), plus owner call on grok/agy native rows. See sidecar.

### Upstream report for agy install symlinked-destination truncation
- **Id**: BL-0236
- **Status**: open
- **Since**: 2026-06-11
- **Origin**: owner
- **Problem**: 安裝時若目的地是符號連結，會把來源檔案截成空檔。防護已出貨，向上游回報仍要擁有者同意才能送。
- **Impact**: 上游不知道這個會清掉檔案的行為，別人的安裝仍可能踩到。
- **Trigger**: Before the next agy plugin install of autopilot in the fleet, or the next hardening slot; owner must send the report
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: 2026-06-11 incident plus sandbox repro; restored 2026-10-19; dropped by 5d0b29c1d; audit evidence/2026-10-19-backlog-deletion-audit/
- **Pointer**: project/backlog/agy-install-symlinked-dest-upstream-report.md
- **Context**: Guard shipped in v2.15.1. The upstream report still needs the owner account and identity consent.

### Watcher roots set has no upper bound
- **Id**: BL-0239
- **Status**: open
- **Since**: 2026-10-04
- **Origin**: self
- **Problem**: 監看器記錄的專案根目錄清單沒有上限。其餘強化已修完，這項留給後續階段。
- **Impact**: 長時間追蹤很多專案時，這份清單會一直變大。
- **Trigger**: 3.0.0 之後；P3 start
- **Trigger-Type**: event
- **Effort**: M
- **Source**: mods P1a reviews, 2026-10-04; restored 2026-10-19; dropped by a1cc180cb; audit evidence/2026-10-19-backlog-deletion-audit/
- **Pointer**: project/backlog/mods-p1a-known-follow-ups.md
- **Context**: Old id BL-0109. Everything else in that row was already fixed. P3 owns the bound.

### workflow-snapshot P3: handoff reads the snapshot and dev-flow calls task-card
- **Id**: BL-0243
- **Status**: open
- **Since**: 2026-10-13
- **Origin**: owner
- **Problem**: 交接時讀取壓縮快照，以及流程開始時自動寫任務卡，這兩件還沒做，要等評測與擁有者裁決。
- **Impact**: 交接仍不會讀快照，任務卡也不會在流程開始時自動寫入。
- **Trigger**: 3.0.0 之後；P3: handoff reads the snapshot and dev-flow calls task-card, after guidance and eval
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: original backlog row; restored 2026-10-19; dropped by 0a9c9efac; audit evidence/2026-10-19-backlog-deletion-audit/
- **Pointer**: project/plans/2026-10-13-workflow-snapshot-at-compaction.md
- **Context**: Prior row deleted in 0a9c9efac. The T2 text change (formerly BL-0147) was dropped 2026-11-05.

### Mission stays not ready after a section 11 downgrade
- **Id**: BL-0248
- **Status**: open
- **Since**: 2026-10-19
- **Origin**: peer
- **Reporter**: codepower <host>
- **Report**: 01M59ZPRRAH8CGMG59HHD8816N
- **Reply**: 2026-10-19 01M59ZQBD887MCS212ZQY3MYDX
- **Problem**: 第十一節降級並記錄整合之後，任務圖仍判定還沒準備好，也沒有辦法把節點標成結束。
- **Impact**: 整合做完仍過不了就緒檢查，任務卡在無法收尾的狀態。
- **Trigger**: after a section 11 downgrade and record-integration, the mission graph still says not ready and nothing marks the node terminal
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PEER-REPORTED codepower <host> 2026-10-19
- **Pointer**: project/backlog/mission-not-ready-after-section-11-downgrade.md
- **Context**: See BL-0220. 2026-10-23 BLOCKED: no "section 11 downgrade" concept in the repo; need a minimal repro from codepower <host> (detail in the Pointer); the fleet MCP was down, request not sent.

### agy 1.4.2 headless large output prints SUCCESS envelope but process does not exit
- **Id**: BL-0253
- **Status**: open
- **Since**: 2026-10-20
- **Origin**: peer
- **Reporter**: codepower
- **Report**: 01M5AMCPARPY10G4GYCJAKT80X
- **Reply**: 2026-10-20 01M5AMDBG5B1ZDDVFD1CPTKM3Y
- **Problem**: agy 一點四點二在無頭模式輸出很大（約六千詞元以上）時，會印出成功信封，但行程不結束，要等外面逾時。一點二點一不會。
- **Impact**: 派工審查的 agy 席可能一直等行程結束，審查因此卡住。
- **Trigger**: when codepower confirms a fix or workaround on their side, or the first agy review seat run that hangs after a closed envelope
- **Trigger-Type**: peer
- **Effort**: S
- **Source**: PEER-REPORTED codepower 2026-10-20
- **Pointer**: project/backlog/agy-142-headless-envelope-no-exit.md
- **Context**: Probably affects the agy review seat. 2026-10-23: agy-served claude-sonnet-5-5-low hands parked on their own background tasks until the dispatch wall timeout; see sidecar.

### P6 feed-trust follow-ups: confirm-mode answer step, plan wording, reject-then-confirm, repeated stderr
- **Id**: BL-0261
- **Status**: open
- **Since**: 2026-10-20
- **Origin**: self
- **Problem**: 信任檢查剩兩件事：確認模式下 owner 在面板回覆後，還得再跑一次答覆指令才算數；計畫第五節對紀錄驗證的用詞與實作不符。其餘兩項已修。
- **Impact**: 前者要改技能說明才能自動化，後者是文件與行為不一致。
- **Trigger**: 3.0.0 之後；next guidance eval allowed to edit the engine-onboarding skill text, or the next change to the P6 plan
- **Trigger-Type**: event
- **Effort**: S
- **Source**: hetero-review p6trust g2
- **Pointer**: project/backlog/p6-trust-followups.md
- **Context**: Items 3 and 4 merged (feedtrust d079b69bb). Items 1 and 2 left; item 1 is skill text at skills/engine-onboarding/SKILL.md:77 and needs eval evidence.

### Cross-harness token discipline for resident seats
- **Id**: BL-0271
- **Status**: open
- **Since**: 2026-10-21
- **Origin**: peer
- **Reporter**: llm-playground claude-4 (<host>)；llm-playground claude-4 (<host>)；llm-playground claude-4 (<host>)
- **Report**: 01M5EWE5D6HT343H26BCXSHBPM；01M5EX8WGH1FT9MJDXYNQ2WGWN；01M5EY27E8E1PJVDB7B05FEENX
- **Reply**: 2026-10-21 01M5EWEHPTPD4F0P6KAP5VDCAH；2026-10-21 01M5EX9883PHTTG3N2HPE08CG6；2026-10-21 01M5EY2GX2JCMJB1VX3TMF81EX
- **Problem**: 跨工具的長駐席位沒有共用的用量紀律。交接時機、讀檔、輪詢、子代理與回覆節奏都靠各席自己拿捏。
- **Impact**: 主執行緒會累積到十億級用量。壓縮後仍比新執行緒肥，成本與延遲都下不來。
- **Trigger**: 3.0.0 之後；the owner decides whether to build P1-P3 of the concurrency plan.
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: PEER llm-playground claude-4 2026-10-21
- **Pointer**: project/backlog/cross-harness-token-discipline.md
- **Context**: Item 4: owner chose P0 only (d-02c60498); p0spike 8eee6eac0 settled the seven hook facts; P1-P3 not started. Owner: autopilot lane · Review: 3.0.0 發版當天（PM 01M7XQRV 裁 5B）

### Guidance cut gate is red on develop and not in preflight
- **Id**: BL-0272
- **Status**: open
- **Since**: 2026-10-21
- **Origin**: self
- **Problem**: 指引裁切檢查在開發主線上是紅的，也沒接進合併前檢查。它一定要指定基準，而合併前檢查沒有固定的舊版基準。
- **Impact**: 摘要與評測包不一致時，合併前檢查現在不會擋下。
- **Trigger**: after the second-phase pack covers every manifest file that differs from the 2.x baseline
- **Trigger-Type**: event
- **Effort**: S
- **Source**: dwire merge 215d9084c, 2026-10-21 discoverability audit
- **Pointer**: project/backlog/guidance-cut-gate-red-not-in-preflight.md
- **Context**: The check against base 3.0.0-alpha.3 exits 1. The evidence-discipline digest does not match the pack.

### Remaining entry gaps from the 2026-10-21 discoverability audit
- **Id**: BL-0277
- **Status**: open
- **Since**: 2026-10-21
- **Origin**: owner
- **Problem**: 盤點還有幾個入口沒教完。派工樹只有一行說明，工頭派工自述還沒接上第五級，警告格式號稱會在工作階段開始時用但沒有掛上，任務的多數子命令也沒有入口。
- **Impact**: 功能在，但其他代理仍不知道這些入口何時該用。
- **Trigger**: the remaining entry gaps named in the 2026-10-21 audit can be taught now
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: 2026-10-21 discoverability audit
- **Pointer**: evidence/2026-10-21-discoverability-audit/README.md
- **Context**: Detail in remaining-discoverability-entry-gaps.md. Dispatch-tree sentence withdrawn 2026-10-23: neither pilot arm opened depth0-control-loop.md; needs a SKILL.md-level change with its own eval.

### Seat schema admits / and . in engine and model; audit path-building consumers
- **Id**: BL-0291
- **Status**: open
- **Since**: 2026-10-24
- **Origin**: self
- **Problem**: 座位 schema 現在允許引擎與模型名稱含斜線和句點（oqseat 單元），所以含上層目錄的名稱也能通過檢查；所有用這些名稱組檔案路徑的使用端都需要逐一檢查。
- **Impact**: 若某處直接把 id 拼進檔案路徑，可能寫到預期目錄之外。
- **Trigger**: the audit can be picked up now; no merge needed
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: 2026-10-24 oqseat review (lane/oqseat, not yet on develop)
- **Pointer**: project/backlog/seat-schema-slash-dot-path-consumers.md
- **Context**: The widening is on lane/oqseat, not yet on develop; develop's isSafeSeatId still rejects them. Details in sidecar.

### plan-review: author-side precondition_failed burns the logical id
- **Id**: BL-0296
- **Status**: open
- **Since**: 2026-10-24
- **Origin**: self
- **Problem**: plan 審查在作者端的前置條件失敗時，會把邏輯 id 直接燒掉，同一代重跑也被終局鎖擋住，只能換 id。
- **Impact**: 一個小前置錯誤就要換 id 重來，浪費一輪審查。
- **Trigger**: next plan review that dies on an author-side precondition_failed
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: bldone9 2026-10-24 code reading
- **Pointer**: project/backlog/plan-review-precondition-burns-logical-id.md

### Long sessions never reap their background work
- **Id**: BL-0297
- **Status**: open
- **Since**: 2026-10-24
- **Origin**: peer
- **Reporter**: llm-playground <host>
- **Report**: 01M5NBBZDBHD4Y53Q78QP2ZNKB
- **Reply**: none
- **Problem**: 長時間的工作階段不會回收背景工作：背景殼層、監看與等待迴圈會一直累積，tasks 目錄也越積越多。peer llm-playground 回報。
- **Impact**: 資源被吃掉，還會有失控的等待迴圈。
- **Trigger**: a long session shows leftover background shells, or a state-checkpoint restore is edited
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PEER-REPORTED llm-playground <host> 2026-10-24
- **Pointer**: project/backlog/long-session-background-work-not-reaped.md

### Claude Code upstream report draft (owner decides whether to send)
- **Id**: BL-0301
- **Status**: open
- **Since**: 2026-10-24
- **Origin**: self
- **Problem**: 整理了一份給 Claude Code 上游的回報草稿，交 owner 決定是否送出。內容是同為 2.1.309 時觀察到的四個行為問題。
- **Impact**: 不回報的話，這些問題會繼續影響長時間工作。
- **Trigger**: 3.0.0 之後；owner decides whether to send the draft
- **Trigger-Type**: owner
- **Effort**: XS
- **Source**: bldone9 2026-10-24 observations on CC 2.1.309
- **Pointer**: project/backlog/claude-code-upstream-report-draft.md

### bash-launch-guard test timing assertion fails under high host load
- **Id**: BL-0305
- **Status**: open
- **Since**: 2026-10-25
- **Origin**: self
- **Problem**: 其中一條防護測試要求長輸入（16000 字元與 64 KB）各在 100 毫秒內處理完。主機負載高（約 35）時穩定失敗：10/25 量到 121 與 106 毫秒，三次重跑都紅；負載正常時是綠的。
- **Impact**: 推送前跑套件會出現和改動無關的紅，要人工判讀是不是真的有問題。
- **Trigger**: next time the suite is run before a push, or the test file is edited
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: 2026-10-25 pre-push suite runs at 670b3ffaf and 1d38cfefb
- **Pointer**: project/backlog/bash-launch-guard-timing-assertion-load.md

### dev-setup --harness agy --install fails validation on agy 1.4.7
- **Id**: BL-0308
- **Status**: open
- **Since**: 2026-10-26
- **Origin**: peer
- **Reporter**: <host> peace--claude-2
- **Report**: 2026-10-26 fleet
- **Reply**: 2026-10-26 fleet
- **Problem**: 3.0.0-alpha.6 在 agy 1.4.7 安裝驗證失敗（3 個錯誤、4 個警告，載入的 agent 為 0）：三個 agent 檔的工具欄位格式不對，另有檔案不被載入或被截斷。
- **Impact**: agy 上裝不起這個 plugin；agy 審查目前走 cleanroom，不受影響。
- **Trigger**: 3.0.0 之後；someone needs the autopilot plugin itself installed on agy, or agy reviewers stop using cleanroom
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PEER-REPORTED <host> (peace--claude-2) 2026-10-26, agy 1.4.7, 3.0.0-alpha.6
- **Pointer**: project/backlog/agy-147-plugin-install-validation.md
- **Context**: Check first whether Claude Code and Codex read an array-form tools field; then edit the source files or convert at agy install time.

### Orchestrator slows itself down: seven process gaps from a peer
- **Id**: BL-0309
- **Status**: open
- **Since**: 2026-10-26
- **Origin**: peer
- **Reporter**: <host> peace--claude
- **Report**: 2026-10-26 fleet
- **Reply**: 2026-10-26 fleet
- **Problem**: peer 回報編排者自己拖慢進度的七處：交接檔不分 owner 指示與前任判斷、停滯偵測看不到只改計畫不合入、DOA 內仍去問、審查迴圈不隨嚴重度縮編等。
- **Impact**: 流程多花輪次與 owner 時間；指引類改動要先有 ON/OFF 評測。
- **Trigger**: 3.0.0 之後；an ON/OFF eval slot opens for items 1, 5, 7, the item 3 DOA-table rows and the top-stale wiring (efficiency class, jumps the queue)
- **Trigger-Type**: owner
- **Effort**: L
- **Source**: PEER-REPORTED <host> (peace--claude) 2026-10-26
- **Pointer**: project/backlog/orchestrator-self-slowdown-seven-gaps.md
- **Context**: Items 2, 6 shipped c9366c79a; item 3 mechanism shipped 4a34aa3a0; item 4 closed (d-f1aea07b, A). Left: top-stale wiring, item 3 DOA-table rows, items 1, 5, 7, all guidance needing ON/OFF eval. See sidecar.

### Stamped eval rows may have lost files from their frozen set
- **Id**: BL-0310
- **Status**: open
- **Since**: 2026-10-26
- **Origin**: self
- **Problem**: 已蓋章的評測列可能漏凍結檔案（bpack、gdorm、dcard-v3、qs-v3）。要查蓋章後這些檔有沒有被改過；改過的話，該列結果無法從原檔重新推導。
- **Impact**: 檔案蓋章後若被改，舊評測列的結果就無法重新驗證。
- **Trigger**: a spare lane is free for the audit, or an old stamped row is re-derived
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: fbstamp closure-scan observation 2026-10-26
- **Pointer**: project/backlog/stamped-rows-missing-frozen-files.md
- **Context**: Past batch evidence must not be edited; this is a read-only check. transcript-query.js unchanged since 10/4.

### Suites red on base at every pre-push run: one list
- **Id**: BL-0313
- **Status**: open
- **Since**: 2026-10-27
- **Origin**: self
- **Problem**: 推送前跑套件，旁檔裡較早的那批在 base 上本來就紅（非新引入），每次都要人工判讀。2026-11-13 點名的 12 支已單獨跑過：11 支轉綠；post-tool-chain-differential 在固定 flock 鎖不可寫時改為 SKIP（主機環境，鏈本身沒跑）。
- **Impact**: 真正的新紅會被淹沒，每次推送都得重新分辨。
- **Trigger**: next pre-push suite run, or a lane touches one of the listed suites
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: pre-push suite runs 2026-10-26 to 10-27 (noexpiry, agyargv2, fbland, fbv3)
- **Pointer**: project/backlog/base-red-suite-list.md
- **Context**: bash-launch-guard timing is BL-0305 and is not repeated here. The 2026-11-13 twelve are in the Pointer: eleven green alone, one host SKIP. BL-0428 is closed. 2026-11-16 vs base 761162e91: test-pipefail-grep-q still red.

### The library path openDecision() skips the --not-authorized and DOA checks
- **Id**: BL-0320
- **Status**: open
- **Since**: 2026-10-28
- **Origin**: self
- **Problem**: 只有命令列開卡會檢查「這題為何輪不到自己決定」的旗標與 DOA；程式內部開卡的路徑（提問攔截 hook、子代理預算 hook、資格考確認代 owner 開卡）完全不檢查。
- **Impact**: 自動開卡的路徑在自主模式下仍能開出 DOA 內的卡，繞過 BL-0309 第 3 項剛上的防線。
- **Trigger**: someone picks up BL-0309 item 3 follow-ups, or an auto-opened card inside the DOA is seen in an autonomous session
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: doagate merge 4a34aa3a0 and depth-0 ruling 2026-10-28 (self)
- **Pointer**: project/backlog/open-decision-library-path-unchecked.md
- **Context**: Depth-0 ruling on doagate deliberately did not add the check to the library path; first inventory what boundary each of the three callers' cards belongs to, then decide whether to add it. Follow-on of BL-0309.

### A review seat that fails once voids the whole generation
- **Id**: BL-0322
- **Status**: open
- **Since**: 2026-10-28
- **Origin**: self
- **Problem**: 四席審查中只要有一席失敗（例如被閒置上限砍掉），整代審查就作廢，必須人工把同一席重派才能繼續；同席重派通常就成功。
- **Impact**: 每次單席故障都多等一輪並要人介入，審查變慢。
- **Trigger**: next review generation voided by a single seat fault, or the next edit to the review collector
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: bltidy20 handoff list 2026-10-28; idle cap shipped ae247356e, paid-batch auth stop shipped 8183aaaf2
- **Pointer**: project/backlog/review-seat-fault-no-auto-redispatch.md

### Selection result reports each changed file's contribution
- **Id**: BL-0333
- **Status**: open
- **Since**: 2026-10-29
- **Origin**: owner
- **Problem**: 選出幾百支套件時，看不出是哪個改動檔把它們拉進來的，也就不知道該先處理哪個。
- **Impact**: 每次都要手動逐檔試跑才能找出灌水來源，這次調研就花了大量時間。
- **Trigger**: 3.0.0 之後；work can start now
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: owner request 2026-10-29 (suite speed research)
- **Pointer**: project/backlog/pre-push-suite-speed.md
- **Context**: Contribution report: add per-file contrib to --json. Negative control: single-suite diff reports exactly 1 sole-pulled. After BL-0332.

### Time assertions scale with the timing factor and host-wide process scans are prefix-scoped
- **Id**: BL-0334
- **Status**: open
- **Since**: 2026-10-29
- **Origin**: owner
- **Problem**: 幾支測試用固定的短時間判斷（例如 2 秒內工人要啟動），機器忙的時候工人還沒起來就被判失敗；另有測試掃整台機器的程序，會看到別人的。
- **Impact**: 2026-10-29 串行跑已紅過一次；平行下預期更多假紅（預測：負載 30+ 時牆鐘斷言串行下就已紅）。
- **Trigger**: work can start now
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: owner request 2026-10-29 (suite speed research)
- **Pointer**: project/backlog/pre-push-suite-speed.md
- **Context**: Scale time asserts by test_timing_scale, prefix-scope pgrep, wait FAKE_STARTED in gate-rules R2 :133. Negative control: red under load before, green after (B3).

### Missing paths, files or tools abort or silently disable autopilot on a fresh host or after a /tmp wipe
- **Id**: BL-0336
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: peer
- **Reporter**: llm-playground session on <host>；llm-playground session on <host>
- **Report**: 01M66YQ9Y3R3PC1DF2EK7HGXKH；01M66YW3B1QS5VK0PNAA9JTBN0
- **Reply**: 2026-10-31 01M66YQG8DWF6HCWJ9N335GH43；2026-10-31 01M66Z1CTT0FDC92N0WWARYBDP
- **Problem**: 新機器或重開機清掉暫存目錄後，許多地方假設目錄、檔案或工具已存在，缺了就中止或悄悄失效；例子是狀態列常駐顯示無法使用，因為背景監看程式找不到清單目錄。
- **Impact**: 新機器與重開機後多個功能悄悄壞掉，使用者看不到原因，只能手動補目錄。
- **Trigger**: U1 merged 700dce7db (2026-10-31), pushed, reporter notified (fleet msg 01M67VAETCTWH5C1ZPZKC2KJ65); U2 remains: doctor, detach/flock failure messages, F5 diagnostics, evaluateLiveDir
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PEER-REPORTED llm-playground 2026-10-31, scope widened by owner via <host>
- **Pointer**: project/backlog/missing-path-assumptions.md
- **Context**: Widened by owner (second Report). Eg runs-watch.js:1059 aborts on missing /tmp/autopilot-dispatch-runs. Design doc first (inventory, ensureDir helper, unavailable reason, doctor, empty-HOME test).

### SessionStart agent-brief hint is not copyable and the two dispatch guards reject it one at a time
- **Id**: BL-0338
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: peer
- **Reporter**: llm-playground session on <host>
- **Report**: 01M66Z68PA0PZDR96C0XRKECP1
- **Reply**: none
- **Problem**: 開工提示把派工單頭三行串成一行，照抄會被預算守衛擋；改三行後，貴引擎又被模型守衛擋，因為提示沒寫「刻意使用」的寫法，兩道守衛各擋一次。
- **Impact**: 每次在新 session 派貴引擎至少白擋兩次，浪費時間與額度。
- **Trigger**: work can start now
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: PEER-REPORTED <host> 2026-10-31, owner asked; depth-0 verified
- **Pointer**: project/backlog/brief-header-hint-guards.md
- **Context**: hooks/lib/brief-header-template.js:76 joins lines with " | "; hooks/subagent-budget.js:498; dispatch-model-guard. Fix: copyable 3-line template incl. intentional form, one merged message, regression test.

### dispatch-review.sh cannot read only the last message and has no REWORK or STOP verdict
- **Id**: BL-0340
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: peer
- **Reporter**: peace (<host>)
- **Report**: 01M67HZPT918GAWJG237T0JG8N
- **Reply**: 2026-10-31 01M67J17Z9Z9A3TADXHQCSBGXC
- **Problem**: 審查派工腳本沒有「只讀最後一則訊息」的模式，判決詞彙也沒有 REWORK 或 STOP；回報者目前把判決塞在發現清單的一行裡承載。
- **Impact**: 回報者靠繞路承載判決；判決詞彙刻意只有 SHIP-AS-IS／FIX-THEN-SHIP，擴充會牽動 receipt 與 finalize 契約。
- **Trigger**: next edit to dispatch-review.sh or the verdict vocabulary, or a second peer asks for REWORK/STOP
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PEER-REPORTED peace (<host>) 2026-10-31
- **Pointer**: project/backlog/dispatch-review-last-message-and-verdicts.md
- **Context**: Evaluate first: a last-message-only read mode, and whether widening the verdict vocabulary is worth the receipt and finalize contract change.

### Strike writer allowlist has no writer for project-embedded calibration
- **Id**: BL-0341
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: peer
- **Reporter**: peace (<host>)
- **Report**: 01M67HZPT918GAWJG237T0JG8N
- **Reply**: 2026-10-31 01M67J17Z9Z9A3TADXHQCSBGXC
- **Problem**: strike 寫入者的允許名單裡沒有「專案植入校準」這類寫入者，回報者只能暫借 qualification_admin 的身分寫入。
- **Impact**: 回報者借用不屬於自己的寫入者身分，紀錄的來源標示不準確。
- **Trigger**: next edit to the strike writer allowlist, or a second project embeds calibration
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED peace (<host>) 2026-10-31
- **Pointer**: project/backlog/strike-writer-allowlist-calibration.md
- **Context**: Decide whether to add a dedicated writer id for project-embedded calibration to the strike writer allowlist.

### Scorecard stores written before 2026-10-26 need a manual strip-expiry on every machine or all seats read as unqualified
- **Id**: BL-0342
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: peer
- **Reporter**: peace (<host>)
- **Report**: 01M67HZPT918GAWJG237T0JG8N
- **Reply**: 2026-10-31 01M67J17Z9Z9A3TADXHQCSBGXC
- **Problem**: 2026-10-26 以前寫入的成績單資料，每台機器都要手動跑一次 strip-expiry，否則所有席位都被判不合格；說明文字有寫，但沒跑時的失敗方式很難看出原因。
- **Impact**: 沒跑的機器上所有席位都判不合格，使用者不知道要補跑哪個指令。
- **Trigger**: next edit to engine-scorecard store loading, or another machine reports all seats unqualified
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED peace (<host>) 2026-10-31
- **Pointer**: project/backlog/scorecard-pre-1026-store-migration.md
- **Context**: Evaluate migrating automatically on load, or an explicit prompt from doctor or SessionStart naming the strip-expiry command.

### runs-watch: a regular file at <live>/runs makes the parent mkdir fail with EEXIST and leaves no launch result
- **Id**: BL-0344
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: 即時狀態資料夾裡的 runs 若是一般檔案而不是目錄，監看程式建立目錄會失敗，而且不留下任何啟動結果檔，面板看不到原因。
- **Impact**: 面板上看不到失敗原因；舊版也一樣，屬既有缺口，不是新引入的退步。
- **Trigger**: next edit to runs-watch.js launch path, or BL-0336 U2
- **Trigger-Type**: event
- **Effort**: S
- **Source**: BL-0336 U1 third-round acceptance finding 2026-10-31
- **Pointer**: project/backlog/runs-watch-runs-path-is-file.md
- **Context**: Fix direction: detect a non-directory at <live>/runs and write a launch result file with the reason. Related to BL-0336 (missing-path assumptions).

### engine-effort-default.test.sh goes falsely red 4 cases every day from 00:00 to 01:00 UTC
- **Id**: BL-0345
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: 其中一支引擎預設努力程度的測試，測試資料用「現在減一小時」當簽發時間，卻用「現在」的日期當資格日期；跨過 UTC 午夜時兩個日期對不上，回報成績單資格日期與能力證據不符，假紅 4 條。
- **Impact**: 每天 UTC 00:00–01:00（台北 08:00–09:00）跑這支測試會假紅，容易被誤判成真的回歸；09:00 之後自己轉綠。
- **Trigger**: work can start now
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: reproduced 2026-10-31 Taipei 08:40 on develop 7a5bd925d, green after 09:00
- **Pointer**: project/backlog/engine-effort-default-test-midnight-date-skew.md
- **Context**: Fix: derive issued time and qualified_at date from the same single instant. Negative control: pin the clock to 00:30 UTC and the 4 cases must stay green.

### status runs --json drops the reason when the runs directory is rejected
- **Id**: BL-0347
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: status runs --json 在 runs 目錄被拒時，原因放在陣列的 runs_dir_error 屬性上，JSON.stringify 會丟掉它，所以 JSON 輸出看不到原因；stderr 與文字輸出有顯示。
- **Impact**: 用 JSON 輸出的使用者與腳本拿到空結果，看不出是目錄被拒。
- **Trigger**: next edit to src/status/cli.js runs output, or BL-0336 U2
- **Trigger-Type**: event
- **Effort**: S
- **Source**: BL-0336 U1 second-generation review suggestion 2026-10-31
- **Pointer**: project/backlog/status-runs-json-drops-runs-dir-error.md
- **Context**: src/status/cli.js about L167-193. Fix: JSON mode emits an object, or the reason goes in a serializable place. Negative control: a rejected runs dir must show its reason in --json output.


### Registry reader follow-ups from the relay2 review (four cut suggestions)
- **Id**: BL-0349
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: relay2 審查砍了四條小建議：搬檔工具寫死路徑沒接登錄表、一個全域旗標不會回復、一個參數的讀取範圍變了沒註明、key 數敘述對不上。
- **Impact**: 都不影響現行行為；P3、P4 搬檔時寫死路徑會漏跟、同一程序先後跑兩種模式會讀錯目錄，文件數字對不上會誤導讀者。
- **Trigger**: relayout P3 or P4 starts, or next edit to scripts/check-plan-graduation.js
- **Trigger-Type**: event
- **Effort**: S
- **Source**: relay2 review g1 (753bac21) and g2 (1e396ce2, f162da8f, 5ca6c335), 2026-10-31
- **Pointer**: project/backlog/registry-reader-relay2-follow-ups.md
- **Context**: Four small fixes, one commit; details in the sidecar.


### Top-level leftovers for relayout P phases: skill-creator-workspace, .qc, .autopilot/evidence
- **Id**: BL-0351
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: 頂層還有三塊雜物沒決定去留：技能評測工作區（89 個追蹤檔）、審查判決檔目錄、評測報告目錄（2 個檔）。
- **Impact**: 搬或刪之前若不查讀取者，會弄壞評測腳本、pre-push 關卡與下一次觸碰驗證。
- **Trigger**: relayout P phase that touches the top level
- **Trigger-Type**: event
- **Effort**: M
- **Source**: relay2 layout work, 2026-10-31
- **Pointer**: project/backlog/top-level-leftovers-relayout.md
- **Context**: Readers and risks per item are in the sidecar.

### live band 後續四件：窄寬度溢出、重複 slot 按鈕、待決入口、R2 偶發紅
- **Id**: BL-0355
- **Status**: open
- **Since**: 2026-10-31
- **Origin**: self
- **Problem**: band 讓下層疊放並加上分頁後，審查與驗收留下四個小缺口：分頁列在窄終端可能比欄寬還寬；「現況」「審查」分頁內重畫了 band 列已有的按鈕；待決數的入口只在寬終端出現；一支派工規則測試在高負載時偶發紅。
- **Impact**: 窄終端可能破版；Tab 焦點多停幾格；窄終端無直達「待決」入口；全套同跑時 R2 測試偶發假紅。
- **Trigger**: next edit to mods/live/band.tsx, or the next time dispatch-hetero-gate-rules.test.sh flakes
- **Trigger-Type**: event
- **Effort**: M
- **Source**: bandyield round 2 four-vendor review and acceptance, 2026-10-31
- **Pointer**: project/backlog/live-band-follow-ups.md
- **Context**: Four independent items in the sidecar; they can be split when picked up.

### autopilot 的 extension 機制：讓 codeforge 等套件由 autopilot 統一安裝與掛載
- **Id**: BL-0356
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: peer
- **Reporter**: codeforge
- **Report**: 01M69BDD8K7CMWARG6NPDXMYSQ
- **Reply**: 2026-11-01 01M69BE8CG8B760BH3WYM44AST
- **Problem**: 一般使用者現在要分別裝 autopilot 和 codeforge 等套件，owner 說「不然一般 user 要裝一堆套件也是困擾」；band 在 host 端一次只有一條 mod 鏈，分頁由誰統一畫也沒有定案。
- **Impact**: 使用者得自己湊齊多個套件並各自設定，hooks 與分頁互相搶位，體驗零碎。
- **Trigger**: 3.0.0-alpha.7 released (relayout P1-P5 paths settled); owner chose to start from alpha.8, before 3.0.0 final
- **Trigger-Type**: event
- **Effort**: L
- **Source**: PEER-REPORTED codeforge 2026-11-01 (owner decision on card d-0e2e6e0d; codeforge main b12c8d0, BACKLOG B31 and agent-coupling ADR)
- **Pointer**: project/backlog/extension-mechanism.md
- **Context**: Consensus, contract pieces and plan-review focus are in the sidecar. Plan first, codeforge joins the plan review.

### band 加一個 fleet 分頁，由 autopilot 畫
- **Id**: BL-0358
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: peer
- **Reporter**: codeforge
- **Report**: 01M69BHRJMNZ6XRXEERDTX62KG
- **Reply**: 2026-11-01 01M69BJE67SRNZD4C6XN9F6Z0G
- **Problem**: 想在 band 上直接看到 fleet 的狀態，現在要開終端打指令才看得到。
- **Impact**: 要看在線的 peer、未讀訊息與待核准數量，都得離開畫面去打指令。
- **Trigger**: 3.0.0 之後；after 3.0.0-alpha.7 ships, or when the BL-0356 plan is written
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PEER-REPORTED codeforge 2026-11-01; owner chose autopilot-drawn tab on card d-d99e2d99
- **Pointer**: project/backlog/band-fleet-tab.md
- **Context**: No approve button on the tab (human-only tty gate); research how a mod reads fleet state first.

### agent-call SKILL.md 沒有指向 FYI 寄件規則
- **Id**: BL-0361
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: peer
- **Reporter**: hangar
- **Report**: 01M6ACKW3XX6KSGQDVA31SQDKR
- **Reply**: 2026-11-01 01M6ACM9T44SZ88EKG392KF0H3
- **Problem**: agent-call 技能只在定址段連到定址參考文件，而且只要求送頻道廣播前才讀。一般的送出與回覆讀不到新增的「不需回覆的訊息要標 FYI」那一段。
- **Impact**: 不需要回覆的訊息沒有標 FYI，會叫醒閒置的 session。
- **Trigger**: next edit to skills/agent-call/SKILL.md
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED hangar 2026-11-01 (fleet message; hangar BACKLOG row waits on our sha)
- **Pointer**: project/backlog/agent-call-fyi-pointer.md
- **Context**: SKILL.md needs one line pointing at the section in references/peer-addressing.md (db0fb565a). Guidance change: apply the mechanism-vs-guidance test first. Reply to hangar with the sha.

### leak-guard 還原放行的兩條硬化
- **Id**: BL-0362
- **Status**: open
- **Since**: 2026-11-01
- **Origin**: self
- **Problem**: 還原放行有兩處沒有測到：同一檔超過 500 行 finding 時改走整檔 blame 的路徑沒有單元測試；blame 標頭的比對寫死 40 位 SHA-1，SHA-256 的 repo 會解析不到，所有放行都失效。
- **Impact**: 只影響放行，掃描本身不受影響；兩者出錯時都是不放行、不會漏放；目前 repo 是 SHA-1。
- **Trigger**: next edit to scripts/leak-guard.js
- **Trigger-Type**: event
- **Effort**: S
- **Source**: leakfu review g5 (CUT/FOLLOW-UP suggestions), 2026-11-01
- **Pointer**: project/backlog/leak-guard-restore-hardening.md

### bash-launch-guard 對長串命令替換輸入的處理時間超線性
- **Id**: BL-0370
- **Status**: open
- **Since**: 2026-11-03
- **Origin**: owner
- **Problem**: 每次執行 Bash 前都會跑的啟動守衛，遇到很長的連續「錢字號加左括號」字串時，輸入越長就越慢，而且變慢的幅度比輸入增加得更快。
- **Impact**: 一般指令不受影響；只有超過約 16 KB 的怪異輸入會變慢，128 KB 時要半秒。
- **Trigger**: next edit to scripts/lib/bash-launch-rules.js
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM base-reds triage (br3 lane), 2026-11-03
- **Pointer**: project/backlog/segments-dollar-paren-superlinear.md

### 派工 brief 自動帶上「先讀子目錄 AGENTS.md」
- **Id**: BL-0387
- **Status**: open
- **Since**: 2026-11-04
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: BL-0383 入口文件拆分的 Q6 裁示, 2026-11-04
- **Reply**: none
- **Problem**: Codex、agy、OpenCode 這類工具不會自己往子目錄走，從根目錄開工就看不到各子目錄的規則檔。入口文件拆分只在派工說明裡加了一句文字，要求 brief 寫明「先讀該子目錄的 AGENTS.md」，沒有任何機制檢查。
- **Impact**: 派去 Codex 或 agy 的工作若漏寫這句，工人看不到該目錄的規則，可能做出違反子目錄規定的改動。
- **Trigger**: BL-0383 合併之後，下次動 dispatch 軌道的 brief 組裝時
- **Trigger-Type**: event
- **Effort**: M
- **Source**: pm:knowledge/harness-entry-docs.md 規則 4（pm repo 無 remote，無網址）
- **Pointer**: project/backlog/brief-reads-subdir-agents-md.md

### autopilot CLAUDE.md 裡給使用端的規則從沒送到使用端
- **Id**: BL-0388
- **Status**: open
- **Since**: 2026-11-04
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: BL-0383 入口文件拆分的即時注入測試, 2026-11-04
- **Reply**: none
- **Problem**: 即時測試顯示，把 autopilot 當 plugin 裝的使用端專案，不會載入 plugin 的任何 CLAUDE.md，根目錄和子目錄都一樣。所以 autopilot 根目錄或子目錄 CLAUDE.md 裡原本要給使用端 session 看的規則，從來沒送到過它們。
- **Impact**: 使用端 session 看不到這些規則，可能做出違反規定的事，而 autopilot 這邊以為已經寫明。
- **Trigger**: PM 派工；現在不做
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: BL-0383 live injection test (PM, 2026-11-04)
- **Pointer**: project/backlog/consumer-rules-in-claude-md.md

### 全套件跑完的紀錄，推送前的結果檢查讀不到
- **Id**: BL-0390
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 全套件與審查流程的檢討, 2026-11-05
- **Reply**: none
- **Problem**: 推送前的結果檢查只讀「受影響套件」那種紀錄，全套件跑完存下的紀錄會被忽略，所以用全套件驗過的合併，還得再補跑一次部分套件才能過關。
- **Impact**: 合併者要跑兩次套件，浪費時間，還容易漏補。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-04/05 (approved)
- **Pointer**: project/backlog/outcome-gate-full-suite-record.md

### 受影響套件的挑選在純文件變更時太寬，又漏掉三種依賴
- **Id**: BL-0391
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 全套件與審查流程的檢討, 2026-11-05
- **Reply**: none
- **Problem**: 只改文件也會挑出幾乎全部套件，全套件規定幾乎每條工作線都觸發；同時漏掉複製腳本進暫存目錄、掃整棵目錄內容、凍結技能檔副本的三種測試。
- **Impact**: 挑選又寬又漏：多花時間跑無關套件，真正會紅的反而沒挑到。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: PM 2026-11-04/05 (approved)
- **Pointer**: project/backlog/affected-suites-blind-spots.md

### 全套件跑時，序列套件變紅不會單獨重跑
- **Id**: BL-0392
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 全套件與審查流程的檢討, 2026-11-05
- **Reply**: none
- **Problem**: 全套件執行只會把並行池裡紅的套件單獨重跑，列在序列清單的套件不會。負載高時計時敏感的序列套件紅了，單獨跑卻是綠的，卻被當成退步。
- **Impact**: 負載高時會有假紅，合併者得手動辨認，容易誤判成真的退步。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-04/05 (approved)
- **Pointer**: project/backlog/run-all-serial-rerun.md

### mods 三個測試腳本從不在全套件裡跑
- **Id**: BL-0393
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 全套件與審查流程的檢討, 2026-11-05
- **Reply**: none
- **Problem**: 三個 mod 測試腳本現在能用真的 claude 跑（要手動指定路徑），但全套件執行還沒帶這個路徑，所以在全套件裡仍被哨兵擋掉、從沒跑過。
- **Impact**: 這三個 mod 的 852 個測試仍沒有在全套件裡自動把關。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: PM 2026-11-04/05 (approved)
- **Pointer**: project/backlog/mods-run-tests-full-suite.md

### rrint1 審查留下的後續小項
- **Id**: BL-0394
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: review seats（hetero-review rrint1 g1）
- **Report**: rrint1 g1 review, 2026-11-05
- **Reply**: none
- **Problem**: 審查迴圈有幾個小缺口：Range 的值大小寫不一致會被當成無法辨識、單獨的 --expect-range 被默默忽略、重新定稿路徑不提醒未解決項，另有兩個測試不夠嚴。
- **Impact**: 都是小缺口，不修不會壞，但審查範圍檢查偶爾會誤判或漏報。
- **Trigger**: 下次改 hetero-review-loop.js 時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: rrint1 g1 deferred Suggestions
- **Pointer**: project/backlog/rrint1-review-follow-ups.md

### 主 checkout 的 hooksPath 指進工作線目錄，會蓋掉全域實驗室鉤子
- **Id**: BL-0395
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 主 checkout 鉤子路徑事件, 2026-11-05
- **Reply**: none
- **Problem**: 主 checkout 的本機設定曾把鉤子路徑指進某條工作線的目錄，所有 worktree 的推送都跑那條線的鉤子；該目錄一刪或換分支鉤子就悄悄消失，還蓋掉全域實驗室鉤子。已手動修好。
- **Impact**: 鉤子悄悄失效，推送前的檢查沒跑，沒人發現。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-05 (approved)
- **Pointer**: project/backlog/repo-local-hookspath-shadow.md

### mods 真實 claude 守衛可能被殘留的子孫行程搶時間差
- **Id**: BL-0396
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: review seats（hetero-review modsreal g3, astra）；PM（pm--claude）
- **Report**: modsreal g3 review, 2026-11-05；2026-11-05 PM ruling
- **Reply**: none；none
- **Problem**: 守衛先驗沙箱根目錄身分再掃描清理；claude 跑完後仍活著的子孫行程可在驗身分與掃描之間換掉路徑，讓掃描只看到符號連結而誤判為綠，或讓 chmod 跟著換過的連結走。
- **Impact**: 守衛偵測意外洩漏憑證或對話紀錄的能力在極端時序下失靈；不是對付惡意行程。
- **Trigger**: modsreal 工作線合併後
- **Trigger-Type**: event
- **Effort**: S
- **Source**: modsreal g3 review (astra); PM ruling 2026-11-05 (not a blocker)
- **Pointer**: project/backlog/real-claude-guard-descendant-race.md

### dispatch-author-kill-after：並行池裡紅過一次，原因未留下
- **Id**: BL-0397
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: 全套件並行池中，殺進程逾時測試紅了一次，單獨重跑卻綠；池內那次的輸出沒有留下，不知道為什麼紅。它的姊妹測試以前也因同機行程互相干擾而不穩。
- **Impact**: 之後再紅仍查不出原因，只能當偶發放過，真正的問題可能被掩蓋。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-05 fleet（全套件 run-all, jobs 6, 負載約 39）
- **Pointer**: project/backlog/dispatch-author-kill-after-flaky.md

### 審查收據：54 個可能被漏修的已驗證發現要人工逐條查
- **Id**: BL-0398
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: 全機統計 443 份審查收據中有 99 份留有前幾代已驗證卻沒寫解決記錄的發現。粗估其中 54 條所引用的檔案之後從沒被改過，可能是被漏修，不只是漏記。
- **Impact**: 真的被漏修的 Major 發現會帶著已通過的收據上線，沒人知道。
- **Trigger**: 期限 2026-11-08，進行中的工作線優先
- **Trigger-Type**: date:2026-11-08
- **Effort**: M
- **Source**: PM ruling 2026-11-05 fleet（host count 2026-11-05）
- **Pointer**: project/backlog/unresolved-finding-audit.md

### 審查迴圈收尾輸出把未解決與待解決混在一個數字
- **Id**: BL-0399
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: codeforge
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: 收尾輸出的未解決發現數，把已驗證但還沒被後一代明確解決的發現也算進去。這是設計如此，但輸出沒說明，解決的寫法也沒寫清楚。
- **Impact**: 使用端看到數字不為零，不知道是真的沒修，還是只差一筆解決記錄。
- **Trigger**: next touch of the hetero-review-loop finalize summary
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED codeforge 2026-11-05
- **Pointer**: project/backlog/review-loop-open-vs-pending-split.md

### 殺進程逾時測試在高負載主機上單獨跑也會紅
- **Id**: BL-0400
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: 殺進程逾時測試在主機負載四十多時，單獨跑也有四條時間斷言失敗，量到九到十五秒，超出測試寫死的上限。時間上限不能硬加寬，要改成不靠牆上時間的判法。
- **Impact**: 高負載時這支測試固定紅，會蓋住真正的新壞掉。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 2026-11-05 fleet（四次執行，負載 40-43）
- **Pointer**: project/backlog/kill-after-timing-bounds-under-load.md

### 四支測試只在並行池裡紅，另一支偶發
- **Id**: BL-0401
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: 全套件並行時有四支測試紅、單獨跑卻綠，是同機互相干擾。另有一支付費批次停止測試偶發紅，13ac151f0 全套件又見 runs-watch-start 只在並行池紅、單獨綠。
- **Impact**: 完整套件會出現假紅，要靠人工單獨重跑才能判斷。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: M
- **Source**: PM 2026-11-05 fleet（04913afdf 全套件）
- **Pointer**: project/backlog/suite-pool-interference-and-intermittents.md

### d0gate 測試的凍結樣本只對已結案那一輪成立
- **Id**: BL-0402
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: self
- **Problem**: d0gate 測試現在拿凍結樣本跟釘住提交上的程式比對，因為那一輪已結案。開新一輪時沒有重釘，測試就會比對過期的版本。
- **Impact**: 新一輪 d0gate 若沒重釘，測試照樣綠但沒驗到現行程式。
- **Trigger**: next d0gate round
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: wfix merge 8c0d36273
- **Pointer**: project/backlog/d0gate-stub-repin-on-new-round.md

### 公開匯出工具要排除本機 hippo 資料夾
- **Id**: BL-0403
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: self
- **Problem**: 第二階段公開匯出工具還沒明文排除本機 hippo 資料夾，版面清單也還沒登記它。沒排除，本機資料可能被帶進公開匯出。
- **Impact**: 本機資料夾可能混進公開匯出。
- **Trigger**: relayout C2 export tool
- **Trigger-Type**: event
- **Effort**: S
- **Source**: relayout plan amendment E1 review 2026-11-05
- **Pointer**: project/backlog/relayout-c2-export-hippo.md

### 即時面板輸入雙 @ 時自動補全席位名稱
- **Id**: BL-0404
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-03 fleet
- **Reply**: none
- **Problem**: 想在即時面板輸入兩個 @ 時，列出席位名稱讓人補全（例如 @@codex）。這是新功能，不是缺陷，目前沒有人回報任何症狀。
- **Impact**: 不做的話，指定席位仍要手打完整名稱，容易打錯。
- **Trigger**: 角色成員機制的計畫完成之後
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 2026-11-03 request；fleet 01M6FA4D51Q47AGXJR4ACY94TP 處置：排在 role-members 之後
- **Pointer**: project/backlog/seat-name-autocomplete.md

### G29：owner 端的派工與處理迴圈要寫一份薄計畫
- **Id**: BL-0405
- **Status**: open
- **Since**: 2026-11-05
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 2026-11-05 fleet
- **Reply**: none
- **Problem**: owner 端要改用艦隊子席位派工、依驗收判斷並有重試額度、用完升級給 PM，另要子樹進度顯示。第 3 項已轉到 fleet 的 backlog；第 1、2、4 項在 role-members 之後寫一份精簡的 owner 端計畫；其他項目關掉。
- **Impact**: 不做的話，owner 端的派工、驗收與升級仍靠各 session 自行處理，進度也看不到。
- **Trigger**: 角色成員計畫完成之後
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM go-ledger G29；fleet 01M6FBQGQEMB5E513JSG7957WD 處置：第 1、2、4 項在 role-members 後寫精簡 owner 端計畫
- **Pointer**: project/backlog/g29-owner-dispatch-handling-loop.md

### 計畫回執要能收下超過世代上限後的補錄
- **Id**: BL-0406
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 01M6NMTWQJPNV799ZQYD71MSNW
- **Reply**: none
- **Problem**: 計畫審查超過世代上限後，回執檢查不收補錄，只能靠 PM 裁定頂替。程式審查已有補錄選項。11 月 5 日發生兩次。
- **Impact**: 每次超過上限都靠人工裁定，回執閘門形同缺席。
- **Trigger**: leadbase 完成之後
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM go 2026-11-05 (fleet 01M6NMTWQJPNV799ZQYD71MSNW)
- **Pointer**: project/backlog/plan-receipt-post-cap-ledger.md

### mods 小改動讓受影響套件挑到一半以上
- **Id**: BL-0407
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: self
- **Problem**: 只改 mods/roundtable 十個檔案，受影響套件挑出 496/789，等於每次都要跑全套。還不知道 mods 的變更為何擴散這麼廣。
- **Impact**: 小改動也觸發全套規則，浪費時間。與 BL-0391、BL-0410 同屬挑選準確度。
- **Trigger**: PM 派工
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: autopilot depth-0, 2026-11-06 (rtchat)
- **Pointer**: project/backlog/affected-suites-accuracy-2026-11-06.md

### G39：不用託管 CI（範圍 a、b）
- **Id**: BL-0408
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 01M6FJW5Z8Q6N76XPQ05HKJAQN
- **Reply**: none
- **Problem**: 操作員決定不用託管 CI，但還留著兩個託管 workflow 和 Pages 設定。範圍 a、b 要等各工作線清空後再做。
- **Impact**: 不做的話，違反操作員決定的託管設定還在。
- **Trigger**: 各 lane 清空之後
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM fleet 01M6FJW5Z8Q6N76XPQ05HKJAQN
- **Pointer**: project/backlog/g39-no-hosted-ci.md

### G25：角色套件實驗併入 rolekit 計畫後關掉
- **Id**: BL-0409
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 01M6FAH6W29MQH5ATPC8E080MK
- **Reply**: none
- **Problem**: 角色套件實驗的內容要併進 rolekit 計畫的附錄，併完這一條就關掉。附錄由 rolekit lane 寫，這裡只記處置。
- **Impact**: 不記的話，實驗內容散在兩處，容易漏。
- **Trigger**: rolekit lane 寫完附錄
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: PM fleet 01M6FAH6W29MQH5ATPC8E080MK
- **Pointer**: project/backlog/g25-role-bundle-into-rolekit.md

### 受影響套件漏掉被改審查腳本自己的套件與新的計畫路徑測試
- **Id**: BL-0410
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: PM（pm--claude）
- **Report**: 01M6HB7DK2BGZEZHT69R4DQX7C
- **Reply**: none
- **Problem**: 受影響套件挑選漏掉被改動的審查腳本自己的套件，也漏掉新的計畫路徑測試，有假綠風險。結果閘門只認受影響套件的紀錄，認不得全套紀錄。
- **Impact**: 漏挑的套件若紅，合併時看不到。
- **Trigger**: WIP 空出來即可；排在 bl-ap-streamjson 之前
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PM fleet 01M6HB7DK2BGZEZHT69R4DQX7C
- **Pointer**: project/backlog/affected-suites-accuracy-2026-11-06.md

### A3 要求每個會 commit 的帳號都有 hippo，但有兩類帳號沒有
- **Id**: BL-0411
- **Status**: open
- **Since**: 2026-11-06
- **Origin**: peer
- **Reporter**: hippo
- **Report**: 01M6HXPAF9ZTF59XKH68H8HR3A
- **Reply**: none
- **Problem**: A3.7 要求每個會 commit 的帳號都裝 hippo，但 Windows 帳號（操作員 A1）和公司主機帳號（d-10ab93ef）都沒有。
- **Impact**: 條件照寫會讓這兩類帳號永遠過不了，或被迫繞過。
- **Trigger**: A3 規劃時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: hippo fleet 01M6HXPAF9ZTF59XKH68H8HR3A item 4
- **Pointer**: project/backlog/a3-hippo-account-exemption.md

### G40 探針政策依供應商分開建置
- **Id**: BL-0375
- **Status**: open
- **Since**: 2026-11-04
- **Origin**: self
- **Problem**: 額度探針要依各供應商分別訂政策。Claude 只有定期探測要等實驗結果，隨選探測不用等。這條是 BL-0372 之後的建置。
- **Impact**: 不做的話，額度探針第四階段仍關著。
- **Trigger**: BL-0372 兩層都 PASS 並切 G40 P2 旗標之後
- **Trigger-Type**: event
- **Effort**: M
- **Source**: operator d-2d6a93aa via PM, 2026-11-04
- **Pointer**: project/plans/2026-11-03-g40-agent-lane-quota.md

### 用量分頁的後續整理五項小修
- **Id**: BL-0424
- **Status**: open
- **Since**: 2026-11-07
- **Origin**: self
- **Problem**: 用量分頁審查留下五項小問題：空的分組會蓋掉別的分組；窄於四十欄時退回最小版本；指示符號佔掉兩格；一個測試標題寫錯；註冊檔裡的註解與程式不符。
- **Impact**: 都只影響顯示與可讀性，不影響資料。
- **Trigger**: next touch of the band usage tab
- **Trigger-Type**: event
- **Effort**: S
- **Source**: usagetab g1/g2 review Suggestions (2026-11-07)
- **Pointer**: project/backlog/usage-tab-follow-ups.md

### review-server 的測試在高負載下回 000，要查出根因
- **Id**: BL-0425
- **Status**: open
- **Since**: 2026-11-07
- **Origin**: owner
- **Problem**: review-server 測試裡「watcher 啟動的伺服器回 200」在全套負載 44 時回 000，全套與單獨重跑都紅；但單獨在兩個基底上各跑一次都綠。要在高負載穩定重現並修好根因。
- **Impact**: 全套高負載時出現假紅，真壞掉會被當成雜訊放過。
- **Trigger**: ready；在負載 40 以上用壓力工具或平行套件重現
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PM fleet 01M6TY1Q06 (2026-11-07)
- **Pointer**: project/backlog/flaky-under-load-suites.md

### 2026-11-16 刪除 codex 額度視窗的暫時路由設定
- **Id**: BL-0426
- **Status**: open
- **Since**: 2026-11-11
- **Origin**: owner
- **Problem**: PM 01M747R1N0 因 codex 額度見底，把實作者、審查者雲端退路、驗證作者、計畫審查暫時改走其他引擎，並放行同 runner 雙席；11-16 重置後要刪掉並確認路由回到名冊。驗證作者先換回 argon（qodercn 到 11-21）。
- **Impact**: 不刪的話，過期設定仍然生效，路由會一直繞開 codex 且同 runner 的獨立性被削弱。
- **Trigger**: date:2026-11-16
- **Trigger-Type**: date:2026-11-16
- **Effort**: XS
- **Source**: PM fleet 01M747R1N0 (2026-11-11)
- **Pointer**: project/backlog/BACKLOG.md
- **Context**: 11-16 order (PM 01M74FDC5Z): VA to gemini-4-argon-high@agy until qodercn works, then restore roster-overlay test pins, then delete other override blocks and allow_same_runner_dual_seat; keep qc_panel.

### Lead and lane skills should default to parallel for unrelated work
- **Id**: BL-0427
- **Status**: open
- **Since**: 2026-11-11
- **Origin**: self
- **Problem**: Operator rule (2026-11-11): unrelated incoming work gets its own worker at once (mechanical work to Haiku, Sonnet or a non-Claude seat); "queued behind X" only for a real dependency or the same scarce resource. The shipped lead and lane skills do not state this, so sessions queue serially.
- **Impact**: Unrelated items wait behind the one in hand and the lead does mechanical work itself.
- **Trigger**: ready; needs eval ON/OFF evidence before the wording ships (skills/CLAUDE.md)
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PM 01M74K28MQ (2026-11-11)
- **Pointer**: project/backlog/parallel-by-default-for-leads.md

### Quota cache is empty after a reboot until the next session writes it
- **Id**: BL-0430
- **Status**: open
- **Since**: 2026-11-12
- **Origin**: peer
- **Reporter**: hangar
- **Report**: fleet 01M767AX (hangar, 2026-11-12)
- **Reply**: 2026-11-12 01M767WQ3R
- **Problem**: The usage quota cache lives in memory-backed storage on purpose. A power cut or reboot clears it, and an account with no running session shows no quota until a session or timer writes again.
- **Impact**: After a power cut the usage page shows no quota for idle accounts for hours, so pacing alerts and the page miss them.
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: hangar report after the 2026-11-12 power cut (fleet message 01M767AX)
- **Pointer**: project/backlog/quota-cache-after-reboot.md


### Stop hook 在最終回覆重列超過兩張未開未關的決策卡時警告
- **Id**: BL-0436
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: owner
- **Problem**: PM 每次回覆結尾都把整排待決卡再列一次。即時窗已經顯示待決卡，這份清單是重複的。助手最後一則回覆若列出超過兩張本輪既未開也未關的決策卡，Stop hook 應警告。
- **Impact**: 操作員每則回覆都要重讀同一排卡，本輪真正新開或結掉的卡被淹沒。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: operator via PM 01M787BF, 2026-11-13
- **Pointer**: none
- **Context**: Acceptance: warn when the final reply lists more than 2 decision-card ids (d- plus 8 hex) neither opened nor closed this turn. Negative control: a reply listing 3 untouched ids warns; one that opens or closes them does not.

### develop 上審查派工測試有一則案例仍失敗
- **Id**: BL-0437
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 主線單獨重跑審查派工測試，一百六十六則通過、一則失敗。失敗案例是相容封包層的執行器走到替身程式。
- **Impact**: 主線已有這一則紅燈，之後的合併無法單靠這支測試判斷是不是新壞掉。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane，menucard 合併（PM 01M78BH1 要求列為可開工）
- **Pointer**: none
- **Context**: 166 passed, 1 failed. Case: anthropic-compatible: packet-tier runner reached the stub binary (rc=99 signature). Standalone on develop 9d3c5bd5e. hooks/tests/dispatch-review-b.test.sh.

### agy 實作回合被預設列印逾時切斷
- **Id**: BL-0438
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 異質派工用 agy 當執行器時，預設列印逾時是九分鐘，會把還在進行的實作回合切斷。今晚有兩回合因此失敗，被記成網路失敗或疑似在提問。
- **Impact**: 實作回合做不完，而且失敗種類記錯，會被當成網路問題。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M78BH1）
- **Pointer**: none
- **Context**: dispatch-hetero --runner agy. Message: print timeout after 9m0s, labelled network_failed or question_suspected. Proposal: larger default for implementer rounds; classify print_timeout as timeout.

### 合併差異裡的假憑證要到推送才被擋下
- **Id**: BL-0439
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 合併提交裡的測試夾具若含假的憑證字面，要到推送時洩漏檢查才抓到，那時主工作目錄已經快轉前進。
- **Impact**: 推送被擋之前主線工作目錄已經前進，假憑證字面進入歷史。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M78BH1）
- **Pointer**: none
- **Context**: Proposal: run leak-guard at pre-commit, or in the merge recipe, on the merge diff.

### 審查派工的發現項目是一段文字不是清單
- **Id**: BL-0440
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 審查派工回傳的結果裡，發現項目是一整段文字，不是一列一列的項目，讀的人必須自己拆開文字。
- **Impact**: 每個下游都要自己解析同一段文字，格式一變就全部對不上。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M78BH1）
- **Pointer**: none
- **Context**: dispatch-review JSON: findings is a string, not an array.

### grok 提交失敗被標成認證失敗
- **Id**: BL-0441
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: grok 提交失敗時，回報的失敗種類寫成認證失敗；agy 的空跑（工具遭禁用、未改任何檔案）也被標成同一種。這列要先抓到一次可重現，完成條件是留下那次重現。
- **Impact**: 人會去查登入，真正讓提交失敗的原因被放掉。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M78BH1；hangar 01M78MZQ）
- **Pointer**: none
- **Context**: Seen label: auth_failed. agy -p no_op (run_command prohibited, Changed files: None) run hetero-1794510260-1465192-0a69 also labelled auth_failed (hangar 01M78MZQ); agy review rc=3 was upstream GOAWAY server_shutting_down, transient.

### 新複本預設強制模式讓異質派工無法開工
- **Id**: BL-0442
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 新的工作複本一開始就是任務強制模式，異質派工因此過不了前置條件，要先改治理檔。把那個改動暫存起來會悄悄把強制模式又打開。
- **Impact**: 新複本不能直接派工；暫存治理檔改動後，強制模式在不知情下恢復。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M78BH1）
- **Pointer**: none
- **Context**: Precondition: Mission enforce mode requires a sealed campaign strict projection. Stashing the governance-file change re-enables enforce.

### qualification-sweep Stage-0 probe writes outputs into the measured project and gets boundary-rejected
- **Id**: BL-0443
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 資格掃描的第零階段探測會把錯誤與輸出檔寫進正在被量的專案目錄裡，掃描於是把那次測量判成越界而作廢。修法是把輸出改寫到被量目錄之外。
- **Impact**: 掃描一跑就被判越界作廢，引擎資格測量全部白跑。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: Stage-0 probe writes .dispatch.err/.out inside the measured probe project dir; the first 2026-11-13 sweep was judged boundary_rejected for it. Fix: write outputs outside the measured dir.

### agy reviewer bundle README effort label medium rejected by checkEffortLabel
- **Id**: BL-0444
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: agy 審查包的說明檔把心力標成 medium，檢查只接受 none，等於審查包內容過期，資格流程會在這關被擋下。
- **Impact**: agy 的審查資格流程每次都卡在這關，做不完。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: Bundle README effort label medium refused by checkEffortLabel (scripts/lib/qualification-effort-label.js); only none passes. Bundle out of date.

### qualification sweep prints DONE: row-parse-error although qualify-out.json is valid
- **Id**: BL-0445
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 資格掃描對實作角色印出列解析錯誤的完成訊息，但產出的資格輸出檔本身是好的，是掃描自己解析錯了。
- **Impact**: 完好的測量被當成失敗，結論要人工開檔確認。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: Sweep prints DONE: row-parse-error for the implementer row; qualify-out.json is valid on inspection.

### GLM registry has two engine names differing only by case (glm-5.3 / GLM-5.3)
- **Id**: BL-0446
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 引擎登錄資料裡同一個 GLM 引擎出現兩個名字，只差大小寫，沒有統一。
- **Impact**: 繞路與統計把同一個引擎當成兩個，名額與紀錄都會算錯。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: glm-5.3 in scripts/lib/noncq-pools.json vs GLM-5.3 in src/readiness/provider-bootstrap.js; unify.

### open-decision close misses free_text_source local when only the option is stored
- **Id**: BL-0447
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 決策卡收單時，快遞回報成功但答案只存了選項，自由文字來源欄位不會被標成本地，欄位留空。
- **Impact**: 事後分不清自由文字是沒有還是漏標，決策軌跡不完整。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: Courier exit 0, option-only answer (drop): answer_free_text not marked free_text_source local in scripts/open-decision.js close.

### dispatch-anthropic-review validateBaseUrl and endpoint transport rule disagree on plaintext-private
- **Id**: BL-0448
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 審查派工的網址檢查只接受 https 或本機回環位址，無視端點設定已標明走私有明文傳輸，兩套規則不一致。
- **Impact**: 走私有明文傳輸的審查端點每次都在呼叫模型前就失敗，那條路線完全不能用。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: validateBaseUrl takes https/loopback only and ignores AUTOPILOT_ENDPOINT_<X>_TRANSPORT=plaintext-private; anthropic-compatible + qwen_local fails rc=2 before any model call; cc-shim works.

### Manual cc-shim dispatch lacks pre-probe and cloud fallback
- **Id**: BL-0449
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 手動指定繞路器的審查派工沒有事前探測，也沒有備援；端點故障時要等約三分鐘才以無結論收場。
- **Impact**: 端點壞掉時每次手動審查都白等三分鐘，結果仍是無結論。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M79W9B）
- **Pointer**: none
- **Context**: dispatch-review --runner cc-shim --endpoint <X>: no pre-probe, no cloud fallback; qwen down -> ~3 min to no_verdict. Add the roster reviewer's probe + one fallback.

### Roster review cloud-fallback rung rejects endpoint runners, blocking GLM fallback
- **Id**: BL-0450
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 名冊審查的雲端備援只接受雲端繞路器，用端點跑的引擎被排除在外，本地端點故障時換不上另一家引擎。
- **Impact**: 本地審查端點故障時沒有備援可換，審查迴圈停擺。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M79WDM）
- **Pointer**: none
- **Context**: resolve-review-loop.sh rejects cc-shim and anthropic-compatible for the cloud-fallback rung (current rung: agyclaude); allow GLM (endpoint runner) as fallback when qwen_local is down.

### Pane look-press fallback would open an https attachment as a local path
- **Id**: BL-0451
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 面板查看按鍵在卡片沒有查看目標時，會把第一個附件當成本地路徑打開；附件若是網址就會開錯。目前走不到這條路，先加過濾。
- **Impact**: 日後一旦走到，網址附件會被當本地檔案路徑開啟而失敗。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M7A0JM）
- **Pointer**: none
- **Context**: LOOK_PRESS falls back to showPath(attachments[0]) when a look card has no look_target; an https attachment would open as a path. Unreachable today; filter with isLocalAttachPath.

### LookTarget type and cleaning logic exist in three places; consolidate
- **Id**: BL-0452
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 查看目標的型別定義有兩份、清理邏輯也有兩份，散在不同檔案，改一處其他處不會跟著一致。
- **Impact**: 三邊遲早行為不一致，同一張查看卡在不同入口被清成不同結果。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane（PM 01M7A0JM）
- **Pointer**: none
- **Context**: LookTarget type in mods/viewer/show.ts and mods/live/model.ts; cleaning in model.ts parseLookTarget and src/status/decision-input.js cleanLookTarget.

### pace-select emits reviewer_exclude for every role instead of implementer only
- **Id**: BL-0453
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 配速選擇對每一個角色都發出審查排除條件，而不是只對實作角色發。
- **Impact**: 非實作角色被多餘的排除條件綁住，選出的配置不符預期。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: scripts/pace-select.js emits reviewer_exclude for every role; restrict to implementer.

### pace-select lacks a test that --exclude removes a key from the priority walk
- **Id**: BL-0454
- **Status**: open
- **Since**: 2026-11-13
- **Origin**: self
- **Problem**: 配速選擇缺少一個測試，證明排除參數會把對應的鍵從優先序走訪中移除。
- **Impact**: 排除與優先序的互動壞掉時，測試抓不到。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-13
- **Pointer**: none
- **Context**: Add a test that --exclude removes a key from the priority walk in scripts/pace-select.js.

### manifest endpoint field is null in dispatch manifests
- **Id**: BL-0455
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: self
- **Problem**: dispatch manifest 在用 --endpoint 跑的派工裡把 endpoint 欄位記成 null。
- **Impact**: capacity 無法把非 Claude 池的用量算到對應來源。
- **Trigger**: next touch of dispatch manifest writing, or when capacity needs non-Claude pool attribution
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-15
- **Pointer**: none

### band 工作階段編號的清理規則與 codeforge 不一致
- **Id**: BL-0456
- **Status**: open
- **Since**: 2026-11-16
- **Origin**: peer
- **Reporter**: codeforge
- **Report**: 01M7GQEK
- **Reply**: none
- **Problem**: band 發布工作階段編號時，只替換點與兩種斜線；codeforge 則把英數、底線與連字號以外的每個字元都替換。同一編號會得到兩個不同結果。
- **Impact**: 兩邊記不成同一個工作階段，跨專案對帳與共用測試會對不上。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-16 (fleet 01M7GQEK)
- **Pointer**: none
- **Context**: mods/live/register.ts replaces only . / \ in band-facts. codeforge live::sanitize_session_id replaces chars outside [A-Za-z0-9_-]. Vectors: codeforge tests/fixtures/session-id-vectors.json. Report the codeforge sha after aligning.

### develop 第二批套件在基準點就已經是紅的
- **Id**: BL-0457
- **Status**: open
- **Since**: 2026-11-16
- **Origin**: self
- **Problem**: 2026-11-16 第二批全套對照主線基準，又有一批測試在基準點就失敗，不是這次改動新引入的。其中一支早已列在基準紅名單，其餘是新點名的。
- **Impact**: 全套紅燈分不出新壞掉與本來就紅，驗收會把舊紅當成這次的退步。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: autopilot lane 2026-11-16
- **Pointer**: project/backlog/base-red-second-batch-2026-11-16.md
- **Context**: 第二批名單與基準 761162e91 在旁檔。test-pipefail-grep-q 仍歸 BL-0313。runner-binary 另見 BL-0414（單獨跑綠）。

### viewer 與 roundtable 測試收尾的 timeout 回傳 127
- **Id**: BL-0458
- **Status**: open
- **Since**: 2026-11-16
- **Origin**: self
- **Problem**: viewer 與 roundtable 的測試結尾，timeout 回傳 127。通過數仍算過關，但 127 代表 timeout 指令找不到，或是包裝錯了。develop 主線上也一樣。
- **Impact**: 收尾失敗被當成通過，指令壞掉時這次的結束碼抓不到。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none
- **Context**: mods viewer and roundtable runners end with timeout rc=127 on develop too. Counts still pass. 127 means timeout is missing or wrapped wrong.

### 單件選套件漏掉檢查設定段的那一支
- **Id**: BL-0459
- **Status**: open
- **Since**: 2026-11-16
- **Origin**: self
- **Problem**: 只改變更紀錄裡的設定段、多了一個設定開關時，單件挑選沒有選到會檢查該段的套件。整包全跑才抓到。
- **Impact**: 只跑挑到的套件會假綠，設定段的檢查壞了也能合併。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none
- **Context**: scripts/affected-suites.js single select misses preflight-slash-probe-optin after a CHANGELOG Settings-section switch is added. Full suite caught it. Same family as BL-0391 and BL-0410.

### 開卡範例缺必填分類，函式庫開的卡也沒分類
- **Id**: BL-0460
- **Status**: open
- **Since**: 2026-11-16
- **Origin**: self
- **Problem**: 執行長技能的開卡範例少了必填的分類。從函式庫開卡的提問與權限阻擋也沒帶分類，統計會把它們算成未分類。改那個範例要重釘設定檔雜湊。
- **Impact**: 照範例開卡會直接失敗；沒分類的卡在統計裡混在一起，看不出種類。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none
- **Context**: skills/ceo-agent/SKILL.md near line 91: open-decision.js open lacks required --category; edit via profiles-hash-repin. ask-decision and permission-block have no category (uncategorized). BL-0320 is the separate DOA gap.

### D9 PM 專用驗證器：S4 檢查結尾行與快照執行、S9 統計抓漏數
- **Id**: BL-0462
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7DKWKB6 (PM, 2026-11-14)
- **Reply**: unknown
- **Problem**: PM 專用驗證器目前缺這兩項檢查：S4 應檢查結尾行並確認快照指令真的執行過，S9 應統計抓漏數。完整規格在 PM 的合成文件 D9 列，目前這份文件還沒附上全文。
- **Impact**: 沒有 S4 與 S9 驗證，PM 收尾漏跑快照或驗證抓漏率時無從自動把關。
- **Trigger**: PM 附上 SYNTHESIS.md D9 全文
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 01M7DKWK sub-item 1 (D9), fleet task 01M7DM1C8S49GM08JYEX2MN07Q
- **Pointer**: project/backlog/pm-01m7dkwk-subitems.md
- **Context**: Spec defined in PM SYNTHESIS.md row D9; awaiting full text from PM before implementation.

### D13 第二部分：以合成的 Stop-hook 重放測資做 role-kit lint
- **Id**: BL-0463
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7DKWKB6 (PM, 2026-11-14)
- **Reply**: unknown
- **Problem**: role-kit 檢查的第一部分（A9 靜態規則）已經合併，但第二部分尚未實作：需要用合成的停止掛鉤重放測資來驗證角色套件行為，目前還在等新版停止掛鉤合入主線。
- **Impact**: 角色套件在真實停止掛鉤流程下的退步無法靠重放測資自動攔截。
- **Trigger**: Stop-hook v2 進 develop
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 01M7DKWK sub-item 2 (D13), fleet task 01M7DM1FHVSJGKNMSZ25F2XRP2
- **Pointer**: project/backlog/pm-01m7dkwk-subitems.md
- **Context**: Part 1 (A9 lint) merged at 717f85ef2 (scripts/lib/role-kit.js). Part 2 adds synthetic Stop-hook replay fixtures.

### D14 lead-watch 改版：資料源改快照事件並補齊兩列停滯、熱池改道與 needs_queue
- **Id**: BL-0464
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7DKWKB6 (PM, 2026-11-14)
- **Reply**: unknown
- **Problem**: 目前的 lead-watch 技能仍以時間作為判斷依據，尚未改用快照事件作為資料來源，也缺少兩列停滯偵測、熱池改道與佇列需求標記，且指引改動需附評測。
- **Impact**: 主管無法從快照即時掌握兩列停滯、熱池改道與排隊需求，仍依賴粗略的時間閾值誤判進度。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PM 01M7DKWK sub-item 3 (D14), fleet task 01M7DM1JSMA467YV28Y5FB471W
- **Pointer**: project/backlog/pm-01m7dkwk-subitems.md
- **Context**: skills/lead-watch currently uses elapsed time; migrate data source to snapshot events, add two-row stall, hot-pool reroute, and needs_queue with eval.

### 5a 本地模型分流：文件化並接上可改走本地的四處呼叫點
- **Id**: BL-0465
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7DKWKB6 (PM, 2026-11-14)
- **Reply**: unknown
- **Problem**: 閘道允許清單與 qwen 金絲雀文件已經合併，但另外四處可改走本地模型的呼叫點尚未寫成文件也還沒接上；且依既有決策，AR 對話內容不可交給 qwen 或任何中國模型。
- **Impact**: 非敏感工作仍繼續消耗雲端模型額度，無法在符合隔離限制下切流至本地端點。
- **Trigger**: qwen 恢復上線
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 01M7DKWK sub-item 4 (5a), fleet task 01M7DM1SER20CGEHFSNBRWKCPM
- **Pointer**: project/backlog/pm-01m7dkwk-subitems.md
- **Context**: Gateway allowlist 9962787d0 and qwen canary docs merged. Four remaining local-offload sites undocumented and unwired. Constraint: AR dialog must never go to qwen or any Chinese model (d-1dfcf757).

### 5b+5c 實作 ctx-reset W2 掃描重開：解決長 session 喚醒燒額度與 context 快滿停等
- **Id**: BL-0466
- **Status**: open
- **Since**: 2026-11-14
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7DKWKB6 (PM, 2026-11-14)
- **Reply**: unknown
- **Problem**: 長工作階段每次喚醒都重讀整個脈絡而燒額度，脈絡快滿時工作線也只能停下等人工重開。第一階段的量測與判定已合併，第二階段掃描重開計畫也已就緒，但尚未實作。
- **Impact**: 高脈絡工作階段持續消耗額度，且滿載時無人值守的工作線仍無法自動安全交接重啟。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: PM 01M7DKWK sub-item 5 (5b+5c), fleet task 01M7DM1XGAHFBJSG6RBE12R382
- **Pointer**: project/plans/2026-11-12-ctx-reset-sweep.md
- **Context**: ctx-reset W1 merged (d32f422c3); W2 sweep plan merged at project/plans/2026-11-12-ctx-reset-sweep.md, not yet implemented. Also indexed in project/backlog/pm-01m7dkwk-subitems.md.

### grok 額度只能靠發真請求來量
- **Id**: BL-0470
- **Status**: open
- **Since**: 2026-11-18
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: fleet 01M7Q37HXRN6C966R0RFSFQJRR (PM, 2026-11-18)
- **Reply**: unknown
- **Problem**: 要知道 grok 週池重置了沒，現在只能送一件真的請求看會不會回 402；沒有只讀的用量查詢。
- **Impact**: 每次量額度都要花一次真請求，池滿時還會多記一次失敗；capacity 的讀數只能等有人派工才更新。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: PM 01M7Q37H（capacity 工單 01M7Q34V）
- **Pointer**: none
- **Context**: Add a read-only grok usage-probe (no model request) feeding capacity's reading, same shape as the other quota adapters; until then the 11-19 11:45 Taipei reset check uses one minimal dispatch-author grok request.

### 接線生：courier chat 殘餘前綴補規則（目標殘餘 5%）
- **Id**: BL-0471
- **Status**: open
- **Since**: 2026-11-19
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M7RP1YE7JDT0N66AM1KY01NK
- **Reply**: none
- **Problem**: PM 599 則殘餘 9.85%，最大組 courier chat 31 則沒有規則。fleet-replay 殘餘加方括號前綴直方圖（不印內文），PM 跑一次取前 3 種，各補一條規則與測試。
- **Impact**: 31 則 courier chat 佔殘餘過半，每則都叫醒 PM 判讀。
- **Trigger**: PM 01M7RP1Y 驗收 652105a1d 後要求
- **Trigger-Type**: peer
- **Effort**: XS
- **Source**: PM 01M7RP1YE7JDT0N66AM1KY01NK
- **Pointer**: none

### pii-read-guard 誤擋 16 個舊評測紀錄檔
- **Id**: BL-0472
- **Status**: open
- **Since**: 2026-11-19
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M7RQPXFZYHEWAER07C3YRFHE
- **Reply**: none
- **Problem**: 5e4302c88 的 pii-read-guard 在 repo 內擋下 16 個追蹤檔（docs/plans 下舊評測的 raw log 與 transcript jsonl，命中多為 3 個以上真格式 email 或像手機號碼的數字），代理讀不到這些證據檔，只能改走 safe-inspect。
- **Impact**: 讀舊評測證據時多一步；全隊推之前要量各線常讀檔（git log、CSV fixture、帶作者 email 的檔）的誤擋率
- **Trigger**: 全隊推 pii-read-guard 之前
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 01M7RQPX
- **Pointer**: none

### guard-port Phase 1 已建未註冊：決定註冊進 chain 或刪除
- **Id**: BL-0480
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: Phase 1 code built 2026-10-25 but not registered in the hook chain.
- **Impact**: dead code that looks shipped.
- **Trigger**: owner decides whether to register Phase 1 into the hook chain or delete it
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: PM 01M7XQRV 裁 6A
- **Pointer**: project/plans/2026-10-23-guard-port.md
- **Context**: owner autopilot lane.

### 執行中的腳本遭直接修改會靜默失敗
- **Id**: BL-0481
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 手動用 sed 修改背景執行中的 bash 腳本，可能讀到改到一半的內容而發生語法錯誤，卻以 exit 0 結束且沒有結論。建議先寫入新檔，再用 mv 替換。
- **Impact**: 派工或套件可能靜默失敗。
- **Trigger**: 修改背景執行中的腳本時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane, 2026-11-21
- **Pointer**: none

### 中國模型閘門使用錯誤的工作目錄
- **Id**: BL-0482
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 呼叫 cn-model-dispatch-gate 時若以 repo 目錄為 cwd，閘門會判定為私有工作目錄，即使實際送出的是空沙盒。建議呼叫閘門時一律帶入實際 worker cwd。
- **Impact**: 從頭做的單會被誤擋。
- **Trigger**: 從 repo 呼叫中國模型閘門時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane, 2026-11-21
- **Pointer**: none

### 更換審查 panel 時沿用舊計畫狀態
- **Id**: BL-0483
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: plan review 的 manifest 換 panel 時沿用舊的 logical plan id，會讀回舊狀態。建議換 panel 時更換 logical id 或先清除 state。
- **Impact**: 審查結果可能混入上一輪。
- **Trigger**: plan review 的 manifest 更換 panel 時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane, 2026-11-21
- **Pointer**: none

### 本地端點未就緒時被閘門誤判為外部主機
- **Id**: BL-0484
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 本地端點因缺少 TRANSPORT opt-in 而未就緒時，閘門把本地 27B 和本地 GLM 判為外部主機（local_name_external_host）。建議閘門只檢查主機名是否在本地清單，不看就緒狀態。
- **Impact**: 裸跑閘門或環境未載入 endpoints.env 時，本地單會被擋下。
- **Trigger**: 本地端點缺少 TRANSPORT opt-in 時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane, 2026-11-21
- **Pointer**: none

### 審查與派工 manifest 落在臨時目錄跨 session 殘留
- **Id**: BL-0485
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: peer
- **Reporter**: PM
- **Report**: 01M7YXD5
- **Reply**: none
- **Problem**: 審查與派工產生的 manifest 寫在一般磁碟臨時目錄而非 tmpfs，重開機前不會清，跨工作階段會殘留。
- **Impact**: 舊 manifest 可能被誤讀，多輪派工狀態容易混淆。
- **Trigger**: 下次整理審查或派工 manifest 寫入位置時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 01M7YXD5 2026-11-16
- **Pointer**: none

### 結束時間夾限用 GNU date 同秒路徑在 macOS 失效
- **Id**: BL-0486
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 結束時間的夾限寫法只適用 GNU date 的秒時間戳格式，BSD 或 macOS 的 date 不支援，只在同秒結束的路徑會出錯。
- **Impact**: macOS 上同秒結束的統計或記錄可能被算錯或失敗。
- **Trigger**: 下次修改結束時間統計或記錄的夾限邏輯時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### dispatch-hetero rail 預設提交訊息是空殼
- **Id**: BL-0487
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: hetero rail 自動產生的提交訊息只有分支名等空殼文案，沒有實質摘要，合併前每次都要人工改寫。
- **Impact**: 歷史難追、合併審查看不出改了什麼。
- **Trigger**: 下次修改 hetero rail 自動提交訊息產生邏輯時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### ctx 第二輪提交訊息數字不準且遠端功能分支刪不掉
- **Id**: BL-0488
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 上下文覆蓋第二輪的提交訊息裡數字與實際不符，且兩條遠端功能分支刪除失敗仍掛在 origin。
- **Impact**: 審查與清庫會被誤導，孤枝分支持續堆積。
- **Trigger**: 整理上下文第二輪落地證據與遠端分支衛生時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### rc-alarm 同名 label 跨 lane 共用計數
- **Id**: BL-0489
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 回歸警報用同名 label 計數時沒有區分 lane，不同 lane 的計數會混在一起。
- **Impact**: 某 lane 的警報次數被其他 lane 污染，難以判斷來源。
- **Trigger**: 下次修改回歸警報計數或 lane 隔離時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### hippo store 紀錄內含 fleet 主機名公開匯出恐外洩
- **Id**: BL-0490
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: peer
- **Reporter**: PM
- **Report**: 01M7Z6NK
- **Reply**: none
- **Problem**: 本機 hippo store 至少三筆紀錄內文含有 fleet 主機名，若公開匯出白名單包含 store 會把主機名帶出去。
- **Impact**: 公開版可能外洩內網主機識別，須確認匯出排除或遮蔽。
- **Trigger**: 公開匯出工具審查白名單與遮蔽規則時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 01M7Z6NK 2026-11-16
- **Pointer**: none

### 單件選套件漏跑 session 模式 plain 測試
- **Id**: BL-0491
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 修改 session 模式相關程式時，單件挑選沒有選到對應的 plain session 測試檔，整包才抓到。
- **Impact**: 只跑挑選套件會漏掉 session 模式迴歸。
- **Trigger**: 下次修改 session 模式或單件套件挑選邏輯時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### fleet 巡查對等待中 P1 仍每十分鐘喚醒
- **Id**: BL-0492
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: peer
- **Reporter**: fleet
- **Report**: 01M7Y9PS
- **Reply**: none
- **Problem**: fleet 巡查的 P1 停滯檢查對狀態為等待且已填 waiting_on 的單仍每十分鐘喚醒，等人安全點時會連續被打斷。
- **Impact**: 等待中的 P1 被誤判停滯，巡查噪音大。
- **Trigger**: 下次修改 fleet 巡查 P1 停滯判斷邏輯時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: fleet lane 01M7Y9PS 2026-11-16
- **Pointer**: none

### 尖端驗證落到系統 node 無法跑 TypeScript 套件
- **Id**: BL-0493
- **Status**: open
- **Since**: 2026-11-21
- **Origin**: self
- **Problem**: 尖端驗證若用到系統預設的 node 22 沒有執行 TypeScript 測試所需能力，相關套件會直接失敗。
- **Impact**: 驗證在部分主機上假紅或跳過；與挑選過半逾時是不同面向，見 BL-0461。
- **Trigger**: 下次修改尖端驗證或 node 路徑選擇時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-16
- **Pointer**: none

### T2 交棒提醒在視窗恰為 200000 時不觸發
- **Id**: BL-0494
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 情境預算的 T2 警告判斷是「視窗小於基本視窗才警告」，視窗恰等於 200000 時回空；座次把 t2 設成 450k 但 Claude Code 視窗解析成 200k（例如本地模型名 glm 查不到）時，167k 就會壓縮，卻永遠不給 T2 交棒提醒。
- **Impact**: 本地模型座次在壓縮前收不到 T2 交棒提醒，交接悄悄斷掉。
- **Trigger**: 下次修改情境預算 T2 警告或視窗解析邏輯時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot lane, 2026-11-22 (01M801WE / 01M7V30B / 01M802A25 follow-ups)
- **Pointer**: none

### 派工模型守卫把本地代理誤判為本地座次
- **Id**: BL-0495
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 派工模型守卫判斷非 Claude 主座時，凡回環或私網的 API 端點一律視為本地座次，經本地代理轉出的 Claude 座次也被算進去，未指定模型的子代理改繼承主模型。
- **Impact**: 這類座次的子代理悄悄跑在 opus/fable 而非 sonnet，成本上升。
- **Trigger**: 下次修改派工模型守卫的本地座次判定時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot lane, 2026-11-22 (01M801WE / 01M7V30B / 01M802A25 follow-ups)
- **Pointer**: none

### hetero 沙箱套件兩例 transcript 用例在基線已紅
- **Id**: BL-0496
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 派工 hetero 沙箱套件的 transcript 與 transcript-symlink 兩例在基線提交上已經是紅的，不是本次改動引入。
- **Impact**: 這兩例修好前，套件抓不到那兩條路徑的新回歸。
- **Trigger**: 下次修改 hetero 沙箱套件的 transcript 用例時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane, 2026-11-22 (01M801WE / 01M7V30B / 01M802A25 follow-ups)
- **Pointer**: none

### 端點預探測放過以 /v1 結尾的錯誤端點
- **Id**: BL-0497
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: runner 預探測跳過以 /v1 結尾的端點，諮詢派工與審查派工的端點參數也沒有 /v1 防線，組態錯誤的端點能通過預探測。
- **Impact**: 端點配錯時預探測通過，真正呼叫時才失敗。
- **Trigger**: 下次修改 runner 預探測或派工端點參數時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot lane, 2026-11-22 (01M801WE / 01M7V30B / 01M802A25 follow-ups)
- **Pointer**: none

### CN 閘門擋下本地席位後的雲端備援，帶 pace 檔的情形沒有測試
- **Id**: BL-0498
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: CN 模型閘門把本地席位判為擋下、改送雲端席位時，若派工帶了 pace 檔，這條路徑沒有測試；共用的沙箱環境還會把閘門的判定從擋下翻成放行，讓測試重現不了擋下的情境。
- **Impact**: 閘門擋下後的 pace 選座路徑沒有回歸保護，改壞時沒有人知道。
- **Trigger**: 下次修改 CN 模型閘門或雲端備援選座邏輯時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane (reviewer 01M806DD), 2026-11-22
- **Pointer**: none

### pace 雲端備援選中的席位沒有套用該席位的工作量
- **Id**: BL-0499
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 本地原因觸發備援、改由 pace 選出雲端席位時，這條選座路徑沒有像預設的 pace 區塊那樣套用選中席位該跑的工作量（effort），兩條路徑的行為不一致。
- **Impact**: 備援改跑的座次可能用錯工作量，成本或品質與 pace 的安排不符。
- **Trigger**: 下次修改 pace 雲端備援或工作量套用邏輯時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane (reviewer 01M806DD), 2026-11-22
- **Pointer**: none

### 本地席位預探不查端點活性，跑一半斷線不轉雲端
- **Id**: BL-0500
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 挑本地席位前的預探只看就緒標記檔，不確認端點實際有回應；跑工中途端點斷線時，也沒有備援改送雲端 runner 的路徑。
- **Impact**: 本地端點中途掛掉時，該單會中斷或卡住，沒有後備路徑接住。
- **Trigger**: 下次修改本地席位預探或備援改送邏輯時
- **Trigger-Type**: event
- **Effort**: M
- **Source**: autopilot lane (01M7ZMCG / 01M7Y9PS), 2026-11-22
- **Pointer**: none

### 子代理預算不認單行的 Engine 欄位頭，lane 上限不生效
- **Id**: BL-0501
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 開工提示會登上一行式欄位頭（Engine、Role、Lane 併成一行），但子代理預算守衛只認分行寫法，遇到單行頭就讀不到 lane，該 lane 的預算上限悄悄不生效。
- **Impact**: 用單行頭開工子代理時沒有 lane 上限保護，超額不會被擋。
- **Trigger**: 下次修改子代理預算守衛或開工提示的欄位頭寫法時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot seat, 2026-11-22
- **Pointer**: none
- **Context**: 與 BL-0338（單行提示模板被守衛擋）同一家族，本列是 lane 上限靜默失靈的一面。

### fleet 的 task_result 對不上的任務號回 unknown_message
- **Id**: BL-0502
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: peer
- **Reporter**: fleet
- **Report**: 01M7R4PE
- **Reply**: none
- **Problem**: 查詢用的任務號與派工訊息的號不一致時，fleet 端的 task_result 直接回 unknown_message，拿不到那張單的結果。這是 fleet 側的問題，本列僅回報。
- **Impact**: 部分單無法以任務號對帳結果，派工端查不到回報。
- **Trigger**: fleet 端下次處理結果查詢的號對映時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: fleet 01M7R4PE 2026-11-22
- **Pointer**: none

### glm 席位工作目錄必須指向主複本，可能誤切正式複本
- **Id**: BL-0503
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: peer
- **Reporter**: hangar
- **Report**: 01M8064F
- **Reply**: none
- **Problem**: 為了共享記憶，glm 席位的工作目錄要指到主複本，這樣席位就可能誤在正式複本上切分支。建議加一道鉤子，對 glm 席位拒絕在主複本上切分支與清庫動作。
- **Impact**: 一旦誤切，host 所 pin 的正式版本會被動到，影響所有讀主複本的流程。
- **Trigger**: 下次修改 glm 席位目錄政策或主複本保護時
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PEER-REPORTED hangar 2026-11-22
- **Pointer**: none

### cursor 成功送達的單被標成認證失敗
- **Id**: BL-0504
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 派工把 cursor 引擎成功送達的單標成認證失敗（auth_failed），失敗分類標錯，實際上是成功的送達。
- **Impact**: 成功單被計入失敗分類，人會去查登入，失敗統計失真。
- **Trigger**: 下次修改派工失敗分類標記邏輯時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot lane 2026-11-22 (run hetero-1795275899-3318601-9099)
- **Pointer**: none
- **Context**: 與 BL-0441（auth_failed 誤標）同一家族，本列是 cursor 成功送達被誤標的實例。

### 經 hippo 寫目標端 backlog 會撞上寫外檢查，合併要多帶原號
- **Id**: BL-0505
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: 手用 hippo 把 backlog 列寫進目標 repo 時，會碰到目標端 pre-commit 的寫外檢查（hippo 日誌不在 worktree 裡），之後每次合併都要用原提交號做非快進合併才能過。
- **Impact**: 每次合併都多一道手工步驟，跳過就會被擋或弄壞單一寫者對帳。
- **Trigger**: 下次修改 hippo 寫入路徑或目標端寫外檢查時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot lane 2026-11-22
- **Pointer**: none

### dispatch 乾淨結束無提交時 error_category 誤標
- **Id**: BL-0506
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: dispatch 派工乾淨結束但無提交時，error_category 誤標為 auth_failed／rate_limited；應標 agent_declined 並在結果帶 agent 最後一段話。反映：本席 11-22 多次實測。
- **Impact**: 誤導除錯與重試策略，e2e 實測難以辨識 agent 主動拒絕與基礎設施失敗。
- **Trigger**: 修 dispatch 結果分類
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: self 2026-11-22
- **Pointer**: none

### land.sh 失敗時未清 land worktree
- **Id**: BL-0507
- **Status**: open
- **Since**: 2026-11-22
- **Origin**: self
- **Problem**: land.sh 落地失敗時不清 land-<label> worktree，殘留要手動 remove --force。反映：本席 11-22。
- **Impact**: 失敗後殘留 worktree 佔用磁碟並干擾後續 land 與 worktree 衛生檢查。
- **Trigger**: 修 land.sh 失敗清理
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: self 2026-11-22
- **Pointer**: none

### 派工驗收的套件跑法要遵守兩套並行上限
- **Id**: BL-0508
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: 派工收尾時自動跑的相關測試一次開很多套件，超過這台兩套上限，造成磁碟讀寫過量，被系統通報失控，只能人工用行程編號停掉。
- **Impact**: 每次派工收尾都要人工停掉，且會拖慢同機其他工作
- **Trigger**: 下次有 dispatch-hetero 派工完成時就會再發生
- **Trigger-Type**: event
- **Effort**: S
- **Source**: autopilot--claude 2026-11-24 兩次被 runaway 通報
- **Pointer**: none
- **Context**: tip-verify 呼叫 scripts/affected-suites.js --run；基線另有 12 套紅

### 基線有十二套測試套件紅，根因未查
- **Id**: BL-0509
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: develop 基線一直有十二套測試套件失敗，沒人查過根因，每次合併都要拿基線差集比對，容易誤判。
- **Impact**: 新紅會被當成舊紅放過，合併審查多一道人工比對
- **Trigger**: 任何一次要判斷新紅或舊紅時
- **Trigger-Type**: event
- **Effort**: M
- **Source**: autopilot--claude 2026-11-24 對帳
- **Pointer**: none

### 派工時不可叫沙箱引擎先抓遠端更新
- **Id**: BL-0510
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: codex 沙箱禁止連網，說明裡寫先抓遠端更新會讓它直接停手回報無事可做，連續浪費兩輪派工。派工說明的驗收也必須是它做得到的檢查。
- **Impact**: 派工白跑，額度與時間浪費
- **Trigger**: 下次寫派工說明時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot--claude 2026-11-24 對帳
- **Pointer**: none

### gateway-fill 兩支孤兒腳本要決定留或刪
- **Id**: BL-0511
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: gateway-fill 與其試跑腳本已合併但沒有任何呼叫端，是否保留未決。
- **Impact**: 留著沒人用的程式碼會增加維護與誤用
- **Trigger**: PM 裁示後
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot--claude 2026-11-24 對帳
- **Pointer**: none

### 孤兒的狀態監看行程要清掉並防再發
- **Id**: BL-0512
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: 有一個 autopilot status runs --watch 的監看行程在工作結束後仍在跑，沒人收。
- **Impact**: 長期佔用資源，也可能被誤判為失控行程
- **Trigger**: 下次發現殘留行程時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot--claude 2026-11-24 對帳
- **Pointer**: none

### 舊分支 feat/pm-replay-slice 系列要封存後刪除
- **Id**: BL-0513
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: feat/pm-replay-slice、-2、-4 三條舊分支超過三天沒有對應活單，依規定要先打封存標籤再刪。
- **Impact**: 孤兒分支累積，違反分支衛生規則
- **Trigger**: 下次整理分支時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: autopilot--claude 2026-11-24 對帳
- **Pointer**: none

### 相依剪枝是否放寬 glob 與整棵樹掃描的條件
- **Id**: BL-0514
- **Status**: open
- **Since**: 2026-11-23
- **Origin**: self
- **Problem**: 相依剪枝機制正確且保守，但目前測不出省時間。要不要放寬 glob 與整棵樹掃描這兩類的剪枝條件還沒決定。
- **Impact**: 不放寬就維持現狀，測試選取仍偏多、不省時
- **Trigger**: 要加快 affected-suites 時再議
- **Trigger-Type**: owner
- **Effort**: S
- **Source**: 單 01M7XY35R2 第二次驗證結論
- **Pointer**: none

### 不做：PM 席拆成雙席（L6），11-29 目標日取消
- **Id**: BL-0515
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 有人提議把 PM 席拆成兩個 Opus 席來降成本。三家評審都選維持單席。
- **Impact**: 雙席兩席合計只省約 3–11%，先做單席改良後邊際約 2%，還多出接線與交接成本。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：常駐接線生，也不再評 Sonnet 前台
- **Id**: BL-0516
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 有人提議加常駐接線生或把前台換成 Sonnet 來省額度。
- **Impact**: 三家評審認為收益不抵接線與品質風險，額度主因在別處（池漂移、整回合喚醒）。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：把 Q 釘到 PM 席，也不擴大部署 Z
- **Id**: BL-0517
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: Q 量的對象已退役、Z 的無上限 Stop 擋沒有真實使用。
- **Impact**: 擴大只會增加每次呼叫成本；Q 改每日小量抽樣，Z 收斂為顯式開啟。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：壓縮門檻直接設 200k，也不定時換 session
- **Id**: BL-0518
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 有人提議把壓縮門檻一次降到 200k，或固定時間換 session。
- **Impact**: 底線未降前壓縮會過密、重問率上升；門檻改依實測與防抖規則調整。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：為保暖快取製造叫醒，也不把累計數當叫醒條件
- **Id**: BL-0519
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 有人提議定時叫醒保持快取，或用累計量決定是否叫醒。
- **Impact**: 叫醒本身就是整回合成本；累計數會讓同一件事反覆觸發。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：重啟分類器處理收件殘餘
- **Id**: BL-0520
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 收件殘餘有人想再開分類器處理。
- **Impact**: 三家評審一致不建；殘餘改由服務端收斂成 courier 一套規則。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：三家 panel 當每個設計問題的預設
- **Id**: BL-0521
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: 每個設計問題都叫三家評審，額度成本高。
- **Impact**: 只用在難回頭的方向性決定，並記每次額度成本。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### 不做：因操作員即時反應在同一小時改設計語意
- **Id**: BL-0522
- **Status**: open
- **Since**: 2026-11-24
- **Origin**: self
- **Problem**: P0 一小時內設計語意改了三版，工程反覆。
- **Impact**: 改語意先寫回單、等證據再動，否則已併的東西又被推翻。
- **Trigger**: 不做：PM 裁定 ledger 29b4b76d，之後被重提時先看這列
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 29b4b76d；三家評審合成 056407312
- **Pointer**: evidence/2026-11-24-pm-mech-judgment/synthesis.md

### GLM reviewer 資格考未過，下次 GLM 版本更新時再考
- **Id**: BL-0523
- **Status**: open
- **Since**: 2026-11-25
- **Origin**: self
- **Problem**: GLM-5.3／5.4 reviewer 科（思考關、T1 主機宣告、/v1/messages）都是 degraded、evaluation_passed=false：known-bad 漏抓（oracle 拒 01、02、07、17、20）、輸出非 {verdict,findings} 格式、witness call 超出 case domain、mutation control 失敗。
- **Impact**: GLM 不能當 reviewer 席；verification_author 科已過，只用於白名單 T0／T1 內容，不受影響。
- **Trigger**: GLM 出新版本（5.5 以上）或雲端開放思考開的協定時重考，用 ~/.tmp/glm-qual 的 cell 腳本與 QRP_CN_WORK_TIER=T1 宣告（題庫 leak-scan 0 命中）
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 01M89NZGZZ（單 01M83BNDZB）；第 5 輪結果見單留言
- **Pointer**: evidence/2026-11-25-glm-qualify-r5/README.md

### dispatch-review 判決 JSON 沒記審的是哪個版本
- **Id**: BL-0524
- **Status**: open
- **Since**: 2026-11-26
- **Origin**: peer
- **Reporter**: cookys/twgs-revival-twgs-dev/twgameproject--claude
- **Report**: 01M8B5X08Z3VJ54SA8M536R0XG
- **Reply**: none
- **Problem**: dispatch-review.sh 判決 JSON 沒有 reviewed_sha／range，判決檔無法單獨證明審的是哪一版。建議加 reviewed_sha，可加 range 與 diff sha16；輸出讀者集合封閉（review-result schema），要一起改。
- **Impact**: 消費端做舉證時只能另外在附錄補寫基準 sha。
- **Trigger**: 下次改 dispatch-review 輸出欄位，或消費端要靠判決檔舉證時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁定 01M8B5SZ 記 BL；對方 BL-0096（develop 9e28791ce）
- **Pointer**: none

### known-flaky：62 組首跑紅、重跑綠
- **Id**: BL-0525
- **Status**: open
- **Since**: 2026-11-27
- **Origin**: self
- **Problem**: 合併後大集合首跑紅、單組重跑綠的 62 組套件；版本與併發兩次不同，尚未分清是負載還是真不穩定。
- **Impact**: 假紅會蓋掉真正的新紅，合併後套件跑不完也判不了。
- **Trigger**: next full-suite run
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: post-merge suite 2026-11-27
- **Pointer**: project/backlog/known-flaky-2026-11-27.md

### develop 基準點 121 組測試仍紅，dispatch-hetero 一族落後 pin-reason 閘
- **Id**: BL-0526
- **Status**: open
- **Since**: 2026-11-27
- **Origin**: self
- **Problem**: 2026-11-27 乾淨環境重跑 128 組紅燈，121 組仍紅；帶單號環境重跑 Fleet-Task／pin-reason／pace 三群 29 支仍全紅，主因測試 fixture 沒帶 --pin-reason，其餘為 pace 預設引擎改動與 detach／watchdog 55 秒無結果；約 80 支無簽名尚未去偽
- **Impact**: 全套件綠燈不可信，真的新增紅燈會淹沒在 121 支既存紅裡
- **Trigger**: 任何人要信賴全套件綠燈之前，或下一次 dispatch-hetero 改動
- **Trigger-Type**: event
- **Effort**: M
- **Source**: project/backlog/base-red-121-2026-11-27.md
- **Pointer**: project/backlog/base-red-121-2026-11-27.md

### sudo_private_ns 路徑的 e2e 覆蓋
- **Id**: BL-0527
- **Status**: open
- **Since**: 2026-11-27
- **Origin**: self
- **Problem**: 多支套件改用 WORKER_MOUNT_FORCE_MODE=no_root，PM 席不再走 sudo_private_ns 正式路徑，只剩 worker-busy-sudo-wrapper 一支在守。
- **Impact**: sudo_private_ns 路徑的 env 清除與 commit-quiet 這類回歸，下次改 rail 時可能無測試察覺。
- **Trigger**: 任何改動 dispatch-hetero 的 run_worker 或 worker-containment 前
- **Trigger-Type**: ready
- **Effort**: M
- **Source**: Fleet-Task 01M88GP63J9GTMXM23MNW5HSRK PM 席提醒
- **Pointer**: none
- **Context**: fix cd64de2f1 3fcfdf5cf dbc40854b a18358c2b

### parked: operator-console D11 拆解席
- **Id**: BL-0528
- **Status**: open
- **Since**: 2026-11-28
- **Origin**: self
- **Problem**: D11（規模 M，PM 01M7DKWK 子工單 01M7DNTZEG） 未開工，PM 取消單並要求停放；原計畫出處 operator-console D11 拆解席。
- **Impact**: 不做則 operator-console 該段缺口持續，無人在等；狀態 parked。
- **Trigger**: fleet D15 收尾後重評是否要做
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 裁定 01M8GSWJJ6A2（2026-11-28）
- **Pointer**: none

### parked: operator-console D5 配置程式與租約表
- **Id**: BL-0529
- **Status**: open
- **Since**: 2026-11-28
- **Origin**: self
- **Problem**: D5（規模 L，PM 01M7DKWK 子工單 01M7DNTZEV） 未開工，PM 取消單並要求停放；原計畫出處 operator-console D5 配置程式與租約表。
- **Impact**: 不做則 operator-console 該段缺口持續，無人在等；狀態 parked。
- **Trigger**: fleet D15 收尾後重評是否要做
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 裁定 01M8GSWJJ6A2（2026-11-28）
- **Pointer**: none

### operator-quote-source-guard 只看有沒有來源 id，不驗證該 id 是否真的存在
- **Id**: BL-0530
- **Status**: open
- **Since**: 2026-11-29
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M8KBPKG5YXSVGPZA05DCY0J8
- **Reply**: none
- **Problem**: 訊息引述操作員時，只要附上形似 message id 或 d-id 的字串就放行，不查該 id 是否存在、是否出自操作員。
- **Impact**: 模型可以連同引文一起捏造來源 id 通過守門，收訊方仍可能把假的操作員原話轉給操作員。
- **Trigger**: 出現一次附假 id 的引述，或下次修改 operator-quote-source-guard 時
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PEER-REPORTED cookys/aimax395/pm--claude 2026-11-29
- **Pointer**: none

### lane-misroute-guard 把其他 lane 的事實問題也當成誤派提示
- **Id**: BL-0531
- **Status**: open
- **Since**: 2026-11-29
- **Origin**: self
- **Problem**: codeforge 向本席詢問事實的 dispatch 也觸發誤派提示；提示原意只針對 PM 派錯 lane 的單。
- **Impact**: 席位可能拒收合法的事實問題，或習慣性忽略誤派提示。
- **Trigger**: 下次修改 lane-misroute-guard，或再出現一次誤報時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: SELF-OBSERVED autopilot lane 2026-11-29
- **Pointer**: none

### run manifest 加 brief_header 欄位（解析 brief 首行 Engine/Role/Lane/Size/Used-by）
- **Id**: BL-0532
- **Status**: open
- **Since**: 2026-11-29
- **Origin**: self
- **Problem**: rail manifest 沒記 brief 首行，事後無法依 Size/Used-by 統計派工。只加欄位，不改既有欄位。
- **Impact**: manifest 讀回即可統計各 lane 的派工 Size 與 Used-by；欄位純增，舊讀者不受影響。
- **Trigger**: ready
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: fleet 單 01M8KSCBW3YW2C4RMPA9QQFC3Y（gpu-lead 轉 PM 同意）
- **Pointer**: none

### verifier-calibration receipt 會因 grader 套件版本漂移而過期
- **Id**: BL-0535
- **Status**: open
- **Since**: 2026-11-29
- **Origin**: peer
- **Reporter**: pm--claude
- **Report**: 01M8M9G4JX6WDGHW5B22JSH665
- **Reply**: 2026-11-30 01M8M9G4JX6WDGHW5B22JSH665
- **Problem**: run-swe-personal.py 要求本機 grader 指紋有 verifier-calibration receipt；grader 的 python 套件（openai 3.60→3.57）一變，指紋就變，既有 receipt 失效，harness 拒跑，只能用 --no-verifier-calibration 讓紀錄變成 official_score_eligible=false。
- **Impact**: 每次套件漂移都擋正式或重跑的評測；繞過後紀錄不能算正式分。
- **Trigger**: next harness run on cookys-aimax395 that hits the no-verifier-calibration-receipt refusal, or the next grader dependency bump
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM ruling on task 01M8M617PB (GLM-5.4 rerun), 2026-11-30
- **Pointer**: none

### .hippo 紀錄把操作員主機名寫進內容的源頭未消毒
- **Id**: BL-0536
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: peer
- **Reporter**: pm
- **Report**: 01M8N1H2NVBXZC4XNSKAX5N1FF
- **Reply**: none
- **Problem**: hippo 寫入操作紀錄時把操作員的主機名一併寫進紀錄內容，源頭沒有消毒，使公開 repo 的洩漏掃描每次都要替這些紀錄檔逐檔補豁免。
- **Impact**: 每次 push 都要為新增紀錄補洩漏豁免，已公開內容只能改寫歷史才撤得回。
- **Trigger**: 下次改動 hippo 紀錄寫入或來源欄位時一併處理
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 裁決 01M8N1H2NVBXZC4XNSKAX5N1FF 2026-11-30
- **Pointer**: none

### wide(v5) 待決面的按鍵模型與提示未跟上 B120
- **Id**: BL-0537
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: self
- **Problem**: console v5 wide band 為 opt-in（env AUTOPILOT_LIVE_V5=1，幾何以 209x49 實測；mods/live/wide/decide.ts、tree.tsx），自有按鍵表與提示行；B120 只改 v7.4 frame，該面仍教舊鍵 p/n/s/y/x，新鍵模型缺席。
- **Impact**: 操作員席若開 v5，待決頁看到舊按鍵提示、新鍵模型不生效；未開則暫無可見影響，但設計稿範圍未写明 wide 面取捨。
- **Trigger**: PM 確認操作員席 AUTOPILOT_LIVE_V5 開關後：開則補齊 wide 面 HINT 與 hotkey（比照 B120 鍵表），關則在 b120 設計稿標明 wide 面不在範圍
- **Trigger-Type**: event
- **Effort**: S
- **Source**: reviewer MUST-FIX 01M8MD4T416EAYN7VT6PVCC9KX 2026-11-30
- **Pointer**: none

### 席位啟動時預載常用 deferred 工具（ToolSearch、fleet MCP），免每次手動載入
- **Id**: BL-0539
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M8P90E5G97G3D86EXZH2K8XE
- **Reply**: none
- **Problem**: c01 單只交了目錄半（bash-workdir-prefix）。工具半（每個新 session 手動 ToolSearch 載入 fleet MCP 等 deferred 工具）repo 內無任何 hook／腳本處理，grep ToolSearch 於 hooks／scripts 只命中測試檔。
- **Impact**: 每個新席位 session 仍要手動載入 fleet 工具才能回報；漏載會用錯的 shell fleet CLI（回覆落進無人讀的 inbox）。
- **Trigger**: PM 確認範圍一行後開工；工具載入點要先查 SessionStart hook 能否預載 deferred 工具
- **Trigger-Type**: event
- **Effort**: S
- **Source**: PM 01M8P90E5G（c01 單 01M8MW4ADW 標題的工具半，未做）
- **Pointer**: none

### main 落後 develop，補合 main（無已知讀者）
- **Id**: BL-0540
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M8P934Q3SWCYT6K4WYP6MD4J
- **Reply**: none
- **Problem**: origin/main 停在 2.34.9，落後 develop 約 8576 個 commit（develop 為 3.0.0-alpha.14）。無已知讀者：GitHub 預設分支是 develop，live 釘 develop sha。PM 裁定現在不合 main。cd 前綴 hook 的 24 小時量測不依賴 main，688ac522 已在 live，今天起量。
- **Impact**: main 與 live 脫節；目前沒有已知讀者，合併不會改變任何人用到的東西。
- **Trigger**: 下一次發版前完整套件跑完、拿到真實紅清單後由 PM 提；不等 cd 次數量測
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 裁定 01M8P934Q3（取代 BL-0538）
- **Pointer**: none

### cn-cli-outbound-guard 把 commit message 裡的 kimi 字樣當外送而擋整條指令
- **Id**: BL-0542
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: peer
- **Reporter**: cookys/cuda/game-lead--claude
- **Report**: 01M8PFCT7FKG4BZTM84QAR623R
- **Reply**: 2026-11-30 01M8PFCT7FKG4BZTM84QAR623R
- **Problem**: 遊戲組在 git commit 的訊息裡只是寫到 kimi 這個詞，整條指令就被擋，理由是會把主機事實送給中國供應商。實際上沒有任何呼叫或外送。
- **Impact**: 誤擋讓正常的提交和紀錄指令失敗，使用者要改寫訊息繞過，浪費時間，也讓人不信這道守門。
- **Trigger**: 下次排守門修正時：只對實際執行的 argv 找 kimi／moonshot 程式，引號字串與 heredoc 的敘事提及不擋
- **Trigger-Type**: event
- **Effort**: S
- **Source**: game-lead fyi 01M8PFCT7F（ledger372）
- **Pointer**: none

### noncq 佇列空時沒人自動從 backlog 挑可外包的列，靠人手動挑
- **Id**: BL-0543
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M8PT994S6YR6DEJZPM5BPQXA
- **Reply**: 2026-12-01 01M8PT994S6YR6DEJZPM5BPQXA
- **Problem**: 額度池閒置通知只說去找標了 noncq-ok 的列，但 backlog 沒有這個欄位，也沒人標。每次都要人手動挑列、排進佇列。drain 另看 capacity 的 pace 檔，agyclaude 那列是 stale 不合格，通知卻說閒置 100%，判斷不一致。
- **Impact**: 閒置額度整週浪費，要 PM 親自點名才有人挑；挑列沒有統一標準，容易挑到私有線或需要 shell 的工作。
- **Trigger**: 下一次 noncq-empty 通知前：補一支腳本掃各 lane 的 backlog，挑出非私有、免 shell、只讀可完成的列寫進佇列並回報，並對齊 pace 判斷
- **Trigger-Type**: event
- **Effort**: M
- **Source**: PM 單 01M8PT994S（noncq-empty 通知 01M8PT70VW）
- **Pointer**: none

### model×role 重派報告（mechanical-reroute-report）七日帳結論
- **Id**: BL-0544
- **Status**: open
- **Since**: 2026-11-30
- **Origin**: self
- **Problem**: 要用 mechanical-reroute-report.js 與 ticket-usage.jsonl 出 model×role 結論給 PM；預設維持 warn。開工條件：七日帳於 2026-12-02 滿期。
- **Impact**: 不出結論則機械單重派規則沒有依據，只能維持 warn、無法升級。
- **Trigger**: 2026-12-02 七日帳 ticket-usage.jsonl 滿七天後跑 mechanical-reroute-report.js
- **Trigger-Type**: ready
- **Effort**: S
- **Source**: fleet task 01M88X4V7XCCS7XX1YA4GX59X8
- **Pointer**: none

### dispatch-author --runner 在執行沒有發生時仍 exit 0
- **Id**: BL-0545
- **Status**: open
- **Since**: 2026-12-01
- **Origin**: peer
- **Reporter**: cookys/4124gs-seats-twgame/fleet--claude
- **Report**: 01M8S5JSMXY8B35AGS1YR0G29K
- **Reply**: none
- **Problem**: 派工審查腳本在沒有真正執行（前置條件被拒）時，仍以成功碼結束；只有讀輸出檔才知道沒有產出審查。PM 因此把它轉述成「已跑完」。
- **Impact**: 凡是檢查退出碼的腳本、列車與 PM 轉述，都會把被拒絕或根本沒起跑的執行當成成功。
- **Trigger**: ready: 可直接開工
- **Trigger-Type**: ready
- **Effort**: XS
- **Source**: PM 2026-12-01 跑 dispatch-author --runner codex 未帶 Fleet-Task
- **Pointer**: none
- **Context**: 修法：status 不是 ok 一律非零（precondition_failed 用 2）並在 stderr 印判定，加測試斷言 rc 非零

### open-decision.js 的 --help 回 rc=2
- **Id**: BL-0546
- **Status**: open
- **Since**: 2026-12-02
- **Origin**: peer
- **Reporter**: cookys/cookys-ctl/pm--claude
- **Report**: 01M8V5RJ1HYW0NP8RXBM9Q7VEZ
- **Reply**: none
- **Problem**: open-decision.js 不認 --help：印出 usage 但 rc=2，換版讀回條件若寫 rc=0 會誤判失敗。
- **Impact**: 以 rc 判定腳本可用性的檢查會誤判。
- **Trigger**: 下次改 open-decision.js 參數解析時
- **Trigger-Type**: event
- **Effort**: XS
- **Source**: PM 01M8V5RJ1H
- **Pointer**: none

### M6 閘接受 PM 裁定 msg id 當 Plan 來源(需 courier attested from=PM)
- **Id**: BL-0547
- **Status**: open
- **Since**: 2026-12-02
- **Origin**: peer
- **Reporter**: cookys/aimax395/pm--claude
- **Report**: 01M8VQVW1DJ3C4KZFRXBTV18ZZ
- **Reply**: none
- **Problem**: PM 裁定 msg id 目前不能當 M6 閘的 Plan 來源
- **Impact**: PM 裁定無法直接過 M6 閘，需另開計畫
- **Trigger**: 2026-12-04 目標日
- **Trigger-Type**: date:2026-12-04
- **Effort**: XS
- **Source**: 01M8VQVW1DJ3C4KZFRXBTV18ZZ
- **Pointer**: none

### seed-claude-config --sweep 被 claude-home-read-guard 擋下
- **Id**: BL-0548
- **Status**: open
- **Since**: 2026-12-02
- **Origin**: peer
- **Reporter**: cookys/cookys-ctl/pm--claude
- **Report**: 01M8VVWYQMQH6284EZASXAT6BE
- **Reply**: none
- **Problem**: 只列名稱的 --sweep 也被守門擋住，PM 與各席都無法核實 SEED_LEFTOVER
- **Impact**: patrol 報殘留憑證副本時只能手動 find
- **Trigger**: 2026-12-05 目標日
- **Trigger-Type**: date:2026-12-05
- **Effort**: S
- **Source**: PM 回覆
- **Pointer**: none

### dispatch-panel 的 codex 席逾時仍留不到原文
- **Id**: BL-0549
- **Status**: open
- **Since**: 2026-12-02
- **Origin**: self
- **Problem**: dispatch-author.sh 寫完起始 manifest 後才把 codex 的原始輸出換檔,panel 逾時時讀到舊路徑;DISPATCH_QUIET 下起始行不印也留不到
- **Impact**: codex 席逾時看不到半成品原文
- **Trigger**: 2026-12-09
- **Trigger-Type**: date:2026-12-09
- **Effort**: XS
- **Source**: 01M8VNHEEEMTK10SN3KTMTR22W 實作手讀碼回報,未實跑
- **Pointer**: none
