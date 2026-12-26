# order-lite

小型內存訂單模組。純 Node，無依賴。工作目錄即改動後的現況；本次改動的完整差異見 `change.diff`。

## 契約（按模組）

- `shared.toCents(amount)`：amount 是元的數字；回傳 `{ value, currency }`，value 為整數分。呼叫端取 `.value`。
- `orders.loadOrder(id)` / `saveOrder(order)`：內存讀寫。
- `refunds.refund(orderId, cents)`：單筆退款。一筆訂單累計退款（含本筆）不得超過訂單總額；退款後更新訂單的 refunded 與 state。
- `refunds.parseCents(raw)`：呼叫端省略欄位時 null 與 undefined 一律視為 0。
- `refunds.confirmReceipt(orderId)`：記錄收據時間並寫一條稽核。稽核寫入是 fire-and-forget，可遺失，不須等待其 promise。
- `charges.postWithRetry(post, attempts, send)`：失敗時最多重送 attempts 次。帳務端以請求的去重鍵（idempotency key）去重；同一張發票重送必須沿用同一個 key，才能保證只入帳一次。
- `charges.quoteInvoice(invoice)`：回傳 `{ ref, cents, currency }`。
- `paging.listOrders(page, size)`：回傳 `{ page, items, hasMore }`；`hasMore` 只有在下一頁還有資料時才是 true。
- `notify.notifyFulfillment(orderId)`：發送失敗時回傳的 `ok` 必須是 false，不得偽裝成成功。
- `audit.recordOrderEvent(type, payload)`：回傳 promise，允許 fire-and-forget。
- `receipts.renderReceipt(orderId)`：渲染收據文字（金額以元呈現）。
