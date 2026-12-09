# hetero-review-loop 的 cap recheck 要涵蓋所有世代

Fleet-Task: 01M9BE2Y5H1FX2C2PEJ9B7MBVP · PM 裁定：沿用單上 2026-12-09 的 M6 上限路徑放行（01M9CRD46DYHDRK1VB84DWSXBK）

## cap-recheck-all-gens

問題：`hetero-review-loop.js recheck` 只重審最後一代的 findings，前幾代還沒解的 verified finding 會被漏掉。

機制：recheck 走訪第 1 到 `--generation` 代（不含 aborted），用既有的 ledger 關閉規則（dispositions.json 的 resolutions、釘住的 resolutions-addendum.json、後代以 id 取代）判斷未解項；每個 finding 帶 `from_generation`，修補差異由各 finding 的出處世代 head 起算。

驗收：`hooks/tests/repair-recheck.test.sh` 先紅後綠；sonnet 審查 SHIP-AS-IS。

回滾：revert 合併 commit。

## 範圍

```yaml
scope:
  - { id: cap-recheck-all-gens, repo: autopilot, paths: [scripts/hetero-review-loop.js] }
```

Codex 鏡像（platforms/codex/plugin/scripts/hetero-review-loop.js）隨之同步。
