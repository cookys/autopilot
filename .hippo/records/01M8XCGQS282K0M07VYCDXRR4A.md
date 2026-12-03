---
id: 01M8XCGQS282K0M07VYCDXRR4A
kind: issue
created: 2026-12-03T07:22:19.810Z
---
- **Since**: 2026-12-03
- **Problem**: template 插值裡的行註解若以 CR 或 U+2028/2029 結尾，掃描器會吞掉後面的內容。
- **Impact**: 之後的引用可能漏掃，匯出不會擋下。
- **Trigger**: 匯出掃描器下次修改時
- **Source**: codex gpt-6.1-sol 第三代審查 fix/bl-0559；PM 裁定 01M8XCECBQ
- **Pointer**: none
