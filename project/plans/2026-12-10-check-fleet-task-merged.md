# check-fleet-task-merged：查單號是否已合進 develop

Fleet-Task: 01M9F90060BS5RM71TAG5DTJRP（PM 收單主目標裁示 01M9G14Y6AVHZ784MATKGAKCBP）

## 問題
requeue 後重送的單多半早已合進 develop，派工前沒有一支腳本能一次回答「這個單號合了沒」，只能手打 git log --grep。

## 做法
- scripts/check-fleet-task-merged.js 接 26 碼單號，可選 --repo、--ref、--json；預設 cwd 與 origin/develop，用 git log --grep 後再以整行比對 `Fleet-Task: <id>` trailer（句中提到不算）。
- 退出碼：0 未合、3 已合（印短 sha）、2 單號格式錯、1 git 錯誤。
- codex 鏡像逐字相同。

## 不做
不改任何 hook 或閘門；不寫入 repo。

## 驗收
hooks/tests/check-fleet-task-merged.test.sh 全綠，含句中提及的反向測例。

## Scope（M6）
```yaml
scope:
  - { id: check-fleet-task-merged, repo: autopilot, paths: [scripts/check-fleet-task-merged.js, platforms/codex/plugin/scripts/check-fleet-task-merged.js, hooks/tests/check-fleet-task-merged.test.sh] }
```

## Review log
- grok-4.7 一輪 SHIP-AS-IS，0 條（/fast/seats-twgame/tmp/gates/foreman/t5.rev.json）。
