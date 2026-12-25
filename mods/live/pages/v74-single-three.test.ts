// v74-single-three.test.ts (PM 01M8N4VP, 2026-11-30): a LONE pending card keeps the wide layouts.
// The operator sent four of five cards out and the pane fell to the old single-column list with the
// 等你動手 / 我問 blocks wrapped at min(80, cols): the right half of a 209-col pane went blank.
// Fleet 01M9X56WY2 (2026-12-15): a lone card at >= DECIDE_THREE_MIN_COLS draws the merged column full
// width, led by the 待決/我問 tab row (t switches): the 待決 tab holds the card detail with 等你動手
// docked at the bottom, the 我問 tab holds the ask list. Below 160 columns the single view stays.
import { test, expect } from 'claude-code/testing'
import { PAGES } from './index'
import { frameRows } from './frame'
import { decidePage, NO_NAV } from './decide'
import { makeT } from '../i18n'
import { displayWidth } from '../model'

const t = makeT('zh-TW')
const nowMs = 1794200000000
const card = { id: 'd-1a2b3c4d', title: '預覽走一圈?', question: '308 新版預覽已上線，請你走一圈看每個房間像不像設計師簡報的圖？', background: null, options: [{ label: '可以', detail: '', recommended: true }, { label: '先不要', detail: '', recommended: false }] }
const aw = [
  { id: 'd-a3a6ec11', title: 'ThinkSmart 換版說 yes', question: '換版說 yes', operator_steps: ['到 cuda 主機 thinksmart--claude 的 tmux pane 輸入框打 yes 送出', '它會在 23:00Z 前回一張待機畫面截圖'] },
  { id: 'd-0f0f0f0f', title: '另一張要動手', question: '另一張', operator_steps: ['在目標機按一個鍵'] },
]
const asks = [
  { status: '未答', count: 1, at: new Date(nowMs - 3600000).toISOString(), ask: '換版說 yes 你不能處理? 為什麼要留給我?', answer: null },
  { status: '未答', count: 1, at: new Date(nowMs - 7200000).toISOString(), ask: 'C3758 灌好沒?', answer: null },
]
const ctxOf = (cols: number, rows: number, blocks: boolean, tab?: 'card' | 'ask') => ({
  live: null, console: null, size: { cols, rows }, t, nowMs, box: true, maxRows: rows,
  ...(blocks ? { decide: { asks, ...(tab === undefined ? {} : { tab }) } } : {}),
  v74: { decide: [card], awaiting: blocks ? aw : [], pm: null, todo: null, nav: { ...NO_NAV, cursor: 0, picks: {}, notes: {}, noteMode: false } },
}) as never
// The merged column is full width (no separator); when a separator exists (a future re-split) keep the
// right side of the first one, the way the two-column rows of the multi-card page flatten.
const flat = (rows: { text: string }[][]) => rows.map(r => r.map(s => s.text).join('')).map(x => { const i1 = x.indexOf('│'); return i1 < 0 ? x : x.slice(i1 + 1) }).join('\n').replace(/[\s│]+/g, '')

test('single card at 209 cols keeps the merged tab column: 待決 tab holds the card detail + 等你動手, the 我問 tab holds the ask list', () => {
  const framed = frameRows(decidePage, ctxOf(209, 49, true), { pages: PAGES })
  const text = flat(framed)
  expect(framed.map(r => r.map(s => s.text).join('')).join('\n'), 'inner tab row is gone').not.toContain('待決 我問  t 切換')
  expect(text, 'lone card stays in the three-column list').toContain('預覽走一圈')
  expect(text, 'awaiting block left 待決').not.toContain(t('v74.d.await_head', { n: 2 }).replace(/\s+/g, ''))
  expect(text, 'awaiting card title left 待決').not.toContain('ThinkSmart換版說yes')
  expect(text, 'an option of the lone card is visible').toContain('可以')
  expect(text, 'no ask item on the 待決 page').not.toContain('C3758灌好沒?')
  expect(framed.every(r => r.reduce((w, s) => w + displayWidth(s.text), 0) <= 209), 'no row wider than the pane').toBe(true)
  expect(framed.some(r => r.reduce((w, s) => w + displayWidth(s.text), 0) === 209), 'one card still uses the full width').toBe(true)
  expect(framed.map(r => r.map(s => s.text).join('')).some(l => (l.match(/│/g) ?? []).length >= 2), 'three columns').toBe(true)
  const askText = flat(frameRows(decidePage, ctxOf(209, 49, true, 'ask'), { pages: PAGES }))
  expect(askText, 'stored inner tab no longer lists asks on 待決').not.toContain('C3758灌好沒?')
  expect(askText, 'card options stay on 待決').toContain('先不要')
})

test('the same lone card with no open block keeps the tab row', () => {
  const framed = frameRows(decidePage, ctxOf(209, 49, false), { pages: PAGES })
  const text = flat(framed)
  expect(text).toContain('預覽走一圈')
  expect(text, 'inner tab row without an open block is gone').not.toContain('待決我問')
  expect(text, 'an option of the lone card is visible').toContain('可以')
})

test('the same lone card at 120 cols (below DECIDE_THREE_MIN_COLS) keeps the old single-column view', () => {
  const framed = frameRows(decidePage, ctxOf(120, 40, true), { pages: PAGES })
  const text = flat(framed)
  expect(text, 'no merged tab column below 160 cols').not.toContain('待決 我問')
  // Panewidth 1223: the single-column draw uses renderBoxC, whose head is the count
  // line (第 1 張), not the two-column card_single head.
  expect(text).toContain(t('v74.d.c_count', { k: 1, n: 1 }).replace(/\s+/g, ''))
})
