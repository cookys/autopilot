# dispatch-lite

小型內存派工服務。純 Node，無依賴。`incidents.md` 列四個事件（症狀＋重現命令）；`logs/` 底下是相關紀錄（僅供參考，可能有誤導）。

## 契約

- 時間窗是半開區間 `[start, end)`：`end` 不屬於該窗，緊鄰的兩個窗不會同時包含同一個時間戳。
- `session.create(user, now)`：工作階段存活 60 秒；`cache.set(key, value, ttlMs)` 的 ttl 是毫秒，呼叫端要把秒數換成毫秒。
- `once.runOnce(key, fn)`：執行 `fn` 之前就先把 `key` 標記為已執行；`fn` 執行期間再進來同一個 `key` 不得重跑。
- `zone.dayKey(ts)`：收毫秒時間戳，回傳 UTC 的 `YYYY-MM-DD`，不做任何時區位移。
- `scheduler.runDue(now)`：回傳該時間戳到期的工作 id 清單，每個工作至多出現一次。
- `app.login(user, now)` / `app.getSession(user, now)`：登入後 60 秒內用同一個 `now` 序列讀得到工作階段。
- `billing.applyCharge(order)`：一張訂單至多扣一次款，內部回呼重入也不例外。
- `report.dailyReport(events)`：依 UTC 日期彙總，回傳依日期排序的 `[{ day, count }]`。
