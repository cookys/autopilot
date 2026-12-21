// PM 01MABY9RJK: bottom tabs only; 我問 is a tab; 等你動手 lives on 8 待辦; t does not switch an inner layer.
import { test, expect } from 'claude-code/testing'
import { PAGES } from './index'
import { frameRows, stripRows } from './frame'
import type { PageCtx } from './frame'
import { decidePage } from './decide'
import { todoPage } from './todo'
import { askPage } from './ask'
import { routeKey } from './keys'
import { makeT } from '../i18n'
import { Pane } from '../pane'
import { paneKey } from '../register'

const t = makeT('zh-TW')
const nowMs = Date.parse('2026-12-21T00:00:00Z')
const text = (rows: { text: string }[][]) => rows.map(r => r.map(s => s.text).join('')).join('\n')

const card = { id: 'd-xl270d', title: 'xl270d GPU5/7 對調', question: '要不要對調 GPU5/7？', background: null, options: [{ label: '可以', detail: '', recommended: true }, { label: '先不要', detail: '', recommended: false }] }
const aw = [{ id: 'd-xl270d', title: 'xl270d GPU5/7 對調', question: '要不要對調 GPU5/7？', operator_steps: ['把 GPU5 與 GPU7 對調'] }]
const asks = [{ status: '未答', count: 1, at: '2026-12-21T00:00:00Z', ask: '部署要今晚上線？', answer: null }]

const ctxOf = (pageAsks = asks) => ({
  live: null, console: null, size: { cols: 160, rows: 40 }, t, nowMs, box: true, maxRows: 40,
  decide: { asks: pageAsks, askCursor: 0, askExpanded: false },
  v74: { decide: [card], awaiting: aw, asks: pageAsks, pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
}) as never

test('bottom strip lists 我問 and has no inner t-switch row', () => {
  const framed = frameRows(decidePage, ctxOf(), { pages: PAGES })
  const strip = text(stripRows(decidePage, ctxOf(), { pages: PAGES }))
  expect(strip).toContain('我問')
  expect(text(framed)).not.toContain('t 切換')
  expect(PAGES.some(p => p.id === 'ask' && p.key === 't')).toBe(true)
})

test('decide detail does not contain 等你動手; 8 待辦 lists the fixture card', () => {
  const decideText = text(frameRows(decidePage, ctxOf(), { pages: PAGES }))
  expect(decideText).not.toContain('等你動手')
  expect(decideText).toContain('可以')
  const todoText = text(todoPage.render(ctxOf()).body)
  expect(todoText).toContain('xl270d GPU5/7 對調')
  expect(todoText).toContain('把 GPU5 與 GPU7 對調')
})

test('the 我問 page shows the former ask-band content', () => {
  const body = text(askPage.render(ctxOf()).body)
  expect(body).toContain('部署要今晚上線？')
})

test('t no longer switches an inner 待決/我問 layer', () => {
  expect(routeKey('t', { page: 'decide', paneFocus: true, focusedButton: false, textMode: false })).toEqual({ kind: 'page', to: 'ask' })
  expect(routeKey('t', { page: 'decide', paneFocus: true, focusedButton: false, textMode: false }).kind).not.toBe('decide_tab')
})

const fakeEngine = {
  ui: { invalidate: () => {}, close: async () => {}, scroll: async () => {}, focus: async () => {} },
  env: { get: async () => undefined },
  store: { set: async () => {} },
  session: { cwd: async () => '/fixture/panel-nav' },
} as never

test('我問 expanded: Escape from paneKey returns ask_expand', async () => {
  await paneKey(fakeEngine, 't')
  await paneKey(fakeEngine, 'Enter')
  expect(await paneKey(fakeEngine, 'Escape')).toEqual({ kind: 'ask_expand' })
  await paneKey(fakeEngine, '1')
})

test('boxed host pane on the 我問 page mounts j/k hotkeys that emit ask_move', () => {
  const el = Object.fromEntries(['Box', 'Text', 'Link', 'Button', 'Input'].map(type => [type, (props: unknown) => ({ type, props })]))
  const walk = (n: unknown): { type?: string; props?: Record<string, unknown> }[] =>
    !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n as { type?: string; props?: Record<string, unknown> }, ...walk((n as { props?: { children?: unknown } }).props?.children)]
  const seen: unknown[] = []
  const tree = Pane(el as never, null, 'decide', () => {}, t, 209, () => {}, new Set(), () => {}, new Set(), null, null, null, null, null, {
    pages: PAGES, pageId: 'ask', console: null, nowMs, rows: 30, v74Box: true,
    v74: { decide: [card], awaiting: aw, asks, pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
    decide: { asks, askCursor: 0, askExpanded: false },
    onKey: (k: unknown) => { seen.push(k) },
  } as never)
  const all = walk(tree)
  expect(all.some(n => n.type === 'Button' && n.props?.hotkey === 'j'), 'boxed 我問 has hotkey j').toBe(true)
  expect(all.some(n => n.type === 'Button' && n.props?.hotkey === 'k'), 'boxed 我問 has hotkey k').toBe(true)
  ;(all.find(n => n.type === 'Button' && n.props?.hotkey === 'j')!.props!.onPress as () => void)()
  expect(seen).toEqual([{ kind: 'ask_move', by: 1 }])
})

test('PageCtx.decide carries asks, askCursor, and askExpanded for the 我問 page', () => {
  const ctx: PageCtx = {
    live: null, console: null, size: { cols: 160, rows: 40 }, t, nowMs,
    decide: { asks, askCursor: 0, askExpanded: false },
  }
  expect(askPage.render(ctx).body.length).toBeGreaterThan(0)
})
