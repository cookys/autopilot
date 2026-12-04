---
id: 01M7894ZER9FK37M3BEBXHAASA
kind: issue
created: 2026-10-20T00:00:00.000Z
---
- **Since**: 2026-10-20
- **Report**: 01M5AMCPARPY10G4GYCJAKT80X
- **Reply**: 2026-10-20 01M5AMDBG5B1ZDDVFD1CPTKM3Y
- **Problem**: agy 一點四點二在無頭模式輸出很大（約六千詞元以上）時，會印出成功信封，但行程不結束，要等外面逾時。一點二點一不會。
- **Impact**: 派工審查的 agy 席可能一直等行程結束，審查因此卡住。
- **Trigger**: when codepower confirms a fix or workaround on their side, or the first agy review seat run that hangs after a closed envelope
- **Source**: PEER-REPORTED codepower 2026-10-20
- **Pointer**: project/backlog/agy-142-headless-envelope-no-exit.md
- **Context**: 修正已合併（82a681284）：agy 印出 SUCCESS 卻不結束時仍保留答案。僅以 stub agy 驗證。剩餘：用真實 agy 再查。
