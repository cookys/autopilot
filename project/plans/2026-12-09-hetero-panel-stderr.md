# hetero-panel 在每個引擎都失敗時保留各引擎的 stderr 與錯誤碼

Fleet-Task: 01M9A7MZBRZ5ZHB0GPVBH0K5WA · PM 授權：清積單派工訊息 01M9CY737K7T7JEJ22JJXY1KHC（2026-12-09）

## hetero-panel-stderr

問題：hetero-panel 在每個引擎都失敗時，各引擎的 stderr 與錯誤碼隨暫存目錄一起被刪，事後查不到原因。

機制：
1. 全部失敗時，每席的 `.rc` 與 `.stderr.txt` 以 O_CREAT|O_EXCL、mode 0600 寫入 OUT_DIR，再原子改名；EEXIST 時不刪別人的檔，只清自己建立的暫存檔。
2. 讀記錄的 stderr 路徑用 `O_RDONLY | O_NONBLOCK` 開啟，再以描述子檢查是否為一般檔，FIFO 不會卡住。
3. 測例改用目錄當不可讀夾具，不依賴 `chmod 000`（有權限者會繞過模式位元）。

驗收：`hetero-panel` 相關測試綠；g2 審查三條必修（FIFO 卡住、chmod 000 夾具、EEXIST 刪別人的檔）由 g3 機械修；neon g3 審查 SHIP-AS-IS，無 findings。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: hetero-panel-stderr, repo: autopilot, paths: [scripts/dispatch-panel.js, scripts/hetero-panel.sh] }
```

Codex 鏡像（platforms/codex/plugin/scripts/ 下同名檔）隨之同步。
