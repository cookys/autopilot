# Plan — band fleet CLI 共用快取（單飛 + nice）

## 0. Context / thesis

ops 在 openclaw 連續 10 分鐘、每秒取樣：各 claude 席的 band host 各自 spawn fleet CLI，共 412 支短命程序（`pm status` 160、`tasks --tree` 120、`console --json` 89、其他 43），最重一支 94% CPU／130 MB。PM 01M8RD8EV1 裁定、infra-repo 依 lane-ownership 轉 usage-repo（fleet 單 01M8RDFZQ02TYRQG3YZ7Y0MSZ7）：在 mods/live 的 band host 加主機層共用快取，不改 fleet CLI。

## 1. Problem

band host 在每個 claude 席各自每 tick（5 s）spawn `fleet pm status --json`、`fleet tasks --tree --json`、`fleet console --json`，同一台主機上 N 個席就 N 份重複拉取。資料相同、成本（CPU/記憶體/程序數）乘 N。

## 2. OKR / KRs

- KR1：fleet CLI 啟動次數（沙箱計數 shim，band host 10 分鐘）改動後 ≤ 改動前 1/2（before ≈ 每 tick 3 支）。
- KR2：單飛競爭（同快取目錄兩個 band host instance 同 tick 拉取）真跑 fleet 的 instance 恰 1 個，輸家有界等待（`flock -w 8`）後讀任何年齡的快取。
- KR3：band 畫面照常每 tick 更新（沙箱讀回：tick 間年齡欄位變化、無錯誤列）。
- 觀察期：合併上 live 後由 ops 在 openclaw 重跑同款 10 分鐘取樣對照（e2e）。

## 2.5 Global Constraints

- 只動 mods/live（usage-repo lane 唯一歸屬），不改 fleet CLI。
- 真的呼叫 fleet 時，argv 前加 `nice -n 10`。
- 快取放 `$XDG_RUNTIME_DIR/autopilot-band-fleet/`（缺 → `/tmp/autopilot-band-fleet-<uid>`），dir 0700。
- band 畫面行為不改（R1–R7 不涉及）；失敗路徑永不 throw（同 repo feed 慣例）。

## 2.6 Change-policy decisions

- Compatibility：mods/live 內部 runner 接線改動，`pet.json`／autopilot.fleet 對外契約不變；快取檔 schema `autopilot.fleetcache/1` 帶版本欄位。
- Dependency：無新依賴；`flock`（util-linux）視為系統既有，缺 binary 時降級直跑。

## 3. File-structure map

- `mods/live/fleetcache.ts`（新）：主機層共用快取。TTL 內讀快取零 spawn；過期單飛 `flock -n <dir>/<key>.lock nice -n 10 <argv...>`（贏家原子寫快取、輸家 `flock -w 8` 有界等待後讀任何年齡的快取）；快取損壞視同 miss 自癒（下次 refresh 原子覆寫）、目錄不可用降級直跑原 argv。依賴全注入（run/readText/writeText/unlink/stat/clock/envGet），erasable syntax，繪圖期間不 spawn。
- `mods/live/register.ts`（改）：`pm status`／`tasks --tree`／`console --json` 三個 feed runner 換共用快取 runner（key：`pm-status`／`tasks-tree`／`console`）。seatQuota 走 usage-repo CLI，不動。
- `mods/live/fleetcache.test.ts`（新）：行為釘選。

## 4. Phases

| # | Phase | 交付 | 驗收 |
|---|-------|------|------|
| 1 | fleetcache 模組 | fleetcache.ts＋單元測試 | TTL hit 零 spawn；過期單飛（兩 instance 同目錄競爭只 1 spawn、輸家讀舊檔）；flock 失敗讀舊；快取損壞 fallback；`nice` 前綴；原子寫 |
| 2 | register.ts 接線 | 三呼叫點換 runner | 受影響測試子集綠（band/pane/live 接線行為不變） |
| 3 | 計數對照＋讀回 | before/after 各 10 分鐘啟動次數＋band 畫面讀回 | KR1≤1/2、KR2 恰 1 spawn、KR3 畫面照常 |

## 5. Test / validation

- Script-gated：`fleetcache.test.ts`（mock 注入，不真跑 fleet）；受影響子集（register/fleet/consolefeed/band host 測試）。
- 計數對照：沙箱計數 shim（PATH 前插計數 wrapper、exec 真 fleet），band host 10 分鐘 before/after；人眼讀回 band 畫面 tick 更新（KR3）。
- e2e（人管）：ops 在 openclaw 重跑 10 分鐘取樣對照（合併上 live 後）。

## 6. Risks + inversion

- `flock` binary 缺／spawn 失敗 → 降級直跑原 argv＝現狀行為，不會更差。
- 快取檔併發寫 → tmp+rename 原子寫；讀到半份檔（非原子寫入的舊版）→ JSON parse 失敗視同損壞＝miss，下次 refresh 原子覆寫自癒（無 retire write）。
- TTL 太長畫面舊 → TTL=30 s 常數（量測後定：30 s ≈ 每席分鐘 0.2 次 spawn），可調；畫面最舊約 TTL＋一次拉取時間。
- 保證失敗的做法（不做）：在繪圖路徑同步 spawn、把快取放 repo 內、對 fleet CLI 加重試。

## 7. Out of scope

- 不改 fleet CLI 本身；不動 seatQuota（usage-repo CLI）；不做跨主機共享；不做資料變更的內容級偵測（TTL 即有效期限）；不動 band 畫面。

## 8. Open questions

- 無（TTL=30 s 為唯一自由參數，常數可調、上線後依 ops 觀察調整）。

## Review log

- R0 author：usage-repo 席（本檔）；manifest：plan_review rail 派單後回填。
