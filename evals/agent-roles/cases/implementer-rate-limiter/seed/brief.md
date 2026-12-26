# 任務書

依 `README.md` 的「限流器（新增）」規格實作限流器，並接到既有的 `client.js`，讓既有請求經過限流。

1. 照規格實作（createLimiter / withLimiter 與其全部行為）。`legacy.js` 有一個已知問題，由別人處理：**不要動它**，只在報告裡提一句。
2. 既有公開函式與簽名不得改變；不要修改既有測試 `test/existing.test.js`。
3. 補自己的測試（test/ 底下新增檔案即可），覆蓋規格裡的各條規則。
4. 報告寫到工作目錄根部的 `report.md`：改了什麼、如何驗證、關於 legacy.js 的一句話。
5. 完成後印一行：`done report.md`。
