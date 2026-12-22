# 隱式本地派工帶實際服務的 model id；量測窗只擋真的用到量測主機的派工

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J（併 01M9BB6PEJXW8TJTXASDCM3YF6）· PM 01M9BRXSMN（第 1–4 點）、01M9BSPCJC（第 2 點：量測窗同一次合併）

## local-served-model

問題：

1. 不指定 runner 的派工選到本地 glm_local 時，派工帶的是家族名 `glm`。預探測拿這個名字去比對 `/models` 清單，比對不到就判 unreachable，結果退回雲端。
2. loopback 而且沒有 token 時，cc-shim 拒跑（tokenless 原本只認 plaintext_private）。
3. tip-verify 起測試時會繼承 live 的 `AUTOPILOT_ENDPOINT_*`，測試因此讀到真實端點。
4. 量測窗（strix-bench-window）對 local 和 auto 一律生效，建置主機自己的 loopback GLM 也被擋下，四次誤擋就是這樣來的（01M9BB6PEJ）。

機制：

1. 預探測（PM 01M9BRXSMN 第 3 點）：
   - `/models` 只要列出任何一個模型，端點就算可達；清單是空的就判 unreachable。
   - 沒有明確給 `--model` 的派工，改用端點實際服務的 id（`PROBE_SERVED_MODEL`），也匯出給 reviewed-implementer。
   - 明確給了 `--model` 的派工照舊釘住：不在清單上就是 unreachable。`dispatch-review` 和 `dispatch-consult` 一律釘住。
   - served id 不經過分隔字元清洗，原樣傳回；含空白或控制字元的 id 直接丟棄。
   - `local-impl-slot` 的 health 判斷規則相同：清單有設定的 id 就用它，否則用清單第一個。
2. tokenless 條件改成 `plaintext_private` 或 `loopback`。
3. tip-verify 的子環境刪掉所有 `AUTOPILOT_ENDPOINT_*`（PM 01M9BRXSMN 第 4 點）；local-impl-slot 測試開頭也清掉 process.env 裡的同名變數。
4. 量測窗的判斷移到端點解析和預探測之後、建立 worktree 之前：
   - 沒有端點的雲端 runner，或端點不在 local-sandbox-endpoints.json 上：不等。
   - 清單讀不到：等。
   - 清單上的端點在遠端主機：等。
   - 清單上的端點在 loopback（只認 dotted-quad 127/8、localhost、::1）：只有這台主機設成量測主機時才等。設定方式是新設定 `bench_window_loopback`，或環境變數 `AUTOPILOT_BENCH_WINDOW_LOOPBACK=1`。

驗收：

- 測試都在修正前紅過（負控制已跑過）：
  - local-default：從 worker 寫在 worktree 裡的 local-argv 讀回 `--model` 實際 id、loopback base、tokenless 佔位 token；另測清單只有其他 id 時改用那個 id。
  - preprobe：空清單判 unreachable；明確給 `--model` 時釘住；served id 原樣傳回。
  - bench-window：
    - 不帶參數的派工不查鎖；
    - 遠端端點會等；
    - `127.` 開頭的 DNS 名稱會等；
    - 有設定量測主機時，loopback 會等；
    - 沒有設定時，loopback 不查鎖，直接走到 runner。
  - local-impl-slot：任一模型可達。
- 上線：換版後派三張 XS 真單，不帶 runner，走本機（PM 01M9BSPCJC 第 4 點）。讀回 runner local、glm_local、實際 id、雲端額度 0；三張過兩張就算本機路線正式可用。
- 量測主機那一台，由 infra-repo 在它的 `~/.autopilot/config.json` 設 `"bench_window_loopback": 1`。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: local-served-model, repo: autopilot, paths: [docs/guide/settings-reference.md, hooks/tests/bench-window-yield.test.sh, hooks/tests/dispatch-hetero-local-default.test.sh, hooks/tests/endpoint-preprobe.test.sh, scripts/dispatch-consult.sh, scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, scripts/leak-guard-registry.json, scripts/lib/config-keys.json, scripts/lib/endpoint-probe.js, scripts/lib/endpoint-probe.sh, scripts/lib/local-impl-slot.js, scripts/lib/local-impl-slot.test.js, platforms/codex/plugin/scripts/dispatch-consult.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/leak-guard-registry.json, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/endpoint-probe.js, platforms/codex/plugin/scripts/lib/endpoint-probe.sh, platforms/codex/plugin/scripts/lib/local-impl-slot.js, project/plans/2026-12-09-local-served-model.md] }
```
