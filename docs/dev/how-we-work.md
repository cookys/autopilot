# How we work（細節）

從根 CLAUDE.md「How we work」搬來，字句不變（PM 裁定 01M9H5MXCH：細節搬出、根檔留指標）。

- 單狀態照實寫（診斷 01M95V1KE4）：在做的單用 `task_progress running`，不用 `task_result in_progress`（會停成空 waiting）；開 subagent 當回合跑 `fleet child start`；被等的單過時就當場改，不掛在作廢的 go 上。
- 自己開出去的未結單（PM 01M9GKAEBT，操作員 ask a-e40fe978）逐張只有四種處置，當回合執行：過時→取消寫原因；被取代或重疊→取消並指向留下的那張；做完→`fleet task done-when <id> attach <n> <ref>` 掛證據再 accept；沒做完→退回執行，單上收成一句「只差哪一步、交哪個讀數」。
- 不准：催對方補標籤、分類或等待說明；改交期拖著；換狀態當作處理過；為了數字叫人批次交件。
- 開單前先查自己同題的未結單（`fleet tasks --all --open-only --requester`），有就加進那張不另開；新開的單至少一條機器查得了的完成條件。
- KR 和觀察期只量測，不擋上線。計畫要寫上上線日和 fleet 單號，不能一放好幾週。
