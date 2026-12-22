# Plan — ctl dispatch offload：worktree 與 runner 在建置主機執行

> Status: active / Owner: planner lane（autopilot--claude） / Branch: lane/ctlbuild-plan / Frame: plan-first, M
>
> Fleet-Task: 01MA8BP95HTRAZFBRT3WK4MJRN。本文是待審計畫，不代表機制已實作或試跑。

## 0. Context / thesis — 現況

### worktree 在哪裡被決定

`scripts/dispatch-hetero.sh`（14,698 行）是單一 rail，worktree 隔離硬編碼（hetero-dispatch 不變量 1：無 flag 可在主 checkout 執行）。新 worktree 的放置決定在 `dispatch-hetero.sh:9420-9440`：呼叫 `resolve-repo-placement.js worktree --prefix hetero --slug <branch> --from <repo root>`，答案是 `<main checkout>/.claude/worktrees/hetero-<…>`；注意 `resolve-repo-placement.js` 檔案頭明言正常路徑會先 `mkdir -p <main>/.claude/worktrees`——連「解析」這一步就會在呼叫端主機上建目錄。可覆蓋：`--worktree-parent`（parse 於 5305）；local runner 用 `lib/local-sandbox-parent.js`（6769-6771）；`--sandbox bwrap` 強制放在任何 repo 之外（9443-9447）。scratch/tmp 走 fast-root（`AUTOPILOT_FAST_ROOT`，else `~/.config/autopilot/fast-root`）→ /tmp（1052-1063）。在此之前的 `lib/disk-guard.js check` 可在磁碟餘量不足時拒開 worktree（<20%，或 ≥500 GiB 磁碟需 100 GiB 空餘）——_ctl 根分割區 81% 時擋掉 infra-repo 派工的就是這個閘門_。

### runner 在哪裡被決定

預設 `--runner auto`（1005）：pool/pacing 挑引擎（hetero-dispatch.md § Pace-aware engine choice、`resolve-dispatch.sh`）；implementer 預設在 pacing 後落到 local runner（cc-shim）（5890、5962 `LOCAL_RUNNER=1`）。引擎二進位、憑證（一次性 config dir，只 seed `.credentials.json`，hetero-dispatch 紅線）與 endpoint 全在**呼叫端主機**——runner 跟著 `dispatch-hetero.sh` 執行位置走。

### ctl 如何被辨識（有無既有 host 角色設定）

席位位址 `ns/courier/member` 由 env `FLEET_ADDRESS` / `AUTOPILOT_FLEET_ADDRESS` 派生（`scripts/lib/seat-addr.js` `ownAddr()`）；ctl 席位的 courier 段是 `host-d-ctl`（例：`user/host-d-ctl/pm--claude`，`gate-count-host.sh:8`）。**repo 內沒有既有的 host 角色設定**。最接近的慣例是 `dispatch.engine_exclude`（config-keys.json:4003）：「a host without the engine excludes it here in its own operator config, never in the repo (no hostname is compared)」——主機在自己的 operator config 自我宣告，程式碼從不比較主機名。`FLEET_TRAIN_BUILD_HOST` 在 **repo 內零使用**（全檔型 grep 零命中）：它是 operator 環境變數，尚未被 repo 接線；本計畫把它接進來。

### 既有可複用原語

- `--repo-root` fetch-back：`sync_branch_to_repo_root()`（14164-14200）非 force 把 committed candidate branch fetch 回消費 repo，JSON 欄位 `repo_root_branch`；注意它只准許 `file` transport（14186-14189）——跨主機要走 origin，是本計畫新增的一小段 fetch 路徑。
- 結果 JSON 契約（415-445）：`status / branch / commit / files_changed / insertions / deletions / …` 是穩定形狀。
- closeout hook 把終端行 `[dispatch:<role>] <run_id> <status> sha=<sha|-> log=<path|->` 寫回 fleet task（`lib/fleet-task.js` `dispatchEnding`，`fleet-task.js:176-177`）。終端行五欄（role/run_id/status/sha/log 路徑）是狀態與身份訊號，**不是結果 JSON 的傳輸通道**——完整結果 JSON（`branch`/`commit`/`files_changed`/`insertions`/`deletions`/`error`/…，dispatch-hetero.sh:415-445）不會由終端行還原，需由建置端另行 publish（見方案 B 的 artifact 契約）。
- `fleet watch`（`skills/fleet-usage/SKILL.md`）是 repo 唯一認可的等待（how-we-work：不輪詢）；`fleet upload`/`fetch` 承接大附件。
- 建置主機有 fleet 席位（`ns/buildhost-seats/…`，local-dispatch-board.test.js:985），lane 已遷 buildhost team-dev（2026-12-13 sweep 單 01M9B4W99TF602WV6WQR8C65B7 記錄）；`lib/big-tmp.js:3` 記錄建置主機根分割區小、平行 suite 會灌滿——容量紀律已在那台主機。
- `scripts/` 內零 ssh 使用（ssh 只出现在 account-env 對引擎帳號的 passthrough）。

### 建置主機 lane intake 現況（方案 B 的契約證據）

方案 B 要求建置主機 lane 接收結構化 payload、啟動指定 dispatch 並執行發布步驟。既有 intake（`scripts/lane-pipe/`）的契約：

- `queue-owner.sh:4`：「The hub owns fresh dispatch. This owner handles review and repairs only.」——非 hub 主機（含建置主機）的 lane owner 不接新派工，只處理既有 queue row 的審查與修復。
- 入口是 `launch.sh local TASK SHORT BRIEF [BASE]`（lane-pipe README）——吃 brief 檔案路徑，**不是結構化 payload**。
- `launch.sh:118-120` 對 `dispatch-hetero.sh` 的旗標是固定集合（`--no-campaign --fleet-task <task> --runner --model <opts> --branch impl/<prefix>-<short> --prompt-file --base --worktree-parent --timeout 20m --idle-timeout 10m --hard-timeout 3h`），無任意透傳——本計畫新增的 `--publish-branch` 與 payload 指定的 runner/model/effort/timeouts 皆不可達，branch 名由 short 派生而非 payload 指定。
- 完整結果 JSON 只落執行端本機 run log（`launch.sh:73,120`：dispatcher stdout `>> "$log"`）；ctl 只看得到終端行五欄，其中 `log=<path>` 是執行端本地路徑，ctl 讀不到。

結論：三項皆不支援（結構化 payload / 指定 dispatch 旗標與發布步驟 / 完整結果 JSON 回傳）。intake adapter 因此是 **P2 的明確前置依賴與驗收條件**（§4 P2、§5 live 驗收 e、§7），不是 out-of-scope 承接單。

### 方案比較與選擇

- **A — ssh 轉送**：ctl `ssh $FLEET_TRAIN_BUILD_HOST` 跑同一 rail、把結果 JSON 串回。**否決**：(1) 新開 ctl→建置主機 的 ssh/憑證通道，撞紅線（憑證不傳、一次性 config dir 要在建置主機本地建）；(2) 繞過 fleet task 記錄（工作狀態只記在 fleet task）與建置主機自身的 disk-guard / engine-exclude / big-tmp；(3) ctl 對遠端 worktree 失去能見度，`reap-dispatch-worktrees.sh` 與 residue sweep 只覆蓋本機；(4) 綁定建置主機的 checkout/引擎佈局（path coupling）。
- **B — 交給建置主機的 courier/lane（採用）**：呼叫端是控制主機時，ctl 建一張指向建置主機 dispatch-lane 席位的 fleet task，載入結構化 dispatch payload（六元素 brief、branch、base、runner/model/effort、timeouts、scale budget）；建置主機 lane 以 **intake adapter**（§0 契約證據：既有 intake 三項皆不支援，故 adapter 是 P2 的明確前置依賴）接收 payload 並在本地跑同一 rail（自己的 worktree、引擎、一次性 config、disk-guard）；`status=committed` 時把 candidate branch 非 force push 到 origin（執行端新增步驟之一，且必须在 closeout 終端行之前）；rail 結束後 adapter 把**完整結果 JSON** `fleet upload`（ref＝內容 sha256，既有 `fleet upload`/`fetch` 原語）並以 `[offload:json] <ref>` comment 記回 task（執行端新增步驟之二；adapter 只在 rail 結束後記 ref，故終端行必先於 ref 落 task）；ctl 以 `fleet watch` 等本輪 task 出現 `[offload:json] <ref>`（上界＝local run 會有之 contract wall）、讀終端行取本輪 receipt（run_id 與 `sha=`）、`git fetch origin <branch>`、**斷言抓回的 branch head 等於本輪 receipt `sha`——不等即拒絕（同支在終端行後、fetch 前被另一輪快進的提交不是本輪結果）**、**本地重推** commit sha 與 diff stats（不變量 2：verify by artifacts, never by self-report；ADR-0001）、`fleet fetch <ref>` 取回完整結果 JSON 並驗證既有欄位與值（committed 的 stats 以本地重推為準；refused/failed 結果沒有 branch，該 artifact 是 ctl 唯一的完整結果通道）、輸出標準結果 JSON＋附加 `offload` provenance 區塊（含 target 席位、task id、run_id、receipt sha、artifact ref）。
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
- 結果 JSON 契約凍結：既有欄位不刪不改名；只新增 `offload` 附加區塊。建置端 publish 的 JSON＝rail stdout 原樣（同一凍結契約），且覆蓋**所有終端 status**——refused/failed 結果沒有 branch 可傳，`[offload:json]` artifact 是完整結果的唯一通道。
- 等待只用 `fleet watch`（上界＝contract wall）；不輪詢、不 sleep 迴圈、不 session 排程。
- 不新開憑證通道：`~/.claude`、ssh key、endpoint token 一律不跨主機；建置主機用自己的 disposable config dir。
- branch 傳輸只走 origin 的單一支非 force push/fetch；遠端同支已存在且分叉＝fail closed。讀回的 head 必須等於本輪終端行 receipt 的 `sha`——終端行發出後、ctl fetch 前同支被另一輪快進＝拒絕（非 force push 擋不住這種情形）。
- ctl 對 fetch 回來的 branch 本地重推 commit sha 與 diff stats；不信遠端 receipt 的數字。receipt `sha` 只作**身份綁定**（判斷抓回的是哪一輪的結果），stats 與 commit 內容一律以本地重推為準。
- target 值非法＝hard error（拒絕），絕不視為未設。

## 2.6 Change-policy decisions

- **Compatibility impact**: `internal-only`——opt-in env/config；未設＝現行行為完全不變；結果 JSON 只新增附加 `offload` 區塊。無公開 consumer 契約變動（scratch/managed-run receipt 不動）。
- **Dependency decision**: `existing`——`fleet` 二進位（`FLEET_BIN`/PATH）、git、Node built-ins 皆為既有；platform/stdlib 已覆蓋全部需求，不引入新依賴。

## 3. File-structure map

| 檔案 | 動作 | 職責 |
|---|---|---|
| `scripts/lib/offload-target.js` | 新增 | 解析 offload target 席位：env `FLEET_TRAIN_BUILD_HOST` > config `dispatch.train_build_host` > null；值非 `ns/courier/member` 三段＝hard error（exit 2）。無其他副作用。 |
| `scripts/lib/offload-target.test.js` | 新增 | resolver 獨立測試（env 優先 / config 備援 / 未設→null / 非法→hard error / 全程無主機名）。 |
| `scripts/lib/config-keys.json` | 改（P1） | 新 key `dispatch.train_build_host`（group `dispatch`、audience `user`、`relates: ["FLEET_TRAIN_BUILD_HOST"]`、`readers` 指向 `scripts/lib/offload-target.js`（check-config-docs 的 reader 規則）、doc 指向 settings-reference）。 |
| `scripts/dispatch-hetero.sh` | 改 | (a) 早期 offload 分支，位置在 worktree 放置（~9420）**之前**：payload 建構 → `fleet task` 送出 → `fleet watch` 等 `[offload:json] <ref>`（終端行必先在 task）→ 由 origin fetch branch（**head 必須等於本輪 receipt `sha`，不等＝拒絕**）→ 本地重推 → `fleet fetch <ref>` 取完整結果 JSON → 標準 JSON＋`offload` 區塊；(b) 新 flag `--publish-branch <remote>`：`status=committed` 後、closeout 終端行**之前**，非 force push 該支 branch 到 `<remote>`；push 失敗＝refused receipt，絕不報 committed。（完整結果 JSON 的 publish 由建置端 intake adapter 負責，rail 不新增 upload 步驟——rail stdout 即結果 JSON。） |
| `scripts/dispatch-hetero-offload.test.js` | 新增 | stub `FLEET_BIN`（樣式：ticket-run-completion-gates.test.js:185）＋本地 bare repo 當 origin：happy path、JSON 形狀、push-before-receipt 次序、大 brief 走 `fleet upload`、結果 JSON 經 artifact ref 讀回（成功＋失敗）、receipt sha 綁定。 |
| `scripts/lane-pipe/`（intake adapter） | **外部前置（承接單，非本計畫檔案）** | P2 前置：接收結構化 payload → 以指定旗標啟動 rail（含 `--publish-branch`）→ rail 結束後完整結果 JSON `fleet upload`＋`[offload:json] <ref>` 記回 task。本計畫不實作；契約見 §0 與 §5 live 驗收 e。 |
| `docs/scripts-inventory.md` | 改（P1） | offload-target.js 索引行（what/when/contract pointer）。 |
| `docs/dev/scripts-index.md` | 改（P1） | 把 `lib/offload-target.js` 加進對應群組（check-claude-md-inventory 強制；P1 自帶此登錄，獨立可過閘）。 |
| `docs/guide/settings-reference.md` | 改（P1） | `dispatch.train_build_host` 說明行（check-config-docs；P1 自帶此登錄，獨立可過閘）。 |
| `references/hetero-dispatch.md` | 改（P4） | § Offload to the build host：機制、拒單清單、intake adapter 前置、結果 JSON artifact 契約、receipt sha 綁定、`offload` provenance 區塊、`--publish-branch`。 |
| `CHANGELOG.md` | 改（P4） | Unreleased 一行。 |
| `project/projects/INDEX.md` | 改 | 本計畫 Step-0 登記行。 |

## 4. Phases

<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S | - | node --test scripts/lib/offload-target.test.js && node scripts/check-claude-md-inventory.js && node scripts/check-config-docs.js | no | offload target resolver、config key 與文件登錄（scripts-index／scripts-inventory／settings-reference；零行為改變，獨立可過文件一致性閘門） |
| P2 | M | P1 | node --test scripts/dispatch-hetero-offload.test.js | no | offload rail：早期決策、task 送出、fleet watch、fetch-back（receipt sha 綁定）、--publish-branch、結果 JSON 讀回（合併前置：intake adapter 已上線建置主機，§5 live 驗收 e） |
| P3 | S | P2 | node --test scripts/dispatch-hetero-offload.test.js scripts/dispatch-hetero-repo-root-branch.test.js scripts/dispatch-hetero-lane.test.js | no | 負對照與 fail-closed 回歸（本機路徑照舊、拒單、互斥、分支讀回前被快進） |
| P4 | XS | P3 | node scripts/check-claude-md-inventory.js && node scripts/check-config-docs.js | no | 操作文檔與 CHANGELOG（hetero-dispatch、CHANGELOG；登錄已在 P1） |
<!-- /phases -->

每片可獨立合：P1 出貨的是「有測試、無呼叫者」的 resolver＋config key 與三處文件登錄（scripts-index、scripts-inventory、settings-reference），`check-claude-md-inventory.js`／`check-config-docs.js` 在 P1 即綠——**P1 單獨合併不欠任何文件一致性閘門**（P2 接線；明說，不是關卡）；P2 受 env 門控且預設關——既有呼叫端零 diff，**合併前置＝intake adapter 承接單已合併並部署於建置主機，且一次真實 task 走通 intake 契約（§5 live 驗收 e）——adapter 未上線前 P2 不得合併**；P3 釘住行為（測試＋scripts/CLAUDE.md 要求的 red-before-green 負對照）；P4 純操作文檔與 CHANGELOG。

## 5. Test / validation

**script-gated（隨片，沙箱 HOME／暫存目錄；測試不碰 live 設定、狀態或憑證）：**

1. P1：resolver 單元測試（env 優先 / config 備援 / 未設→null / 非法→hard error / 三段格式驗證）＋`check-claude-md-inventory.js`、`check-config-docs.js` 綠（P1 自帶文件登錄，單獨可過）。
2. P2：`dispatch-hetero-offload.test.js`——(a) happy path：target 已設 → stub fleet 收到含预期 payload 欄位的 task，呼叫端 `.claude/worktrees` 無新增目錄、無本地 scratch，bare origin 可 fetch 到該 branch 且 **抓回 head 等於終端行 receipt `sha`**，`fleet fetch <ref>` 回完整結果 JSON，輸出 JSON 全數既有欄位＋`offload` 區塊；(b) 次序：closeout 終端行只在 push 成功後發出、`[offload:json] <ref>` comment 在終端行之後（stub 記錄呼叫順序斷言）；(c) 大 brief：payload 帶 `fleet upload` artifact id，不是被截斷的文字；(d) **結果 JSON 讀回（成功與失敗皆驗）**：committed 與 refused/failed（無 branch）兩種終端結果，皆由 task 上的 ref `fleet fetch` 回完整 JSON 並驗證既有欄位與值（`status`／`branch`／`commit`／`files_changed`／`insertions`／`deletions`／`error`——committed 的 stats 以本地重推為準，refused/failed 以 publish 值填）；ref 缺失或 JSON 缺欄位＝拒絕（非零 exit）。
3. P3 負對照（刻意弄紅再轉綠）：(a) **非 ctl 呼叫端**（env 未設）：同一 dispatch → 本機 `.claude/worktrees` 照舊建 worktree、JSON 形狀不變（既有 dispatch-hetero 套件全綠＝回歸）；(b) target 已設＋stub fleet 不可達 → 非零 exit、`offload_target_unavailable`、無 worktree、無本機 fallback；(c) origin 同支已存在且分叉 → 執行端拒 push（非 force），ctl 收到 refused receipt；(d) target 已設＋`--sandbox bwrap` / `--reuse-worktree` → 帶明確理由拒絕；(e) **分支在回讀前被快進**：終端行發出後、ctl fetch 前，同支被另一輪提交快進 → 抓回 head ≠ 本輪 receipt `sha` → ctl 拒絕（非零 exit、明確理由），不把另一輪的 commit 當成本輪結果。
4. P4：操作文檔與 CHANGELOG 落地後 `check-claude-md-inventory.js`、`check-config-docs.js` 仍綠（登錄本身在 P1，P4 只防操作文檔改動造成漂移）。

**P2 合併前 live 驗收（e）——intake 契約，通過才能合併（可執行順序）：**

- 前置：建置端**先**部署 intake adapter 上線於建置主機（承接單已合併並部署，§4 P2、§7）。
- 順序：adapter 上線後，以 **P2 候選版本**（含 P2 新增 `--publish-branch` 的 candidate branch，非 develop）從 ctl（已設 `FLEET_TRAIN_BUILD_HOST`）跑一次真實 `dispatch-hetero.sh`，驗證建置主機 lane（intake adapter）實際接收結構化 payload、以指定旗標啟動 rail（含 `--publish-branch`）、rail 結束後 publish 完整結果 JSON——**成功與失敗結果皆驗證既有欄位與值**（失敗可用一次會被拒的 payload 觸發，不佔用有效 run）。
- 門鎖：(e) 通過後 P2 才得合併；adapter 未上線或 (e) 未過前，P2 不得合併。

**operator-gated live 驗收（合併後、PM go；本單的驗收）：**

- 從 ctl（已設 `FLEET_TRAIN_BUILD_HOST`）跑一次真實 `dispatch-hetero.sh`：(a) ctl 的 `git worktree list` 前後無差（`.claude/worktrees` 無新增目錄）；(b) 建置主機 `git worktree list` 看得到 lane worktree；(c) ctl 結果 JSON 帶 `offload` 區塊、branch 本地 fetchable **且抓回 head 等於本輪終端行 receipt `sha`**；(d) ctl 上 disk-guard 不再擋這條路徑（執行主機磁碟壓力時仍由該主機的 disk-guard 拒絕——fail closed）。
- 反向探针（閘門紀律）：ctl 上把 target 指到不可達席位再跑一次，確認 P3(b) 的拒單在 live 生效一次。

## 6. Risks + inversion

- **target 不可達時靜默 fallback 回本機**——保證重演 81% 事故。反向：P3(b) 釘死拒單是唯一路徑。
- **receipt 次序錯**：closeout 終端行先於 push 落地 → ctl fetch 到不存在的 branch 卻收到 committed。緩解：push 在終端行前；P2 測試 (b) 用 stub 斷言順序。
- **同支在終端行與 fetch 之間被快進**：非 force push 擋不住另一輪提交推進同一 branch；只重算抓回的 SHA 與統計會把另一輪的提交當成本輪結果。反向：讀回 head 必須等於本輪 receipt `sha`，不等即拒絕；P3(e) 負對照（red-before-green）釘死。
- **brief 超 task 本體上限**：截斷＝破壞「contract is the prompt」（不變量 4）。緩解：`fleet upload` artifact id；P2 測試 (c)。
- **offload 分支接太晚**：若接在 worktree 放置（~9420）之後，ctl 照寫 worktree，live 驗收 (a) 變紅。P2 驗收直接斷言 `.claude/worktrees` 無新增；決策點在第一次 `resolve-repo-placement.js` 呼叫之前。
- **兩台主機都設 target**（建置主機又 offload 回 ctl）：ping-pong。程式碼不偵測（不比較主機名）；靠 operator 約束「只有控制主機設 env/config」，寫進 §7 與文件。
- **建置主機 origin 權限不同**：push 失敗＝refused receipt，ctl 如實上報。可接受（fail closed）。
- **ctl 先逾時**：遠端 run 在其自身限制內繼續，residue 由建置主機自己的 reap 收拾；ctl 非零 exit、stderr 帶 task id 供 operator 追（ctl 永不 reap 它看不到的遠端 worktree）。

## 7. Out of scope

- hangar/seat env 設定：`FLEET_TRAIN_BUILD_HOST` 在 ctl 上由 operator 設定（文件化，不在本 repo）。
- 多建置主機 load balance、failover、換機重試（單一 target；fail closed）。
- 方案 A（ssh 轉送）——否決，不實作。
- 建置主機 lane intake adapter 的**實作本身**：§0 契約證據顯示既有 intake 三項皆不支援，故 adapter 不是可排除的承接單，而是 **P2 的明確前置依賴與驗收條件**——本計畫不實作 adapter；承接單須在 P2 合併前上線於建置主機，並通過 intake 契約驗證（§5 live 驗收 e）。
- 裁決與合併權限：留在 ctl 的 depth-0（不變量 3）；offload 只搬執行。
- 操作約束（非 code）：只有控制主機設 target；建置主機的 operator config 不得設。

## 8. Open questions

1. ctl 上 `FLEET_TRAIN_BUILD_HOST` 的值＝哪個建置主機席位（`ns/buildhost-seats/…`）？— operator/PM 確認。
2. branch 傳輸 ref：`refs/heads/<branch>`（計畫預設）vs 專用 `refs/hetero/<branch>` namespace？— PM/operator 裁。
3. ~~建置主機 lane intake 若需結構化 payload adapter：承接於本單，還是另開單？~~ 依 §0 契約證據裁決：既有 intake 不支援，adapter 是 **P2 的明確前置依賴與驗收條件**（本計畫不實作）。剩餘待裁：adapter 承接單由誰開、期限（PM/operator）——P2 合併前必須上線於建置主機。

## Review log

- R0：planner lane（autopilot--claude），2026-12-20，Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN。`logical_plan_id: ctl-dispatch-offload-01MA8BP95H`；plan-review-manifest 於審查派出時寫於本檔旁（1–4 席，依 template），先於第一輪 controller generation。
- Controller generations：—（尚未派審）
- MUST-FIX 落地（2026-12-20，lane/ctlplan-fx1，Fleet-Task 01MA8BP95HTRAZFBRT3WK4MJRN）：(1) lane-intake-contract——§0 新增既有 intake 契約證據（`queue-owner.sh:4` review/repairs only、`launch.sh:118-120` 固定旗標、結果 JSON 只落本機 log），intake adapter 改為 P2 明確前置依賴與驗收條件（§4/§5e/§7，原 out-of-scope 排除撤銷）；(2) result-json-return——新增完整結果 JSON 的 `fleet upload` artifact 契約（`[offload:json] <ref>` 記回 task，成功與 refused/failed 皆回傳），P2(d) 驗證成功與失敗的既有欄位及值；(3) fetch-receipt-binding——讀回 head 必須等於本輪終端行 receipt `sha`，不等即拒絕，P3(e) 加入分支回讀前被快進的負對照（＋§6 風險）；(4) independent-slice-gates——scripts-index／scripts-inventory／settings-reference 登錄與兩道文件一致性檢查移入 P1（P1 獨立可過閘），P4 保留 hetero-dispatch 操作文檔與 CHANGELOG。
