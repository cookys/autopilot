---
id: 01M8ZFNPAW57GJYMY6P9PJQAVQ
kind: issue
created: 2026-12-04T02:55:56.764Z
---
- **Since**: 2026-12-04
- **Problem**: <email> 寫進 shell 或 TS 測試造成語法錯，4 支 hooks 測試與 3 支 mods 測試紅；.hippo 與 project/backlog 被改寫後 hippo 擋提交；known-bad 與 corpus 反向樣本不該被改
- **Impact**: 每次跑都要手動還原約 21 檔並在 leak-guard-registry 逐檔登記
- **Trigger**: 下一次對任何 repo 跑 redact-tree --write
- **Source**: develop 清理 e67f4eccc 的 affected-suites 紅
- **Pointer**: none
- **Context**: scripts/redact-tree.js；預設略過 .hippo、project/backlog、known-bad、corpus；email 佔位改成 shell 安全字樣
