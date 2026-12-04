---
id: 01M8N438RVD7NWBNCGZ8R15FNF
kind: issue
created: 2026-11-30T02:21:14.395Z
---
- **Since**: 2026-11-30
- **Problem**: console 第五版寬版面是選用功能（要開環境變數，幾何以 209x49 實測），有自己的按鍵表與提示行；B120 只改了舊版面，該面仍教舊鍵 p、n、s、y、x，缺新按鍵模型。
- **Impact**: 操作員席若開 v5，待決頁看到舊按鍵提示、新鍵模型不生效；未開則暫無可見影響，但設計稿範圍未写明 wide 面取捨。
- **Trigger**: PM 確認操作員席 AUTOPILOT_LIVE_V5 開關後：開則補齊 wide 面 HINT 與 hotkey（比照 B120 鍵表），關則在 b120 設計稿標明 wide 面不在範圍
- **Source**: reviewer MUST-FIX 01M8MD4T416EAYN7VT6PVCC9KX 2026-11-30
- **Pointer**: none
- **Context**: 寬版以環境變數 AUTOPILOT_LIVE_V5=1 開啟（幾何以 209x49 實測）；程式在 mods/live/wide/decide.ts、tree.tsx；B120 只改 v7.4 frame，舊鍵為 p/n/s/y/x。
