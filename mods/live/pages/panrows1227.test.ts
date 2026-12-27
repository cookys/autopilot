// mods/live/pages/panrows1227.test.ts — Fleet 01MATMY1ZQFHEPKPPYBEDJZ8K7: the dock panel's decide page
// must use the dock's own rows. The old pendingBody capped the card list at a fixed 8 rows, so a 40-row
// dock with 18 cards drew 8 cards and left the rest of the panel empty. The split now follows the card:
// the open card keeps the rows it fully needs (title, background, options, note), the list takes the rest
// (floored at the old window), and a card too long for its remainder splits the room half-and-half and
// scrolls in its own window. Every scenario below goes red on the old fixed-8 code.
// The host test at the bottom uses mods/live's fake host for the dock Pane: scroll.bodyRows 40 draws ~40
// rows (never 11, never the no-scroll 24 fallback), and a first paint without scroll (24) follows the
// host's 40 on the next draw.
// Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { decidePage, NO_NAV } from './decide'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'
import { wheelPendingList, type PendingScroll } from './frame'

const NOW = 1_800_000_000_000
const t = makeT('zh-TW')
const text = (r: { text: string }[]) => r.map(s => s.text).join('')

// a medium card at 93 cols (79 text): heading 1 + background 3 + options (3 rows + 2 blanks + 3 details) 8 + note 1 = 13 rows open
const medium = (n: number) => ({
  id: 'pr-' + n,
  title: '卡 ' + n,
  question: '問題 ' + n + '？',
  background: '背景一\n背景二\n背景三',
  options: [
    { label: '甲', detail: '甲說明', recommended: true },
    { label: '乙', detail: '乙說明', recommended: false },
    { label: '丙', detail: '丙說明', recommended: false },
  ],
  openedAtMs: NOW,
})
// a short card (no background, no details): heading 1 + options (3 rows + 2 blanks) 5 + note 1 = 7 rows open
const short = (n: number) => ({
  id: 'prs-' + n,
  title: '短卡 ' + n,
  question: '短問 ' + n + '？',
  background: null,
  options: [
    { label: '甲', detail: '', recommended: true },
    { label: '乙', detail: '', recommended: false },
    { label: '丙', detail: '', recommended: false },
  ],
  openedAtMs: NOW,
})
// a long card: the background alone is 40 rows (open total 50 at 79 cols)
const longBg = () => ({ ...medium(1), background: Array.from({ length: 40 }, (_, i) => '背景行' + i).join('\n') })

// the dock path: pendingScroll present, no box (the band's box is a different surface; its rows come from
// e.props.maxRows and must not be mixed in here)
const ctxOf = (o: { cards: unknown[]; cols?: number; rows?: number; cursor?: number }) => ({
  live: null, console: null,
  size: { cols: o.cols ?? 93, rows: o.rows ?? 24 }, bodyColumns: o.cols ?? 93,
  t, nowMs: NOW,
  pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' },
  decide: { ...NO_NAV, cursor: o.cursor ?? 0 },
  v74: { pm: null, pmFetchedMs: null, decide: o.cards, todo: [], nav: { cursor: o.cursor ?? 0, picks: {}, notes: {}, noteMode: false } },
}) as never
const render = (o: { cards: unknown[]; cols?: number; rows?: number; cursor?: number }) => decidePage.render(ctxOf(o))
// one mounted panel's scroll state, shared across draws: a resize or a wheel move reuses it
const sharedState = (): PendingScroll => ({ list: newScroll(), detail: newScroll(), cursor: '' })
const renderShared = (state: ReturnType<typeof sharedState>, o: { cards: unknown[]; rows: number; cursor: number }) => decidePage.render({ ...ctxOf(o), pendingScroll: state } as never)

test('panrows1227: 93 cols x 40 rows with 18 medium cards draws all 18 (old fixed 8 drew 8 and left ~18 rows empty)', () => {
  const cards = Array.from({ length: 18 }, (_, i) => medium(i + 1))
  const { body, actions } = render({ cards, rows: 40 })
  const all = body.map(text).join('\n')
  expect(all).toContain(t('page.decide.range', { a: 1, b: 18, n: 18 }))
  for (let n = 1; n <= 18; n++) expect(all).toContain(n + '. 卡 ' + n)
  expect(all).not.toContain('↓') // no list hint, no detail hint: everything fits
  // the open card is whole: options with details and the note row, the send row outside the body
  for (const detail of ['甲說明', '乙說明', '丙說明']) expect(all).toContain(detail)
  expect(all).toContain(t('v74.d.note'))
  expect(actions.length).toBe(1)
  expect(text(actions[0])).toContain(t('v74.d.send_all', { n: 0 }))
})

test('panrows1227: 24 rows keeps list and card together — the list gets the rows the card leaves, both on screen', () => {
  const cards = Array.from({ length: 18 }, (_, i) => short(i + 1))
  const { body } = render({ cards, rows: 24 })
  const all = body.map(text).join('\n')
  // room 20: the short card keeps its 7 rows, the list takes 11 of the 18 (the old fixed 8 left 3 rows on the table)
  expect(all).toContain(t('page.decide.range', { a: 1, b: 11, n: 18 }))
  expect(all).toContain(t('page.decide.more_down', { n: 7, arrow: '↓' }))
  expect(all).toContain('a: 甲')
  expect(all).toContain(t('v74.d.note'))
  expect(body.length).toBe(20) // 1 range + 11 list + 1 list hint + 7 card = room 20, nothing cut by the frame
})

test('panrows1227: a 40-row background card splits the room half-and-half; the list keeps all 10 cards and 33 card rows stay below', () => {
  const cards = [longBg(), ...Array.from({ length: 9 }, (_, i) => medium(i + 2))]
  const { body } = render({ cards, rows: 40 })
  const all = body.map(text).join('\n')
  // room 36: card block 18 (17 window + its hint), list 10 — every card still listed, the card scrolls
  expect(all).toContain(t('page.decide.range', { a: 1, b: 10, n: 10 }))
  expect(all).not.toContain(t('shell.scroll_key_down')) // the list fits whole; only the card's own window hints
  expect(all).toContain(t('shell.more_down', { n: 33 })) // 50 open rows - 17 shown: 33 rows remain below
  expect(body.length).toBe(29) // 1 range + 10 list + 17 card + 1 card hint
})

test('panrows1227: 3 cards draw 3 list rows — no rows reserved for cards that are not there', () => {
  const cards = [longBg(), medium(2), medium(3)]
  const { body } = render({ cards, rows: 40 })
  const lines = body.map(text)
  // the list section is tight: range + exactly the 3 cards, then the open card starts
  expect(lines[0]).toBe(t('page.decide.range', { a: 1, b: 3, n: 3 }))
  for (let n = 1; n <= 3; n++) expect(lines[n]).toContain(n + '. 卡 ' + n)
  expect(lines[4]).toContain('卡 1') // the open card's heading, right under the list
  expect(body.length).toBe(22) // 1 range + 3 list + 17 card + 1 card hint — the half-and-half card window
  expect(body.map(r => r.some(s => s.text.trim() !== '')).slice(0, 4).every(Boolean)).toBe(true) // no blank rows in the list section
})

test('panrows1227: the cursor on the last card is visible (the window stands at 1, not the old 11-18 page)', () => {
  const cards = Array.from({ length: 18 }, (_, i) => medium(i + 1))
  const { body } = render({ cards, rows: 40, cursor: 17 })
  const lines = body.map(text)
  expect(lines[0]).toBe(t('page.decide.range', { a: 1, b: 18, n: 18 }))
  const last = lines.find(l => l.includes('18. 卡 18'))
  expect(last).toBeDefined()
  expect(last!.startsWith('‣')).toBe(true) // U+2023 cursor mark on the last card
})

test('panrows1227: shrinking 40 -> 24 rows re-anchors the cursor card; a wheel move at the same row count stands', () => {
  const cards = Array.from({ length: 18 }, (_, i) => medium(i + 1))
  const state = sharedState()
  const first = renderShared(state, { cards, rows: 40, cursor: 17 }).body.map(text).join('\n')
  expect(first).toContain(t('page.decide.range', { a: 1, b: 18, n: 18 }))
  // the panel shrinks, the cursor does not move: the list must follow to the page holding card 18
  const shrunk = renderShared(state, { cards, rows: 24, cursor: 17 }).body.map(text).join('\n')
  expect(shrunk).toContain(t('page.decide.range', { a: 11, b: 18, n: 18 }))
  expect(shrunk).toContain('18. 卡 18')
  // the user wheels back to the top (one window per wheel step), then the same 24 rows draw again: the view stays put
  expect(wheelPendingList(state, -999)).toBe(true)
  expect(wheelPendingList(state, -999)).toBe(true)
  expect(state.list.offset).toBe(0)
  const wheeled = renderShared(state, { cards, rows: 24, cursor: 17 }).body.map(text).join('\n')
  expect(wheeled).toContain(t('page.decide.range', { a: 1, b: 8, n: 18 }))
  expect(state.list.offset).toBe(0)
})

test('panrows1227: a scrolled view stays put when the selected card grows and the list shrinks', () => {
  const cards = Array.from({ length: 18 }, (_, i) => short(i + 1))
  const state = sharedState()
  const first = renderShared(state, { cards, rows: 24, cursor: 2 }).body.map(text).join('\n')
  expect(first).toContain(t('page.decide.range', { a: 1, b: 11, n: 18 }))
  expect({ offset: state.list.offset, rows: state.list.room }).toEqual({ offset: 0, rows: 11 })
  // wheel away from the selected card; the list now starts at card 8
  expect(wheelPendingList(state, 999)).toBe(true)
  expect(state.list.offset).toBe(7)
  // the selected card grows (7 -> 13 open rows): the list drops 11 -> 8 rows, but the scrolled offset stands
  const grown = cards.map((c, i) => (i === 2 ? { ...medium(3), id: 'prs-3' } : c))
  const redrawn = renderShared(state, { cards: grown, rows: 24, cursor: 2 }).body.map(text).join('\n')
  expect(state.list.offset).toBe(7)
  expect({ offset: state.list.offset, rows: state.list.room }).toEqual({ offset: 7, rows: 8 })
  expect(redrawn).toContain(t('page.decide.range', { a: 8, b: 15, n: 18 }))
})

test('panrows1227: an unscrolled selected card that grows out of view is followed', () => {
  const cards = Array.from({ length: 18 }, (_, i) => short(i + 1))
  const state = sharedState()
  const first = renderShared(state, { cards, rows: 24, cursor: 10 }).body.map(text).join('\n')
  expect(first).toContain(t('page.decide.range', { a: 1, b: 11, n: 18 }))
  // no wheel move: the selected card grows and the list drops 11 -> 8 rows, pushing card 11 out of the window
  const grown = cards.map((c, i) => (i === 10 ? { ...medium(11), id: 'prs-11' } : c))
  const redrawn = renderShared(state, { cards: grown, rows: 24, cursor: 10 }).body.map(text).join('\n')
  expect(redrawn).toContain(t('page.decide.range', { a: 9, b: 16, n: 18 }))
  expect(redrawn).toContain('11. 卡 11')
  expect(state.list.offset).toBe(8)
})

test('panrows1227: a scrolled view redrawn three times keeps its offset', () => {
  const cards = Array.from({ length: 18 }, (_, i) => short(i + 1))
  const state = sharedState()
  renderShared(state, { cards, rows: 24, cursor: 2 })
  expect(wheelPendingList(state, 5)).toBe(true)
  expect(state.list.offset).toBe(5)
  for (let i = 0; i < 3; i++) {
    const drawn = renderShared(state, { cards, rows: 24, cursor: 2 }).body.map(text).join('\n')
    expect(state.list.offset).toBe(5)
    expect(drawn).toContain(t('page.decide.range', { a: 6, b: 16, n: 18 }))
  }
})

// ---- the host: the dock Pane's decide page draws the host's own bodyRows, and follows when they grow ----

const HOST_NOW = Date.parse('2026-11-01T00:00:00Z')
const ROOT = '/fixture/panrows1227'
const navSaved = JSON.stringify({
  v: 1, panePage: 'decide', paneTab: 'decide', cursorCardId: null,
  decide: { cursor: 0, folded: false, textMode: false, textBuf: '', opt: null, bgOpen: false },
  pageView: {}, pageScroll: {},
  pendingList: { key: '', offset: 0, max: 0, room: 0, framed: false },
  pendingDetail: { key: '', offset: 0, max: 0, room: 0, framed: false },
  pendingCursor: '',
  decideScroll: { key: '', offset: 0, max: 0, room: 0, framed: false },
})

async function dockHost($: any, on: On) {
  const store = new Map<string, unknown>([['live.nav:' + ROOT, navSaved]]) // the pane starts on 待決
  const cards = Array.from({ length: 18 }, (_, i) => ({
    card: {
      card_id: 'pr-' + (i + 1),
      title: '卡 ' + (i + 1),
      question: '問題 ' + (i + 1) + '？',
      background: '背景一\n背景二\n背景三',
      options: [
        { label: '甲', description: '甲說明' },
        { label: '乙', description: '乙說明' },
        { label: '丙', description: '丙說明' },
      ],
      recommendation: '甲',
    },
  }))
  const clock = mock.clock(on, { now: HOST_NOW })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? ROOT : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => ({ value: { kind: e.path === ROOT ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('session.id', () => ({ value: 'panrows1227-fixture' }))
  on('session.cwd', () => ({ value: ROOT }))
  on('session.root', () => ({ value: ROOT }))
  on('session.start', () => ({ cwd: ROOT }))
  on('session.end', () => ({ sessionId: 'panrows1227-fixture' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine' as const, ref: 0 }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e0) => {
    const e = { ...e0, argv: e0.argv[0] === 'nice' ? e0.argv.slice(3) : e0.argv } // the polls run behind `nice -n 10`
    if (e.argv.includes('decision')) {
      return { value: { exitCode: 0, stdout: JSON.stringify({ cards }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ surface: 'terminal', cwd: ROOT })
  await clock.advance(5000) // the tick fetches the decision list
  await $.command.run({ command: 'live-pane', args: '' })
  return { clock }
}

const walk = (n: any): any[] => (!n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)])
const treeText = (n: any): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(treeText).join('') : n?.props?.label ?? treeText(n?.children ?? []))
// the framed page's rows are the Box nodes keyed f0..fN-1 — one per drawn row
const drawnRows = (tree: any): number => walk(tree).filter(n => typeof n.props?.key === 'string' && /^f\d+$/.test(n.props.key)).length

test('panrows1227: the dock Pane draws the bodyRows the host gives (40 -> 40 rows, all 18 cards), and follows a host that grows from no-scroll to 40', async ($, on) => {
  await dockHost($, on)
  // first paint: the host has not passed scroll yet — the documented 24-row fallback, nothing more
  const props = { title: 'Autopilot', isFocused: true, bodyColumns: 93, placement: 'dock', view: { agentId: undefined } }
  const pane = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props, viewport: { columns: 115, rows: 49, isFullscreen: true } })
  let tree = await pane.drawn()
  expect(drawnRows(tree)).toBe(24)
  expect(treeText(tree)).toContain(t('page.decide.range', { a: 1, b: 8, n: 18 }))
  // the host gives the dock 40 rows: update the props of the same mounted panel and draw
  // again (no unmount/remount) — the same panel must follow to 40 rows, all 18 cards
  await pane.redraw({ ...props, scroll: { offset: 0, bodyRows: 40 } })
  tree = await pane.drawn()
  expect(drawnRows(tree)).toBe(40)
  expect(treeText(tree)).toContain(t('page.decide.range', { a: 1, b: 18, n: 18 }))
  expect(treeText(tree)).toContain(t('v74.d.send_all', { n: 0 }))
  await pane.unmount()
})

for (const redraws of [1, 3]) {
  test('panrows1227: wheel one row, redraw ' + redraws + ' times, then grow card 11', () => {
    const cards = Array.from({ length: 18 }, (_, i) => short(i + 1))
    const state = sharedState()
    const view = { cards, rows: 24, cursor: 10 }
    renderShared(state, view)
    expect(state.list.room).toBe(11)
    expect(wheelPendingList(state, 1)).toBe(true)
    for (let i = 0; i < redraws; i++) renderShared(state, view)
    expect(state.list.offset).toBe(1)
    const grown = cards.map((c, i) => i === 10 ? { ...medium(11), id: c.id } : c)
    renderShared(state, { ...view, cards: grown })
    expect(state.list.room).toBe(8)
    expect(state.list.offset).toBe(1)
  })
}

test('panrows1227: shrinking the panel follows card 21 even after a wheel move', () => {
  const cards = Array.from({ length: 30 }, (_, i) => medium(i + 1))
  const state = sharedState()
  renderShared(state, { cards, rows: 40, cursor: 20 })
  expect(wheelPendingList(state, 1)).toBe(true)
  renderShared(state, { cards, rows: 40, cursor: 20 })
  expect(state.list.offset).toBe(1)
  const rows = renderShared(state, { cards, rows: 24, cursor: 20 }).body.map(text)
  expect(rows[0]).toBe(t('page.decide.range', { a: 17, b: 24, n: 30 }))
  expect(state.wheeled).toBe(true)
})

test('panrows1227: changing selection clears the wheel move and follows later growth', () => {
  const cards = Array.from({ length: 30 }, (_, i) => short(i + 1))
  const state = sharedState()
  renderShared(state, { cards, rows: 24, cursor: 0 })
  expect(wheelPendingList(state, 1)).toBe(true)
  renderShared(state, { cards, rows: 24, cursor: 0 })
  expect(state.wheeled).toBe(true)
  renderShared(state, { cards, rows: 24, cursor: 21 })
  expect(state.list.offset).toBe(11)
  expect(state.wheeled).toBe(false)
  const grown = cards.map((c, i) => i === 21 ? { ...medium(22), id: c.id } : c)
  renderShared(state, { cards: grown, rows: 24, cursor: 21 })
  expect(state.list.offset).toBe(16)
})
