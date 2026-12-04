---
id: 01M91Q8P7FE0H0PAV4DF55WR4P
kind: issue
created: 2026-12-04T23:47:08.143Z
---
- **Since**: 2026-12-04
- **Problem**: 取消範圍只在請你/麻煩你前截斷會吞掉其他請求；請求前有先/再修飾語會漏掉；完成述語沒套用到 LOGIN_CMD/DUTY；省略主詞的否定操作被判成請求；解釋登入規則的句子被判成請求。
- **Impact**: 前兩類會放行該擋的實體操作請求，後三類會誤擋正常回覆；影響只在 Stop 閘的判定，不會漏出機密。
- **Trigger**: oqg 結構判定已併入 develop，下一輪處理 codex 審查剩餘的五類判定缺口
- **Source**: oqg codex review 01M91H6QSG
- **Pointer**: none
- **Context**: PM 裁決 01M91Q5SMKQJ5FHZQ96XND29VC，世代上限 pm_adjudicated
