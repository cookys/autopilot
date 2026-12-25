// Panel3c: three-column left list shows the question's first line when the title is that question cut short.
import { test, expect } from 'claude-code/testing'
import { decidePage, NO_NAV } from './decide'
import { cardTitleOf } from '../cardtitle'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { displayWidth } from '../model'

const NOW = 1_800_000_000_000
const t = makeT('zh-TW')
const text = (r: { text: string }[]) => r.map(s => s.text).join('')
const NARROW_120 = "第 1 張，共 2 張 · 開卡 0 分前\n────────────────────────────────────────────────────────────────────────────────────────────────────\nAlpha card：問題 1？                                                                                \n    背景   背景 1                                                                                   \n                                                                                                    \n  a: 選項甲  ✧ 建議                                                                                 \n      說明甲                                                                                        \n                                                                                                    \n  b: 選項乙                                                                                         \n  m 附註：（空）                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    "
const NARROW_90 = "第 1 張，共 2 張 · 開卡 0 分前\n──────────────────────────────────────────────────────────────────────────────────────────\nAlpha card：問題 1？                                                                      \n    背景   背景 1                                                                         \n                                                                                          \n  a: 選項甲  ✧ 建議                                                                       \n      說明甲                                                                              \n                                                                                          \n  b: 選項乙                                                                               \n  m 附註：（空）                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          \n                                                                                          "

const ctxOf = (o: { cards: unknown[]; cols?: number; rows?: number; cursor?: number; box?: boolean }) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 209, rows: o.rows ?? 51 }, maxRows: o.rows ?? 51, bodyColumns: o.cols ?? 209,
  box: o.box !== false, t, nowMs: NOW,
  pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' },
  decide: { ...NO_NAV, cursor: o.cursor ?? 0 },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards, todo: [], nav: { cursor: o.cursor ?? 0, picks: {}, notes: {}, noteMode: false } },
}) as never

const qOf = (mark: string) => ('題目內文').repeat(8) + mark
const cutCard = (n: number, question: string, over: Record<string, unknown> = {}) => ({
  id: 'd-p3c-' + n,
  title: cardTitleOf({ question }),
  question,
  background: '短背景',
  options: [{ label: '甲', detail: '', recommended: true }],
  openedAtMs: NOW,
  ...over,
})

const grid = (body: { text: string }[][]) => body.map(text).filter(l => {
  const parts = l.split(' │ ')
  return parts.length >= 3 && !parts[0].includes('待決') && !/^─/.test(parts[0].trim())
})
const col = (line: string, which: 0 | 1 | 2) => line.split(' │ ')[which] ?? ''
const visLeft = (l: string) => l.replace(/\u200B/g, '').trim() !== ''

test('panel3c: four cards at 209x51 show each question last character, and the short title would fail', () => {
  const marks = ['甲', '乙', '丙', '丁']
  const cards = marks.map((m, n) => cutCard(n, qOf(m)))
  for (const c of cards) {
    expect(c.title.endsWith('…')).toBe(true)
    expect(c.title.includes(c.question.slice(-1))).toBe(false)
  }
  const lines = grid(decidePage.render(ctxOf({ cards, cols: 209, rows: 51, cursor: 1 })).body)
  const left = lines.map(l => col(l, 0)).filter(visLeft)
  const blob = left.join('\n')
  for (const m of marks) expect(blob).toContain(m)
  expect(blob).not.toContain('…')
  expect(left.filter(l => l.includes('✧') || l.includes('○')).length).toBe(4)
  const cont = left.filter(l => /^\s+\S/.test(l) && !l.includes('✧'))
  expect(cont.length).toBe(4)
  expect(cont.every(l => !l.includes('‣') && !l.includes('✧') && !l.includes('○'))).toBe(true)
  const edge = displayWidth(col(lines[0], 0))
  for (const l of left) expect(displayWidth(l)).toBeLessThanOrEqual(edge)
})

test('panel3c: a question longer than three lines is cut only on the third line', () => {
  const question = '超'.repeat(80) + '尾'
  const one = cutCard(1, question)
  const lines = grid(decidePage.render(ctxOf({ cards: [one], cols: 209, rows: 51 })).body)
  const left = lines.map(l => col(l, 0)).filter(visLeft)
  expect(left.length).toBe(3)
  expect(left[0]).toContain('✧')
  expect(left[0]).not.toContain('…')
  expect(left[1]).not.toContain('…')
  expect(left[1]).not.toContain('✧')
  expect(left[2]).toContain('…')
  expect(left[2]).not.toContain('尾')
  expect(left.join('')).not.toContain('尾')
  const edge = displayWidth(left[0])
  for (const l of left) expect(displayWidth(l)).toBeLessThanOrEqual(edge)
  const hang = left[1].length - left[1].trimStart().length
  expect(left[2].length - left[2].trimStart().length).toBe(hang)
})

test('panel3c: when the list does not fit, other cards stay one line and the cursor keeps the question', () => {
  const twelve = Array.from({ length: 12 }, (_, n) => cutCard(n, qOf('結')))
  const left = grid(decidePage.render(ctxOf({ cards: twelve, cols: 209, rows: 23, cursor: 3 })).body).map(l => col(l, 0)).filter(visLeft)
  const cursorAt = left.findIndex(l => l.includes('‣'))
  expect(cursorAt).toBeGreaterThanOrEqual(0)
  expect(left[cursorAt]).toContain('✧')
  expect(left[cursorAt + 1]).toContain('結')
  expect(left[cursorAt + 1]).not.toContain('✧')
  expect(left[cursorAt + 1]).not.toContain('…')
  const others = left.filter((_, i) => i !== cursorAt && i !== cursorAt + 1)
  expect(others.length).toBe(11)
  expect(others.every(l => l.includes('…') && !l.includes('結'))).toBe(true)
})

test('panel3c: a title that is not the question start stays the short title', () => {
  const one = cutCard(1, '實際上要決定的是另一件很長的事？'.repeat(3), { title: '清單上的短名' })
  const left = grid(decidePage.render(ctxOf({ cards: [one], cols: 209, rows: 51 })).body).map(l => col(l, 0)).filter(visLeft)
  expect(left.join('')).toContain('清單上的短名')
  expect(left.join('')).not.toContain('實際上要決定')
})

test('panel3c: only the question first line is listed', () => {
  const question = '第一行很長題目內文題目內文題目內文題目內文終\n第二行不該出現在左欄'
  const one = cutCard(1, question)
  const left = grid(decidePage.render(ctxOf({ cards: [one], cols: 209, rows: 51 })).body).map(l => col(l, 0)).join('')
  expect(left).toContain('終')
  expect(left).not.toContain('第二行')
})

test('panel3c: 120 and 90 columns stay character for character', () => {
  const cards = [
    { id: 'd-n-1', title: 'Alpha card', question: '問題 1？', background: '背景 1', options: [{ label: '選項甲', detail: '說明甲', recommended: true }, { label: '選項乙', detail: '' }], openedAtMs: NOW },
    { id: 'd-n-2', title: 'Beta', question: '問題 2？', background: '背景 2', options: [{ label: '選項甲', detail: '說明甲', recommended: false }, { label: '選項乙', detail: '' }], openedAtMs: NOW },
  ]
  expect(decidePage.render(ctxOf({ cards, cols: 120, rows: 30, box: true })).body.map(text).join('\n')).toBe(NARROW_120)
  expect(decidePage.render(ctxOf({ cards, cols: 90, rows: 30, box: true })).body.map(text).join('\n')).toBe(NARROW_90)
})
