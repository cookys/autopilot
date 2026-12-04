---
id: 01M8ZDCM3BGRH0KBR8GMZ24MFB
kind: issue
created: 2026-12-04T02:16:02.411Z
---
- **Since**: 2026-12-04
- **Report**: 01M8ZD1S5B4XZGB5RETMFTND5M
- **Reply**: none
- **Problem**: check-single-home.sh 不解析註解，整行比對規則，註解內提到規則字樣也會被報。
- **Impact**: 只會多報不會漏報；多報時需人工略過。
- **Trigger**: 下次有人抱怨 check-single-home 誤報，或修改其規則掃描時
- **Source**: PM 裁定 01M8ZBMR5KAGYJACNSAHMR033G（單 01M8WGE7M8MZRSXRH2PGM2A0DC）
- **Pointer**: none
- **Context**: 出處：73bd2df86。PM 裁定採整行掃描，多報可接受，漏報不可。
