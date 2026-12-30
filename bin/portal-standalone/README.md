# portal 獨立發布程式

沒有 portal repo 的席位，用這一包發布成果書架，不用 clone repo。

## 需要

- Python 3.11+
- `fleet` 命令（在 PATH 上）
- `gitleaks` v8.21.2（在 PATH 上；機密掃描跑不起來時 `showcase` 會拒絕送出，
  不要加 `--force` 繞過，先修好環境）

## 安裝

1. 解開 tarball，例如解到 `~/portal-standalone`。
2. 把 `client.toml.example` 複製到 `~/.config/portal/client.toml`
   （或 `$XDG_CONFIG_HOME/portal/client.toml`），把 `url` 改成 portal
   伺服器網址、`intake_address` 改成收件地址。也可以改用環境變數
   `PORTAL_URL` 與 `PORTAL_INTAKE_ADDRESS`。這兩個值不寫死在程式裡。
3. 執行：

   ```sh
   ./bin/portal showcase <含 SHOWCASE.json 的資料夾> --json
   ```

   回傳 JSON 含 `ok: true` 與固定網址 `/open/<32 碼 hex>`；同一席重發
   網址不變。`share`、`update`、`revoke`、`list` 同樣可用。

這一包只做發布端（client）。portal 伺服器本身不在這裡。
