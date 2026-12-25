---
name: fleet-pm
description: 管別的席、替別人裁決時先讀（PM 席專用）。某席沒反應、卡在選單、在忙什麼、看它的畫面；開新席、重開、接回對話；換帳號、換池、誰的額度快用完；哪台主機有空；給不給放行、決策卡；驗收、退件、改派、取消；單子卡在誰、翻舊單舊決定。Use when managing OTHER seats or sessions — one is silent or stuck, what is it doing, open or restart it, switch its account, who is running out of quota, which host is free, approve a release, accept or reject finished work, reassign it, who is holding it up.
---

# fleet-pm

PM 席用的管理命令。一般席沒有這些權限。自己收發訊息、等待、傳檔看 fleet-usage。
`<席>` 寫完整位址 `namespace/courier/member`。有同名 MCP 工具時用工具。
會改東西的命令先用表裡的預覽寫法，讀完輸出再真跑。被拒就照原因處理，不換寫法重試。

## 看席位

| 問題 | 用哪條 |
|---|---|
| 某席沒反應、在忙什麼、停在哪個畫面 | `seat_screen`／`fleet seat screen <席> -n 40`。先看畫面，再決定要不要動它 |
| 卡在選單或確認框 | 先看畫面，再 `seat_unblock`／`fleet seat unblock <席> --dry-run`，認得的框才真跑。不認得的框不按 |
| 某席訊息是否被暫停 | `fleet seat pause-status <席>`；解除用 `seat_resume` |
| 某席現在登入哪個帳號 | `fleet seat account <席>`，全部用 `--all`。不要用額度重置時間去猜 |
| 登記的池、模型、工作目錄 | `fleet seat config show <席>`；和實際不同的列 `fleet seats --config --deviating` |
| 誰的額度快用完 | `fleet seats --quota`，按帳號彙總加 `--by-pool`。要看讀取時間 |
| 一位組長底下有哪些席 | `fleet pm <組長或專案> seats` |
| 哪台主機有空、規格與負載 | `fleet peers --hosts`；單台細看 `host_readback` |

## 動席位

| 要做 | 用哪條 |
|---|---|
| 開新席 | `fleet pm launch --host <主機> --account <帳號> --cli <cli> --project <專案> --dry`，確認後拿掉 `--dry` |
| 重開、接回原本對話 | `fleet seat restart <席> --resume --reason <原因> --dry-run`，確認後拿掉 `--dry-run`。`--fresh` 是不帶舊對話、從交接開始。重開別席不用 MCP 的 `seat_restart`：它走舊名單，不在名單的席會回 `seat_not_configured` |
| 換帳號、換池 | `fleet seat switch-pool <席> --to <池> --reason <原因> --dry-run`，確認後拿掉 `--dry-run`。不加 `--wait`，加了會走舊名單。只換池，不用先關席。帳號工具修正上線前（第十一班），不拿換池通知當憑據，先用 `fleet seat account <席>` 核 |
| 換模型 | `fleet seat model set <席> <模型> --dry`，確認後拿掉 `--dry`。只寫登記，重開後才生效 |
| 重載外掛 | `seat_reload_plugins`／`fleet seat reload-plugins <席> --dry-run` |
| 某席 fleet 工具斷線 | `fleet seat reconnect <席> --dry-run` |
| 改登記 | `fleet seat config plan <席> 欄=值`，確認後 `config apply`。只改登記，不會重開 |

空跑過了不代表真跑會過：空跑在占用席位、按鍵之前就返回，後面的檢查要真跑才碰得到。重開和換池的空跑要看 `argv:` 那行的池對不對。
真跑後用 `fleet op show <op>` 讀回結果。命令回收到，不等於已經換好。操作員自己的席不送字、不重開。

## 放行與驗收

| 要做 | 用哪條 |
|---|---|
| 准一張單（給 go） | `fleet task go <單號> --scope <提交或範圍> --executors <席>`。沒寫執行者，對方不能動；漏寫時命令照收、不會提醒，自己要檢查。多席用逗號隔開寫在同一個 `--executors`，重複寫只有最後一個算數 |
| 查這張單准過沒、範圍和期限 | `fleet task approvals <單號>`；結尾 `source=approve` 的才算數 |
| 驗收交件 | 先 `fleet task accept <單號> --check`（只檢查），再 `task_accept`／`fleet task accept <單號>` |
| 退件重做 | `fleet task reject <單號> --note <差什麼>`；加 `--abandon` 才是整張作廢 |
| 改派給別席 | `task_reassign`／`fleet task reassign <單號> --to <席>`，單號和內容不變 |
| 取消 | `task_cancel`／`fleet task cancel <單號> --note <原因>`；沒做完的內容用 `--successor <單號>` 指向承接的單 |
| 席位離線、或被機隊規則擋下時，收單或取消 | `fleet task accept <單號> --force --reason <原因>`、`fleet task cancel <單號> --force --reason <原因>`。兩條都只有 PM 席能用，原因必填，會留稽核紀錄 |
| 單子卡在誰手上 | `task_status`／`fleet task show <單號>`，看 `ball_holder` 和 `waiting_on` |
| 停太久的單、整條線的單 | `fleet tasks --stuck`；全部 `fleet tasks --all`，按母單 `--tree` |
| 翻舊單 | `fleet pm search <詞>`（只含最新 2000 筆） |
| 操作員決策卡 | `fleet decision list`，舊的加 `--all`；單張 `fleet decision show <卡號>` |

`fleet approve` 只有操作員本人能按，PM 席也不能代跑。操作員的答覆先核對再動手，做法在 fleet-usage 的 decisions.md。

細節：[seats.md](seats.md)，要讀拒絕代碼、整條線的單、掛計畫時看。
