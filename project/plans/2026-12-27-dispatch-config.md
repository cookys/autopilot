> 補登（PM 12-27 准，裁定 msg 01MAVTKCVG658A59P071F4N1D7）。內容取自審過的設計 6133f70ce6ef9d86，已刪去環境資訊（主機、席名、他庫路徑、進度、上線步驟），功能規格未改。

# 機隊動態設定：設計一頁（12-27，單 01MATMHQ9YV89W8Q315XTZCGCD）

## 目標
PM 改一次，各席下一次派工就照做，不重開、不發版。某一席可以自己覆寫，但要寫理由和到期日，PM 一條命令看得到。

## 已經有的，直接用
- 下發：`fleet feed publish fleet.model-pool`，只有 PM 能發，有版本，`--rollback` 退回上一版。autopilot 每次派工都會讀。
- 斷線：派工程式讀不到中樞時，用本機最後一份（`model-pool.cache.json`）；連那份都沒有才用內建值。
- 選引擎的接點：`local-impl-slot.js` 第 926、1202 行，照大小排引擎。現在的順序寫死在 `routing-table.json` 的 `local_first.size_model_order`。
- 磁碟停派線：`disk-guard.js`，現在讀本機設定檔，沒設就是 100 GiB。

缺的是：順序沒有接到下發檔；沒有「最多派幾次」和「每席同時幾路」；沒有覆寫；沒有總覽。

## 一、機隊預設
在 fleet.model-pool/1 加一段 `dispatch_defaults`。fleet 的檢查允許多出來的欄位，舊版 autopilot 會略過，所以不用換格式。

```json
"dispatch_defaults": {
  "engine_by_size": { "XS": ["qwen4-a3b", "glimmer-1.5"], "S": ["qwen4-a3b", "glimmer-1.5"], "M": ["glimmer-1.5", "qwen4-a3b"] },
  "engine_by_repo": { "autopilot": { "S": ["Qwen3.8-27B-QUASAR-NVFP4", "qwen4-a3b", "glimmer-1.5"] } },
  "max_attempts": 3,
  "max_parallel": null,
  "disk_stop_gb": 100
}
```
- 清單第一個是首派，後面依序接手。`engine_by_repo` 有寫的優先。數值是示意，實際值由 PM 發佈。
- `max_parallel` 是 null 表示不限，照閘道有沒有空路。

## 二、覆寫
由那一席在自己的帳號下：
```
node scripts/dispatch-config.js set engine_by_size.S=glimmer-1.5 --reason "a3b 在排隊" --until 2026-12-28T18:00+08:00
node scripts/dispatch-config.js clear engine_by_size.S
node scripts/dispatch-config.js show
```
- 沒寫理由或到期日就不收，最長 7 天，到期自動回到預設。
- 存在 `~/.autopilot/dispatch-config/<席>.json`。同帳號的席各有各的檔，互不影響。
- 順序：這次派工明寫的 `--runner`／`--model` ＞ 席的覆寫 ＞ 機隊預設 ＞ 內建值。

## 三、總覽
派工程式每次算出實際值，有變才寫進本帳號的 `dispatch-config-status.json`，由 courier 用新的下發檔名 `fleet.dispatch-config` 回報。PM 看：
```
fleet pm dispatch-config
席          項目                 實際值      來源   理由          到期         版本  最後派工
〈席甲〉     engine_by_size.S     qwen4-a3b   預設   -             -            17    14:02
〈席乙〉     engine_by_size.S     glimmer-1.5 覆寫   a3b 在排隊    12-28 18:00  17    14:05
```
另外印最近 24 小時每席明寫引擎的件數。明寫的派工不吃預設，沒有這一欄，PM 會以為改了就全部照做。
沒回報的席要列「沒有讀數」，不能不列。

## 四、不放進來的
憑證、哪家模型能看哪種資料、花錢、操作員帳號。只收上面五個欄位，其他欄位一律不讀。
選出來的引擎照樣要過現有的外送檢查和中國模型檢查。
值不合法（不認得的引擎、範圍外）：那一項改用上一份或內建值，印一行，不擋派工。

## 五、中樞要不要動
不改中樞程式。要登記新檔名，兩版中樞讀同一份登記。

## 三家看過後定的（11:00；收到 gpt-6.1-terra、gemini neon 兩家，第三席的本機引擎審查工具不支援，沒跑）
- 兩家都說沒有更簡單又一樣做得到的做法。
- 席的覆寫一律贏過 PM 對某個 repo 的指定。
- 覆寫只寫一個引擎時，後面自動接上預設清單裡其餘的引擎。
- set、clear 當下就更新總覽，不必等下一次派工。
- 「同一件」用單號加標題認；任務書可以另寫 Item: 蓋過。重派時不能改標題。
- 大小多一格 `S_compile`，給「要編譯的 S」用。
