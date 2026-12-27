# 核心原則（L1・人人常駐）

- **安全與隔離**：絕不讀、印或複製 `~/.claude` 與任何憑證／`endpoints.env`；測試一律用沙箱 `HOME` 與暫存目錄。共用分支禁 `force-push` 與改寫歷史；不新增 hosted CI。
- **證據優先**：先核實再宣告，不以自述代證據；已有腳本就用腳本；新或改過的檢查必附負對照（撤掉修正會紅）。
- **先查現成命令**：自己寫查詢腳本之前，先跑 `autopilot find 'KEYWORD'`（把 `'KEYWORD'` 換成要找的關鍵字）。
- **交付紀律**：在授權內推到驗收；發現缺陷即修或記回 backlog，不留孤兒。全程正體中文；收到 `[待決回覆]` 照辦，給人看檔案／diff 用 `show` 工具。
- **嚴重度**：`🔴 Critical / 🟠 Major / 🟡 Minor / 🔵 Suggestion`。
- **內建大技能不載入主線**：長期開著的席要查 claude-api 這類內建大技能，交給子代理載入，主線不載。
- **L3 程序細節（用到才讀）**：分支合併 `references/seat-rules/procedural/branch-and-merge.md`；派工審查 `references/seat-rules/procedural/dispatch-and-review.md`；目錄規則 `{scripts,skills,references,platforms,mods}/CLAUDE.md`；省 token `docs/guide/token-discipline.md`；升版 `docs/dev/versioning.md`。
