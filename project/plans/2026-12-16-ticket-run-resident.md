# 存量工單常駐消化計畫

Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER；派工權約束：PM 01M9YTBGYB。本文是待審計畫，不代表機制已實作或試跑。

## 現況與設計邊界

- `scripts/refill-sweep.sh` 已有每席預設 8、機器總量限制、席位盤點及六種信號；但目前只在 `--dry-run` 盤點，非 dry-run 直接交接給 fleet courier 和 `refill-adapter.sh`，自己不啟動。這些偵測只是線索，部分讀取失敗會略過，不能當作排他鎖。
- `scripts/dispatch-ticket.sh` 可讀原單及 done_when、產生 brief、解析 implementer 路由、預檢並啟動 `ticket-run.sh`；其按單鎖與既有 job 拒重可借用，但沒有跨席的單號＋版本排他，且已完成 job 不能自動重跑。
- `scripts/ticket-run.sh` 可重用實作、審查、測試、合併、可選 live readback、terminal JSON 和原單 intake 留言。現有留言失敗只警告；這不足以保證版本核對與可靠回寫。a3b 需透過現有 resolver 驗證得到，不能假設每個 fallback 均為 a3b。
- 單一派工權屬於 refill-sweep：在既有 sweep/courier 接口上收斂唯一啟動權，遷移或停用會競爭派工的舊入口，保持舊入口的相容交接；不得另外啟動獨立排程器。實際接線前先驗證 courier 的觸發與停用方式，未能證明單一擁有者就不啟用常駐。ticket-run 是工作執行器，並不自行挑單或補位。

## 交付物 1：可重播的挑單與證據

```yaml
scope:
  - { id: intake, repo: autopilot, paths: [scripts/refill-sweep.sh, scripts/ticket-run.sh, scripts/dispatch-ticket.sh, scripts/tests/] }
```

從指定席取得未結原單快照，固定 run ID、單號與原單版本（使用可可靠重讀的修訂識別；若來源沒有則對相關原文和 done_when 算穩定摘要），按「待收 → 已合併沒寫等待 → 已發車待讀回 → 可開工」排序，同級以穩定鍵排序。狀態不可判定列例外，不猜。唯讀工作先由程式取得原單、相關提交及線上版本的來源、時間與不可變識別或明確缺口，再送本機模型逐項判讀；模型不得補造證據。實作工作由既有 dispatch-ticket/ticket-run 路徑解析並確認 a3b，再派工；解析不到時列例外。

**done_when**：隔離 fixture 覆蓋四類、排序、同級穩定性和證據快照；每個唯讀模型輸入均含取證結果；實作路徑證明由既有 a3b 入口處理。**負對照**：缺提交、讀不到線上版本、版本不可重讀或非 a3b 路由時不得判成功或悄悄派工。

## 交付物 2：單一派工者、八位置與恢復

```yaml
scope:
  - { id: refill, repo: autopilot, paths: [scripts/refill-sweep.sh, scripts/refill-adapter.sh, scripts/dispatch-ticket.sh, scripts/ticket-run.sh, scripts/tests/] }
```

依賴交付物 1。sweep 統一認領、啟動與補位，courier 只觸發 sweep，不再獨立揀選或啟動；先以可驗證的原子跨進程認領 `(單號, 版本)`，附席、run、執行者和可恢復 lease/fencing token。所有啟動入口都須經同一認領；重啟時先對照實際活躍執行者、作業與 lease，無法確認則保留並列例外，禁止憑逾時重派。每席最多 8 個活躍位置，保留現有全機上限；完成或確認失敗後釋放位置，即由程式補下一項，無候選則空位等待事件或有界喚醒，不依賴主線。舊 job 按版本存檔及恢復須保留既有公開行為，不能靜默覆寫。

**done_when**：隔離測試兩個 sweep 並發、兩席、超過八項、完成一項、重啟與中斷；證明最高八、空一補一、同單同版唯一執行者、主線無等待或補位操作。**負對照**：認領儲存不可讀、活躍狀態不明或過期但舊執行者仍在時不得啟動第二個；舊 courier 入口不能繞過認領。

## 交付物 3：核對後回寫與批次報告

```yaml
scope:
  - { id: writeback, repo: autopilot, paths: [scripts/ticket-run.sh, scripts/refill-sweep.sh, scripts/lib/fleet-task.js, scripts/tests/] }
```

依賴交付物 1、2。結果記錄 run ID、原單號與版本、每項 done_when 的證據引用、判定、缺口、下一步、責任人。程式回寫前重讀原單、核對版本與每項證據來源及對應關係；不一致、不可讀或缺項列例外，不做成功判定。僅在原單留言，使用 `(run ID, 單號, 版本)` 冪等鍵；處理回寫逾時的未知結果時先查原單再重試，不能重複留言或遺失。結果未成功回寫前不得算完成。程式彙整每批恰一則摘要及一份例外清單給主線；逐單結果只留原單，不建立任何新單。

**done_when**：fixture 驗證全部欄位、逐項對應、重讀後回寫與重試冪等；多筆結果輸出一摘要、一例外清單，新增單呼叫數為零。**負對照**：執行後原單版本改變、證據缺失、留言超時或原單不可讀時不得宣稱成功或產生重複留言。

## 交付物 4：即時讀數與兩席驗收

```yaml
scope:
  - { id: observability, repo: autopilot, paths: [scripts/refill-sweep.sh, scripts/ticket-run.sh, scripts/tests/, docs/dev/scripts-index.md] }
```

依賴交付物 1–3。提供單行命令（實作時於 `refill-sweep.sh` 加唯讀狀態選項並在 help 寫明）印每席目前同時執行數與原單號，以認領和實際活躍證據交叉核對；不明與過期狀態明列，不算成已完成。先隔離驗證再各選 fleet、autopilot 一批有限且可追溯的既有未結單；記錄開始、結束時間及基線，保存每個 run 的單號、版本、證據、留言與 token 來源。只計逐項證據核實且原單真正驗收結掉的去重工單；記錄期間新增工單，以工單來源查詢核對必須為零。主線 token 取批次開始至報告結束之可歸屬用量，除以真正驗收結掉張數；分母為零或用量缺失時回報不可計算及原因，不能報零。分別報兩席及合計三個數字，並附原始量測與查詢範圍。

**done_when**：狀態命令在兩席並發 fixture 顯示正確數字及原單號；兩席各一批提供三項讀數及可稽核來源，新增工單數為零。**負對照**：陳舊 lease、失聯 worker、缺 token 或零結案不能被當作活躍、成功或零成本；發現新增工單即驗收失敗。

## 風險與不做的事

風險：現行 courier 交接與指定的 sweep 唯一派工權有落差，雙入口遷移若未封口會重複執行；跨機 lease、worker 存活與原單版本來源若無原子契約必須 fail closed；線上版本或留言查詢不完整會使批次停在例外；試跑的 token 歸屬可能無法量測，應如實標示。

本次只寫計畫與索引；不改程式、不執行現場試跑、不新建工單、不改版本號、不 merge 或 rebase。實際關單、部署、兩席執行與量測是後續交付的驗收，不是本文已完成的結果。
