# Pane 拆分 P3：同名互斥入口（單班車切換）

Fleet-Task: 01MABVRSV2XHDXXX54ASS7MQHZ

來源：`/fast/seats-user/tmp/astra-pane/plan.md` r3 表 P3；P0 讀數 `/fast/seats-user/tmp/pane-p0/readings.md` 結論走「同名互斥入口」。P1、P2 已合進 develop。

## 入口檔

| 席 | plugin 來源 | `hooks/hooks.json` 的 `modules` | 載入 |
|---|---|---|---|
| worker（預設，repo 本身） | 本 checkout / 一般 install | `../mods/register.ts` | `core`、`viewer`。UI 模組數 0 |
| PM | `scripts/pm-plugin-source.sh` 產出的目錄 | `../mods/register-pm.ts` | `core`、`viewer`、`live`（pane）。`live` 的 UI 只從這裡載入 |

每份 plugin manifest 只能有一個 `modules`（P0：第二個 entry 被 schema 拒絕）。席位之間不互相蓋，因為每個設定目錄從各自的本機來源 install 同名的 `autopilot`，cache 也分開。

`mods/register-pm.ts` 另外保留目前 `mods/register.ts` 已在組的 `roundtable`：它 import `mods/live`，不能留在 worker 入口；從 PM 拿掉會讓 `/rt-room` 在唯一還載 pane 的席上消失。worker 入口只留 core 與 viewer。

不靠角色 gate、環境變數或「依角色決定要不要載 live」的開關補救。選哪一個入口只由該席安裝的 plugin 來源決定。

## PM 來源怎麼產生

新增 `scripts/pm-plugin-source.sh <輸出目錄>`：

1. 從目前 checkout 用 `git archive` 匯出一份來源到輸出目錄（失敗則改為複製工作樹、排除 `.git`）。
2. 把匯出來源裡 `hooks/hooks.json` 的 `modules` 改成 `["../mods/register-pm.ts"]`。
3. 若環境裡有 `claude plugin validate`，對匯出來源跑一次。
4. 印一行稽核紀錄：sha 與輸出目錄。
5. 冪等：同一個 sha 重跑，輸出目錄內容相同。
6. repo 本身的 `hooks/hooks.json` 維持 `../mods/register.ts`。

實際在哪台機器、哪個設定目錄安裝這份來源，是 infra-repo 的事，本單不做。

## 要刪的舊接線（與切換同一個 commit）

- `mods/register.ts` 裡 `registerLive` / `resetLiveStart` / `sessionStart`（live）以及對 `./live/register` 的 import。
- `mods/register.ts` 裡 worker 不再載的 `registerRoundtable` / `startRoundtable`。
- 任何「只有 PM 才需要」的條件分支、角色 gate、依角色載 live 的開關。目前樹上沒有這種 gate；切換後也不新增。
- 不刪 `mods/live` 底下的頁面內容（`pages/`、`wide/`、`askband.ts`、`navstate.ts`）；另一條 lane 在改那些。

## 待辦（本單不停寫）

`FleetSummary` 寫 `autopilot.fleet` atom 的那段先留著。外部消費端 usage-repo forge-stats 還沒改讀 `~/.autopilot/state/fleet.json`。等 usage-repo 子單 `01MAC7J0VF` 合併後再刪 atom 寫入。

## profile-link

`scripts/profile-link.js` 的預設 `apply` 會把 `plugins` 和 `settings.json` 一起連到 `~/.claude`。P0 讀數 3：這樣 worker 會載到共用來源的入口，PM 設定會外溢。

- worker 設定目錄必須排除這兩項（`apply --entries` 不含 `plugins`、`settings.json`）。
- PM 席另外從 `pm-plugin-source.sh` 的輸出安裝 plugin。
- 本單只加註解並寫進 `docs/guide/accounts.md` 與 `references/mods.md`；不改 infra-repo 裝機步驟。

## 驗收讀數

1. 固定 `turn.step` 輸入：worker 入口（`register.ts`）載入的 UI 模組數為 0（載入清單斷言），`seat.tps` 照常發布。
2. PM 入口（`register-pm.ts`）載入 live，band 有註冊。
3. `pm-plugin-source.sh` 產出的 `hooks.json` 指向 `register-pm.ts`；repo 本身仍指向 `register.ts`。
4. 負對照：把 live 加回 `register.ts`，「UI 模組數為 0」那條測試變紅。
5. P1 在 `mods/core` 的讀數測試切換後仍全綠：固定 `turn.step` 的 `seat.tps`、advisory toast、reload 後重臂。
6. `bash mods/core/run-tests.sh`、`bash mods/live/run-tests.sh`、`bash mods/viewer/run-tests.sh` 全綠；`bash scripts/sync-all.sh` 與 `--check`；新腳本 `bash -n`。

r3 表上「PM 席以指定卡片 ID 回覆後讀到落盤」與真實兩席互動 session，屬 infra-repo / 上線讀回，不在本 worktree 的機器讀數裡。
