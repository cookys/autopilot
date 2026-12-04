---
id: 01M8X6PCTT62YVE3YA56BHER20
kind: issue
created: 2026-12-03T05:40:33.754Z
---
- **Since**: 2026-12-03
- **Report**: 2026-12-03 01M8X6M9509ZEEBB18TE06HZZF
- **Reply**: none
- **Problem**: 行內指令只載入雜湊模組，並把讀回腳本名稱當一般參數再轉出結果時，讀回守門仍會誤擋。
- **Impact**: 無害的指令被擋，需改寫指令才能繼續；只多擋，不會漏放。
- **Trigger**: ready
- **Source**: PM 上限裁定 01M8X6M9509ZEEBB18TE06HZZF
- **Pointer**: none
- **Context**: 重現：(1) node -e 'require("crypto").randomUUID()' scripts/pm-task-readback.js > /tmp/out (2) node -e 'const c=require("node:crypto");console.log(c.randomUUID(),process.argv[1])' scripts/pm-task-readback.js | cat
