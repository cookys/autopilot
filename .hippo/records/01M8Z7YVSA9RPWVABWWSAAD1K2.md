---
id: 01M8Z7YVSA9RPWVABWWSAAD1K2
kind: issue
created: 2026-12-04T00:41:08.650Z
---
- **Since**: 2026-12-04
- **Problem**: scripts/resolve-review-loop.sh 約 1230–1255 行用 getent ahosts 解析 rung 主機，解析不到就 exit 3。
- **Impact**: DNS 暫時失效會讓整個 resolver 失敗，所有審查無法派工。
- **Trigger**: 下次修改 resolve-review-loop.sh 的 rung 主機解析時，或 DNS 暫時失效造成審查無法派工時
- **Source**: BL-0450 審查 c04db43ef（ad166a7dfd03772cb）
- **Pointer**: none
- **Context**: 出處：commit c04db43ef 的審查 ad166a7dfd03772cb。建議改成解析不到只讓退回 rung 失效，不讓整個 resolver 失敗。
