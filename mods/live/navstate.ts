// mods/live/navstate.ts — operator nav persisted across a plugin reload and a session restart. Pure: no engine handle.
import type { ScrollModel } from './scrollmath.ts'

// `redraw` is the owning hook's draw nudge. It is never part of the stored value.
export type SavedScroll = Pick<ScrollModel, 'key' | 'offset' | 'max' | 'room' | 'framed' | 'total' | 'unseen' | 'items'>

export type SavedPageView = { focus: number; expanded: boolean; folded?: boolean }

// armed / snap / stale are a send preview: they are not in the stored shape. style stays on the 'decide.style' store.
export type SavedDecide = {
  cursor: number
  folded: boolean
  textMode: boolean
  textBuf: string
  opt: unknown
  detailOffset?: number
  bgOpen: boolean
  compactExpanded: boolean
  // Fleet 01M9X56WY2 (2026-12-15): the 待決 page's 待決/我問 tab and the 我問 list's cursor / expand. All optional: a save from
  // before this ticket (01M8X2KS5Q and earlier) has none of them, and the reader defaults the tab to 待決.
  tab?: 'card' | 'ask'
  askCursor?: number
  askExpanded?: boolean
}

export type SavedNav = {
  v: 1
  panePage: string
  paneTab: string
  cursorCardId: string | null
  decide: SavedDecide
  pageView: Record<string, SavedPageView>
  pageScroll: Record<string, number>
  pendingList: SavedScroll
  pendingDetail: SavedScroll
  pendingCursor: string
  decideScroll: SavedScroll
}

export function scrollFields(m: ScrollModel): SavedScroll {
  const s: SavedScroll = { key: m.key, offset: m.offset, max: m.max, room: m.room, framed: m.framed }
  if (m.total !== undefined) s.total = m.total
  if (m.unseen !== undefined) s.unseen = m.unseen
  if (m.items !== undefined) s.items = m.items
  return s
}

function readScroll(v: unknown): SavedScroll | null {
  if (v === null || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.key !== 'string' || typeof o.offset !== 'number' || typeof o.max !== 'number' || typeof o.room !== 'number' || typeof o.framed !== 'boolean') return null
  const s: SavedScroll = { key: o.key, offset: o.offset, max: o.max, room: o.room, framed: o.framed }
  if (o.total !== undefined) {
    if (typeof o.total !== 'number') return null
    s.total = o.total
  }
  if (o.unseen !== undefined) {
    if (typeof o.unseen !== 'boolean') return null
    s.unseen = o.unseen
  }
  if (o.items !== undefined) {
    if (typeof o.items !== 'number') return null
    s.items = o.items
  }
  return s
}

// `raw` is the plugin-store string (JSON). Anything else, or a shape that is not v 1, is not a nav.
export function parseSavedNav(raw: unknown): SavedNav | null {
  if (typeof raw !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const o = parsed as Record<string, unknown>
  if (o.v !== 1) return null
  if (typeof o.panePage !== 'string' || typeof o.paneTab !== 'string') return null
  if (o.cursorCardId !== null && typeof o.cursorCardId !== 'string') return null
  if (o.decide === null || typeof o.decide !== 'object') return null
  const dec = o.decide as Record<string, unknown>
  if (typeof dec.cursor !== 'number' || typeof dec.folded !== 'boolean' || typeof dec.textMode !== 'boolean' || typeof dec.textBuf !== 'string') return null
  if (!('opt' in dec) || typeof dec.bgOpen !== 'boolean') return null
  if (dec.compactExpanded !== undefined && typeof dec.compactExpanded !== 'boolean') return null
  let detailOffset: number | undefined
  if (dec.detailOffset !== undefined) {
    if (typeof dec.detailOffset !== 'number') return null
    detailOffset = dec.detailOffset
  }
  // Fleet 01M9X56WY2: the tab / 我問 cursor / expand are add-only (absent in an older save -> the reader keeps the defaults); a present
  // field of the wrong shape is still a corrupt save, so it rejects rather than silently drops the nav.
  let tab: 'card' | 'ask' | undefined
  if (dec.tab !== undefined) {
    if (dec.tab !== 'card' && dec.tab !== 'ask') return null
    tab = dec.tab
  }
  let askCursor: number | undefined
  if (dec.askCursor !== undefined) {
    if (typeof dec.askCursor !== 'number') return null
    askCursor = dec.askCursor
  }
  let askExpanded: boolean | undefined
  if (dec.askExpanded !== undefined) {
    if (typeof dec.askExpanded !== 'boolean') return null
    askExpanded = dec.askExpanded
  }
  if (o.pageView === null || typeof o.pageView !== 'object' || Array.isArray(o.pageView)) return null
  const pageView: Record<string, SavedPageView> = {}
  for (const [k, val] of Object.entries(o.pageView as Record<string, unknown>)) {
    if (val === null || typeof val !== 'object') return null
    const pv = val as Record<string, unknown>
    if (typeof pv.focus !== 'number' || typeof pv.expanded !== 'boolean') return null
    if (pv.folded !== undefined && typeof pv.folded !== 'boolean') return null
    pageView[k] = pv.folded === undefined ? { focus: pv.focus, expanded: pv.expanded } : { focus: pv.focus, expanded: pv.expanded, folded: pv.folded }
  }
  if (o.pageScroll === null || typeof o.pageScroll !== 'object' || Array.isArray(o.pageScroll)) return null
  const pageScroll: Record<string, number> = {}
  for (const [k, val] of Object.entries(o.pageScroll as Record<string, unknown>)) {
    if (typeof val !== 'number') return null
    pageScroll[k] = val
  }
  if (typeof o.pendingCursor !== 'string') return null
  const pendingList = readScroll(o.pendingList)
  const pendingDetail = readScroll(o.pendingDetail)
  const decideScroll = readScroll(o.decideScroll)
  if (pendingList === null || pendingDetail === null || decideScroll === null) return null
  return {
    v: 1,
    panePage: o.panePage,
    paneTab: o.paneTab,
    cursorCardId: o.cursorCardId,
    decide: {
      cursor: dec.cursor,
      folded: dec.folded,
      textMode: dec.textMode,
      textBuf: dec.textBuf,
      opt: dec.opt,
      ...(detailOffset === undefined ? {} : { detailOffset }),
      bgOpen: dec.bgOpen,
      compactExpanded: dec.compactExpanded === true,
      ...(tab === undefined ? {} : { tab }),
      ...(askCursor === undefined ? {} : { askCursor }),
      ...(askExpanded === undefined ? {} : { askExpanded }),
    },
    pageView,
    pageScroll,
    pendingList,
    pendingDetail,
    pendingCursor: o.pendingCursor,
    decideScroll,
  }
}

// Index of cardId in ids. A missing id (or a null anchor) leaves the cursor where it is.
export function followCard(ids: readonly string[], cardId: string | null, cursor: number): number {
  if (cardId === null) return cursor
  const at = ids.indexOf(cardId)
  return at >= 0 ? at : cursor
}
