# tickd

小型常駐排程服務。純 Node，無依賴。三個子系統：工作租約（lease/runner）、客戶端事件匯流排（bus/clients/service）、日報表（group/report）。

## 單位與契約

- 時間：時鐘一律以毫秒計；工作的 `ttlSeconds` 以秒計。計算租約到期時間時，單位必須與時鐘一致。
- `LeaseRegistry.acquire(jobId, ttlSeconds, now)`：目前租約未過期時回傳 `{ fresh: false }`；否則發新租約。過期的租約可被另一個工作者接手。
- `bus.on(name, fn)` / `bus.off(name, fn)`：off 以同一個函式參考移除處理器。
- `attachClient(bus, name, onMessage)`：回傳 `{ name, detach }`；detach 之後該客戶端不再收到訊息、不再佔用訂閱。
- `dayKey(ts)`：回傳事件當地的日期 `YYYY-MM-DD`（當地時區為 UTC+8）。
- `dailyReport(events)`：把原始事件按當地日期分組，回傳依日期排序的 `[{ day, count }]`。
