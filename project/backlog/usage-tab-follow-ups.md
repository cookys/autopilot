# band 用量分頁的後續整理（BL-0424）

usagetab g1/g2 審查留下的 Suggestion，都是顯示面的小修：

1. 空的 tier 會蓋掉別的 tier：mods/live/shell.ts 的 `pickUsageTier`（錨點 `export function pickUsageTier`）挑到一個空陣列時，`usageRows` 會當成沒有版面，別的 tier 就被擋住。
   已修（2026-12-31 核）：`pickUsageTier` 先濾掉空 tier（錨點 `if (Array.isArray(v) && v.length > 0) filled[k] = v`），再交給 `pickTier`。
2. 窄於 40 欄時退回最小 key：同一個函式在放不下任何 tier 時取最小的 key（當時的錨點已隨重構消失），內容再被截斷。
   已修（2026-12-31 核）：放不下任何 tier 時 `usageRows` 回一行 `shell.usage_nolayout`，不再取最小 key（錨點 `if (lines === null || lines.length === 0) return note(t('shell.usage_nolayout'))`）。
3. 指示符號 `›` 佔掉指示器 2 格，窄欄時吃掉內容寬度（用量分頁的列繪製，mods/live/band.tsx 的 `usageDraw` 一帶）。
   未修（2026-12-31 核）：現樹 `›` 仍佔 2 格（符號 1 格 + 後面 1 格空白），窄欄時照舊吃掉分頁列的可用寬度。這 2 格在 tab 分頁列，不在 `usageDraw` 的用量列：寬度錨點 `const moreW = more ? displayWidth(GLYPHS.structure.goto) + 1 : 0`，繪製錨點 `wrap="truncate">{GLYPHS.structure.goto}</Text>`（其後接一個 `<Text> </Text>`）。本單不修程式。
4. 一個測試標題寫錯：mods/live/live.test.ts 約第 7451 行，錨點是標題原文 `at 91 columns (en) / 83 columns (zh-TW) and up the 用量 tab is drawn and there is no`。錯誤是 en 在 90 欄時沒有用量分頁、`›` 還在；要到 91 欄（en）與 83 欄（zh-TW）以上才不會出現 `›`。測試本身的斷言是對的，只有標題寫錯。出處：usagetab g2 審查 db9a5e08。
   已修（2026-12-31 核）：標題已改成與實際一致；斷言未動。
5. mods/live/register.ts 的註解與程式漂移（錨點 `usageDraw(el, lines.length === 0 ? [[{ text: t('shell.room_none'), dim: true }]] : lines)` 附近；用量列來自其上方的 `legacyUsageRows(panelRaw, nowMs, mainCols, content, t)`）。

出處：usagetab 的 g1/g2 審查（2026-11-07）。
