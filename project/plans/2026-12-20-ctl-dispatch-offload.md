# Plan — ctl dispatch offload：worktree 與 runner 在建置主機執行

> Status: active / Owner: planner lane（autopilot--claude） / Branch: lane/ctlbuild-plan / Frame: plan-first, M
>
> Fleet-Task: 01MA8BP95HTRAZFBRT3WK4MJRN。本文是待審計畫，不代表機制已實作或試跑。

## 0. Context / thesis — 現況

### worktree 在哪裡被決定

`scripts/dispatch-hetero.sh`（14,698 行）是單一 rail，worktree 隔離硬編碼（hetero-dispatch 不變量 1：無 flag 可在主 checkout 執行）。新 worktree 的放置決定在 `dispatch-hetero.sh:9420-9440`：呼叫 `resolve-repo-placement.js worktree --prefix hetero --slug <branch> --from <repo root>`，答案是 `<main checkout>/.claude/worktrees/hetero-<…>`；注意 `resolve-repo-placement.js` 檔案頭明言正常路徑會先 `mkdir -p <main>/.claude/worktrees`——連「解析」這一步就會在呼叫端主機上建目錄。可覆蓋：`--worktree-parent`（parse 於 5305）；local runner 用 `lib/local-sandbox-parent.js`（6769-6771）；`--sandbox bwrap` 強制放在任何 repo 之外（9443-9447）。scratch/tmp 走 fast-root（`AUTOPILOT_FAST_ROOT`，else `~/.config/autopilot/fast-root`）→ /tmp（1052-1063）。在此之前的 `lib/disk-guard.js check` 可在磁碟餘量不足時拒開 worktree（<20%，或 ≥500 GiB 磁碟需 100 GiB 空餘）——_ctl 根分割區 81% 時擋掉 hangar 派工的就是這個閘門_。

### runner 在哪裡被決定

預設 `--runner auto`（1005）：pool/pacing 挑引擎（hetero-dispatch.md § Pace-aware engine choice、`resolve-dispatch.sh`）；implementer 預設在 pacing 後落到 local runner（cc-shim）（5890、5962 `LOCAL_RUNNER=1`）。引擎二進位、憑證（一次性 config dir，只 seed `.credentials.json`，hetero-dispatch 紅線）與 endpoint 全在**呼叫端主機**——runner 跟著 `dispatch-hetero.sh` 執行位置走。

### ctl 如何被辨識（有無既有 host 角色設定）

席位位址 `ns/courier/member` 由 env `FLEET_ADDRESS` / `AUTOPILOT_FLEET_ADDRESS` 派生（`scripts/lib/seat-addr.js` `ownAddr()`）；ctl 席位的 courier 段是 `cookys-ctl`（例：`cookys/cookys-ctl/pm--claude`，`gate-count-host.sh:8`）。**repo 內沒有既有的 host 角色設定**。最接近的慣例是 `dispatch.engine_exclude`（config-keys.json:4003）：「a host without the engine excludes it here in its own operator config, never in the repo (no hostname is compared)」——主機在自己的 operator config 自我宣告，程式碼從不比較主機名。`FLEET_TRAIN_BUILD_HOST` 在 **repo 內零使用**（全檔型 grep 零命中）：它是 operator 環境變數，尚未被 repo 接線；本計畫把它接進來。

### 既有可複用原語

- `--repo-root` fetch-back：`sync_branch_to_repo_root()`（14164-14200）非 force 把 committed candidate branch fetch 回消費 repo，JSON 欄位 `repo_root_branch`；注意它只准許 `file` transport（14186-14189）——跨主機要走 origin，是本計畫新增的一小段 fetch 路徑。
- 結果 JSON 契約（420-440）：`status / branch / commit / files_changed / insertions / deletions / …` 是穩定形狀。
- closeout hook 把終端行 `[dispatch:<role>] <run_id> <status> sha=<sha|-> log=<path|->` 寫回 fleet task（`lib/fleet-task.js` `dispatchEnding`）。
- `fleet watch`（`skills/fleet-usage/SKILL.md`）是 repo 唯一認可的等待（how-we-work：不輪詢）；`fleet upload`/`fetch` 承接大附件。
- 建置主機有 fleet 席位（`ns/buildhost-seats/…`，local-dispatch-board.test.js:985），lane 已遷 buildhost team-dev（2026-12-13 sweep 單 01M9B4W99TF602WV6WQR8C65B7 記錄）；`lib/big-tmp.js:3` 記錄建置主機根分割區小、平行 suite 會灌滿——容量紀律已在那台主機。
- `scripts/` 內零 ssh 使用（ssh 只出现在 account-env 對引擎帳號的 passthrough）。

### 方案比較與選擇

- **A — ssh 轉送**：ctl `ssh $FLEET_TRAIN_BUILD_HOST` 跑同一 rail、把結果 JSON 串回。**否決**：(1) 新開 ctl→建置主機 的 ssh/憑證通道，撞紅線（憑證不傳、一次性 config dir 要在建置主機本地建）；(2) 繞過 fleet task 記錄（工作狀態只記在 fleet task）與建置主機自身的 disk-guard / engine-exclude / big-tmp；(3) ctl 對遠端 worktree 失去能見度，`reap-dispatch-worktrees.sh` 與 residue sweep 只覆蓋本機；(4) 綁定建置主機的 checkout/引擎佈局（path coupling）。
- **B — 交給建置主機的 courier/lane（採用）**：呼叫端是控制主機時，ctl 建一張指向建置主機 dispatch-lane 席位的 fleet task，載入結構化 dispatch payload（六元素 brief、branch、base、runner/model/effort、timeouts、scale budget）；建置主機 lane 在本地跑同一 rail（自己的 worktree、引擎、一次性 config、disk-guard）；`status=committed` 時把 candidate branch 非 force push 到 origin（執行端唯一新增步驟，且必须在 closeout 終端行之前）；ctl 以 `fleet watch` 等終端 `[dispatch:…]` 行（上界＝local run 會有之 contract wall）、`git fetch origin <branch>`、**本地重推** commit sha 與 diff stats（不變量 2：verify by artifacts, never by self-report；ADR-0001）、輸出標準結果 JSON＋附加 `offload` provenance 區塊。
- **選 B 的理由**：(a) fleet task＝單一工作記錄、`fleet watch`＝唯一認可等待（不輪詢、不 session 排程）；(b) 執行端閘門（disk-guard / engine-exclude / big-tmp）落在執行主機上——offload 必須保住這些紀律，A 全繞過；(c) 不新開憑證通道；(d) 建置主機已有席位＋lane，不需要在那台加新 runtime；(e) 裁決與合併權限留在 ctl 的 depth-0（不變量 3）——offload 只搬執行，不搬判斷。
- **互斥/拒單清單**：`--sandbox bwrap`（要本機 worktree）、`--reuse-worktree`（本地 retention lease）、`--keep-worktree`（本地 lease）與 offload 互斥，撞了就帶明確理由拒絕。target 已設但送出時不可達 → 以 `offload_target_unavailable` 拒絕，**絕不靜默 fallback 回本機**（fallback 就是重演 81% 磁碟事故）。
- **不寫死主機名**：角色宣告＝「本機設了 `FLEET_TRAIN_BUILD_HOST`（或 operator config `dispatch.train_build_host`）」；值＝建置主機 dispatch-lane 席位的完整位址 `ns/courier/member`。解析次序 env > operator config > 未設（同 `gate_prune.owner_seats` 的 env 優先模式，config-keys.json:10499）。值格式非法（非三段）＝hard error，絕不視為未設（engine_exclude 先例：malformed = hard error，never silently ignored）。

## 1. Problem

ctl 席派工時 worktree＋runner 落在 ctl 本機執行：根分割區 81%、disk-guard 已擋派工。目標：把執行搬到建置主機，同時保住 repo 紀律——單一工作記錄、認可等待、執行端閘門、獨立重推驗收、非 ctl 呼叫端行為零改變。

## 2. OKR / KRs

- **O**：控制主機可以派出完整 hetero run，本機零磁碟/引擎足跡。
- **KR1**：target 已設的主機上，一次 dispatch-hetero 在本機不新增任何 worktree、scratch、branch（驗收 §5 負對照 A）；target 未設的主機行為 byte-equivalent（負對照 B）。
- **KR2**：每次 offloaded run 有 fleet task 終端記錄，等待只用 `fleet watch`；輪詢次數為 0。
- **KR3**：結果 JSON 向後相容——既有欄位不動，只新增 `offload` 附加區塊。

## 2.5 Global Constraints（copied verbatim into every dispatch）

- Node ≥ 20.10；新 js 只用 built-ins。
- 程式碼不比較主機名：host 角色與建置主機只從 env `FLEET_TRAIN_BUILD_HOST` / operator config `dispatch.train_build_host` 讀（engine_exclude 先例——主機在自己的 config 自我宣告）。
- offload 決策點早於一切本地副作用：不 `mktemp`、不建 scratch、不呼叫 `resolve-repo-placement.js`（它一跑就 `mkdir -p .claude/worktrees`）、不建 branch、不起 runner。
- 結果 JSON 契約凍結：既有欄位不刪不改名；只新增 `offload` 附加區塊。
- 等待只用 `fleet watch`（上界＝contract wall）；不輪詢、不 sleep 迴圈、不 session 排程。
- 不新開憑證通道：`~/.claude`、ssh key、endpoint token 一律不跨主機；建置主機用自己的 disposable config dir。
- branch 傳輸只走 origin 的單一支非 force push/fetch；遠端同支已存在且分叉＝fail closed。
- ctl 對 fetch 回來的 branch 本地重推 commit sha 與 diff stats；不信遠端 receipt 的數字。
- target 值非法＝hard error（拒絕），絕不視為未設。

## 2.6 Change-policy decisions

- **Compatibility impact**: `internal-only`——opt-in env/config；未設＝現行行為完全不變；結果 JSON 只新增附加 `offload` 區塊。無公開 consumer 契約變動（scratch/managed-run receipt 不動）。
- **Dependency decision**: `existing`——`fleet` 二進位（`FLEET_BIN`/PATH）、git、Node built-ins 皆為既有；platform/stdlib 已覆蓋全部需求，不引入新依賴。

## 3. File-structure map

| 檔案 | 動作 | 職責 |
|---|---|---|
| `scripts/lib/offload-target.js` | 新增 | 解析 offload target 席位：env `FLEET_TRAIN_BUILD_HOST` > config `dispatch.train_build_host` > null；值非 `ns/courier/member` 三段＝hard error（exit 2）。無其他副作用。 |
| `scripts/lib/offload-target.test.js` | 新增 | resolver 獨立測試（env 優先 / config 備援 / 未設→null / 非法→hard error / 全程無主機名）。 |
| `scripts/lib/config-keys.json` | 改 | 新 key `dispatch.train_build_host`（group `dispatch`、audience `user`、`relates: ["FLEET_TRAIN_BUILD_HOST"]`、doc 指向 settings-reference）。 |
| `scripts/dispatch-hetero.sh` | 改 | (a) 早期 offload 分支，位置在 worktree 放置（~9420）**之前**：payload 建構 → `fleet task` 送出 → `fleet watch` 等終端行 → 由 origin fetch branch → 本地重推 → 標準 JSON＋`offload` 區塊；(b) 新 flag `--publish-branch <remote>`：`status=committed` 後、closeout 終端行**之前**，非 force push 該支 branch 到 `<remote>`；push 失敗＝refused receipt，絕不報 committed。 |
| `scripts/dispatch-hetero-offload.test.js` | 新增 | stub `FLEET_BIN`（樣式：ticket-run-completion-gates.test.js:185）＋本地 bare repo 當 origin：happy path、JSON 形狀、push-before-receipt 次序、大 brief 走 `fleet upload`。 |
| `docs/scripts-inventory.md` | 改 | offload-target.js 索引行（what/when/contract pointer）。 |
| `docs/dev/scripts-index.md` | 改 | 把 `lib/offload-target.js` 加進對應群組（check-claude-md-inventory 強制）。 |
| `docs/guide/settings-reference.md` | 改 | `dispatch.train_build_host` 說明行（check-config-docs）。 |
| `references/hetero-dispatch.md` | 改 | § Offload to the build host：機制、拒單清單、`offload` provenance 區塊、`--publish-branch`。 |
| `CHANGELOG.md` | 改 | Unreleased 一行。 |
| `project/projects/INDEX.md` | 改 | 本計畫 Step-0 登記行。 |

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | node --test scripts/lib/offload-target.test.js | no | offload target resolver 與 config key（零行為改變） |
| P2 | M | P1 | node --test scripts/dispatch-hetero-offload.test.js | no | offload rail：早期決策、task 送出、fleet watch、fetch-back、--publish-branch |
| P3 | S | P2 | node --test scripts/dispatch-hetero-offload.test.js scripts/dispatch-hetero-repo-root-branch.test.js scripts/dispatch-hetero-lane.test.js | no | 負對照與 fail-closed 回歸（本機路徑照舊、拒單、互斥） |
| P4 | XS | P3 | node scripts/check-claude-md-inventory.js && node scripts/check-config-docs.js | no | 文件與接線（inventory、index、settings-reference、hetero-dispatch、CHANGELOG） |
<!-- /phases -->

每片可獨立合：P1 出貨的是「有測試、無呼叫者」的 resolver（P2 接線；明說，不是關卡）；P2 受 env 門控且預設關——既有呼叫端零 diff；P3 釘住行為（測試＋scripts/CLAUDE.md 要求的 red-before-green 負對照）；P4 純文件。

## 5. Test / validation

**script-gated（隨片，沙箱 HOME／暫存目錄；測試不碰 live 設定、狀態或憑證）：**

1. P1：resolver 單元測試（env 優先 / config 備援 / 未設→null / 非法→hard error / 三段格式驗證）。
2. P2：`dispatch-hetero-offload.test.js`——(a) happy path：target 已設 → stub fleet 收到含预期 payload 欄位的 task，呼叫端 `.claude/worktrees` 無新增目錄、無本地 scratch，bare origin 可 fetch 到該 branch，輸出 JSON 全數既有欄位＋`offload` 區塊；(b) 次序：closeout 終端行只在 push 成功後發出（stub 記錄呼叫順序斷言）；(c) 大 brief：payload 帶 `fleet upload` artifact id，不是被截斷的文字。
3. P3 負對照（刻意弄紅再轉綠）：(a) **非 ctl 呼叫端**（env 未設）：同一 dispatch → 本機 `.claude/worktrees` 照舊建 worktree、JSON 形狀不變（既有 dispatch-hetero 套件全綠＝回歸）；(b) target 已設＋stub fleet 不可達 → 非零 exit、`offload_target_unavailable`、無 worktree、無本機 fallback；(c) origin 同支已存在且分叉 → 執行端拒 push（非 force），ctl 收到 refused receipt；(d) target 已設＋`--sandbox bwrap` / `--reuse-worktree` → 帶明確理由拒絕。
4. P4：`check-claude-md-inventory.js`、`check-config-docs.js` 綠。

**operator-gated live 驗收（合併後、PM go；本單的驗收）：**

- 從 ctl（已設 `FLEET_TRAIN_BUILD_HOST`）跑一次真實 `dispatch-hetero.sh`：(a) ctl 的 `git worktree list` 前後無差（`.claude/worktrees` 無新增目錄）；(b) 建置主機 `git worktree list` 看得到 lane worktree；(c) ctl 結果 JSON 帶 `offload` 區塊、branch 本地 fetchable；(d) ctl 上 disk-guard 不再擋這條路徑（執行主機磁碟壓力時仍由該主機的 disk-guard 拒絕——fail closed）。
- 反向探针（閘門紀律）：ctl 上把 target 指到不可達席位再跑一次，確認 P3(b) 的拒單在 live 生效一次。

## 6. Risks + inversion

- **target 不可達時靜默 fallback 回本機**——保證重演 81% 事故。反向：P3(b) 釘死拒單是唯一路徑。
- **receipt 次序錯**：closeout 終端行先於 push 落地 → ctl fetch 到不存在的 branch 卻收到 committed。緩解：push 在終端行前；P2 測試 (b) 用 stub 斷言順序。
- **brief 超 task 本體上限**：截斷＝破壞「contract is the prompt」（不變量 4）。緩解：`fleet upload` artifact id；P2 測試 (c)。
- **offload 分支接太晚**：若接在 worktree 放置（~9420）之後，ctl 照寫 worktree，live 驗收 (a) 變紅。P2 驗收直接斷言 `.claude/worktrees` 無新增；決策點在第一次 `resolve-repo-placement.js` 呼叫之前。
- **兩台主機都設 target**（建置主機又 offload 回 ctl）：ping-pong。程式碼不偵測（不比較主機名）；靠 operator 約束「只有控制主機設 env/config」，寫進 §7 與文件。
- **建置主機 origin 權限不同**：push 失敗＝refused receipt，ctl 如實上報。可接受（fail closed）。
- **ctl 先逾時**：遠端 run 在其自身限制內繼續，residue 由建置主機自己的 reap 收拾；ctl 非零 exit、stderr 帶 task id 供 operator 追（ctl 永不 reap 它看不到的遠端 worktree）。

## 7. Out of scope

- hangar/seat env 設定：`FLEET_TRAIN_BUILD_HOST` 在 ctl 上由 operator 設定（文件化，不在本 repo）。
- 多建置主機 load balance、failover、換機重試（單一 target；fail closed）。
- 方案 A（ssh 轉送）——否決，不實作。
- 建置主機 lane intake 改動：若既有 intake 無法直接吃結構化 payload，intake adapter 是承接單（§8 Q3），不是本計畫。
- 裁決與合併權限：留在 ctl 的 depth-0（不變量 3）；offload 只搬執行。
- 操作約束（非 code）：只有控制主機設 target；建置主機的 operator config 不得設。

## 8. Open questions

1. ctl 上 `FLEET_TRAIN_BUILD_HOST` 的值＝哪個建置主機席位（`ns/buildhost-seats/…`）？— operator/PM 確認。
2. branch 傳輸 ref：`refs/heads/<branch>`（計畫預設）vs 專用 `refs/hetero/<branch>` namespace？— PM/operator 裁。
3. 建置主機 lane intake 若需結構化 payload adapter：承接於本單，還是另開單？

## Review log

- R0：planner lane（autopilot--claude），2026-12-20，Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN。`logical_plan_id: ctl-dispatch-offload-01MA8BP95H`；plan-review-manifest 於審查派出時寫於本檔旁（1–4 席，依 template），先於第一輪 controller generation。
- Controller generations：—（尚未派審）
