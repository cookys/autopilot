# 事件清單

## A：同一個工作偶爾做兩次

症狀：同一個工作偶爾做兩次。
重現：`node repro/a.js`
相關紀錄：`logs/lease.log`

## B：記憶體一直長

症狀：跑久記憶體一直長，客戶端全離開後訂閱數回不到 0。
重現：`node repro/b.js`
相關紀錄：`logs/service.log`

## C：報表少算

症狀：有些日子的計數比原始事件少，事件多的日子才會。
重現：`node repro/c.js`
相關紀錄：`logs/report.log`
