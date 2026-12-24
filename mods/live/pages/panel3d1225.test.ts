// Panel3d: three-column scroll reaches both ends, the note caret uses the
// visible rows, and a wrapped unselected title is clickable on every line.
import { test, expect } from 'claude-code/testing'
import { decidePage, NO_NAV } from './decide'
import { cardTitleOf } from '../cardtitle'
import { makeT } from '../i18n'
import { applyScroll, newScroll } from '../scrollmath'
import { displayWidth } from '../model'

const NOW = 1_800_000_000_000
const t = makeT('zh-TW')
const text = (r: { text: string }[]) => r.map(s => s.text).join('')
const colsOf = (line: string) => line.split(' │ ')

const ctxOf = (o: { cards: unknown[]; cols?: number; rows?: number; cursor?: number; nav?: Record<string, unknown>; scroll?: boolean }) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 200, rows: o.rows ?? 24 }, maxRows: o.rows ?? 24, bodyColumns: o.cols ?? 200,
  box: true, t, nowMs: NOW,
  ...(o.scroll === false ? {} : { pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' } }),
  decide: { ...NO_NAV, cursor: o.cursor ?? 0, ...(o.nav ?? {}) },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards, todo: [], nav: { cursor: o.cursor ?? 0, picks: {}, notes: {}, noteMode: false } },
}) as never

const card = (n: number, over: Record<string, unknown>) => ({
  id: 'd-p3d-' + n,
  title: '短名' + n,
  question: '問題' + n + '？',
  background: '背景',
  options: [{ label: '甲', detail: '' }],
  openedAtMs: NOW,
  ...over,
})

test('panel3d: PgDn walks the middle and the right column, and each stops on its own last row', () => {
  const midTail = '中欄最後'
  const rightTail = '右欄最後'
  const options = Array.from({ length: 14 }, (_, i) => ({ label: '選項' + i, detail: i === 13 ? midTail : '說明'.repeat(12) }))
  const one = card(1, { background: Array.from({ length: 40 }, (_, i) => (i === 39 ? rightTail : '背景行' + i)).join('\n'), options })
  const ctx = ctxOf({ cards: [one, card(2, {})], cols: 200, rows: 16 })
  const ps = (ctx as { pendingScroll: { detail: { offset: number; max: number; room: number } } }).pendingScroll
  const draw = () => decidePage.render(ctx).body.map(text)
  const joined = () => draw().join('\n')
  expect(joined()).not.toContain(midTail)
  expect(joined()).not.toContain(rightTail)
  const first = joined()
  for (let i = 0; i < 30; i++) {
    applyScroll(ps.detail, { by: Math.max(1, ps.detail.room), contentRows: 0 })
  }
  const bottom = joined()
  expect(bottom).not.toBe(first)
  expect(bottom).toContain(midTail)
  expect(bottom).toContain(rightTail)
  const held = ps.detail.offset
  applyScroll(ps.detail, { by: Math.max(1, ps.detail.room), contentRows: 0 })
  expect(ps.detail.offset).toBe(held)
  expect(joined()).toBe(bottom)
  applyScroll(ps.detail, { by: -Math.max(1, ps.detail.room), contentRows: 0 })
  expect(joined()).not.toBe(bottom)
  const onlyRight = card(1, { background: Array.from({ length: 30 }, (_, i) => (i === 29 ? rightTail : '僅右' + i)).join('\n'), options: [{ label: '甲', detail: '短' }] })
  const rightCtx = ctxOf({ cards: [onlyRight], cols: 200, rows: 18 })
  const rps = (rightCtx as { pendingScroll: { detail: { offset: number; room: number } } }).pendingScroll
  const before = decidePage.render(rightCtx).body.map(text).join('\n')
  expect(before).not.toContain(rightTail)
  applyScroll(rps.detail, { by: Math.max(1, rps.detail.room), contentRows: 0 })
  const after = decidePage.render(rightCtx).body.map(text).join('\n')
  expect(after).not.toBe(before)
  expect(after).toContain('僅右')
})

test('panel3d: the note caret is placed in the rows the hint leaves visible', () => {
  const note = '筆'.repeat(40)
  const one = card(1, { background: Array.from({ length: 24 }, (_, i) => '背景' + i).join('\n') })
  const ctx = ctxOf({ cards: [one], cols: 200, rows: 16, nav: { textMode: true, textBuf: note, notes: { 'd-p3d-1': '' } } })
  const lines = decidePage.render(ctx).body.map(text)
  const right = lines.map(l => colsOf(l)[2] ?? '').filter(s => s.trim() !== '')
  expect(right.some(s => s.includes('_'))).toBe(true)
  const caret = right.findIndex(s => s.includes('_'))
  expect(right[caret]).not.toMatch(/下面還有|上面還有/)
})

test('panel3d: every continuation line of an unselected wrapped title selects that card', () => {
  const question = '甲'.repeat(24) + '續行標記' + '乙'.repeat(80)
  const wrapped = {
    id: 'd-p3d-wrap',
    title: cardTitleOf({ question }),
    question,
    background: '背景',
    options: [{ label: '甲', detail: '' }],
    openedAtMs: NOW,
  }
  const body = decidePage.render(ctxOf({ cards: [card(0, { title: '選中', question: '選中的問題？' }), wrapped], cols: 209, rows: 40, cursor: 0 })).body
  const hit = body.filter(row => text(row).includes('續行標記'))
  expect(hit.length).toBeGreaterThan(0)
  expect(hit.every(row => row.some(s => s.press === 'card:1'))).toBe(true)
  for (const row of hit) expect(displayWidth(text(row).slice(0, text(row).indexOf('│'))) - 1).toBeLessThanOrEqual(45)
})
