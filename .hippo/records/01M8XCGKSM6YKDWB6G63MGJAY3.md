---
id: 01M8XCGKSM6YKDWB6G63MGJAY3
kind: issue
created: 2026-12-03T07:22:15.732Z
---
- **Since**: 2026-12-03
- **Problem**: decodeJsString 只收 1 到 6 位十六進位；超過 6 位（前導零）的合法大括號跳脫不解碼。
- **Impact**: 用這種寫法引用被排除的測試檔時，匯出不會擋下。
- **Trigger**: 匯出掃描器下次修改時
- **Source**: codex gpt-6.1-sol 第三代審查 fix/bl-0559；PM 裁定 01M8XCECBQ
- **Pointer**: none
