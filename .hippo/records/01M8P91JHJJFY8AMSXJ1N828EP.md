---
id: 01M8P91JHJJFY8AMSXJ1N828EP
kind: issue
created: 2026-11-30T13:06:56.178Z
---
- **Since**: 2026-11-30
- **Report**: 01M8P90E5G97G3D86EXZH2K8XE
- **Reply**: none
- **Problem**: c01 單只交了目錄半（bash-workdir-prefix）。工具半（每個新 session 手動 ToolSearch 載入 fleet MCP 等 deferred 工具）repo 內無任何 hook／腳本處理，grep ToolSearch 於 hooks／scripts 只命中測試檔。
- **Impact**: 每個新席位 session 仍要手動載入 fleet 工具才能回報；漏載會用錯的 shell fleet CLI（回覆落進無人讀的 inbox）。
- **Trigger**: PM 確認範圍一行後開工；工具載入點要先查 SessionStart hook 能否預載 deferred 工具
- **Source**: PM 01M8P90E5G（c01 單 01M8MW4ADW 標題的工具半，未做）
- **Pointer**: none
