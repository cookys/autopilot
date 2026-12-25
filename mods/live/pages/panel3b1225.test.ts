// Panel3b: three-column corrections at >=160. Below 160 the draw stays byte-for-byte.
import { test, expect } from 'claude-code/testing'
import { decidePage, NO_NAV } from './decide'
import { frameRows } from './frame'
import { PAGES } from './index'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { displayWidth } from '../model'
import { GLYPHS } from '../../tux/glyphs.ts'

const NOW = 1_800_000_000_000
const t = makeT('zh-TW')
const text = (r: { text: string }[]) => r.map(s => s.text).join('')
const NARROW_159 = "第 1 張，共 1 張 · 開卡 0 分前\n────────────────────────────────────────────────────────────────────────────────────────────────────\n虛構窄欄：這題在 159 欄必須跟底版逐字相同？                                                         \n    背景   窄欄背景                                                                                 \n                                                                                                    \n  a: 甲  ✧ 建議                                                                                     \n      說明甲                                                                                        \n                                                                                                    \n  b: 乙                                                                                             \n  m 附註：（空）                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    \n                                                                                                    "

const ctxOf = (o: { cards: unknown[]; cols?: number; rows?: number; cursor?: number; box?: boolean }) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 209, rows: o.rows ?? 23 }, maxRows: o.rows ?? 23, bodyColumns: o.cols ?? 209,
  box: o.box !== false, t, nowMs: NOW,
  pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' },
  decide: { ...NO_NAV, cursor: o.cursor ?? 0 },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards, todo: [], nav: { cursor: o.cursor ?? 0, picks: {}, notes: {}, noteMode: false } },
}) as never

const card = (n: number, over: Record<string, unknown> = {}) => ({
  id: 'd-p3b-' + n,
  title: '虛構題 ' + n,
  question: '虛構題 ' + n + ' 要選哪條？',
  background: '短背景 ' + n,
  options: [{ label: '甲', detail: '說明甲', recommended: true }, { label: '乙', detail: '' }],
  openedAtMs: NOW,
  ...over,
})

const grid = (body: { text: string }[][]) => body.map(text).filter(l => {
  const parts = l.split(' │ ')
  return parts.length >= 3 && !parts[0].includes('待決') && !/^─/.test(parts[0].trim())
})
const col = (line: string, which: 0 | 1 | 2) => {
  const parts = line.split(' │ ')
  return parts[which] ?? ''
}

test('panel3b: the right column fills 17 rows, and one extra row names the remainder without a scrollbar when it fits', () => {
  const linesOf = (n: number) => Array.from({ length: n }, (_, i) => '行' + i).join('\n')
  const fit = card(1, { background: linesOf(15), question: '短題？', title: '別的標題', options: [{ label: '甲', detail: '', recommended: false }] })
  const lines = grid(decidePage.render(ctxOf({ cards: [fit], cols: 209, rows: 23 })).body)
  expect(lines.length).toBe(17)
  const rights = lines.map(l => col(l, 2))
  const blob = rights.join('\n')
  expect(blob).toContain('行14')
  expect(blob).not.toContain('下面還有')
  expect(blob).not.toContain(GLYPHS.scrollbar.thumb)
  expect(blob).not.toContain(GLYPHS.scrollbar.track)
  const long = card(2, { background: linesOf(16), question: '短題？', title: '別的標題', options: [{ label: '甲', detail: '', recommended: false }] })
  const overLines = grid(decidePage.render(ctxOf({ cards: [long], cols: 209, rows: 23 })).body)
  expect(overLines.length).toBe(17)
  const over = overLines.map(l => col(l, 2)).join('\n')
  expect(over).toContain('下面還有')
  expect(over).not.toContain('…')
  expect(over).not.toContain(GLYPHS.scrollbar.thumb)
})

test('panel3b: machine lines leave the three-column draw and stay on the card', () => {
  const background = '真人看的背景\nwaiting task: 01MAMYW4NADBTXNDF99J83XJ4D\n這行是 waiting 折行後續\n\nnot-answered-before: 這次問的是虛構席\n折行後的理由還在這一段\n\n後面的背景還在'
  const one = card(1, { background })
  const drawn = decidePage.render(ctxOf({ cards: [one], cols: 200, rows: 30 })).body.map(text).join('\n')
  expect(drawn).not.toContain('waiting task')
  expect(drawn).not.toContain('not-answered-before')
  expect(drawn).not.toContain('折行後續')
  expect(drawn).not.toContain('折行後的理由')
  expect(drawn).toContain('真人看的背景')
  expect(drawn).toContain('後面的背景還在')
  expect(one.background).toContain('waiting task:')
  expect(one.background).toContain('not-answered-before:')
  const narrow = decidePage.render(ctxOf({ cards: [one], cols: 119, rows: 40 })).body.map(text).join('\n')
  expect(narrow).toContain('waiting task')
  expect(narrow).toContain('not-answered-before')
})

test('panel3b: a title that starts the question is printed once; a different title keeps its own line', () => {
  const same = card(1, { title: '要不要採用虛構方案', question: '要不要採用虛構方案，並在今晚收尾？' })
  const sameText = grid(decidePage.render(ctxOf({ cards: [same] })).body).map(l => col(l, 1)).join('')
  expect(sameText).toContain('要不要採用虛構方案，並在今晚收尾？')
  expect(sameText.split('要不要採用虛構方案').length - 1).toBe(1)
  const cut = card(2, { title: '要不要採用虛構…', question: '要不要採用虛構方案的完整題目？' })
  const cutText = grid(decidePage.render(ctxOf({ cards: [cut] })).body).map(l => col(l, 1)).join('')
  expect(cutText).toContain('要不要採用虛構方案的完整題目？')
  expect(cutText).not.toContain('要不要採用虛構…')
  const diff = card(3, { title: '清單上的短名', question: '實際上要決定的是另一件事？' })
  const diffLines = grid(decidePage.render(ctxOf({ cards: [diff] })).body).map(l => col(l, 1).trim()).filter(l => l !== '')
  expect(diffLines.some(l => l.includes('清單上的短名'))).toBe(true)
  expect(diffLines.some(l => l.includes('實際上要決定的是另一件事？'))).toBe(true)
  expect(diffLines.join('\n')).not.toContain('清單上的短名：實際上')
})

test('panel3b: four long titles wrap to two lines; twelve fall back to the selected card in full', () => {
  const longTitle = '虛構清單標題很長所以左欄必須折成兩行才放得下'
  const four = [0, 1, 2, 3].map(n => card(n, { title: longTitle + n, question: '題 ' + n + '？' }))
  const visLeft = (l: string) => l.replace(/\u200B/g, '').trim() !== ''
  const left4 = grid(decidePage.render(ctxOf({ cards: four, cols: 209, rows: 23, cursor: 1 })).body).map(l => col(l, 0)).filter(visLeft)
  expect(left4.filter(l => l.includes('✦') || l.includes('✧') || l.includes('○')).length).toBe(4)
  expect(left4.filter(l => /^\s+\S/.test(l) && !l.includes('✧')).length).toBe(4)
  expect(left4.some(l => l.includes('‣') && l.includes('✧'))).toBe(true)
  expect(left4.filter(l => /^\s+\S/.test(l) && !l.includes('✧')).some(l => l.includes('‣') || l.includes('✧') || l.includes('○'))).toBe(false)
  expect(left4.join('\n')).not.toContain('…')
  const twelve = Array.from({ length: 12 }, (_, n) => card(n, { title: longTitle + n, question: '題 ' + n + '？' }))
  const left12 = grid(decidePage.render(ctxOf({ cards: twelve, cols: 209, rows: 23, cursor: 3 })).body).map(l => col(l, 0)).filter(visLeft)
  const cursorAt = left12.findIndex(l => l.includes('‣'))
  expect(cursorAt).toBeGreaterThanOrEqual(0)
  expect(left12[cursorAt]).toContain('✧')
  expect(left12[cursorAt + 1].trim().length).toBeGreaterThan(0)
  expect(left12[cursorAt + 1]).not.toContain('‣')
  expect(left12[cursorAt + 1]).not.toContain('✧')
  const others = left12.filter((_, i) => i !== cursorAt && i !== cursorAt + 1)
  expect(others.length).toBe(11)
  expect(others.every(l => l.includes('…'))).toBe(true)
})

test('panel3b: the key hint is only on the frame, and the context body is indented two columns', () => {
  const one = card(1, { background: '背景內文從這裡開始並且足夠長到要換行背景內文從這裡開始並且足夠長到要換行' })
  const body = decidePage.render(ctxOf({ cards: [one], cols: 209, rows: 23 })).body.map(text).join('\n')
  expect(body).not.toContain('PgUp/PgDn')
  const framed = frameRows(decidePage, ctxOf({ cards: [one], cols: 209, rows: 24 }), { pages: PAGES, topAnchor: true }).map(text)
  const hits = framed.filter(l => l.includes('PgUp/PgDn'))
  expect(hits.length).toBe(1)
  const rights = grid(decidePage.render(ctxOf({ cards: [one], cols: 209, rows: 23 })).body).map(l => col(l, 2))
  const labelAt = rights.findIndex(l => l.trim() === '背景')
  expect(labelAt).toBeGreaterThanOrEqual(0)
  const bodyLine = rights[labelAt + 1]
  expect(bodyLine.startsWith('  ')).toBe(true)
  expect(bodyLine.length - bodyLine.trimStart().length).toBe(2)
  expect(bodyLine.trim()).not.toBe('')
})

test('panel3b: 159 columns stay character for character with the baseline', () => {
  const cards = [card(1, { title: '虛構窄欄', question: '這題在 159 欄必須跟底版逐字相同？', background: '窄欄背景' })]
  const lines = decidePage.render(ctxOf({ cards, cols: 159, rows: 30, box: true })).body.map(text).join('\n')
  expect(lines).toBe(NARROW_159)
})
