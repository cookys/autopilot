// Panel3a: wide 待決 is three columns that use the width and the height.
// Narrow widths (119, 90) stay byte-for-byte with the baseline in panel3a-narrow-golden.ts.
import { test, expect } from 'claude-code/testing'
import { decidePage, NO_NAV } from './decide'
import { decideFrameCols } from './layout'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { displayWidth } from '../model'

const NOW = 1_800_000_000_000
const NARROW_GOLDEN: Record<string, string> = {"90": "第 1 張，共 3 張 · 開卡 0 分前\n──────────────────────────────────────────────────────────────────────────────────────────\nAlpha card：問題 1？                                                                      \n    背景   背景 1                                                                         \n                                                                                          \n  a: 選項甲  ✧ 建議                                                                       \n      說明甲                                                                              \n                                                                                          \n  b: 選項乙                                                                               \n  m 附註：（空）                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          ", "119": "第 1 張，共 3 張 · 開卡 0 分前\n────────────────────────────────────────────────────────────────────────────────────────────────────\nAlpha card：問題 1？                                                                                \n    背景   背景 1                                                                                   \n                                                                                                    \n  a: 選項甲  ✧ 建議                                                                                 \n      說明甲                                                                                        \n                                                                                                    \n  b: 選項乙                                                                                         \n  m 附註：（空）                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    "}
const t = makeT('zh-TW')
const text = (r: { text: string }[]) => r.map(s => s.text).join('')
const rowW = (r: { text: string }[]) => r.reduce((n, s) => n + displayWidth(s.text), 0)
const DETAIL = '說明文字說明文字說明文字說明文字說明文字說明文字說明文字說明文字說明文字說明文字'
const BG = '背景敘述'.repeat(80)

const card = (n: number, over: Record<string, unknown> = {}) => ({
  id: 'd-p3a-' + n,
  title: '虛構題 ' + n,
  question: '虛構題 ' + n + ' 要選哪一條路？',
  background: '短背景 ' + n,
  options: [0, 1, 2].map(k => ({ label: '選項' + '甲乙丙'[k], detail: DETAIL, recommended: k === 0 })),
  openedAtMs: NOW,
  ...over,
})

const five = () => [
  card(1, { background: BG, blocks: '虛構阻塞：下一站在等這題' }),
  card(2, { options: [] as { label: string; detail: string; recommended?: boolean }[], question: '這題只留自由作答，請寫在附註。' }),
  card(3, { operator_steps: ['到虛構機的畫面按確認', '把結果寫回這張卡'] }),
  card(4, { not_authorized: '這題不授權改設定', executor: '虛構席' }),
  card(5),
]

const ctxOf = (o: { cards?: unknown[]; cols?: number; rows?: number; cursor?: number; textMode?: boolean; textBuf?: string }) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 205, rows: o.rows ?? 19 }, maxRows: o.rows ?? 19, bodyColumns: o.cols ?? 205,
  box: true as const, t, nowMs: NOW,
  pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' },
  decide: { ...NO_NAV, cursor: o.cursor ?? 0, ...(o.textMode ? { textMode: true, textBuf: o.textBuf ?? '附註內容' } : {}) },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards ?? five(), todo: [], nav: { cursor: o.cursor ?? 0, picks: {}, notes: {}, noteMode: false } },
}) as never

const joined = (cols: number, rows: number, cards: unknown[], cursor = 0) =>
  decidePage.render(ctxOf({ cols, rows, cards, cursor })).body

test('panel3a: 205x19 shows five fictional cards in three full-width columns without scrolling details away', () => {
  const cards = five()
  expect(decideFrameCols(205, 19, 40), 'frame uses the available width').toBe(205)
  for (let i = 0; i < cards.length; i++) {
    const body = joined(205, 19, cards, i)
    const lines = body.map(text)
    for (const r of body) expect(rowW(r), lines.join('\n')).toBeLessThanOrEqual(205)
    const grid = lines.filter(l => (l.match(/│/g) ?? []).length >= 2)
    expect(grid.length, 'three columns on card ' + i).toBeGreaterThan(0)
    const widest = Math.max(...body.map(rowW))
    expect(widest, 'frame width equals the available width').toBe(205)
    const blob = lines.join('\n')
    expect(blob).not.toContain('下面還有')
    const c = cards[i] as { question: string; options: { label: string; detail: string }[] }
    const mids = grid.map(l => l.split('│')[1] ?? '')
    const rights = grid.map(l => l.split('│')[2] ?? '')
    const midFlat = mids.join('').replace(/\s+/g, '')
    expect(midFlat, 'full question').toContain(c.question.replace(/\s+/g, ''))
    for (const o of c.options) {
      expect(midFlat, o.label).toContain(o.label)
      expect(midFlat, 'full detail').toContain(o.detail)
      expect(midFlat, 'detail is not cut').not.toContain('…')
    }
    if (c.options.length > 0) expect(midFlat).toContain('建議')
    if (c.options.length > 0) expect(mids.join('\n')).toContain(c.options[0].label)
    if (typeof (cards[i] as { background?: string }).background === 'string' && ((cards[i] as { background: string }).background.length > 20)) {
      expect(rights.join(''), 'background sits in the right column').toContain('背景')
    }
  }
})

test('panel3a: 160, 170, 180 and 240 stay inside the width and the columns do not overlap', () => {
  const cards = [card(1)]
  for (const cols of [160, 170, 180, 240]) {
    const body = joined(cols, 24, cards)
    for (const r of body) expect(rowW(r), cols + ' ' + text(r)).toBeLessThanOrEqual(cols)
    const grid = body.map(text).filter(l => (l.match(/│/g) ?? []).length >= 2)
    expect(grid.length, cols + ' draws three columns').toBeGreaterThan(0)
    const cuts = grid.map(l => displayWidth(l.slice(0, l.indexOf('│'))))
    expect(new Set(cuts).size, cols + ' left edge is stable').toBe(1)
    for (const l of grid) {
      const second = l.indexOf('│', l.indexOf('│') + 1)
      expect(second, cols + ' second separator').toBeGreaterThan(l.indexOf('│'))
      expect(displayWidth(l.slice(0, second))).toBeGreaterThan(cuts[0])
    }
  }
})

test('panel3a: 119 and 90 columns match the baseline character for character', () => {
  const cards = [
    { id: 'd-narrow-1', title: 'Alpha card', question: '問題 1？', background: '背景 1', options: [{ label: '選項甲', detail: '說明甲', recommended: true }, { label: '選項乙', detail: '' }], openedAtMs: NOW },
    { id: 'd-narrow-2', title: 'Beta', question: '問題 2？', background: '背景 2', options: [{ label: '選項甲', detail: '說明甲', recommended: false }, { label: '選項乙', detail: '' }], openedAtMs: NOW },
    { id: 'd-narrow-3', title: 'Gamma long title', question: '問題 3？', background: '背景 3', options: [{ label: '選項甲', detail: '說明甲', recommended: false }, { label: '選項乙', detail: '' }], openedAtMs: NOW },
  ]
  for (const cols of [119, 90]) {
    const lines = joined(cols, 30, cards).map(text).join('\n')
    expect(lines).toBe(NARROW_GOLDEN[String(cols)])
  }
})

test('panel3a: height 10 keeps option text whole and the middle column can scroll to its end', () => {
  const cards = [card(1, { question: '短問題？', background: BG })]
  const ctx = ctxOf({ cols: 205, rows: 10, cards })
  const flatMid = (body: { text: string }[][]) => body.map(text).filter(l => (l.match(/│/g) ?? []).length >= 2).map(l => l.split('│')[1] ?? '').join('').replace(/\s+/g, '')
  const firstBody = decidePage.render(ctx).body
  const first = firstBody.map(text).join('\n')
  expect(first).toContain('選項甲')
  expect(flatMid(firstBody)).not.toContain('…')
  const model = (ctx as { pendingScroll: { detail: { offset: number; max: number } } }).pendingScroll.detail
  expect(model.max, 'the middle column has something to scroll').toBeGreaterThan(0)
  let seen = ''
  for (let off = 0; off <= model.max; off++) {
    model.offset = off
    const body = decidePage.render(ctx).body
    const mid = flatMid(body)
    expect(mid).not.toContain('…')
    seen += mid
  }
  expect(seen).toContain(DETAIL)
  model.offset = model.max
  expect(flatMid(decidePage.render(ctx).body)).toContain('建議')
})

test('panel3a: a note caret stays on screen while typing', () => {
  const cards = [card(1, { background: BG })]
  const body = decidePage.render(ctxOf({ cols: 205, rows: 12, cards, textMode: true, textBuf: '正在打附註' })).body.map(text).join('\n')
  expect(body).toContain('正在打附註_')
})
