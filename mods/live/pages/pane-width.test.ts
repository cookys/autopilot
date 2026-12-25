import { test, expect } from 'claude-code/testing'
import { decidePage, NO_NAV } from './decide'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { displayWidth } from '../model'

const t = makeT('zh-TW')
const nowMs = 1794200000000
const text = (row: { text: string }[]) => row.map(s => s.text).join('')
const live = () => ({ state: 'ok', header: '', pending: [] }) as never
const con = (_cards: unknown[], _items: unknown[]) => ({ generated_at_ms: nowMs, sources: { cards: { at_ms: nowMs, state: 'ok' } }, counts: { decisions: 0, exceptions: 0, quota_risk: 0, tabs: {}, summary: { lines: {}, hosts: {}, hints: 0, quota_worst: null } }, quota: { pools: null, seats: [] }, items: [], cards: [], lines: [] }) as never
const nav = (o: Partial<typeof NO_NAV>) => ({ ...NO_NAV, ...o })

for (const cols of [205]) {
  // Panewidth 1223: 120 draws single-column (renderBoxC) and has no │ grid; only >=160
  // draws the two-column grid, so the separator/scrollbar alignment checks stay at 205.
  test(`boxed decide CJK columns and scrollbar align at ${cols} cells`, () => {
    const cards = [1, 2].map(i => ({ id: 'c' + i, title: '中文待決' + i, question: '如何處理？', background: '背景說明。'.repeat(400), options: [{ label: '選項甲', detail: '說明' }] }))
    const ctx = { live: live(), console: con([], []), size: { cols: cols - 4, rows: 20 }, bodyColumns: cols, maxRows: 30, t, nowMs, box: true, pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' }, decide: nav({ cursor: 0 }), v74: { decide: cards, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } } as never
    const body = decidePage.render(ctx).body.map(text)
    const header = body.findIndex(r => r.includes('卡 #01 / 2'))
    expect(header).toBeGreaterThanOrEqual(0)
    const section = body.slice(header)
    const barsAt = (row: string): number[] => {
      const at: number[] = []
      let used = 0
      for (const ch of row) {
        if (ch === '│') at.push(used)
        used += displayWidth(ch)
      }
      return at
    }
    const grid = section.filter(r => r.includes('│'))
    expect(grid.length).toBeGreaterThan(1)
    const bars = barsAt(grid[0])
    expect(bars.length).toBeGreaterThanOrEqual(2)
    const width = displayWidth(grid[0])
    expect(width).toBe(cols - 4)
    for (const row of grid) {
      expect(displayWidth(row), row).toBe(width)
      expect(barsAt(row), row).toEqual(bars)
    }
  })
}

test('boxed decide at 120 cells draws the single-column view (no │ grid) and stays within 100 cols', () => {
  const cards = [1, 2].map(i => ({ id: 'c' + i, title: '中文待決' + i, question: '如何處理？', background: '背景說明。'.repeat(400), options: [{ label: '選項甲', detail: '說明' }] }))
  const ctx = { live: live(), console: con([], []), size: { cols: 116, rows: 20 }, bodyColumns: 120, maxRows: 30, t, nowMs, box: true, pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' }, decide: nav({ cursor: 0 }), v74: { decide: cards, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } } as never
  const body = decidePage.render(ctx).body.map(text)
  // Single-column: no left/right separator grid. The scrollbar track is also │,
  // so the check counts │ runs per row: a grid row has two │ (sep + scrollbar),
  // a single-column row has at most the scrollbar alone.
  for (const r of body) expect(r.split('│').length - 1, r).toBeLessThanOrEqual(1)
  expect(body.some(r => r.includes('第 1 張，共 2 張'))).toBe(true)
  for (const row of body) expect(displayWidth(row), row).toBeLessThanOrEqual(100)
})

// ---- 等你動手: answered cards that still wait on the operator's own step (durable store, status awaiting_operator_action) ----
