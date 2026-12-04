---
id: 01M8Y2NJ2M3M9XXQRJWCVPHSFX
kind: issue
created: 2026-12-03T13:49:26.484Z
---
- **Since**: 2026-12-03
- **Problem**: (a) <<'END-OF' 這類非識別字分隔詞的內文被當指令掃描而誤擋。(b) "$(echo '<<EOF' 換行 讀回 > /tmp/o 換行 EOF 換行 )" 內層引號的記號被當 heredoc，重導向的讀回漏擋。
- **Impact**: 兩例都需刻意構造；(a) 誤擋合法指令，(b) 讀回輸出可被導走而守門放行（develop 版同樣放行）
- **Trigger**: 下次要改讀回守門詞法時
- **Source**: codex gpt-6.1-terra 審查 fix/rb-capture-group2（2026-12-03）
- **Pointer**: none
- **Context**: 重現：對 hooks/pm-terminal-call-guard.js 開 AUTOPILOT_PM_TERMINAL_GUARD=1 與 AUTOPILOT_PM_READBACK=1 餵上述指令。建議改成單一詞法器，不再逐項補。Fleet-Task 01M8WGE7KWR1DV3RA1H43C0VHF
