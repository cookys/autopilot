// mods/live/panel-pm-parity.test.ts — Fleet 01MAMYW4NADBTXNDF99J83XJ4D: what the PM seat's build (007e98187) did for the person typing,
// asked of this build's surfaces (the band box and the docked decide Pane). Old suites it answers to: sidepane-host / sidepane /
// wide-sidepane-mounted.test.ts. All cards are fictional. Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'
import { frameRows } from './pages/frame'
import { decidePage, NO_NAV } from './pages/decide'
import { makeT } from './i18n'
import { newScroll } from './scrollmath'

const walk = (n: any): any[] => (!n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)])
const text = (n: any): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? []))
const realMs = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))
const DRAFT = '打到一半的第一行\n第二行 half'

type Opts = { cols: number; dock?: boolean; cards?: number; closeFails?: boolean; denyFirst?: boolean; rec?: string }

async function host($: any, on: any, o: Opts) {
  const root = '/fixture/pm-parity'
  const store = new Map<string, unknown>()
  const state = {
    ids: Array.from({ length: o.cards ?? 2 }, (_, i) => 'pm-' + (i + 1)),
    fills: [] as string[], submits: [] as string[], toasts: [] as string[], closes: [] as string[],
    asks: [] as { requestId: string; key: string; accepted: boolean }[],
    box: DRAFT,
    listed: false,
  }
  const card = (id: string) => ({ card: { card_id: id, title: 'Title ' + id, question: 'Question for ' + id + '?', background: 'Background of ' + id, options: [{ label: 'Alpha', description: 'first' }, { label: 'Beta', description: 'second' }], recommendation: o.rec ?? 'Alpha' } })
  const clock = mock.clock(on, { now: Date.parse('2026-11-01T00:00:00Z') })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_: any, e: any) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', (_: any, e: any) => ({ value: /\/scripts\/(open-decision|decision-claim)\.js$/.test(e.path) }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_: any, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('session.id', () => ({ value: 'pm-parity' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'pm-parity' }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  on('ui.toast', (_: any, e: any) => { state.toasts.push(JSON.stringify(e)); return { value: undefined } })
  // the real host: an ask that comes before the Input is drawn is refused. denyFirst refuses the first ask for the note.
  on('ui.focus', { plugin: '*' }, (_: any, e: any) => {
    const key = String(e.key ?? e.element)
    const accepted = !(o.denyFirst === true && key === 'v74-note' && !state.asks.some(a => a.key === 'v74-note'))
    state.asks.push({ requestId: String(e.requestId), key, accepted })
    return accepted ? { value: undefined } : { deny: 'that site does not hold the keyboard' }
  })
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: state.listed ? [{ id: 'autopilot-live' }] : [] }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.read', () => ({ value: { text: state.box, cursor: 3 } }))
  on('prompt.fill', (_: any, e: any) => { state.fills.push(e.mode + ':' + e.text); state.box = e.mode === 'append' ? state.box + e.text : String(e.text); return { isFilled: true } })
  on('prompt.submit', (_: any, e: any) => { state.submits.push(String(e.text)); return { text: e.text } })
  on('process.run', (_: any, e: any) => {
    const argv = e.argv.map(String) as string[]
    const out = (stdout: string, exitCode = 0, stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv.some(a => a.endsWith('open-decision.js')) && argv.includes('close')) {
      state.closes.push(argv.join(' '))
      return o.closeFails ? out('', 1, '\n  disk full  \nmore detail') : out('{"ok":true}')
    }
    if (argv.some(a => a.endsWith('decision-claim.js'))) return out(o.closeFails ? '{"ok":false,"answer_id":null,"reason":"disk full"}' : '{"ok":true,"answer_id":"a-1","reason":null}')
    return argv.includes('decision') ? out(JSON.stringify({ cards: state.ids.map(card) })) : out('', 1)
  })

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  let pane: any
  const rows = o.dock ? 14 : 34
  const drawBand = async (cols = o.cols) => {
    if (band) await band.unmount()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: cols, maxRows: rows }, viewport: { columns: cols, rows: o.dock ? 42 : 50, isFullscreen: true } })
    return await band.drawn()
  }
  const drawPane = async (cols = o.cols) => {
    if (pane) await pane.unmount()
    pane = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { bodyColumns: 94, scroll: { bodyRows: 36, offset: 0 }, isFocused: true, placement: 'dock' }, viewport: { columns: cols, rows: 42, isFullscreen: true } })
    return await pane.drawn()
  }
  // the surface the person sees the decide page on: the docked Pane, else the band box
  const draw = async () => { if (!o.dock) return drawBand(); await drawBand(); return drawPane() }
  const surface = () => (o.dock ? pane : band)
  const settle = async (ms = 50) => { await clock.advance(ms) }
  const nodes = async () => walk(await draw())
  const press = async (key: string) => { await draw(); await surface().press({ key }); await settle() }
  const key = async (letter: string) => {
    const button = (await nodes()).find(n => n.type === 'Button' && n.props?.hotkey === letter)
    if (button !== undefined) return press(button.props.key)
    // docked: the fold toggle is the band's own button
    const own = walk(await drawBand()).find(n => n.type === 'Button' && n.props?.hotkey === letter)
    expect(own !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: own.props.key })
    await settle()
  }
  const open = async () => {
    await key('2')
    const row = (await nodes()).find(n => n.type === 'Button' && /^card:/.test(String(n.props?.key)) && text(n).includes('‣'))
    if (row !== undefined) await press(row.props.key)
  }
  const input = async () => (await nodes()).find(n => n.type === 'Input' && n.props?.key === 'v74-note')
  const type = async (value: string, kind = 'change') => { await draw(); await surface().input({ key: 'v74-note', text: value, kind }); await settle() }
  const shown = async () => text(await draw())
  // the box sends on s; the dock's send row is the Button that reads 送出已選
  const send = async () => {
    if (!o.dock) return key('s')
    const row = (await nodes()).find(n => n.type === 'Button' && text(n).includes('送出已選'))
    expect(row !== undefined, 'the send row is a Button').toBe(true)
    await press(row.props.key)
  }
  const close = async () => { if (band) await band.unmount(); if (pane) await pane.unmount(); await $.session.end({ reason: 'exit' }) }
  await drawBand()
  const bandKey = async (letter: string) => {
    const own = walk(await drawBand()).find(n => n.type === 'Button' && n.props?.hotkey === letter)
    expect(own !== undefined, 'band hotkey ' + letter).toBe(true)
    await band.press({ key: own.props.key })
    await settle()
  }
  return { bandKey, send, state, clock, drawBand, drawPane, draw, key, open, press, nodes, input, type, shown, settle, close, live: () => $.command.run({ command: 'live-pane', args: '' }), pressBand: async (key: string) => { await band.press({ key }); await settle() } }
}

// a / b: the draft survives open, close, collapse and repeats; nothing ever writes the prompt box
for (const where of [{ cols: 209, dock: true }, { cols: 199 }, { cols: 100 }] as Opts[]) {
  test(`pm-parity ${where.cols}${where.dock ? ' dock' : ''}: a multi-line CJK draft survives repeated open and collapse`, async ($: any, on: any) => {
    const h = await host($, on, where)
    // 01MB34RQ, PM ruling: in the dock an open panel folds the draft away and folding the panel puts it back; the box never touches it
    const openBox = where.dock ? '' : DRAFT
    if (where.dock) { await h.key('w'); await h.settle() } // start from a folded panel, after the band has drawn: the person's order
    for (let i = 0; i < 3; i++) {
      if (where.dock) await h.bandKey('2')
      else await h.open()
      expect(h.state.box, 'while open').toBe(openBox)
      await h.key('w')
      await h.settle()
      expect(h.state.box, 'after folding').toBe(DRAFT)
    }
    await h.live()
    await h.draw()
    expect(h.state.box, 'reopened by /live-pane').toBe(openBox)
    await h.key('w')
    await h.settle()
    await h.close()
    expect(h.state.box).toBe(DRAFT)
    // 01MB34RQ: parking is a replace with '', putting back an append into the empty box (a key typed since the read stays)
    if (where.dock) expect(h.state.fills.filter(f => f !== 'replace:' && f !== 'append:' + DRAFT), 'only park and put back').toEqual([])
    else expect(h.state.fills).toEqual([])
  })
}

// c: m, then typing at once
for (const where of [{ cols: 199 }, { cols: 100 }, { cols: 209, dock: true }] as Opts[]) {
  const cols = where.dock ? '209 dock' : String(where.cols)
  const surface = where.dock ? 'autopilot-live' : 'above-prompt'
  test(`pm-parity ${cols}: m in the ${where.dock ? 'Pane' : 'band box'} asks for the note again when the first ask is refused (3285cb58a37)`, async ($: any, on: any) => {
    const h = await host($, on, { ...where, denyFirst: true })
    await h.open()
    await h.key('m')
    await realMs(800)
    const note = h.state.asks.filter(a => a.key === 'v74-note')
    expect(note.some(a => a.accepted && a.requestId === surface), 'an ask after the refused one is accepted: ' + JSON.stringify(note)).toBe(true)
    await h.close()
  })

  test(`pm-parity ${cols}: the drop-the-typing sink asks again too`, async ($: any, on: any) => {
    const h = await host($, on, { ...where, denyFirst: true })
    await h.open()
    await h.key('a')
    await h.send()
    await h.key('m')
    expect(await h.shown()).toContain('打的字不會留下')
    await realMs(800)
    expect(h.state.asks.filter(a => a.key === 'v74-note' && a.accepted).length > 0).toBe(true)
    await h.close()
  })
}

test('pm-parity dock: m asks for the note under the Pane, where the Input is drawn', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('m')
  await realMs(800)
  const note = h.state.asks.filter(a => a.key === 'v74-note')
  expect(note.length > 0, 'the note was asked for').toBe(true)
  expect([...new Set(note.map(a => a.requestId))]).toEqual(['autopilot-live'])
  await h.type('zz')
  expect((await h.input())?.props.value).toBe('zz')
  await h.close()
  expect(h.state.box).toBe(DRAFT)
})

test('pm-parity dock: a half-typed note survives a repeat /live-pane and a tick repaint', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('m')
  await h.type('half')
  await h.live()
  await h.settle()
  expect((await h.input())?.props.value, 'after /live-pane').toBe('half')
  await h.settle(35000)
  expect((await h.input())?.props.value, 'after a tick').toBe('half')
  await h.close()
})

for (const cols of [199, 100]) {
  test(`pm-parity ${cols}: a half-typed note survives a repeat /live-pane in the band box`, async ($: any, on: any) => {
    const h = await host($, on, { cols })
    await h.open()
    await h.key('m')
    await h.type('half')
    await h.live()
    await h.settle()
    expect((await h.input())?.props.value).toBe('half')
    await h.close()
  })
}

test('pm-parity: /live-pane on a shut panel still starts clean (no stale note)', async ($: any, on: any) => {
  const h = await host($, on, { cols: 100 })
  await h.open()
  await h.key('m')
  await h.type('old')
  await h.press('note:cancel')
  await h.key('w')
  await h.live()
  await h.settle()
  expect(await h.input()).toBe(undefined)
  await h.close()
})

test('pm-parity dock: pick a, then m opens the note and keeps what is typed', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('a')
  await h.key('m')
  await h.type('after-pick')
  expect((await h.input())?.props.value, await h.shown()).toBe('after-pick')
  await h.close()
  expect(h.state.box).toBe(DRAFT)
})

test('pm-parity: a half-typed note survives a resize from the band box to the dock width', async ($: any, on: any) => {
  const h = await host($, on, { cols: 100 })
  await h.open()
  await h.key('m')
  await h.type('keep me')
  await h.drawBand(209)
  await h.drawBand(209)
  const note = walk(await h.drawPane(209)).find(n => n.type === 'Input' && n.props?.key === 'v74-note')
  expect(note?.props.value).toBe('keep me')
  // 01MB34RQ: the widened panel is a docked one, so it parks the draft like any docked open; folding it puts the draft back
  expect(h.state.box).toBe('')
  await h.press('note:cancel') // w is note text while the field is up
  await h.key('w')
  await h.settle()
  expect(h.state.box).toBe(DRAFT)
  await h.close()
})

test('pm-parity: after a failed close, m opens the note (not the sink)', async ($: any, on: any) => {
  const h = await host($, on, { cols: 100, closeFails: true })
  await h.open()
  await h.key('a')
  await h.key('s')
  await h.settle(15000)
  await h.settle(1000)
  await h.key('m')
  await h.type('retry-note')
  expect((await h.input())?.props.value, await h.shown()).toBe('retry-note')
  expect(await h.shown()).not.toContain('打的字不會留下')
  await h.close()
})

test('pm-parity dock: a half-typed note survives the band digit 2 when the band still offers it', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('m')
  await h.type('half')
  const two = walk(await h.drawBand()).find(n => n.type === 'Button' && (n.props?.hotkey === '2' || n.props?.key === 'band-hotkey:2'))
  if (two !== undefined) await h.pressBand(two.props.key)
  expect((await h.input())?.props.value, two === undefined ? 'no band 2' : 'after band 2 ' + JSON.stringify(two.props.key)).toBe('half')
  await h.close()
})

// d: the card under a list-view person goes away
for (const cols of [120, 100]) {
  test(`pm-parity ${cols}: the card under the cursor goes away: a person on the list stays on the list`, async ($: any, on: any) => {
    const h = await host($, on, { cols, cards: 3 })
    await h.key('2')
    const listed = (s: string) => s.includes('e or click a row to open') || s.includes('e 或點一列打開') || !s.includes('Background of')
    expect(listed(await h.shown()), 'starts on the list').toBe(true)
    h.state.ids = h.state.ids.slice(1)
    await h.settle(35000)
    await h.draw()
    await h.settle(35000)
    const after = await h.shown()
    expect(after, 'the gone card is gone').not.toContain('Title pm-1')
    expect(listed(after), 'still on the list: ' + after).toBe(true)
    expect(h.state.box).toBe(DRAFT)
    expect(h.state.fills).toEqual([])
    await h.close()
  })
}

// a failed send says why (0cfe5499e01)
for (const where of [{ cols: 209, dock: true }, { cols: 100 }] as Opts[]) {
  test(`pm-parity ${where.cols}: a failed card close reads 沒送出 with the script's first stderr line`, async ($: any, on: any) => {
    const h = await host($, on, { ...where, closeFails: true })
    await h.open()
    await h.key('a')
    if (where.dock) { // the dock's send row is the Button that reads 送出已選 (s presses the same path)
      const send = (await h.nodes()).find(n => n.type === 'Button' && text(n).includes('送出已選'))
      expect(send !== undefined, 'the send row is a Button').toBe(true)
      await h.press(send.props.key)
    } else await h.key('s') // the box's s closes the card in the store; the dock's send row registers with decision-claim.js
    await h.settle(15000)
    await h.settle(1000)
    const all = (await h.shown()) + h.state.toasts.join(' ')
    expect(h.state.closes.length).toBe(where.dock ? 0 : 1)
    expect(all).toContain('沒送出')
    expect(all).toContain('disk full')
    expect(all).not.toContain('more detail')
    expect(h.state.submits, 'nothing reaches the model').toEqual([])
    await h.close()
  })
}

test('pm-parity dock: s sends what is picked, and the border names s', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('a')
  expect(await h.shown()).toContain('s 送出')
  expect(await h.shown()).not.toContain('Enter 送出')
  await h.key('s')
  expect(await h.shown(), 'the undo window is running').toContain('收回')
  await h.settle(15000)
  await h.settle(1000)
  expect(h.state.submits.length, 'sent once').toBe(1)
  await h.close()
})

test('pm-parity dock: the card under the cursor is withdrawn: s does not send the picked neighbour until the person moves', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true, cards: 3 })
  await h.open()
  await h.key('a') // card 1
  await h.key('j')
  await h.key('a') // card 2
  await h.key('k')
  h.state.ids = h.state.ids.slice(1)
  await h.settle(35000)
  await h.draw()
  await h.settle(35000)
  expect(await h.shown(), 'the pane says the card was withdrawn').toContain(zh('v74.d.anchor_gone'))
  await h.key('s')
  await h.settle(15000)
  expect(h.state.submits, 'nothing is sent while guarded').toEqual([])
  await h.key('j')
  await h.key('s')
  await h.settle(15000)
  await h.settle(1000)
  expect(h.state.submits.length).toBe(1)
  await h.close()
})

test('pm-parity dock: w on the pane folds the panel and puts the draft back', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  await h.key('w')
  await h.settle()
  await h.live()
  await h.draw()
  expect(h.state.box, 'parked while open').toBe('')
  const w = walk(await h.drawPane()).find(n => n.type === 'Button' && n.props?.hotkey === 'w')
  expect(w !== undefined, 'the pane binds w').toBe(true)
  await h.press(w.props.key)
  await h.settle()
  expect(h.state.box).toBe(DRAFT)
  await h.close()
})

test('pm-parity dock: clicking option b picks b and leaves the draft alone', async ($: any, on: any) => {
  const h = await host($, on, { cols: 209, dock: true })
  await h.open()
  const b = (await h.nodes()).find(n => n.type === 'Button' && text(n).includes('Beta'))
  expect(b !== undefined, 'option b is a Button').toBe(true)
  await h.press(b.props.key)
  expect(await h.shown()).toContain('已選 b')
  await h.close()
  expect(h.state.box).toBe(DRAFT)
})

// ——— the old sidePane renderer's rules, asked of the decide page at the dock's 93 columns ———
const NOW = 1794200000000
const zh = makeT('zh-TW')
const rowText = (r: { text: string }[]) => r.map(s => s.text).join('')
const squash = (s: string) => s.replace(/\s+/g, '')
const LONG = '這張卡的來龍去脈要多說一句：先看過目前主線的狀態再決定，不要只看標題就下手。'
const mk = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: '範例卡 ' + id, question: '這張範例卡 ' + id + ' 要怎麼處理？', background: LONG,
  options: [{ label: '照建議走', detail: '照預設的做法處理，先把沙箱裡的測試跑到全綠再說。', recommended: true }, { label: '先擱著', detail: '晚一點再回來處理。', recommended: false }, { label: '改方式', detail: '換一條路。', recommended: false }],
  ...over,
})
const dockRows = (cards: unknown[], height: number, nav: Record<string, unknown> = {}) =>
  frameRows(decidePage, {
    live: null, console: null, size: { cols: 93, rows: height }, t: zh, nowMs: NOW,
    pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' }, wide: true,
    decide: { ...NO_NAV, compactExpanded: false, cursor: 0, picks: {}, notes: {}, ...nav },
    v74: { decide: cards, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } },
  } as never, { topAnchor: true }).map(rowText)

test('pm-parity page: at 38 and 46 rows the question, every option and its detail are all there, no row over 93 cells', () => {
  for (const height of [38, 46]) {
    const out = dockRows([mk('c1')], height)
    const all = squash(out.join(''))
    for (const want of ['這張範例卡 c1 要怎麼處理？', '照建議走', '先把沙箱裡的測試跑到全綠', '先擱著', '晚一點再回來處理', '改方式', '換一條路']) expect(all).toContain(squash(want))
    for (const r of out) expect([...r].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e7f ? 2 : 1), 0) <= 93, r).toBe(true)
  }
})

test('pm-parity page: the question and options keep their rows when the height changes', () => {
  const a = dockRows([mk('c1')], 38)
  const b = dockRows([mk('c1')], 46)
  for (const needle of ['要怎麼處理', '照建議走', '先擱著', '改方式']) expect(a.findIndex(l => l.includes(needle))).toBe(b.findIndex(l => l.includes(needle)))
})

test('pm-parity page: fifteen cards, the cursor row is listed and marked at 0, 7 and 14', () => {
  const cards = Array.from({ length: 15 }, (_, i) => mk('n' + (i + 10)))
  for (const at of [0, 7, 14]) {
    const out = dockRows(cards, 38, { cursor: at })
    expect(out.some(r => r.includes('‣') && r.includes('範例卡 n' + (at + 10))), 'cursor ' + at + ':\n' + out.join('\n')).toBe(true)
  }
})

test('pm-parity page: countdown, sending, sent and answered-elsewhere each have their own words; a failed send says why', () => {
  const card = mk('c1')
  const job = (over: Record<string, unknown>) => ({ id: 'c1', seq: 1, entry: 'v74', card, answer: { option: '先擱著' }, dueMs: NOW + 5000, stage: 'holding', ...over })
  const view = (nav: Record<string, unknown>) => dockRows([card], 38, { picks: { c1: 1 }, ...nav }).join('\n')
  expect(view({ hold: { c1: NOW + 5000 } })).toContain('收回')
  expect(view({ pending: [job({ stage: 'sending', dueMs: NOW - 1 })] })).toContain('送出中')
  expect(view({ sent: { c1: NOW } })).toContain('已送出')
  expect(view({ pending: [job({ stage: 'unsent', taken: true, winner: 'Beta' })] })).toContain('已有人')
  expect(view({ pending: [job({ stage: 'unsent', error: 'disk full' })] })).toContain('還沒送出')
})

test('pm-parity page: a failed send stays named on a short dock; a long reason does not push it out', () => {
  const card = mk('c1', { background: LONG.repeat(6) })
  const view = (error: string) => dockRows([card], 16, { picks: { c1: 1 }, pending: [{ id: 'c1', seq: 1, entry: 'v74', card, answer: { option: '先擱著' }, dueMs: NOW, stage: 'unsent', error }] }).join('\n')
  expect(view('disk full')).toContain('還沒送出')
  expect(view('x'.repeat(400))).toContain('還沒送出')
})
