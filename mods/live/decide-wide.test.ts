import { test, expect } from 'claude-code/testing'
import { decidePage, decideReduce, NO_NAV } from './pages/decide'
import { routeKey } from './pages/keys'
import { frameHintText } from './pages/frame'
import { decideListMode } from './pages/layout'
import { makeT } from './i18n'
import type { DecideCard, V74Ctx } from './v74/contract'

const t = makeT('zh-TW')
const NOW = 1_800_000_000_000
const HOUR = 3_600_000

const makeCard = (n: number): DecideCard => ({
  id: 'd-fake-wide-' + n,
  title: '虛構主題' + n,
  question: '虛構問題' + n + '？',
  background: '虛構背景' + n + '\n虛構背景第二行' + n,
  options: [
    { label: '虛構選項甲' + n, detail: '', recommended: false },
    { label: '虛構選項乙' + n, detail: '', recommended: true },
  ],
  openedAtMs: NOW - n * HOUR,
})
const cards = [makeCard(1), makeCard(2)]

const ctxOf = (o: { wide?: boolean; rows?: number; cols?: number; nav?: Record<string, unknown> } = {}) => {
  const rows = o.rows ?? 49
  const cols = o.cols ?? 190
  return {
    live: null,
    console: null,
    size: { cols, rows },
    maxRows: rows,
    bodyColumns: cols,
    box: true as const,
    ...(o.wide === false ? {} : { wide: true }),
    t,
    nowMs: NOW,
    decide: { ...NO_NAV, compactExpanded: false, ...(o.nav ?? {}) },
    v74: { pm: null, pmFetchedMs: null, decide: cards, todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } as V74Ctx,
  } as never
}

const wideKey = (key: string, o: Record<string, unknown> = {}) => routeKey(key, {
  page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: false, cardCount: 2, wide: true, ...o,
})

test('wide decide: the list layer is never on in the wide band; narrow keeps it', () => {
  expect(decideListMode({ effMaxRows: 49, compactExpanded: false, cardCount: 2, wide: true })).toBe(false)
  expect(decideListMode({ effMaxRows: 7, compactExpanded: false, cardCount: 2, wide: true })).toBe(false)
  expect(decideListMode({ effMaxRows: 7, compactExpanded: false, cardCount: 2 })).toBe(true)
  expect(decideListMode({ effMaxRows: 49, compactExpanded: true, cardCount: 2, wide: true })).toBe(false)
})

test('wide decide: option keys still pick and m opens the note; e toggles the background, not the list', () => {
  const ctx = ctxOf()
  const pick = wideKey('b')
  expect(pick).toEqual({ kind: 'pick', index: 1 })
  const picked = decideReduce({ ...NO_NAV, compactExpanded: false }, pick, ctx, NOW)
  expect(picked.nav.picks).toEqual({ 'd-fake-wide-1': 1 })
  expect(picked.nav.compactExpanded).toBe(false)

  const note = wideKey('m')
  expect(note).toEqual({ kind: 'note' })
  const noted = decideReduce({ ...NO_NAV, compactExpanded: false }, note, ctx, NOW)
  expect(noted.nav.textMode).toBe(true)

  const expand = wideKey('e')
  expect(expand).toEqual({ kind: 'expand' })
  const bg = decideReduce({ ...NO_NAV, compactExpanded: false }, expand, ctx, NOW)
  expect(bg.nav.bgOpen).toBe(true)
  expect(bg.nav.compactExpanded).toBe(false)
})

test('wide decide: Enter and u keep working with two or more cards', () => {
  const ctx = ctxOf()
  const sent = decideReduce({ ...NO_NAV, compactExpanded: false, picks: { 'd-fake-wide-1': 0 } }, { kind: 'submit' }, ctx, NOW)
  expect(sent.effect?.kind).toBe('send')
  const undone = decideReduce(sent.nav, { kind: 'undo' }, ctx, NOW + 1000)
  expect(undone.effect).toEqual({ kind: 'undo', id: 'd-fake-wide-1' })
})

test('wide decide: Esc closes the pane and l does nothing, even when compactExpanded is set', () => {
  expect(wideKey('Escape', { compactExpanded: true })).toEqual({ kind: 'close' })
  expect(wideKey('l', { compactExpanded: true })).toEqual({ kind: 'none' })
  expect(routeKey('Escape', {
    page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: true, cardCount: 2,
  })).toEqual({ kind: 'list' })
})

test('wide decide: no back-to-list action and no back-to-list hint; narrow single-card view keeps both', () => {
  const wide = ctxOf({ nav: { compactExpanded: true } })
  expect(frameHintText(decidePage, wide)).not.toContain('回清單')
  const wideActions = decidePage.render(wide).actions.flat().map(s => s.text).join('\n')
  expect(wideActions).not.toContain('回清單')

  const narrow = ctxOf({ wide: false, rows: 30, cols: 100, nav: { compactExpanded: true } })
  expect(frameHintText(decidePage, narrow)).toContain('回清單')
  const narrowActions = decidePage.render(narrow).actions.flat().map(s => s.text).join('\n')
  expect(narrowActions).toContain('回清單')
})
