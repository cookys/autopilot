---
id: 01M8Y1PFD2V06PBMKMWBMD4H3H
kind: issue
created: 2026-12-03T13:32:27.938Z
---
- **Since**: 2026-12-03
- **Problem**: 乾淨 origin/develop 上 hooks/tests/test-identity-guard 就紅（4 支）：scripts/check-backlog-single-writer-bigdiff.test.js:15 含 PII 樣式 email、scripts/handoff-write.test.js:28 含 a@b.c、guard-stats.test.sh 呼叫 git 卻沒載入 lib.sh。與任何分支改動無關。
- **Impact**: 每次 affected 都出現分支外紅，需人工比對 develop 基準才能判讀，會讓真正的新紅被淹沒。
- **Trigger**: ready
- **Source**: autopilot lane base3 evidence 2026-12-03
- **Pointer**: none
- **Context**: 修法方向：測試改用佔位網域與 example.invalid 身分，guard-stats.test.sh 補 lib.sh。證據：scratchpad base3/evidence.md 與 odvs 回報。尚未收入 standing-reds 記憶清單。
