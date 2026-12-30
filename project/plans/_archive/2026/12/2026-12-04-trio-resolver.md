# Plan - 審查三人組（trio）單一解析表

> Status: draft（待 hetero plan loop，再待 PM 收據）。Owner: autopilot lane。Fleet-Task: 01M8TB0X0BHRDY7PAC1Y53AQ60。上線日：實作另開子單。logical_plan_id: trio-resolver。
> 依據：操作員口令「find the trio to review」必須在每台機器得到同一組三人：fable 5.2（`claude-native:claude-fable-5-2`）、astra 6.2（codex，slug `gpt-6.2-astra`）、agy neon（`agy:gemini-4-neon-high`，見 `scripts/lib/noncq-pools.json` 的 `agyneon`）。

## 1. Problem
`scripts/hetero-panel.sh` 預設只解一位 reviewer，`--astra` 再加第二席 `codex:astra`（檔頭第 7–9 行、第 48–50 行、第 153–155 行）。`scripts/dispatch-panel.js` 的 `MODEL_ALIASES.astra` 已是 `gpt-6.2-astra`（第 81–85 行）。沒有一張表同時列出三人，各主機的 HOME／config 覆寫 reviewer 時會各解各的。

## 2. 設計
- M1：在 `scripts/lib/routing-table.json` 加一筆 `trio`（三席，順序固定：fable、astra、neon）。`scripts/lib/routing-table.js` 增加讀取；`scripts/resolve-dispatch.sh --role trio` 印這三席，不走 reviewer 預設、不吃私人 lane 的單席覆寫。缺本機 `codex` 或 `agy` 時仍印該席，並標 `available: false`，禁止靜默刪席。PM 席主機沒有這兩支 binary 時走這條，不改走遠端 runner。
- M2：`scripts/hetero-panel.sh --trio` 只消費 resolver 的三席再交給 `scripts/dispatch-panel.js`。`--astra` 與預設單席維持原樣。`--trio` 與 `--astra` 同時給則 usage exit 2。
- M3：擴充既有 `scripts/hetero-panel.test.sh`。兩組不同 `HOME` 與 routing config（一組空、一組把 reviewer 改成別的模型），`--role trio` 的三個 `runner:model` 必須逐字相同。負控制：拿掉或改壞 `trio` 其中一席，同一斷言必須紅。

## 3. 完成態讀回
兩台主機各跑一次 `scripts/resolve-dispatch.sh --role trio`，三個席名與順序相同。其中一台是 PM 席主機（無 `codex`、無 `agy`）：該主機仍印出 astra 與 neon，`available: false`，不刪席、不改叫遠端 runner。有 binary 的主機同一席為 `available: true`。席名相同即過；available 允許因本機 binary 而不同。

## 4. Rollback
`git revert` 實作那個 commit：刪 `trio` 表項與 `--trio`，面板回到「預設席＋`--astra`」。無資料遷移。

## 5. 不做
不改 `MODEL_ALIASES`、不改預設 reviewer、不把 `platforms/codex/plugin/scripts/lib/routing-table.json` 另作第二份真相、不在本計畫寫程式、不派真實審查、不為缺 binary 的主機接遠端 runner。

## 6. Scope（M6）
```yaml
scope:
  - { id: M1, repo: autopilot, paths: [scripts/lib/routing-table.json, scripts/lib/routing-table.js, scripts/resolve-dispatch.sh] }
  - { id: M2, repo: autopilot, paths: [scripts/hetero-panel.sh] }
  - { id: M3, repo: autopilot, paths: [scripts/hetero-panel.test.sh] }
```
