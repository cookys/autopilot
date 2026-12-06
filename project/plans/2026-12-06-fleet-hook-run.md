Fleet-Task 01M949FQ1A1HN93PZ8CC8DVYEM

# Plan: run four guard hooks through fleet-hook-run.sh

## 目標

`bash-test-timeout-guard`、`waiting-typed-guard`、`fleet-quota-wait-guard`、`promise-needs-id-guard` 在 `hooks/hooks.json` 改由 `sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh <name>` 啟動（腳本掉執行位元也能跑）。binary 隨 fleet release 上線，本 repo 不帶 binary。

守門不得因故放行：

- 沒有 binary、binary 不可執行，或 `FLEET_HOOK_OFF=1`：行為等於原本的 `node hooks/<name>.js`（stdin、stdout、stderr、exit code 相同）。
- `FLEET_HOOK_OFF` 只認 `1`；`0`、空字串、未設都走 binary 路徑。
- 有 binary：stdin 先存暫存檔，以 `timeout -k 1 2` 跑 `fleet-hook run <name>`（hook 上限 5 秒）。只有 exit 0 或 2 才輸出並沿用。
- 其他結果（任何別的 exit、126、127、訊號、crash、逾時、沒有 `timeout` 指令）：丟掉 binary 輸出，用同一份 stdin 跑原本的 node hook。
- `mktemp` 或寫入探測失敗：stdin 未動，直接跑 node。stdin 存檔中途失敗：exit 2 阻擋（輸入已讀掉一部分，node 無法判定）。
- 暫存檔在結束前清掉。

讀 hooks.json 指令字串的工具（盤點、支援矩陣、profile、seat rules、hot-path 檢查、稽核）先用 `unwrapHookCommand` 還原，四個 hook 照舊計入。

## 範圍

```yaml
scope:
  - { id: fleet-hook-run, repo: autopilot, paths: [hooks/fleet-hook-run.sh, hooks/hooks.json, hooks/README.md, hooks/tests/fleet-hook-run.test.sh, hooks/tests/hook-latency.js, hooks/tests/lib/hook-output-audit.js, scripts/lib/chain-command.js, scripts/lib/chain-command.test.js, scripts/check-hook-inventory.js, scripts/hook-harness-matrix.js, scripts/check-seat-rules.js, scripts/check-no-new-node-hotpath.js, scripts/hotpath-hook-consumers.js, src/engine/profile-payload.js, scripts/lib/tmp-residue-registry.json] }
```

另有隨附的 codex 鏡像（`platforms/codex/plugin/`，由 `scripts/sync-codex-plugin-skills.sh` 產生）。

## 回滾

由小到大，任一即可：

- `FLEET_HOOK_NODE=<name>` 或 `FLEET_HOOK_NODE=all`：由 binary 內部改跑 node 腳本（單一 hook 回滾，需 binary 本身可用）。
- `FLEET_HOOK_OFF=1`：wrapper 完全不叫 binary，直接跑 node。只認 `1`。
- 把 `hooks/hooks.json` 該行還原成 `node ${CLAUDE_PLUGIN_ROOT}/hooks/<name>.js`。

## 風險

- binary 回 exit 0 或 2 時判定結果由 binary 決定（壞掉卻回 0 的 binary 會放行）；與 node 版的一致性由 fleet 端驗收。
- binary 逾時後才跑 node，最壞約 3 秒加 node 啟動時間，仍在 5 秒內；binary 在逾時前已做的外部寫入會由 node 再做一次（例如稽核列）。
- 暫存目錄可建但磁碟在存 stdin 中途寫滿時，四個 guard 一律阻擋，直到空間釋放或設 `FLEET_HOOK_OFF=1`。

## 驗收

`hooks/tests/fleet-hook-run.test.sh`：無 binary 與 `FLEET_HOOK_OFF=1` 的 parity（含 exit 2 的阻擋案例）、假 binary 收到 `run <name>`、吞掉 exit code 的 mutant 必須轉紅；四個 guard 各在 binary crash、不可執行、exit 1/7/126/127、hang 時仍擋下該擋的 payload（對舊 wrapper 為紅）。上線後以無 binary 與有 binary 兩條路徑各跑一次實際 hook。
