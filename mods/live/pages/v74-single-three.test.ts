// v74-single-three.test.ts (PM 01M8N4VP, 2026-11-30): a LONE pending card keeps the wide layouts.
// The operator sent four of five cards out and the pane fell to the old single-column list with the
// 等你動手 / 我問 blocks wrapped at min(80, cols): the right half of a 209-col pane went blank.
// A lone card at >= DECIDE_THREE_MIN_COLS draws the right column (等你動手 top, 我問 bottom) beside
// the card detail; with no open block, or below 160 columns, the full-width single view stays.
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
const ctxOf = (cols: number, rows: number, blocks: boolean) => ({
  live: null, console: null, size: { cols, rows }, t, nowMs, box: true, maxRows: rows,
  ...(blocks ? { decide: { asks } } : {}),
  v74: { decide: [card], awaiting: blocks ? aw : [], pm: null, todo: null, nav: { ...NO_NAV, cursor: 0, picks: {}, notes: {}, noteMode: false } },
}) as never
// three-column rows carry mid-column text before the right column: take the right side of the
// second separator when there is one (same flattening as the awaiting-block tests in decide.test.ts).
const flat = (rows: { text: string }[][]) => rows.map(r => r.map(s => s.text).join('')).map(x => { const i1 = x.indexOf('│'); const i2 = i1 < 0 ? -1 : x.indexOf('│', i1 + 1); return i2 >= 0 ? x.slice(i2 + 1) : x }).join('\n').replace(/[\s│]+/g, '')

test('single card at 209 cols keeps the right column: 等你動手 top, 我問 bottom, card detail beside it', () => {
  const framed = frameRows(decidePage, ctxOf(209, 49, true), { pages: PAGES })
  const text = flat(framed)
  expect(text, 'right-column heading').toContain(t('v74.d.three_head').replace(/\s+/g, ''))
  expect(text, 'lone-card head row stays on the detail side').toContain(t('v74.d.card_single').replace(/\s+/g, ''))
  expect(text, 'awaiting block heading').toContain(t('v74.d.await_head', { n: 2 }).replace(/\s+/g, ''))
  expect(text, 'awaiting card title whole').toContain('ThinkSmart換版說yes')
  expect(text, 'awaiting step line whole').toContain('23:00Z前回一張待機畫面截圖')
  expect(text, 'the 我問 rows survive').toContain('C3758灌好沒?')
  expect(text, 'an option of the lone card is visible').toContain('可以')
  expect(framed.every(r => r.reduce((w, s) => w + displayWidth(s.text), 0) <= 209), 'no row wider than the pane').toBe(true)
})

test('the same lone card with no open block keeps the full-width single view (no right column is invented)', () => {
  const framed = frameRows(decidePage, ctxOf(209, 49, false), { pages: PAGES })
  const text = flat(framed)
  expect(text).toContain(t('v74.d.card_single').replace(/\s+/g, ''))
  expect(text, 'no right column without a block to fill it').not.toContain(t('v74.d.three_head').replace(/\s+/g, ''))
  expect(text, 'an option of the lone card is visible').toContain('可以')
})

test('the same lone card at 120 cols (below DECIDE_THREE_MIN_COLS) keeps the old single-column view', () => {
  const framed = frameRows(decidePage, ctxOf(120, 40, true), { pages: PAGES })
  const text = flat(framed)
  expect(text, 'no three-column below 160 cols').not.toContain(t('v74.d.three_head').replace(/\s+/g, ''))
  expect(text).toContain(t('v74.d.card_single').replace(/\s+/g, ''))
})
