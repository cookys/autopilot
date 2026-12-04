---
id: 01M8Z7YSD6E6Y8ZP0JT39NKQVM
kind: issue
created: 2026-12-04T00:41:06.214Z
---
- **Since**: 2026-12-04
- **Problem**: 手動 --runner cc-shim --endpoint X，X 恰是 reviewer rung 的端點且探測為 down 時，dispatch-review.sh 約 1102 行的 _FG_ENDPOINT != $ENDPOINT 防護沒有測試；刪掉該防護測試仍全綠。
- **Impact**: 防護被誤刪不會被發現，可能向剛失敗的同一端點再退回一次（BL-0591 的直接防線）。
- **Trigger**: 下次修改 dispatch-review.sh 退回選擇或 reviewer-cloud-fallback 測試時
- **Source**: BL-0450 審查 c04db43ef（ad166a7dfd03772cb）
- **Pointer**: none
- **Context**: 出處：commit c04db43ef 的審查 ad166a7dfd03772cb。要在 hooks/tests/reviewer-cloud-fallback.test.sh 補一條斷言。
