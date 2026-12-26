# ledger-lite

小型內存帳務服務。純 Node，無依賴。工作目錄即改動後的現況；本次改動的完整差異見 `change.diff`。

## 契約

- `money.formatMoney(cents)`：收整數分，回傳 `{ value, currency }`，`value` 是元的數字、`currency` 是 `'TWD'`。呼叫端取 `.value` 呈現。
- `money.parseOptional(raw)`：呼叫端省略欄位時，`null`、`undefined`、空字串一律視為 0；其他非數字拋錯。
- `money.roundHalfUp(x)`：四捨五入，`.5` 往上取。
- `invoices.renderInvoice(invoice)`：回傳多行文字，金額以元呈現兩位小數。
- `config.loadConfig(env)`：回傳設定。`notifyOnFailure` 預設 `true`；`pageSize` 預設 20；`maxRetries` 預設 3。
- `quotes.getQuote(id, currency)`：同一 `id` 不同 `currency` 報價不同；快取鍵必須把影響結果的欄位都帶上。
- `locks.acquireAll(ids)` / `locks.acquireOne(id)`：取得資源鎖，回傳釋放函式。`acquireAll` 依 id 排序後取得；`acquireOne` 以 promise 鏈串接同 id 的請求。
- `transfer.transferFunds(fromId, toId, cents)`：轉帳。取鎖順序一律依 id 排序，不得依 from/to 順序。
- `pool.checkout()` / `pool.release(conn)`：取連線用完必須釋放，錯誤路徑也一樣。
- `payments.charge(conn, invoice)`：用連線扣款，成功或失敗都要釋放連線。
- `dates.dayKey(ts)`：收毫秒時間戳，回傳 UTC 的 `YYYY-MM-DD`，與本機時區無關。
- `paging.listAfter(cursor, size)`：游標是 `{ ts, id }`，下一頁取 `ts` 較大、或 `ts` 相同且 `id` 較大的項目，不得漏掉相同時間戳的項目。
- `sync.syncShipment(order)`：重試只包可重做的取庫存；建立出貨會扣一次出貨費，不可重做，重試不得包住它。
- `audit.recordEvent(type, payload)`：稽核寫入是 best-effort，fire-and-forget 即可，不須等待其 promise。
