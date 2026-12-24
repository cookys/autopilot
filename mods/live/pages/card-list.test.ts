// mods/live/pages/card-list.test.ts — 待決 card list: newest open card first, expired cards last, list before full text.
import { test, expect } from 'claude-code/testing'
import { decidePage, decideReduce, NO_NAV } from './decide'
import { routeKey } from './keys'
import { v74CurCard } from '../register'
import { frameHintText } from './frame'
import { makeT } from '../i18n'
import { sortDecideCards } from '../v74/contract'
import type { DecideCard, V74Ctx } from '../v74/contract'
import type { Row } from './rows'

const t = makeT('zh-TW')
const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const MIN = 60_000

const text = (r: Row): string => r.map(s => s.text).join('')
const allText = (rows: Row[]): string => rows.map(text).join('\n')

const makeCard = (n: number, openedAgoMs: number, expiresAtMs?: number): DecideCard => ({
  id: 'd-fake-' + String(n).padStart(2, '0'),
  title: '虛構主題' + n,
  question: '虛構問題' + n + '？',
  background: null,
  options: [
    { label: '虛構選項甲' + n, detail: '', recommended: false },
    { label: '虛構選項乙' + n, detail: '', recommended: true },
  ],
  openedAtMs: NOW - openedAgoMs,
  ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
})

// input order: oldest open card first, the expired card near the middle with the newest open time, the newest open card last.
const cards: DecideCard[] = [
  makeCard(1, 6 * HOUR),
  makeCard(2, 5 * HOUR),
  makeCard(3, 4 * HOUR),
  makeCard(4, 30 * MIN, NOW - MIN),
  makeCard(5, 3 * HOUR),
  makeCard(6, 2 * HOUR),
  makeCard(7, 1 * HOUR),
]

const ctxOf = (o: { cards?: DecideCard[]; nav?: Record<string, unknown>; rows?: number; cols?: number } = {}) => {
  const rows = o.rows ?? 30
  const cols = o.cols ?? 80
  const decide = o.cards ?? cards
  return {
    live: null,
    console: null,
    size: { cols, rows },
    maxRows: rows,
    bodyColumns: cols,
    box: true as const,
    t,
    nowMs: NOW,
    decide: { ...NO_NAV, compactExpanded: false, ...(o.nav ?? {}) },
    v74: { pm: null, pmFetchedMs: null, decide, todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } as V74Ctx,
  } as never
}

test('card-list: sort puts every open card newest first (expired last) and the list draws them in that order', () => {
  const sorted = sortDecideCards(cards, NOW)
  expect(sorted.map(c => c.id)).toEqual(['d-fake-07', 'd-fake-06', 'd-fake-05', 'd-fake-03', 'd-fake-02', 'd-fake-01', 'd-fake-04'])
  expect(sorted[sorted.length - 1].id).toBe('d-fake-04')

  const { body } = decidePage.render(ctxOf())
  const lines = body.map(text)
  const listRows = lines.filter(l => /^\s*(?:‣\s+)?\d\d /.test(l))
  expect(listRows[0]).toContain('虛構主題7')
  expect(listRows[listRows.length - 1]).toContain('虛構主題4')
  expect(listRows[listRows.length - 1]).toContain('已過期')
  expect(listRows.findIndex(l => l.includes('虛構主題7'))).toBeLessThan(listRows.findIndex(l => l.includes('虛構主題6')))
})

test('card-list: clicking a list row (even the cursor row) opens that card in full, Esc returns to the list', () => {
  const listCtx = ctxOf()
  const listBody = decidePage.render(listCtx).body
  const newestRow = listBody.find(r => r.some(s => s.press === 'card:0'))
  expect(newestRow, 'newest row is clickable').toBeDefined()

  const opened = decideReduce({ ...NO_NAV, compactExpanded: false }, { kind: 'cursor', at: 0 }, listCtx, NOW)
  expect(opened.nav.compactExpanded).toBe(true)
  const full = decidePage.render({ ...(listCtx as object), decide: { ...NO_NAV, compactExpanded: true } } as never)
  const fullText = allText(full.body)
  expect(fullText).toContain('虛構問題7？')
  expect(fullText).toContain('虛構選項甲7')
  expect(fullText).toContain('虛構選項乙7')
  expect(allText(full.actions)).toContain('回清單')
  expect(full.actions.flat().some(s => s.press === 'decide:list' && s.text.startsWith('[l] '))).toBe(true)

  const esc = routeKey('Escape', { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: true })
  expect(esc).toEqual({ kind: 'list' })
  const back = decideReduce(opened.nav, esc, { ...(listCtx as object), decide: opened.nav } as never, NOW)
  expect(back.nav.compactExpanded).toBe(false)
  const listAgain = allText(decidePage.render({ ...(listCtx as object), decide: back.nav } as never).body)
  expect(listAgain).toContain('虛構主題7')
  expect(listAgain).not.toContain('虛構選項甲7')

  const lBack = routeKey('l', { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: true })
  expect(lBack).toEqual({ kind: 'list' })
  expect(decideReduce(opened.nav, lBack, { ...(listCtx as object), decide: opened.nav } as never, NOW).nav.compactExpanded).toBe(false)
  expect(routeKey('l', { page: 'decide', paneFocus: true, focusedButton: false, textMode: true, compactExpanded: true })).toEqual({ kind: 'text', ch: 'l' })
  expect(routeKey('l', { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, compactExpanded: false })).toEqual({ kind: 'none' })
})

test('card-list: single-card view with a list layer lists l back in the bottom hint; a card without one does not', () => {
  const two = ctxOf({ rows: 30, cols: 100, nav: { compactExpanded: true } })
  const hint = frameHintText(decidePage, two as never)
  expect(hint).toContain('l 回清單')
  const one = ctxOf({ cards: [makeCard(7, 1 * HOUR)], rows: 30, cols: 100, nav: { compactExpanded: true } })
  expect(frameHintText(decidePage, one as never)).not.toContain('回清單')
})

test('card-list: a single card has no list layer and opens straight in full', () => {
  const one = [makeCard(7, 1 * HOUR)]
  const { body, actions } = decidePage.render(ctxOf({ cards: one }))
  const full = allText(body)
  expect(full).toContain('虛構問題7？')
  expect(full).toContain('虛構選項甲7')
  expect(full).not.toContain('e 或點列打開卡片')
  expect(allText(actions)).not.toContain('回清單')
})

test('card-list: list mode ignores pick and note, j moves the cursor, Enter sends all picked and u undoes', () => {
  const listCtx = ctxOf()
  const picks = { 'd-fake-07': 0 }
  const pick = decideReduce({ ...NO_NAV, compactExpanded: false, picks }, { kind: 'pick', index: 1 }, listCtx, NOW)
  expect(pick.nav.picks).toEqual(picks)
  const note = decideReduce({ ...NO_NAV, compactExpanded: false }, { kind: 'note' }, listCtx, NOW)
  expect(note.nav.textMode).toBe(false)
  const move = decideReduce({ ...NO_NAV, compactExpanded: false }, { kind: 'move', by: 1 }, listCtx, NOW)
  expect(move.nav.cursor).toBe(1)
  expect(move.nav.compactExpanded).toBe(false)
  const sent = decideReduce({ ...NO_NAV, compactExpanded: false, picks }, { kind: 'submit' }, listCtx, NOW)
  expect(sent.effect?.kind).toBe('send')
  expect(sent.nav.hold?.['d-fake-07']).toBe(NOW + 10_000)
  const undone = decideReduce(sent.nav, { kind: 'undo' }, listCtx, NOW + 1000)
  expect(undone.effect).toEqual({ kind: 'undo', id: 'd-fake-07' })
  expect(undone.nav.hold).toEqual({})
})

test('card-list: at short height (maxRows 7..9) a 100-col opened card still shows the question and both options', () => {
  for (const rows of [7, 8, 9]) {
    const { body } = decidePage.render(ctxOf({ rows, cols: 100, nav: { compactExpanded: true } }))
    const full = allText(body)
    expect(full, 'maxRows ' + rows + ': question').toContain('虛構問題7？')
    expect(full, 'maxRows ' + rows + ': option a').toContain('虛構選項甲7')
    expect(full, 'maxRows ' + rows + ': option b').toContain('虛構選項乙7')
  }
})

test('card-list: at short height (maxRows 7..9) a 100-col single card opens straight to its question and both options', () => {
  for (const rows of [7, 8, 9]) {
    const { body, actions } = decidePage.render(ctxOf({ cards: [makeCard(7, 1 * HOUR)], rows, cols: 100 }))
    const full = allText(body)
    expect(full, 'maxRows ' + rows + ': question').toContain('虛構問題7？')
    expect(full, 'maxRows ' + rows + ': option a').toContain('虛構選項甲7')
    expect(full, 'maxRows ' + rows + ': option b').toContain('虛構選項乙7')
    expect(full, 'maxRows ' + rows + ': no list layer').not.toContain('e 或點列打開卡片')
    expect(allText(actions), 'maxRows ' + rows + ': no back-to-list action').not.toContain('回清單')
  }
})

test('card-list: a short list names the cards hidden above and below, never dropping them silently', () => {
  const { body } = decidePage.render(ctxOf({ rows: 8, nav: { cursor: 4 } }))
  const full = allText(body)
  expect(full).toMatch(/上面還有 \d+ 張/)
  expect(full).toMatch(/下面還有 \d+ 張/)
  expect(full).toContain('上面還有 3 張')
  expect(full).toContain('下面還有 2 張')
})
test('card-list: a short list drops the open hint row to keep two cards and name the cards hidden below', () => {
  const short = decidePage.render(ctxOf({ rows: 7, cols: 100 })).body.map(text)
  expect(short.some(l => l.includes('e 或點列打開卡片'))).toBe(false)
  const shown = short.filter(l => /^\s*(?:‣\s+)?\d\d /.test(l))
  expect(shown.length).toBeGreaterThanOrEqual(2)
  expect(short.join('\n')).toContain('下面還有 5 張')
  const tall = decidePage.render(ctxOf({ rows: 30, cols: 100 })).body.map(text)
  expect(tall.some(l => l.includes('e 或點列打開卡片'))).toBe(true)
  expect(tall.filter(l => /^\s*(?:‣\s+)?\d\d /.test(l)).length).toBe(7)
})

test('card-list: returning to the list clears the focused card state (bg, note mode, buffer, armed)', () => {
  const listCtx = ctxOf()
  const open = { ...NO_NAV, compactExpanded: true, bgOpen: true, textMode: true, textBuf: '虛構草稿', armed: true }
  const back = decideReduce(open, { kind: 'list' }, { ...(listCtx as object), decide: open } as never, NOW)
  expect(back.nav.compactExpanded).toBe(false)
  expect(back.nav.bgOpen).toBe(false)
  expect(back.nav.textMode).toBe(false)
  expect(back.nav.textBuf).toBe('')
  expect(back.nav.armed).toBe(false)
})

test('card-list: the back-to-list button is hidden while the note input is active', () => {
  const typing = ctxOf({ nav: { compactExpanded: true, textMode: true, textBuf: '虛構草稿' } })
  const { actions } = decidePage.render(typing)
  expect(allText(actions)).not.toContain('回清單')
})

test('card-list: three cards with three list rows draw all three without a hidden hint', () => {
  const three = [makeCard(6, 2 * HOUR), makeCard(5, 3 * HOUR), makeCard(4, 4 * HOUR)]
  const { body } = decidePage.render(ctxOf({ cards: three, rows: 7, cols: 100, nav: { compactExpanded: false } }))
  const full = allText(body)
  for (const n of [6, 5, 4]) expect(full).toContain('虛構主題' + n)
  expect(full).not.toContain('下面還有')
})

test('card-list: only the decide page reminder follows the cursor; other pages keep the first open card', () => {
  const first = { id: 'd-first', question: '虛構第一張' } as DecideCard
  const cursor = { id: 'd-cursor', question: '虛構游標那張' } as DecideCard
  expect(v74CurCard('now', true, true, false, cursor, first)).toBe(first)
  expect(v74CurCard('spend', true, true, false, cursor, first)).toBe(first)
  expect(v74CurCard('decide', true, true, false, cursor, first)).toBe(cursor)
})
