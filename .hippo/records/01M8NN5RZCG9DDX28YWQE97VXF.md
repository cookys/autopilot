---
id: 01M8NN5RZCG9DDX28YWQE97VXF
kind: issue
created: 2026-11-30T07:19:42.316Z
---
- **Since**: 2026-11-30
- **Report**: 01M8NN4HNJ3SE679GPTNSGGMAQ
- **Reply**: 2026-11-30 01M8NN4HNJ3SE679GPTNSGGMAQ
- **Problem**: origin/main 停在 2.34.9，落後 develop 8554 個 commit（develop 為 3.0.0-alpha.14）。要先跑完整套件、處理基線紅燈，再 --no-ff 合 main。live pin 現在釘 develop sha，不依賴 main。
- **Impact**: main 與 live 脫節；外部若以 main 為準會拿到 2.34.9。不擋 665927c60 換版。
- **Trigger**: 完整套件與基線紅處理完，PM 排定時間
- **Source**: PM 裁示 01M8N51FG2Q8Z6S21RS9CZ2TFZ（c01 單 01M8MW4ADW 的合 main 項拆出）
- **Pointer**: none
