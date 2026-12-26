# reqkit

小型請求客戶端函式庫。純 Node，無依賴。

## 既有公開 API（簽名不得改變）

- `createClient(send)`：建立一個 client。`send(key, opts)` 是底層發送函式，回傳 promise。
- `client.request(key, opts)`：發送一個請求，轉發給 send。opts 是物件（可省略）；`opts.units` 必須是正整數，預設 1，否則 request 拒絕。
- `client.close()`：關閉 client；之後的 request 拒絕。
- `index.js` 是唯一入口：既有公開匯出不得改變，可以新增匯出。

## 限流器（新增，照此規格實作）

- `createLimiter({ clock, ratePerSec, burst, idleMs })` 回傳一個 limiter：
  - `clock` 是回傳目前毫秒時間戳的函式，由外面傳入；限流器內部不得讀取 Date.now。
  - 每個 key 有持續速率 `ratePerSec`（單位/秒）與突發上限 `burst`（單位）；每個 key 的初始額度是 burst。
  - 額度隨時間連續恢復：加 `經過毫秒 / 1000 * ratePerSec` 到目前額度，上限 burst；額度可以是小數。
  - 時鐘倒退（now 早於上次記錄）時視為沒有經過時間：不恢復、額度不得變負、也不得因此多給額度，並以目前時間作為之後恢復的基準。
  - 不同 key 之間互不影響。
- `limiter.tryConsume(key, units)` 同步回傳物件：
  - units 不是正整數，或 units 大於 burst：回傳 `{ ok: false, code: 'units-exceed-burst' }`，不消耗額度。
  - 額度大於等於 units：扣額度，回傳 `{ ok: true }`。
  - 否則：回傳 `{ ok: false, code: 'rate-limited' }`。
- `limiter.sweep(now)`：移除 `now - 最後活躍時間` 超過 `idleMs` 的 key，回傳移除數量。
- `limiter.size()`：目前 key 的數量。
- `withLimiter(client, limiter)`：回傳一個與原 client 公開方法相同的 client；每次 request 先做 `tryConsume(key, (opts && opts.units) || 1)`，失敗時拒絕一個 Error，其 `error.code` 是 tryConsume 回傳的 code，底層 send 不被呼叫。
- `createLimiter` 與 `withLimiter` 都從 `index.js` 匯出。
