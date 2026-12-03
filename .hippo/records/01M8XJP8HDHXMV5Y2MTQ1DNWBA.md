---
id: 01M8XJP8HDHXMV5Y2MTQ1DNWBA
kind: issue
created: 2026-12-03T09:10:12.269Z
---
- **Since**: 2026-12-03
- **Problem**: 備援端點若是用另一個主機名指向剛失敗端點的同一個公開位址，同端點檢查只比名稱與主機字串，仍會選它。
- **Impact**: 向同一台伺服器多做一次失敗的退回後結束；位址逐一分級，不放寬守門或隱私分級，資料不會送到別的伺服器。
- **Trigger**: 實際設定出現同一伺服器的兩個主機名時
- **Source**: BL-0450 審查 fallback-host-alias（codex/gpt-6.1-terra 2026-12-03）
- **Pointer**: none
- **Context**: Repro: A and fallback B are different hostnames of one public IP; A down; one retreat to B ends no_verdict. Compare resolved addresses in resolve-review-loop.sh.
