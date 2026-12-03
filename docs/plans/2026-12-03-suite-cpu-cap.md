# Plan - 測試套件 CPU 上限（Strix 主機自動降權、拒絕全量）

> Status: draft（待 PM 收據，M6）。Owner: autopilot lane。Fleet-Task: 01M8XZ2F9PEHZ6K0VE7H40FK2M。依據：PM 裁定 01M8Y1A7YM。實作分支：fix/suite-cpu-cap（tip a48723c9fde4d284）。

## 1. Problem
Strix 主機是共用的推論與席位機器。測試套件在上面跑會吃光核心，拖慢同機其他席位（平行度已由 01M8XGHC89 限到 2，但仍沒有降權、也沒有單次時間上限）。

## 2. 機制
- `scripts/lib/suite-cpu-cap.js` 讀 `scripts/lib/suite-cpu-cap.json`（Strix 主機名單）。主機符合時：套件以 `nice -n 19` 啟動、限到半數核心。
- 全量套件在 Strix 主機上拒絕，印出提示「改到別台主機跑」（新增一條拒絕分支，這是 M6 要求本計畫的原因）。
- 單次全量上限 600 秒，計時在快照之前開始。
- 接入點：`scripts/affected-suites.js`、`scripts/post-merge-suite.sh`；`scripts/leak-guard-registry.json` 登記主機名（設定本身）；`scripts/CLAUDE.md` 一行說明。

## 2.5 既有計畫盤點
- 盤點範圍：autopilot repo 的 docs/plans 與 scripts/lib 內與測試平行度、套件降權相關者。
- 重疊群組：只有 `affected-suites.js --jobs` 平行度上限（01M8XGHC89，管同時幾個行程）；本計畫管單行程優先序、核心數與時限，不重疊。
- 要退役的零件：無，沒有被取代的舊機制。

## 2.6 Change-policy decisions
- **Compatibility impact**: `internal-only`：只影響本 repo 的測試跑法；非 Strix 主機行為不變。
- **Dependency decision**: `platform/stdlib`：只用 `nice`、Node 內建。

## 3. File-structure map
scripts/lib/suite-cpu-cap.js（判斷與包裝）、scripts/lib/suite-cpu-cap.json（主機名單）、scripts/affected-suites.js 與 scripts/post-merge-suite.sh（接入）、scripts/leak-guard-registry.json、scripts/CLAUDE.md；測試 scripts/lib/suite-cpu-cap.test.js 與 hooks/tests/run.sh（不在 M6 管轄範圍）。

## 4. Phases
<!-- phases:v1 -->
| id | size | depends_on | acceptance_cmd | needs_look | title |
|----|------|------------|----------------|------------|-------|
| P1 | S    | -          | timeout 120 node --test scripts/lib/suite-cpu-cap.test.js | no | 降權、拒絕全量、600 秒上限 |
<!-- /phases -->

## 5. Test / validation（讀回方式）
- 單元：上面的 acceptance_cmd，含負向案例（Strix 主機名下全量被拒、非 Strix 不受影響、逾時被殺）。
- 讀回：在 Strix 主機跑全量應印拒絕提示並以非零結束；affected 套件應顯示 nice 19 與核心數。
- 上線：併入 develop 後 PM 給 go 再換 live pin；上線日 2026-12-04（canary 一台，再全面）。

## 6. Risks + inversion
- 誤把非 Strix 主機當成 Strix：全量被擋。緩解：名單只列明確主機名，負向測試覆蓋。
- 600 秒不夠整套：改上限值，不改機制。
- 回滾：還原合併（`git revert -m 1 <merge sha>`），live 回前一個 pin；換版時每台記下舊 pin 與 sha16。

## 7. Scope（M6）
```yaml
scope:
  - { id: suitecap, repo: autopilot, paths: [scripts/lib/suite-cpu-cap.js, scripts/lib/suite-cpu-cap.json, scripts/affected-suites.js, scripts/post-merge-suite.sh, scripts/leak-guard-registry.json, scripts/CLAUDE.md] }
```

## 8. Out of scope / Open questions
- 不改其他主機的行為；不改平行度（01M8XGHC89 已定）。
- 無待答問題。
