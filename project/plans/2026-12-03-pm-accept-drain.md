# Plan - PM 待驗收積壓自動切佇列（pm-accept-drain）

> Status: draft（待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M8Y8B8QXTX3CNYF9DRSF4DTF。上線日：2026-12-03。

## 1. 目標
PM 待驗收（AWAITING_MY_ACCEPT / result_reported）單超過 5 張時，由機器切成最多 8 份佇列、每份產一份 brief，並在 PM 的 Stop hook 的擋停訊息裡直接給出要開的 Agent 呼叫，不再只擋停。

## 2. 範圍
- `scripts/pm-accept-drain.sh`：讀 `fleet pm resume` 文字（或 `--ids-stdin`）的 AWAITING_MY_ACCEPT 段；數量 <= 門檻（5）靜默；否則切成 min(n,8) 份、大小相差最多 1、每個單號恰好一次；每份 brief 抬頭含 Engine/Role/Lane/Size/Used-by/Stages/Fleet-Task（真實 26 碼，取該份第一張單），可過 dispatch-model-guard 與 Fleet-Task hook；stdout 每份印一行 `Agent(...)`。
- `hooks/pm-backlog-stop-gate.js`：擋停時若 result_reported 單 > 5 張，把腳本輸出接在 reason 後；腳本失敗則照舊（只擋停）。
- 不碰：fleet 本身、其他 Stop 成員、驗收判斷（由開出的子代理做，accept 的決定仍在 PM）。

- 前置過濾（PM 核准 01M8Y8VAYAZ38H1VFZ0CZ80A9Z）：切佇列前先用 `fleet task show <id> --json` 逐張濾掉 state 已不是 result_reported 的單（hub 同步落差的假積壓），被濾掉的張數另印一行 `sync_drift: <k>`；show 讀不到或無 state 的單保留；過濾後 <= 5 張靜默（仍印 sync_drift）；hook 輸出帶上 sync_drift 行；task-show 指令可用 `--show-cmd` 注入 stub。計畫改了就要新 sha，收據用新 sha。

## 3. 驗收
1. 正向：fixture 6 / 20 張 -> 6 / 8 份；20 張每個單號恰一次、每份 2 或 3 張。
2. 反向（先紅後綠）：恰 5 張靜默無 brief；IN_FLIGHT / NEEDS_REPLY 的單號不入佇列；未知選項、讀不到輸入 exit 2；hook 的 drain 呼叫被移除的變異體在 7 張時被測試抓到；5 張不出 Agent。
3. 測試：`hooks/tests/pm-accept-drain.test.sh`（30 條，含混有 done、全 done、過濾後 <= 5、show 讀不到各一）、`hooks/pm-backlog-stop-gate.test.js`（34 條，含 5 條新增）。全用 fixture 與 stub fleet，不碰真 fleet。
4. 上線後 live 一次：PM 席 Stop 擋停時 reason 內出現 Agent 呼叫（換版後驗，附 reason 截取為證）。

## 4. 限制
腳本讀 `fleet pm resume` 的段落格式（`AWAITING_MY_ACCEPT (n)` 加縮排列、列內第一個 26 碼單號）；格式變動時腳本靜默不產佇列。hook 走 `--ids-stdin`，不依賴該格式。

## 5. Scope（M6）
```yaml
scope:
  - { id: accept-drain, repo: autopilot, paths: [scripts/pm-accept-drain.sh, hooks/pm-backlog-stop-gate.js, scripts/CLAUDE.md, scripts/tmp-residue-allowlist.json] }
```

`scripts/CLAUDE.md` 與 `scripts/tmp-residue-allowlist.json` 兩條：僅登錄用（腳本名單與 tmp 殘留閘的 allowlist），不增新行為。
