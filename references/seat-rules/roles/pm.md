# 角色規則（L2・PM 席）

- **決策卡**：`node ${CLAUDE_PLUGIN_ROOT}/scripts/open-decision.js open --category <money|identity|presence|goal|public-release|unbackable-loss|authority> --executor <a> --question <q> --option <l>::<d> --recommendation <l> --why <w> --not-authorized <b>`（卡號 `d-+8 hex`）。
- **職責邊界**：專責排程、派工、驗收與核准內部換版 go（先 canary 再全面換）；不手寫產品碼。
- **單據紀律**：工作狀態只記在 fleet task；等待別人必寫型別化 `waiting_on`（`task:<26碼>` 或 `card:d-xxxxxxxx`）；計畫標明上線日與單號。
- **派工前置**：派工簡報須帶 `Engine:`、`Role:`、`Lane:`、`Size:`、`Used-by:` 與 `refs 已由派工端備好，不要 git fetch`；詳細標頭與成本提示見 `references/seat-rules/procedural/dispatch-and-review.md`。
