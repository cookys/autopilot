---
id: 01M8YW2D6DX8F13A5QPK9XQ8Q8
kind: issue
created: 2026-12-03T21:13:21.869Z
---
- **Since**: 2026-12-03
- **Problem**: fleet upload 傳 252 位元組成功；傳 6MB、66MB 檔的 30MB 分段每次回 hub_unavailable，掛 send attachments 也一樣；文件上限是每段 20MB、每檔 50MB。
- **Impact**: 席位間無法用 fleet 搬大證據或 bundle，只能退回 rsync。交 fleet--claude。
- **Trigger**: fleet lane 排入；現在即可開工
- **Source**: fleet task 01M8TEEJBS79SN260H5FM2N81E
- **Pointer**: none
