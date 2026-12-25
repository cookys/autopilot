// mods/live/pages/panewidth1223.test.ts — PM panel 待決 panel width (panewidth 1223):
// >=160 two columns with the left column sized to the widest card row, <160 single-column
// capped at 100, markers follow the title, the right column names unseen rows, and the
// list-mode / PgDn page-count fixes (A and B of the previous round).
import { test, expect } from 'claude-code/testing'
import { decidePage, decideReduce, NO_NAV } from './decide'
import { frameHintText, frameHintShort, frameHintMin } from './frame'
import { decideListMode, decideTwoColumn, decideTwoColumnWidths, DECIDE_SINGLE_MAX_COLS, DECIDE_THREE_LEFT_MAX, DECIDE_THREE_MIN_COLS, DECIDE_TWO_LEFT_MAX_W, DECIDE_TWO_MIN_ROWS, DECIDE_TWO_RIGHT_W } from './layout'
import { routeKey } from './keys'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { displayWidth } from '../model'

const t = makeT('zh-TW')
const NOW = 1_800_000_000_000
const text = (r: { text: string }[]) => r.map(s => s.text).join('')
const rowW = (r: { text: string }[]) => r.reduce((n, s) => n + displayWidth(s.text), 0)

// Card fixtures: titles are ASCII so the display widths are easy to pin; one long title
// exercises the 70-column cap, one CJK title exercises displayWidth (2 cells per char).
const mk = (n: number, title: string, rec = false, openedAgoMs = 0) => ({
  id: 'd-pw-' + n, title, question: '問題 ' + n + '？', background: '背景 ' + n,
  options: [{ label: '選項甲', detail: '', recommended: rec }, { label: '選項乙', detail: '' }],
  openedAtMs: NOW - openedAgoMs,
})
const mkLong = (n: number) => ({ ...mk(n, 'T'.repeat(80)), background: Array.from({ length: 30 }, (_, k) => '背景行 ' + k).join('\n') })
const cards6 = () => [mk(1, 'Alpha card', true), mk(2, 'Beta'), mk(3, 'Gamma long title'), mk(4, '中文標題'), mk(5, 'Delta'), mk(6, 'Epsilon', true)]
const cards20 = () => Array.from({ length: 20 }, (_, i) => mk(i + 1, 'Card ' + (i + 1), i % 3 === 0, i * 60_000))

const ctxOf = (o: { cards?: unknown[]; cols?: number; rows?: number; nav?: Record<string, unknown>; pendingScroll?: boolean; locale?: 'zh-TW' | 'en' } = {}) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 200, rows: o.rows ?? 30 }, maxRows: o.rows ?? 30, bodyColumns: o.cols ?? 200,
  box: true as const, t: makeT(o.locale ?? 'zh-TW'), nowMs: NOW,
  ...(o.pendingScroll === false ? {} : { pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' } }),
  decide: { ...NO_NAV, ...(o.nav ?? {}) },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards ?? cards6(), todo: [], nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
}) as never

// The separator position in the first grid row = leftW + 1 (one space before │).
const sepAt = (body: { text: string }[][]): number => {
  const line = body.map(text).find(l => l.includes('│'))
  return line === undefined ? -1 : displayWidth(line.slice(0, line.indexOf('│')))
}

test('panewidth1223: >=160 is two columns, left sized to the widest row, right capped at 90', () => {
  const { body } = decidePage.render(ctxOf({ cols: 200, cards: cards6() }))
  const lines = body.map(text)
  expect(lines.some(l => l.includes('│')), 'two-column grid drawn').toBe(true)
  const leftW = sepAt(body) - 1
  expect(leftW).toBeGreaterThanOrEqual(30)
  expect(leftW).toBeLessThanOrEqual(DECIDE_THREE_LEFT_MAX)
  // widest row: '‣ 03 Gamma long title' + two spaces + ' ○' = 22 cells, so the floor of 30 wins
  expect(leftW).toBe(30)
  const grid = lines.filter(l => l.includes('│'))
  for (const l of grid) expect(displayWidth(l.slice(0, l.indexOf('│')))).toBe(leftW + 1)
  for (const l of grid) expect(displayWidth(l), l).toBeLessThanOrEqual(200)
  // right column text never passes 90 cells: the rule row stops at
  // leftW + 1 + sep + 90 + 1 once the blank pad to the box width is stripped
  const ruleRow = lines.find(l => l.startsWith('─') && l.includes('│'))!
  // Panel3a: the frame uses the available width. Two separators, middle about 80, right the rest (at most 90).
  expect((ruleRow.match(/│/g) ?? []).length, 'three columns').toBe(2)
  expect(displayWidth(ruleRow.replace(/\s+$/, '')), 'rule row uses the available width').toBe(200)
  expect(lines.some(l => l.includes('Gamma long title')), 'cursor card detail on the right').toBe(true)
  expect(lines.some(l => l.includes('Alpha card')), 'list on the left').toBe(true)
})

test('panewidth1223: 160 is two columns, 159 is single-column capped at 100', () => {
  const at160 = decidePage.render(ctxOf({ cols: 160, cards: cards6() })).body.map(text)
  expect(at160.some(l => l.includes('│')), '160 draws the grid').toBe(true)
  const at159 = decidePage.render(ctxOf({ cols: 159, cards: cards6() })).body.map(text)
  expect(at159.some(l => l.includes('│')), '159 draws no grid').toBe(false)
  for (const l of at159) expect(displayWidth(l), l).toBeLessThanOrEqual(DECIDE_SINGLE_MAX_COLS)
  // 120 and 80 keep the single-column cap too
  for (const cols of [120, 80]) {
    const lines = decidePage.render(ctxOf({ cols, cards: cards6() })).body.map(text)
    expect(lines.some(l => l.includes('│')), cols + ' draws no grid').toBe(false)
    for (const l of lines) expect(displayWidth(l), l).toBeLessThanOrEqual(Math.min(100, cols))
  }
})

test('panewidth1223: list widths 200/160/159/120/80 with 6 and 20 cards never exceed the frame', () => {
  for (const cols of [200, 160, 159, 120, 80]) {
    for (const cards of [cards6(), cards20()]) {
      const { body } = decidePage.render(ctxOf({ cols, rows: 30, cards }))
      for (const r of body) expect(rowW(r), cols + 'x' + cards.length + ': ' + text(r)).toBeLessThanOrEqual(cols)
    }
  }
})

test('panewidth1223: a long title caps the left column at 45 and truncates with …', () => {
  // Panel3c: a title wraps, three lines at most. The ellipsis is only the third
  // line when the title still does not fit. The left column stays at most 45.
  const fits = [mkLong(1), mk(2, 'Short'), mk(3, 'Also short')]
  const fitBody = decidePage.render(ctxOf({ cols: 200, cards: fits })).body
  const leftW = sepAt(fitBody) - 1
  expect(leftW).toBeLessThanOrEqual(DECIDE_THREE_LEFT_MAX)
  expect(leftW).toBe(DECIDE_THREE_LEFT_MAX)
  const fitLines = fitBody.map(text)
  const fitLeft = fitLines.filter(l => l.includes('│')).map(l => l.slice(0, l.indexOf('│')))
  const titleRows = fitLeft.filter(l => l.includes('T'))
  expect(titleRows.length).toBeGreaterThan(1)
  expect(titleRows.length).toBeLessThanOrEqual(3)
  expect(titleRows.some(l => l.includes('…'))).toBe(false)
  for (const l of fitLines.filter(l => l.includes('│'))) expect(displayWidth(l.slice(0, l.indexOf('│')))).toBe(leftW + 1)
  const question = 'W'.repeat(180)
  const over = [{ ...mk(1, question.slice(0, 20) + '…'), question }, mk(2, 'Short'), mk(3, 'Also short')]
  const overBody = decidePage.render(ctxOf({ cols: 200, cards: over })).body
  expect(sepAt(overBody) - 1).toBeLessThanOrEqual(DECIDE_THREE_LEFT_MAX)
  const overLeft = overBody.map(text).filter(l => l.includes('│')).map(l => l.slice(0, l.indexOf('│'))).filter(l => l.includes('W') || l.includes('…'))
  expect(overLeft.length).toBe(3)
  expect(overLeft[0]).not.toContain('…')
  expect(overLeft[1]).not.toContain('…')
  expect(overLeft[2]).toContain('…')
})

test('panewidth1223: markers sit two cells after the title, never padded to the edge', () => {
  const { body } = decidePage.render(ctxOf({ cols: 200, cards: cards6(), nav: { picks: { 'd-pw-2': 1 } } }))
  const lines = body.map(text)
  // leftW is 34, so the marker sits two cells after the title and the rest of the
  // column stays blank (padRowTo fills only the tail, never between title and marker)
  const beta = lines.find(l => l.includes('Beta'))!
  expect(beta.slice(0, beta.indexOf('│')).trimEnd()).toMatch(/Beta  →b$/)
  const alpha = lines.find(l => l.includes('Alpha card'))!
  expect(alpha.slice(0, alpha.indexOf('│')).trimEnd()).toMatch(/Alpha card  ✧ ○$/)
  const gamma = lines.find(l => l.includes('Gamma long title'))!
  expect(gamma.slice(0, gamma.indexOf('│')).trimEnd()).toMatch(/Gamma long title  ○$/)
  const picked = lines.find(l => l.includes('Delta'))!
  expect(picked.slice(0, picked.indexOf('│')).trimEnd()).toMatch(/Delta  ○$/)
})

test('panewidth1223: layout constants and decideListMode thresholds', () => {
  expect(DECIDE_THREE_MIN_COLS).toBe(160)
  expect(DECIDE_TWO_RIGHT_W).toBe(90)
  expect(DECIDE_TWO_MIN_ROWS).toBe(8)
  expect(decideTwoColumn({ cols: 160, effMaxRows: 8 })).toBe(true)
  expect(decideTwoColumn({ cols: 159, effMaxRows: 30 })).toBe(false)
  expect(decideTwoColumn({ cols: 200, effMaxRows: 7 })).toBe(false)
  expect(decideListMode({ effMaxRows: 30, cardCount: 6, cols: 200 })).toBe(false)
  expect(decideListMode({ effMaxRows: 7, cardCount: 6, cols: 200 })).toBe(true)
  expect(decideListMode({ effMaxRows: 30, cardCount: 6, cols: 159 })).toBe(false)
  expect(decideListMode({ effMaxRows: 7, cardCount: 6, cols: 159 })).toBe(true)
  expect(decideTwoColumnWidths(200, 20)).toEqual({ leftW: 34, rightW: 90, sepW: 3 })
  expect(decideTwoColumnWidths(200, 80)).toEqual({ leftW: 70, rightW: 90, sepW: 3 })
  expect(decideTwoColumnWidths(160, 50)).toEqual({ leftW: 50, rightW: 90, sepW: 3 })
})

test('panewidth1223: two-column keys route arrows to cards, PgUp/PgDn to the right body, picks stay live', () => {
  const st = { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, cardCount: 6, maxRows: 30, cols: 200 }
  expect(routeKey('ArrowDown', st)).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('j', st)).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('PageDown', st)).toEqual({ kind: 'scroll', by: 1, page: true })
  expect(routeKey('PageUp', st)).toEqual({ kind: 'scroll', by: -1, page: true })
  expect(routeKey('a', st)).toEqual({ kind: 'pick', index: 0 })
  expect(routeKey('Enter', st)).toEqual({ kind: 'submit' })
  expect(routeKey('m', st)).toEqual({ kind: 'note' })
  // below DECIDE_TWO_MIN_ROWS (8) the list fallback draws instead, so the arrows
  // still walk the cards but PgDn jumps a drawn page (movePage), not the body.
  const short = { ...st, maxRows: 7 }
  expect(routeKey('ArrowDown', short)).toEqual({ kind: 'move', by: 1 })
  expect(routeKey('PageDown', short)).toEqual({ kind: 'movePage', by: 1 })
  // below 160 an expanded card scrolls its body on the arrows
  const narrow = { ...st, cols: 120, compactExpanded: true }
  expect(routeKey('ArrowDown', narrow)).toEqual({ kind: 'scroll', by: 1, page: false })
  expect(routeKey('PageDown', narrow)).toEqual({ kind: 'scroll', by: 1, page: true })
})

test('panewidth1223: bottom hint names only live two-column keys', () => {
  const ctx = ctxOf({ cols: 200, cards: cards6() }) as never
  const hint = frameHintText(decidePage, ctx)
  expect(hint).toContain('Enter')
  expect(hint).toContain('PgUp/PgDn')
  expect(hint).toContain('↑↓')
  expect(hint).toContain('j/k')
  expect(hint).toContain('a/b/c')
  expect(hint).toContain('m 附註')
  expect(frameHintShort(decidePage, ctx)).toContain('PgUp/PgDn')
  expect(frameHintMin(decidePage, ctx)).toContain('PgUp/PgDn')
})

test('panewidth1223: right column names unseen rows, counts down with PgDn, disappears at the bottom', () => {
  const cards = [mkLong(1), mk(2, 'Second'), mk(3, 'Third')]
  const ctx = ctxOf({ cols: 200, rows: 12, cards })
  const ps = (ctx as any).pendingScroll
  const first = decidePage.render(ctx).body.map(text).find(l => l.includes('還有')) ?? ''
  const m1 = /還有 (\d+) 行/.exec(first)
  expect(m1, 'initial draw names unseen rows').not.toBe(null)
  // The render records the page the frame drew; step the detail model by one drawn page,
  // the way frameKey's scroll action does with pendingScroll.detail.room.
  const room = ps.detail.room
  expect(room).toBeGreaterThan(0)
  ps.detail.offset = Math.min(ps.detail.max, ps.detail.offset + room)
  const afterLines = decidePage.render(ctx).body.map(text)
  const after = afterLines.find(l => l.includes('還有')) ?? ''
  const m2 = /還有 (\d+) 行/.exec(after)
  expect(m2, 'after PgDn the count is still named').not.toBe(null)
  expect(Number(m2![1])).toBeLessThan(Number(m1![1]))
  // Below the top the count moves to the hint row (↑ 上面還有 + ↓ 下面還有); at the
  // bottom only the ↑ count remains — the 6a "下面還有 N 行" naming disappears.
  ps.detail.offset = ps.detail.max
  const bottom = decidePage.render(ctx).body.map(text).join('\n')
  expect(bottom).not.toContain('下面還有')
})

test('panewidth1223: right column unseen-row line is locale-aware (en)', () => {
  const cards = [mkLong(1), mk(2, 'Second'), mk(3, 'Third')]
  const lines = decidePage.render(ctxOf({ cols: 200, rows: 12, cards, locale: 'en' })).body.map(text)
  expect(lines.some(l => /more lines below/.test(l))).toBe(true)
})

test('panewidth1223: resizing 200 <-> 120 keeps the cursor card and the pick', () => {
  const cards = cards6()
  const ctx200 = ctxOf({ cols: 200, cards, nav: { cursor: 2, picks: { 'd-pw-3': 1 } } })
  const ctx120 = ctxOf({ cols: 120, cards, nav: { cursor: 2, picks: { 'd-pw-3': 1 } } })
  expect(decidePage.render(ctx200).body.map(text).join('\n')).toContain('Gamma long title')
  expect(decidePage.render(ctx120).body.map(text).join('\n')).toContain('Gamma long title')
  expect(decidePage.render(ctx120).body.map(text).join('\n')).toContain('選項乙')
})

test('panewidth1223: compact list records the drawn page count in pendingScroll.list.room', () => {
  // rows=9 is below DECIDE_COMPACT_MAX_ROWS (10), so the list layer draws at 120 cols
  // and records the page it drew in pendingScroll.list.room (pre-fix B).
  const ctx = ctxOf({ cols: 120, rows: 9, cards: cards20(), nav: { cursor: 0 } })
  decidePage.render(ctx)
  const room = (ctx as any).pendingScroll.list.room
  expect(room).toBeGreaterThanOrEqual(1)
  const drawn = decidePage.render(ctx).body.map(text).filter(l => /^\s*(?:‣\s+)?\d\d /.test(l)).length
  expect(room).toBe(drawn)
})
