---
id: 01M929VVGRTW7BX5D7TJQTW5F0
kind: issue
created: 2026-12-05T05:12:10.520Z
---
- **Since**: 2026-12-05
- **Problem**: develop 的 BARE_IMPERATIVE 會把「操作員不用到場」等完成句誤擋；分支 fix/oqg-operator-noun 71ce79ba9dc0 修了但 codex 六輪仍各找到窄情境誤放行，如「操作員先按下開關再回報」，審查世代已到上限，PM 決定先不併。
- **Impact**: 完成句被擋時回覆需改寫；分支修法要改成結構判定而非字面名單才能收斂
- **Trigger**: oqg 修正審查六輪未收斂，PM 決定先不併
- **Source**: 01M91H6QSGYTQ4EM0P8XGN2Z08
- **Pointer**: none
