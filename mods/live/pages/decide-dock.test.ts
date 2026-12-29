// decide-dock: the right dock (93 columns, host Pane surface, no box) with wide
// set and compactExpanded=false must draw the open card's body — question,
// background, all options and the recommendation marker — not the compact list.
import { test, expect } from 'claude-code/testing'
import { frameRows } from './frame'
import { decidePage, decideReduce, NO_NAV } from './decide'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'

const t = makeT('zh-TW')
const nowMs = 1794200000000
const text = (row: { text: string }[]) => row.map(s => s.text).join('')

test('decide-dock: 93-wide dock with pendingScroll and wide draws question, background, all three options and the recommendation marker', () => {
  const cards = [{
    id: 'd-dock-1', title: '哪支分支先合進 develop？', question: '哪支分支先合進 develop？',
    background: '兩支分支都過審，合併順序影響 migration 編號。',
    options: [
      { label: '先合 payment', detail: '', recommended: false },
      { label: '先合 social', detail: '', recommended: true },
      { label: '兩支一起合', detail: '', recommended: false },
    ],
  }]
  const pendingScroll = { list: newScroll(), detail: newScroll(), cursor: '' }
  const out = frameRows(decidePage, {
    live: null, console: null, size: { cols: 93, rows: 41 }, t, nowMs,
    pendingScroll, wide: true,
    decide: { ...NO_NAV, compactExpanded: false, cursor: 0, picks: {}, notes: {} },
    v74: { decide: cards, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
  } as never, { topAnchor: true }).map(text)
  const joined = out.join('\n')
  expect(joined).toContain('哪支分支先合進 develop？')
  expect(joined).toContain('兩支分支都過審，合併順序影響 migration 編號。')
  for (const label of ['先合 payment', '先合 social', '兩支一起合']) expect(joined).toContain(label)
  expect(joined).toContain('建議')
})

// 007e98187: while a preview is armed, m (note) must not clear it. The wide draw ignores the key
// (the preview stays armed, the note stays closed); the narrow draw keeps the old behaviour — m clears
// the armed flag and then opens the note as usual.
const noteCtx = (wide: boolean, nav: unknown) => ({
  live: null,
  console: null,
  size: { cols: 93, rows: 41 },
  t,
  nowMs,
  wide,
  decide: nav,
  v74: {
    decide: [{
      id: 'd-dock-note', title: '哪張先送？', question: '哪張先送？',
      background: '兩張都要送。',
      options: [
        { label: '甲', detail: '', recommended: false },
        { label: '乙', detail: '', recommended: true },
      ],
    }],
    nav: { cursor: 0, picks: {}, notes: {}, noteMode: false },
  },
} as never)

test('decide-dock: armed preview with wide ignores m (note) — stays armed, textMode stays closed', () => {
  const nav = { ...NO_NAV, armed: true, snap: 'x', cursor: 0 }
  const r = decideReduce(nav, { kind: 'note' }, noteCtx(true, nav), nowMs)
  expect(r.effect).toBeNull()
  expect(r.nav.armed).toBe(true)
  expect(r.nav.textMode).toBe(false)
})

test('decide-dock: armed preview with narrow m clears armed and opens the note', () => {
  const nav = { ...NO_NAV, armed: true, snap: 'x', cursor: 0 }
  const r = decideReduce(nav, { kind: 'note' }, noteCtx(false, nav), nowMs)
  expect(r.nav.armed).toBe(false)
  expect(r.nav.textMode).toBe(true)
})
