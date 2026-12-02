---
id: 01M8PFJAVEEBZRHS5THBNEPMR6
kind: issue
created: 2026-11-30T15:00:56.814Z
---
- **Since**: 2026-11-30
- **Report**: 01M8PFCT7FKG4BZTM84QAR623R
- **Reply**: 2026-11-30 01M8PFCT7FKG4BZTM84QAR623R
- **Problem**: 遊戲組在 git commit 的訊息裡只是寫到 kimi 這個詞，整條指令就被擋，理由是會把主機事實送給中國供應商。實際上沒有任何呼叫或外送。
- **Impact**: 誤擋讓正常的提交和紀錄指令失敗，使用者要改寫訊息繞過，浪費時間，也讓人不信這道守門。
- **Trigger**: 下次排守門修正時：只對實際執行的 argv 找 kimi／moonshot 程式，引號字串與 heredoc 的敘事提及不擋
- **Source**: game-lead fyi 01M8PFCT7F（ledger372）
- **Pointer**: none
- **Context**: 已合併：雙引號內被替換的指令現已加上防護（僅收緊）。回報的誤報尚未修好；另有兩則 heredoc 案例仍在。
