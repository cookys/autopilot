// Shared frame geometry. Keep this module independent of the page registry so
// page renderers can budget their content without importing the frame.
import { PET_KEY, V74_KEY, V74_PAGES } from '../v74/contract.ts'

export const STRIP_SPLIT_COLS = 66
// the action area of a frame: 6 rows from 32 rows up, else 4 (the 待決 send preview lists its cards inside this)
// at <= 3 rows (the host's 80x16 inline allocation) the frame drops its key-hint border row (frame.ts foot)
export const TINY_FRAME_ROWS = 3
export const actionRows = (rows: number): number => (rows >= 32 ? 6 : 4)

// v7.4 tab digits (sub-task B); quota is not a tab (folded into spend).
export const PAGE_KEYS: Record<string, string> = { ...V74_KEY, pet: PET_KEY, quota: '5' }

export const V74_STRIP_ORDER = ['now', 'decide', 'ask', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'todo', 'help', 'pet'] as const
export const ASK_PAGE_KEY = 't'

// Decide page C degradation rules (PM 01M837ZECP): Based on band bodyColumns only: >=83 dual-column (equal widths, >=40 each, 3-cell separator),
// <83 single-column, +/-2 col hysteresis around 83 (81..85), maxRows < 10 collapses to 1-row-per-card list.
// Panewidth 1223: the 83–159 dual-column rule is cancelled — below DECIDE_THREE_MIN_COLS (160) the page is
// single-column (frame capped at 100 cols). The decideLayoutMode hysteresis below now only drives that
// 100-col single-column cap: dual = the cap is lifted (box draws at its own width), single = capped.
export const DECIDE_DUAL_MIN_COLS = 83
export const DECIDE_HYSTERESIS = 2
export const DECIDE_MIN_COL_W = 40
export const DECIDE_COL_SEP_W = 3
export const DECIDE_COMPACT_MAX_ROWS = 10
// PM 01M8KBE3 (2026-11-29): 待決 two-column layout at >= 160 columns — left 40 cards, the focused card detail takes
// everything the left column leaves. 我問 and 等你動手 are no longer inner tabs of this column (PM 01MABY9RJK).
// Panewidth 1223: the left column is sized to the widest card row (34..70), the right column is capped at 90
// text columns; the frame never stretches past left + separator + 90 + border.
export const DECIDE_THREE_MIN_COLS = 160
export const DECIDE_THREE_LEFT_W = 40
// the two-column right column's text width: more room stays blank, the frame does not stretch to fill it
export const DECIDE_TWO_RIGHT_W = 90
// a two-column draw needs at least this many frame rows (head + rule + 1 list/detail row + actions + strip):
// below it the list fallback kicks in (DECIDE_TWO_MIN_ROWS). Width alone never forces two columns on a
// height that cannot hold the pair.
export const DECIDE_TWO_MIN_ROWS = 8
// the single-column frame width: box and text never stretch past this, left-aligned
export const DECIDE_SINGLE_MAX_COLS = 100

export type DecideLayoutMode = 'dual' | 'single'

export function decideLayoutMode(bodyColumns: number, prevMode: DecideLayoutMode | null = null): DecideLayoutMode {
  if (prevMode === 'dual') return bodyColumns < DECIDE_DUAL_MIN_COLS - DECIDE_HYSTERESIS ? 'single' : 'dual'
  if (prevMode === 'single') return bodyColumns >= DECIDE_DUAL_MIN_COLS + DECIDE_HYSTERESIS ? 'dual' : 'single'
  return bodyColumns >= DECIDE_DUAL_MIN_COLS ? 'dual' : 'single'
}

// The two-column decision, width and height together: at least DECIDE_THREE_MIN_COLS wide AND at
// least DECIDE_TWO_MIN_ROWS tall. Below either, the page draws single-column (capped at
// DECIDE_SINGLE_MAX_COLS) — or, when too short even for that, the compact list.
export function decideTwoColumn(a: { cols: number; effMaxRows: number }): boolean {
  return a.cols >= DECIDE_THREE_MIN_COLS && a.effMaxRows >= DECIDE_TWO_MIN_ROWS
}

// wantLeft = the display width the list actually needs (longest card row). Given, the left column takes just that, at most 40% of the
// usable width and at least DECIDE_LIST_MIN_W, so the detail on the right gets the rest. Omitted, the columns stay equal.
export const DECIDE_LIST_MIN_W = 34
export const DECIDE_LIST_MAX_FRAC = 0.4
export function decideColumnWidths(availCols: number, wantLeft?: number): { leftW: number; rightW: number; sepW: number } {
  const sepW = DECIDE_COL_SEP_W
  const usable = Math.max(2, availCols - sepW)
  const leftW = wantLeft === undefined
    ? Math.floor(usable / 2)
    : Math.max(Math.min(DECIDE_LIST_MIN_W, usable - 1), Math.min(wantLeft, Math.floor(usable * DECIDE_LIST_MAX_FRAC)))
  const rightW = usable - leftW
  return { leftW, rightW, sepW }
}

// The two-column list width (panewidth 1223): the display width the widest card row actually
// needs, clamped to [DECIDE_LIST_MIN_W, DECIDE_TWO_LEFT_MAX_W] and to what the frame can spare
// while the right column keeps at least one text column. Short titles make the left column
// narrower; the frame then narrows with it.
export const DECIDE_TWO_LEFT_MAX_W = 70
export function decideTwoColumnWidths(availCols: number, wantLeft: number): { leftW: number; rightW: number; sepW: number } {
  const sepW = DECIDE_COL_SEP_W
  const rightW = Math.min(DECIDE_TWO_RIGHT_W, Math.max(1, availCols - sepW - DECIDE_LIST_MIN_W))
  const leftW = Math.max(DECIDE_LIST_MIN_W, Math.min(DECIDE_TWO_LEFT_MAX_W, wantLeft, Math.max(1, availCols - sepW - rightW)))
  return { leftW, rightW, sepW }
}

// Panel3a: at >=160 and tall enough for the pair, the decide box is three columns that use the
// width. Left follows the longest card row (30..45). Middle is the question and the options,
// about 80 and at most 90. Right takes what is left, at most 90; spare past that goes to the
// middle up to 90, then stays blank. A right column under 40 shrinks the left column first
// (down to 20), then the middle down to 64. Still short: null, and the caller keeps the
// two-column frame (left + separator + 90).
export const DECIDE_THREE_LEFT_MIN = 30
export const DECIDE_THREE_LEFT_MAX = 45
export const DECIDE_THREE_LEFT_FLOOR = 20
export const DECIDE_THREE_MID_W = 80
export const DECIDE_THREE_MID_MAX = 90
export const DECIDE_THREE_MID_MIN = 64
export const DECIDE_THREE_RIGHT_MIN = 40
export const DECIDE_THREE_RIGHT_MAX = 90
export function decideThreeColumnWidths(availCols: number, wantLeft: number): { leftW: number; midW: number; rightW: number; sepW: number; gap: number } | null {
  const sepW = DECIDE_COL_SEP_W
  const seps = sepW * 2
  if (availCols < seps + DECIDE_THREE_LEFT_FLOOR + DECIDE_THREE_MID_MIN + DECIDE_THREE_RIGHT_MIN) return null
  let leftW = Math.max(DECIDE_THREE_LEFT_MIN, Math.min(DECIDE_THREE_LEFT_MAX, Math.max(0, wantLeft)))
  let midW = DECIDE_THREE_MID_W
  let rightW = availCols - seps - leftW - midW
  if (rightW > DECIDE_THREE_RIGHT_MAX) {
    const extra = rightW - DECIDE_THREE_RIGHT_MAX
    rightW = DECIDE_THREE_RIGHT_MAX
    midW = Math.min(DECIDE_THREE_MID_MAX, midW + extra)
  }
  if (rightW < DECIDE_THREE_RIGHT_MIN) {
    const give = Math.min(DECIDE_THREE_RIGHT_MIN - rightW, Math.max(0, leftW - DECIDE_THREE_LEFT_FLOOR))
    leftW -= give
    rightW += give
  }
  if (rightW < DECIDE_THREE_RIGHT_MIN) {
    const give = Math.min(DECIDE_THREE_RIGHT_MIN - rightW, Math.max(0, midW - DECIDE_THREE_MID_MIN))
    midW -= give
    rightW += give
  }
  if (rightW < DECIDE_THREE_RIGHT_MIN || midW < DECIDE_THREE_MID_MIN || leftW < DECIDE_THREE_LEFT_FLOOR) return null
  const gap = availCols - (leftW + midW + rightW + seps)
  return { leftW, midW, rightW, sepW, gap }
}

// The decide frame's content width (panewidth 1223, second round): the box stops at what the
// columns actually draw, left-aligned, never at the terminal's full width. Two columns: the
// left column's real width (decideTwoColumnWidths, the same computation renderBoxD uses) plus
// the 3-cell separator plus the 90-cell right column. Single-column and list: at most 100.
// Never past the available width. `wantLeft` is the widest card row's width (decideListWant).
export function decideFrameCols(availCols: number, effMaxRows: number, wantLeft: number): number {
  if (decideTwoColumn({ cols: availCols, effMaxRows })) {
    // Three columns use the whole available width (the box border is this width).
    // Too tight for a 40-column right side: the old left + separator + 90 cap.
    if (decideThreeColumnWidths(availCols, wantLeft) !== null) return availCols
    const { leftW, sepW } = decideTwoColumnWidths(availCols, wantLeft)
    return Math.min(availCols, leftW + sepW + DECIDE_TWO_RIGHT_W)
  }
  return Math.min(DECIDE_SINGLE_MAX_COLS, availCols)
}

// The list layer needs 2+ cards (a lone card opens straight in full) and is on when the height is short (the original compact rule),
// or when the page is explicitly left on the list (compactExpanded === false). A pure caller that omits compactExpanded keeps the old tall-page card view.
// Panewidth 1223: at >= DECIDE_THREE_MIN_COLS the two-column draw is preferred — the list is off
// regardless of height, except when the height is below DECIDE_TWO_MIN_ROWS (too short for the
// head + rule + one row + actions + strip): then the list fallback takes over, and the threshold
// is written here so the key and render paths judge the same thing. `cols` is the frame width
// (the same value renderBoxV74 sees as ctx.size.cols). Note the host's decideLocal starts
// compactExpanded at false, so a compactExpanded === false nav is the default, not an explicit
// "stay on the list" choice — width still wins at >=160 (decideWide / panewidth gates).
export function decideListMode(a: { effMaxRows: number; compactExpanded?: boolean; cardCount: number; wide?: boolean; cols?: number }): boolean {
  if (a.wide === true || a.cardCount < 2) return false
  // Panefix1224: at >= DECIDE_THREE_MIN_COLS and 5..7 rows the list was the only draw and `e`
  // did nothing (the old branch ignored compactExpanded), so `a` could not pick. The width still
  // wins over the height, but an explicit expand opens the card all the same (the draw is the
  // single-column detail, the pair does not fit) — `e` folds back to the list as everywhere else.
  if (a.cols !== undefined && a.cols >= DECIDE_THREE_MIN_COLS) return a.effMaxRows < DECIDE_TWO_MIN_ROWS && a.compactExpanded !== true
  return (a.effMaxRows < DECIDE_COMPACT_MAX_ROWS && a.compactExpanded !== true) || a.compactExpanded === false
}

// The two-column judgment the key paths (keys.ts routeKey, register.ts decideArrowStep) and the
// frame's two-column hint share — never a second copy of the rule. The width+height pair
// (decideTwoColumn) plus the two facts that make the arrows really walk the cards: at least two
// cards (a lone card has nothing to walk to; its arrows scroll the body, the old way) and not the
// wide band (a wide draw is the console band, not this box; its arrows scroll too).
export function decideTwoColumnNav(a: { cols: number; effMaxRows: number; cardCount: number; wide?: boolean }): boolean {
  return a.wide !== true && a.cardCount >= 2 && decideTwoColumn({ cols: a.cols, effMaxRows: a.effMaxRows })
}

// The 「l 回清單」 state (panefix1224): a card expanded out of the list layer — the border hint and
// the send row's back-to-list button judge it the same way. In the two-column draw there is no
// list layer to go back to, so it says false there (decideTwoColumnNav already excludes the wide
// band and a lone card, both of which have no list to return to either).
export function decideBackToList(a: { wide?: boolean; cardCount: number; compactExpanded?: boolean; textMode?: boolean; cols: number; effMaxRows: number }): boolean {
  return a.wide !== true && a.compactExpanded === true && a.cardCount >= 2 && a.textMode !== true && !decideTwoColumnNav(a)
}

// The boxed decide draws lay out to exact ctx.size.cols (two-column, single-column and
// compact list alike, panewidth 1223); the frame does not wrap them at 80, and a page that
// wraps its own rows the way the frame will (decide.ts frameWrap) must not either. Lives
// here so frame.ts and decide.ts share it. Non-boxed decides (the band) keep the 80 wrap.
export function decideFullWidth(a: { boxed: boolean; effMaxRows: number; compactExpanded?: boolean; cardCount: number; bodyCols: number; layoutMode: DecideLayoutMode | null; styleC: boolean; wide?: boolean; cols?: number }): boolean {
  return a.boxed
}

// PM ruling 01M89KD3H9 (2026-11-25): card text and awaiting steps never reach the screen with an East Asian Ambiguous character. Terminals differ
// (one draws it one cell, another two), so any width guess misplaces the text on the other kind. They are replaced by ASCII at render time; the
// stored card text is never changed. Chrome glyphs (box drawing, arrows, state marks) are not card text and are not touched here.
// Glyphs the operator's terminal measured as 2 cells while the renderer counts 1 (d-661d1428 overlap).
// Chrome (box lines, arrows, dots, status marks) was measured 1 cell and stays untouched (PM 01M89MNAHG).
// To extend: add the code point range to AMBIGUOUS_CARD_RE, a mapping below, and one test line.
const AMB_WORDS: Record<string, string> = { '\u203b': '*', '\u2605': '*', '\u2606': '*' }
export const AMBIGUOUS_CARD_RE = /[\u2460-\u24ff\u2776-\u2793\u3251-\u32bf\u203b\u2605\u2606]/u
export function narrowAmbiguous(text: string): string {
  return text.replace(new RegExp(AMBIGUOUS_CARD_RE.source, 'gu'), ch => {
    const c = ch.codePointAt(0) as number
    if (c >= 0x2460 && c <= 0x2473) return (c - 0x245f) + '.'
    if (c >= 0x2474 && c <= 0x2487) return (c - 0x2473) + '.'
    if (c >= 0x2488 && c <= 0x249b) return (c - 0x2487) + '.'
    if (c >= 0x2776 && c <= 0x277f) return (c - 0x2775) + '.'
    if (c >= 0x2780 && c <= 0x2793) return (((c - 0x2780) % 10) + 1) + '.'
    if (c >= 0x3251 && c <= 0x325f) return (c - 0x323c) + '.'
    if (c >= 0x32b1 && c <= 0x32bf) return (c - 0x328d) + '.'
    return AMB_WORDS[ch] ?? '*'
  })
}
