// mods/live/wide/geometry.ts - console v5 wide band (design: gen_wide_all.py, 209x49): the switch to the wide layout and the draft's geometry.
// Pure. The wide band is used only when the host gives >= WIDE_MIN_COLS columns and >= WIDE_MIN_ROWS rows; every other size keeps the v7.4 frame untouched.

export const WIDE_MIN_COLS = 200 // enter W at this width (209x49 is the measured case)
export const WIDE_MIN_ROWS = 17 // the band's height at 209x49 (the host's floor(rows/2) includes the prompt)
export const DECIDE_DOCK_MAX_ROWS = 17 // band rows below this go to the decide dock (the box at <17 rows only has the list layer); at 17 rows or more the band box stays
export const WIDE_HYSTERESIS_COLS = 4 // once in W, leave only at WIDE_MIN_COLS - WIDE_HYSTERESIS_COLS (196) or less: 197 stays W, 196 leaves

export const BAND_ROWS = 17
export const BAND_COLS = 110 // columns 0-109
export const BAND_LIST_COLS = 36 // the divider sits at column 36; the list column is to its left
export const BAND_REPLY_COLS = 70 // the reply column's width (columns 38-107)
export const BAND_BODY_ROWS = 12 // content rows of the two columns (rows 2-13)
export const PANE_COLS = 94 // the docked pane's width in W (host limit)
export const PANE_BODY_COLS = PANE_COLS - 1 // 93: the host draws its drag bar in the first column

export function bandRowsFor(hostRows?: number, promptRows = 5): number {
  if (hostRows === undefined) return BAND_ROWS
  return Math.max(BAND_ROWS, Math.floor(hostRows / 2) - promptRows)
}

export function bandBodyRowsFor(hostRows?: number, promptRows = 5): number {
  return Math.max(BAND_BODY_ROWS, bandRowsFor(hostRows, promptRows) - (BAND_ROWS - BAND_BODY_ROWS))
}

export function wideNext(wasWide: boolean, cols: number, maxRows: number): boolean {
  if (!(maxRows >= WIDE_MIN_ROWS)) return false
  return wasWide ? cols > WIDE_MIN_COLS - WIDE_HYSTERESIS_COLS : cols >= WIDE_MIN_COLS
}

// Decide dock only: width alone decides, never rows. Enter at WIDE_MIN_COLS, stay above WIDE_MIN_COLS - WIDE_HYSTERESIS_COLS.
// The caller asks only when the band's row count is < WIDE_MIN_ROWS; at WIDE_MIN_ROWS or more it never docks.
export function decideDockNext(wasDock: boolean, cols: number): boolean {
  return wasDock ? cols > WIDE_MIN_COLS - WIDE_HYSTERESIS_COLS : cols >= WIDE_MIN_COLS
}

// Decide dock gate: rows < DECIDE_DOCK_MAX_ROWS (17) and wide enough. Rows 10..16 dock
// only on tall terminals (viewportRows >= 40); rows < 10 dock on any terminal. An
// unknown viewportRows (no viewport in the event) does not block the 10..16 band.
export function decideDockFor(wasDock: boolean, cols: number, rows: number, viewportRows?: number): boolean {
  if (!(rows < DECIDE_DOCK_MAX_ROWS)) return false
  if (rows >= 10 && viewportRows !== undefined && viewportRows < 40) return false
  return decideDockNext(wasDock, cols)
}

// Dock height follows the host's current allocation on every draw. `held` is
// kept only for call-site compatibility; it no longer locks the height to a
// historical maximum, which cut off the top when the visible viewport shrank.
// Agent count / list length are ignored on purpose: height is host-given.
export function decideDockRows(available: number, held = 0, _agentCount = 0, _listLength = 0): number {
  void held; void _agentCount; void _listLength
  return Math.max(0, available)
}
