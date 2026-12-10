# bash-poll-loop：迴圈裡帶 sleep 一律擋下

Fleet-Task: 01M9G8XFF59M4X3B92HJHMZ2DZ（PM P0；PM 裁定 01M9GCP6GQ）

## 問題
depth0-delegate-gate 的 detectBusyLoop 只擋空迴圈，以及只寫 until grep 而沒有 sleep 的迴圈；迴圈裡帶 sleep 的從來不擋。fleet 席跟子代理照樣用迴圈加 sleep 輪詢，燒額度。

## 做法
foreman-guard 新增規則 bash-poll-loop：對所有 Bash 呼叫者生效，只要 until、while、for 的迴圈本體在命令位置呼叫 sleep，就擋下。timeout、env 包起來的 bash -c 與 eval 會保留引號內的腳本一起判斷。擋下訊息印出能通過的寫法：fleet watch 的 pid、until-file、until，或 Monitor，或前景一行 timeout。模式表登記為 block。

## 已知限制（PM 裁定停在第 3 代）
- 會放行（漏擋）：NAME=v bash -c、bash -c $'…'、加了引號的命令字。不追，等 gate-block-count 或軌跡出現真實案例再處理。
- 會誤擋：在 bash -c 裡印出的迴圈字樣。擋下訊息會印出能通過的寫法。

## Scope（M6）
```yaml
scope:
  - { id: bash-poll-loop, repo: autopilot, paths: [hooks/foreman-guard.js, hooks/foreman-guard.test.js, hooks/gate-modes.json, docs/dev/gate-modes.md] }
```

## Review log
grok-4.7 low 實作三輪；grok-4.7 medium 審查：g1、g2、g3 都判 FIX-THEN-SHIP，依 PM 裁定 A 停在 g3（/fast/seats-twgame/tmp/gates/p0nc/c3-rv.out）。
