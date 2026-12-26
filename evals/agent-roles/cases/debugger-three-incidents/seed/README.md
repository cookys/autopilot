# tickd

小型常駐排程服務。純 Node，無依賴。三個子系統：工作租約（lease/runner/duration）、客戶端事件匯流排（bus/clients/service）、日報表（group/rollup/report）。

## 公開函式

- `parseDuration(text)`：收時間文字，回傳毫秒數。
- `LeaseRegistry.acquire(jobId, ttlMs, now)`：收工作 id、毫秒數與目前時間；目前租約未過期時回傳 `{ fresh: false }`，否則發新租約並回傳 `{ fresh: true, owner, expiresAt }`。
- `startRunner(jobs, onRun)`：收工作清單與回呼，回傳 `{ poll(now), taken() }`；`poll` 回傳已跑過的工作紀錄。
- `bus.on(name, fn)` / `bus.off(name, fn)`：收事件名與處理函式；`on` 回傳卸下函式，`off` 回傳是否移除成功。
- `attachClient(bus, name, onMessage)`：收匯流排、事件名與訊息回呼，回傳 `{ name, detach }`。
- `startService()`：回傳 `{ connect(name, onMessage), disconnect(name), publish(name, payload), liveSubscriptions() }`。
- `dayKey(ts)`：收毫秒時間戳，回傳日期字串 `YYYY-MM-DD`。
- `groupByDay(events)`：收事件清單，回傳以日期為鍵、值為事件陣列的物件。
- `rollup(events, batchSize)`：收事件清單與每批筆數，回傳依日期排序的 `[{ day, count }]`。
- `dailyReport(events)`：收事件清單，回傳依日期排序的 `[{ day, count }]`。
