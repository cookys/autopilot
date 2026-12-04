# 待決 Pane 左欄現況盤點（findings.md）

本文件盤點目前 `mods/live/wide/decide.ts`（寬版 209x49）與 `mods/live/pages/decide.ts`（窄版 / v7.4 框）在「待決」頁面左欄除了卡片題目之外，還放了哪些資訊，並標明「等你動手」與「我問」的現況位置。

---

## 1. 寬版左欄（`mods/live/wide/decide.ts`）

寬版幾何定義於 `mods/live/wide/geometry.ts:8-12`：
- 整體寬度：`BAND_COLS = 110`（欄 0–109）
- 左欄寬度：`BAND_LIST_COLS = 36`（分隔線在第 36 欄）
- 右欄寬度：`BAND_REPLY_COLS = 70`（欄 38–107）
- 內容列數：`BAND_BODY_ROWS = 12`（第 2–13 列）

目前左欄（`list`）除了卡片題目 `c.title` 之外，還放了以下項目：

1. **第 1 列摘要列（`summary`）** — `mods/live/wide/decide.ts:195, 201`
   - 顯示 `待決 N 張`（`WIDE_DECIDE_TEXT.summary`，`decide.ts:53`）
   - 視狀態附加 ` · 已選 M 張`（`decide.ts:55`）或 ` · 等你動手 K 張`（`decide.ts:54`）
   - 佔用掉左欄 12 列中的第 1 列。
2. **游標符號（`MARK_CUR`）** — `mods/live/wide/decide.ts:45, 199`
   - 焦點卡片前顯示 `▸`（`GLYPHS.structure.folded`），其餘顯示空白。
3. **狀態符號（`mark`）** — `mods/live/wide/decide.ts:198-199`
   - 已送出：`G.structure.up`（`↑`）
   - 已選：`MARK_DONE`（`✓`）
   - 等你動手：`MARK_ACT`（`▴`）
   - 未選：`·`
4. **卡片編號（`i + 1`）** — `mods/live/wide/decide.ts:199`
5. **已選選項字母（`：a` / `：b`）** — `mods/live/wide/decide.ts:199`
   - 若該卡已選，在題目後方直接接 `：${letterOf(c, p)}`。
6. **已送出標記（`已送出`）** — `mods/live/wide/decide.ts:57, 199`
   - 若該卡已送出，在題目後方接 ` 已送出`。
7. **溢位提示列（`listMore`）** — `mods/live/wide/decide.ts:58, 203-206`
   - 當 `list.length > 12` 時，第 12 列改顯示 `另 K 列在右邊「清單（續）」`，實際只露出 10 張卡片。

---

## 2. 窄版 / v7.4 框左欄（`mods/live/pages/decide.ts` 與 `mods/live/pages/layout.ts`）

窄版幾何與雙欄切換規則定義於 `mods/live/pages/layout.ts:19-23, 35-45`：
- 雙欄門檻：`DECIDE_DUAL_MIN_COLS = 83`（含 `±2` 遲滯 `DECIDE_HYSTERESIS = 2`）
- 分隔欄寬：`DECIDE_COL_SEP_W = 3`
- 左欄最小寬：`DECIDE_LIST_MIN_W = 34`，最大比例：`DECIDE_LIST_MAX_FRAC = 0.4`；未指定 `wantLeft` 時左右平分（83 欄時可用 80 欄，左欄 40 欄、右欄 40 欄）。
- 小於 83 欄時退回單欄模式；`maxRows < 10`（`DECIDE_COMPACT_MAX_ROWS`）時折疊為每張 1 列的緊湊清單。

在 `mods/live/pages/decide.ts` 中，清單項目除了題目外還包含：
1. **選取游標 `‣`**（`U+2023`，`pages/decide.ts:43`）
2. **選項字母 / 已選狀態**（`pickLetter` / `pickDigit`，`pages/decide.ts:47-48`）
3. **其他席位卡片標記**（`far` / T7 例外項目，顯示來源席位 `seat`，`pages/decide.ts:51, 64-71`）
4. **卡片狀態與等待時間**（`stale`、`age_s`、`orphaned` 等，`mods/live/model.ts:63-68`）

---

## 3. 「等你動手」與「我問」現況

- **「等你動手」出處**：
  - `mods/live/wide/decide.ts:16, 54, 85`（左欄摘要計數與右欄 `stepTitle`）
  - `mods/live/wide/help.ts:32`（`g 複製等你動手卡的網址`）
  - `mods/live/locales.ts`（語系字串）
- **「我問」現況**（`mods/live/askband.ts:8-10, 73-114`）：
  - 獨立於待決 pane 之外的 1–2 列帶狀區（`WIDE_COLS = 100`、`MAX_WIDE_ITEMS = 4`、`MAX_NARROW_ITEMS = 3`）。
  - 第 1 列顯示未答數與最新一則；第 2 列將最多 4 則平均切分寬度，導致題目約 60 字即被截斷。
