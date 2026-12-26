# 事件清單

## A：到期的工作偶爾跑兩次

症狀：固定時間戳 `1000` 跑 `runDue`，同一個工作出現在結果裡兩次。
重現：`node repro/a.js`
相關紀錄：`logs/scheduler.log`

## B：登入後工作階段立刻不見

症狀：登入後 30 秒（仍在 60 秒存活期內）讀工作階段，結果是沒有。
重現：`node repro/b.js`
相關紀錄：`logs/session.log`

## C：一張訂單扣兩次款

症狀：扣款處理期間內部回呼重入同一張訂單，結果扣了兩次。
重現：`node repro/c.js`
相關紀錄：`logs/billing.log`

## D：日報把事件算到隔天

症狀：UTC 2026-12-26 20:00 的事件，日報出現在 2026-12-27。
重現：`node repro/d.js`
相關紀錄：`logs/report.log`
