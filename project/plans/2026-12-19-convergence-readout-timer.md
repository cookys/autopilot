# convergence-readout 週期執行：user systemd timer + 安裝腳本

Fleet-Task: 01M9KV5GG8H02E3E5HM1NKCMQ3

## 目標
驗收讀回 FAIL 的缺口 (b)：convergence-readout 狀態檔
（`$HOME/.autopilot/state/convergence-readout.json`）自 2026-12-14T14:03Z 未更新，
沒有任何週期執行者（無 crontab、`fleet watch bindings` 無綁定）。
要讓它每小時自動跑一次、狀態檔自動更新，並留下可讀回的觸發紀錄。

## 做法選擇
- 既有機制：`scripts/systemd/*.service|timer` + `scripts/install-ls-observe-timer.sh`
  （user timer，冪等、`--dry-run`、`--uninstall`、不寫死 home）。照這套做，不新增 daemon。
- 不用 session 排程、不輪詢（CLAUDE.md「不輪詢」）；timer 是主機端系統機制。
- `fleet watch --until` 的 courier 綁定留給操作員另綁；本單只負責「狀態檔會自己更新」。

## 範圍檔案清單（實作步驟，下一輪派工）
```yaml
scope:
  - { id: conv-readout-timer, repo: autopilot, paths: [scripts/systemd/convergence-readout.service, scripts/systemd/convergence-readout.timer, scripts/install-convergence-readout-timer.sh, scripts/install-convergence-readout-timer.test.sh, scripts/lib/config-keys.json, docs/scripts-inventory.md, docs/dev/scripts-index.md, docs/dev/convergence-readout-timer.md, platforms/codex/plugin/scripts/] }
```
- service：`Type=oneshot`，`ExecStart=<node> @SCRIPT@`（無 shell 包裝），
  `SuccessExitStatus=0 1`（readout 以 exit 1 表示「數字未增」，不是失敗），`Nice=10`。
- timer：`OnCalendar=hourly`、`Persistent=true`、`RandomizedDelaySec=120`。
- 安裝腳本：仿 install-ls-observe-timer.sh；寫 `~/.config/autopilot/convergence-readout.env`（service 以 `EnvironmentFile=` 載入）
  （`AUTOPILOT_FLEET_BIN`、可選 state 路徑），`systemctl --user enable --now`；
  印出 `systemctl --user list-timers` 讀回與狀態檔 mtime。
- 新 env（若有）登記 `scripts/lib/config-keys.json`；改 scripts/ 後跑 `node scripts/sync-codex-plugin.js`。
- 安裝文件 `docs/dev/convergence-readout-timer.md`：安裝、解除、讀回（`systemctl --user status`、
  `journalctl --user -u convergence-readout`、狀態檔 `at` 欄位）、故障排查。

## done_when

### A. 本單（換版前，沙箱／stub 可驗；實作派工只以此為交件門檻）
1. 安裝腳本在沙箱 HOME + `systemctl` stub 下執行：unit 與 env 檔寫入，stub 收到 `enable --now convergence-readout.timer`，並印出 `list-timers` 讀回指令。
2. 以 stub 的 fleet 二進位執行 service 的 ExecStart 命令一次，狀態檔 `at` 欄更新（沙箱內）。
3. exit 1（未增）時 service 不顯示 failed（`SuccessExitStatus=0 1` 由測試斷言）；fleet 讀取失敗（exit 0 + 「讀取失敗」）不覆寫狀態檔。
4. repo 內有安裝文件；`--dry-run` 與 `--uninstall` 可用。
5. 反向探針（沙箱）：把 `AUTOPILOT_FLEET_BIN` 指向不存在的檔，service 命令跑完狀態檔位元組不變。

### B. 換版後（live 讀回；須 PM 換版 go + canary 後才做，不屬本單實作門檻）
1. live 主機執行一行安裝命令後，`systemctl --user list-timers convergence-readout.timer` 有下次觸發時間。
2. 等一個週期，狀態檔 `at` 欄更新到 1 小時內，`journalctl --user -u convergence-readout` 有該次紀錄（貼在單上）。
3. 反向探針（live）：`AUTOPILOT_FLEET_BIN` 指向不存在的檔，service 跑完狀態檔不被改寫。

## 負對照測試名（先紅後綠）
- `install-convergence-readout-timer.test.sh::unit_without_SuccessExitStatus_fails` —
  故意拿掉 `SuccessExitStatus` 的 unit，檢查必須紅。
- `...::dry_run_writes_nothing` — `--dry-run` 後 sandbox HOME 下無任何檔。
- `...::uninstall_removes_units_and_env` — 解除後檔案消失。
- `...::broken_fleet_bin_keeps_state` — 壞 fleet 二進位，狀態檔位元組不變。
- `...::no_hardcoded_home` — unit 與腳本不含真實 home 路徑。
- 測試一律用沙箱 HOME / 暫存目錄，不碰 live 設定；`systemctl` 以 stub 取代。

## 不在本單
- 不重寫 convergence-readout.js 邏輯；第四件（批次驗收摘要）已被後續單取代，請 PM 裁定縮範圍。
- 不裝到 live 主機：換版 go 向 PM 要，先 canary 再全面；done_when B 在換版後另行執行。

## 交付後讀回（換版後，gated by PM go）
實作交件（done_when A）不等 live。PM 給換版 go 並 canary 後，才在 live 主機執行安裝、等一個週期，貼 list-timers、journalctl、狀態檔 `at`（done_when B）；此讀回由承接單追蹤，單號寫回本單。
