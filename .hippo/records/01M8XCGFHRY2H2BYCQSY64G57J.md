---
id: 01M8XCGFHRY2H2BYCQSY64G57J
kind: issue
created: 2026-12-03T07:22:11.384Z
---
- **Since**: 2026-12-03
- **Problem**: 匯出掃描器不認得 throw 等運算式起點，正規表示式裡的 require 字樣會被當成引用。
- **Impact**: 匯出可能誤擋（不會漏放）。
- **Trigger**: 匯出掃描器下次修改時
- **Source**: codex gpt-6.1-sol 第三代審查 fix/bl-0559；PM 裁定 01M8XCECBQ
- **Pointer**: none
- **Context**: 程式在 tools/release/export-public.js 的 canBeRegex（不認 throw 等起點）。
