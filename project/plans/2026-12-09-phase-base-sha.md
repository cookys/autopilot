# Mode A 的 phase base 在 collect 時固定成 sha，develop 移動不再讓重算範圍對不上

Fleet-Task: 01M9BE2SP571RTM621ZEGEGDGJ · PM 01M9CPB0Y4（重排表第 2 項，今天交）

## phase-base-sha

問題：`hetero-review-loop.js collect` 只記下 `--phase-base` 的符號名（例如 `origin/develop`）。合併閘門的 `check-phase-review-receipt.js` Mode A 之後重算 diff 時，同一個符號名已經指到新的 develop，算出的範圍跟當初審查的不同，於是誤擋。

機制：

1. collect 時把 `--phase-base` 解析成完整 commit sha，寫進 `phase-<phase>.base`、`chain.json` 和 `range.json`。
2. Mode A 一律用存下的 sha 重算範圍。呼叫端給的符號名若解析成別的 sha，失敗訊息同時列出兩個 sha，不默默改用新的 sha。

驗收：

- check-phase-review-receipt 的 hooks 測試新增案例，修正前紅過：collect 之後把 develop 往前推一個 commit，Mode A 仍以存下的 sha 通過；給一個解析成別的 sha 的符號名會失敗，訊息列出兩個 sha。
- astra g1 SHIP-AS-IS @8ddf31b406。
- 上線：合併後下一次以 `origin/develop` 為 phase base 的審查收據，在 develop 已移動的情況下合併閘門照樣通過；在本單讀回一次。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: phase-base-sha, repo: autopilot, paths: [hooks/tests/check-phase-review-receipt.test.sh, scripts/check-phase-review-receipt.js, scripts/hetero-review-loop.js, platforms/codex/plugin/scripts/check-phase-review-receipt.js, platforms/codex/plugin/scripts/hetero-review-loop.js, project/plans/2026-12-09-phase-base-sha.md] }
```
