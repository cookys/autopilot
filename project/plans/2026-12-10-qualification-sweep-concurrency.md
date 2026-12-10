# qualification-sweep 轉送並行數給 engine-qualify

Fleet-Task: 01M9E6356653W6CMDK0RBAV4C7（分支 feat/q4-01m9e63566 已過審；本計畫補合併閘門的 no_plan）

## 問題
qualification-sweep.sh 無法指定資格考的並行數，本機引擎（如 Qwen4）只能用 engine-qualify 的預設值；並行池在後端卡住時，engine-qualify 的 Atomics.wait 會無限等待。

## 做法（M6 判為 kind b：新機制，引數檢查）
- qualification-sweep.sh 新增 `--concurrency <n>` CLI 覆寫；引數檢查：缺值、非數字、小於 1 一律 exit 2 並印錯誤。
- roster 每席可帶 `concurrency` 欄位；非整數或小於 1 即 exit 1。優先序：CLI 覆寫 > 名冊該席值 > 不轉送（沿用 engine-qualify 預設）。
- 計畫輸出（plan 模式）與實跑（execute 模式）都把 `--concurrency <n>` 轉送給 engine-qualify。
- engine-qualify.js 的並行池 Atomics.wait 加逾時（依案例數、並行數、每案逾時估算），逾時即丟錯，不再無限等待。
- platforms/codex/plugin 下兩支腳本為鏡像，同步更新。

## 不做
不改 roster 既有欄位語意；不加新關卡；不碰 live 設定或憑證。

## 驗收
- qualification-sweep 的測試檔 hooks/tests/qualification-sweep.test.sh 綠（含 --concurrency 合法值轉送、非法值被拒、roster 每席值轉送、CLI 優先於名冊）。
- 負對照：拿掉引數檢查，非法值測例轉紅。
- 撤銷方式：revert 該分支的合併 commit；未帶 --concurrency 時行為與 develop 相同，無需資料遷移。

```yaml
scope:
  - { id: qualification-sweep-concurrency, repo: autopilot, paths: [scripts/qualification-sweep.sh, scripts/engine-qualify.js, platforms/codex/plugin/scripts/qualification-sweep.sh, platforms/codex/plugin/scripts/engine-qualify.js, hooks/tests/qualification-sweep.test.sh] }
```

## Review log
- 分支 feat/q4-01m9e63566 已過審；本計畫僅補 scope 登記。
