Fleet-Task 01M949FQ1A1HN93PZ8CC8DVYEM

# Plan: run four guard hooks through fleet-hook-run.sh

## 目標

`bash-test-timeout-guard`、`waiting-typed-guard`、`fleet-quota-wait-guard`、`promise-needs-id-guard` 在 `hooks/hooks.json` 改由 `hooks/fleet-hook-run.sh <name>` 啟動。有 `fleet-hook` binary 時 exec `fleet-hook run <name>`；binary 隨 fleet release 上線，本 repo 不帶 binary。

機器上沒有 binary 時，行為等於原本的 `node hooks/<name>.js`（stdin、stdout、stderr、exit code 相同）。

讀 hooks.json 指令字串的工具（盤點、支援矩陣、profile、seat rules、hot-path 檢查、稽核）先用 `unwrapHookCommand` 還原，四個 hook 照舊計入。

## 範圍

```yaml
scope:
  - { id: fleet-hook-run, repo: autopilot, paths: [hooks/fleet-hook-run.sh, hooks/hooks.json, hooks/README.md, hooks/tests/fleet-hook-run.test.sh, hooks/tests/hook-latency.js, hooks/tests/lib/hook-output-audit.js, scripts/lib/chain-command.js, scripts/lib/chain-command.test.js, scripts/check-hook-inventory.js, scripts/hook-harness-matrix.js, scripts/check-seat-rules.js, scripts/check-no-new-node-hotpath.js, scripts/hotpath-hook-consumers.js, src/engine/profile-payload.js] }
```

另有隨附的 codex 鏡像（`platforms/codex/plugin/`，由 `scripts/sync-codex-plugin-skills.sh` 產生）。

## 回滾

由小到大，任一即可：

- `FLEET_HOOK_NODE=<name>` 或 `FLEET_HOOK_NODE=all`：由 binary 內部改跑 node 腳本（單一 hook 回滾）。
- `FLEET_HOOK_OFF=1`：wrapper 完全不叫 binary，直接跑 node。任何非空值都算開啟。
- 把 `hooks/hooks.json` 該行還原成 `node ${CLAUDE_PLUGIN_ROOT}/hooks/<name>.js`。

## 風險

- wrapper 必須維持 mode 100755；遺失執行位元時四個 guard 啟動失敗，而 `onFailure: continue` 會放行。測試檢查 index mode。
- binary 存在時，判定結果由 binary 決定；與 node 版的一致性由 fleet 端驗收。

## 驗收

`hooks/tests/fleet-hook-run.test.sh`：無 binary 與 `FLEET_HOOK_OFF=1` 的 parity（含 exit 2 的阻擋案例）、假 binary 收到 `run <name>`、吞掉 exit code 的 mutant 必須轉紅。上線後以無 binary 與有 binary 兩條路徑各跑一次實際 hook。
