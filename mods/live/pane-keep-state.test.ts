// mods/live/pane-keep-state.test.ts — Fleet 01M8X2KS5Q: the operator's tab, 待決 card cursor, unsent note text and scroll position
// survive a plugin reload, a session restart, a new decision card and a repaint. Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'
import { mountSurface, hotkeyOn, cardPos } from './dock-twin.testkit'

const walk = (n: any): any[] => (!n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)])
const text = (n: any): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? []))

const card = (id: string) => ({
  card: {
    card_id: id,
    title: 'Title ' + id,
    question: 'Question for ' + id + '?',
    background: 'Background of ' + id,
    options: [{ label: 'Alpha', description: 'first' }, { label: 'Beta', description: 'second' }],
    recommendation: 'Alpha',
  },
})

// Fleet 01M9X56WY2: the 我問 feed the pm-ask runner answers with (the clock's now is 2026-11-01T00:00Z; the open ask is within its 24 h window)
const ASKS_JSON = JSON.stringify([
  { status: '未答', count: 1, at: '2026-10-31T09:00:00Z', ask: '部署要今晚上線？', answer: null },
  { status: '已答', count: 1, at: '2026-10-30T09:00:00Z', ask: '測試跑完了嗎？', answer: '跑完了' },
])
const NAV_KEY = 'live.nav:/fixture/keep-state'

async function host($: any, on: any, maxRows = 34, asksJson: string | null = null, where: Where = 'wide') {
  const root = '/fixture/keep-state'
  const store = new Map<string, unknown>()
  const ids = ['keep-1', 'keep-2', 'keep-3']
  const clock = mock.clock(on, { now: Date.parse('2026-11-01T00:00:00Z') })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_: any, e: any) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_: any, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('session.id', () => ({ value: 'keep-state' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'keep-state' }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  const gate = { held: false, frames: 0 } // held: state writes are swallowed, so nothing redraws a mounted band
  on('state.set', (_: any, e: any, next: any) => (gate.held ? { value: undefined } : next(e)))
  on('ui.render', { component: 'AbovePrompt' }, () => { gate.frames++; return { type: 'engine', ref: 0 } })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    if (asksJson !== null && e.argv.some((a: any) => typeof a === 'string' && a.endsWith('pm-ask.js'))) {
      return { value: { exitCode: 0, stdout: asksJson, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    const ok = e.argv.includes('decision')
    return { value: { exitCode: ok ? 0 : 1, stdout: ok ? JSON.stringify({ cards: ids.map(card) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  const wide = where === 'box' ? 199 : 209
  let cols = wide
  const draw = async () => {
    if (band) await band.unmount()
    band = await mountSurface($, { dock: where === 'dock', cols, maxRows, rows: 50 })
    return await band.drawn()
  }
  const resize = async (columns: number) => { cols = columns; return await draw() }
  const settle = async () => { await clock.advance(50) }
  const openCursor = async () => {
    const tree = await draw()
    const row = walk(tree).find(n => n.type === 'Button' && /^card:/.test(String(n.props?.key)) && text(n).includes('‣'))
    if (row === undefined) return tree
    await band.press({ key: row.props.key })
    await settle()
    return await draw()
  }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = await hotkeyOn(band, letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await settle()
    let next = await draw()
    if (letter === '2') {
      const row = walk(next).find(n => n.type === 'Button' && /^card:/.test(String(n.props?.key)) && text(n).includes('‣'))
      if (row !== undefined) {
        await band.press({ key: row.props.key })
        await settle()
        next = await draw()
      }
    }
    return next
  }
  const type = async (value: string) => {
    await draw()
    await band.input({ key: 'v74-note', text: value, kind: 'change' })
    await settle()
  }
  const noteValue = async () => walk(await draw()).find(n => n.type === 'Input' && n.props?.key === 'v74-note')?.props.value
  const title = async () => text(walk(await draw()).find(n => n.props?.key === 'v74-top'))
  const shown = async () => text(await draw())
  // the page showing: the box names it in its top border; the Pane's decide page starts with the card count
  const onDecide = async () => (where === 'dock' ? /^待決\s+第/.test(await shown()) : /^╭─ 待決/.test(await title()))
  const drop = async () => { if (band) await band.unmount(); band = undefined }
  const tick = async (ms = 5000) => { await clock.advance(ms); await settle() }
  // a reload re-runs startLive with no session.end (register.ts ensureLiveStart). The test file's own import of register is another module instance, so
  // resetLiveStart() from here would reach nothing: session.start is the way to run startLive in the plugin under test.
  const reload = async () => { await tick(); await drop(); await $.session.start({ surface: 'terminal', cwd: root }); await draw(); await tick() }
  const restart = async () => { await tick(); await drop(); await $.session.end({ reason: 'exit' }); await $.session.start({ surface: 'terminal', cwd: root }); await tick() }
  const close = async () => { await drop(); await $.session.end({ reason: 'exit' }) }
  await draw()
  const mounted = async () => { await draw(); return band }
  return { onDecide, wide, ids, store, mounted, gate, draw, resize, key, openCursor, type, noteValue, title, shown, tick, reload, restart, close }
}

// 01MB34RQ: each of these runs twice: the band box (199 columns, below the dock width) and the right-side Pane (209 columns)
const TWINS = ['box', 'dock'] as const
type Where = 'box' | 'dock' | 'wide'
const tag = (w: Where) => (w === 'dock' ? ' (dock)' : ' (box 199)')

// tab 2 (待決, not 'now'), cursor on card 3
async function onCard3(h: Awaited<ReturnType<typeof host>>) {
  await h.key('2')
  await h.key('j')
  await h.key('j')
  expect(cardPos(await h.shown())).toBe('卡 #03 / 3')
}

for (const where of TWINS) {
test('keep-state: reload keeps the tab and the cursor on card 3' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.reload()
  expect(await h.onDecide(), await h.shown()).toBe(true)
  expect(cardPos(await h.shown())).toBe('卡 #03 / 3')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: session restart keeps the tab and the cursor on card 3' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.restart()
  expect(await h.onDecide(), await h.shown()).toBe(true)
  expect(cardPos(await h.shown())).toBe('卡 #03 / 3')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: reload keeps unsent note text' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  await h.reload()
  expect(await h.noteValue()).toBe('half typed')
  await h.close()
})
}

test('keep-state: reload keeps the scroll position of a cut page', async ($, on) => {
  const h = await host($, on, 9)
  await h.key('9')
  await h.key('j')
  await h.key('j')
  const before = await h.shown()
  expect(before).toMatch(/↑ 還有 2 列/)
  await h.reload()
  expect(await h.shown()).toMatch(/↑ 還有 2 列/)
  await h.close()
})

for (const where of TWINS) {
test('keep-state: a card inserted before the cursor does not move it off its card' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  h.ids.unshift('keep-0')
  await h.tick(31_000)
  await h.tick()
  const after = await h.shown()
  expect(cardPos(after)).toBe('卡 #04 / 4')
  expect(after).toContain('Question for keep-3?')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: cards inserted while reloading do not move the cursor off its card' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.tick()
  h.ids.unshift('keep-0')
  await h.tick(31_000)
  await h.reload()
  expect(cardPos(await h.shown())).toBe('卡 #04 / 4')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: a new card keeps the tab and unsent text' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  h.ids.push('keep-4')
  await h.tick(31_000)
  await h.tick()
  expect(await h.onDecide(), await h.shown()).toBe(true)
  expect(await h.noteValue()).toBe('half typed')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: changing width both ways keeps the note input and its text' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await h.key('2')
  await h.openCursor()
  await h.key('m')
  await h.type('虛構附註文字')
  expect(await h.noteValue(), 'typed before resize').toBe('虛構附註文字')
  await h.resize(75)
  expect(await h.noteValue(), 'narrow keeps the note input and text').toBe('虛構附註文字')
  await h.resize(h.wide)
  expect(await h.noteValue(), 'wide again keeps the note input and text').toBe('虛構附註文字')
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: repaints keep tab, cursor and unsent text' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  for (let i = 0; i < 6; i++) { await h.tick(); await h.draw() }
  expect(await h.onDecide(), await h.shown()).toBe(true)
  expect(await h.noteValue()).toBe('half typed')
  expect(cardPos(await h.shown())).toBe('卡 #03 / 3')
  await h.close()
})
}

test('keep-state: repaints keep the scroll position', async ($, on) => {
  const h = await host($, on, 9)
  await h.key('9')
  await h.key('j')
  await h.key('j')
  for (let i = 0; i < 6; i++) { await h.tick(); await h.draw() }
  expect(await h.shown()).toMatch(/↑ 還有 2 列/)
  await h.close()
})

// A's unsent draft belongs to A: when A is answered elsewhere the cursor lands on a neighbour, which must not inherit it
async function typingOnCard2(h: Awaited<ReturnType<typeof host>>) {
  await h.key('2')
  await h.key('j')
  await h.key('m')
  await h.type('only for keep-2')
  expect(await h.noteValue(), 'typed').toBe('only for keep-2')
}
const answerElsewhere = async (h: Awaited<ReturnType<typeof host>>) => { h.ids.splice(h.ids.indexOf('keep-2'), 1); await h.tick(31_000); await h.tick() }
const noDraft = async (h: Awaited<ReturnType<typeof host>>) => {
  expect(await h.noteValue()).toBeUndefined()
  const listShown = await h.shown()
  expect(listShown).toContain('Title keep-3')
  expect(listShown).not.toContain('only for keep-2')
  await h.openCursor()
  const shown = await h.shown()
  expect(shown).toContain('Question for keep-3?')
  expect(shown).not.toContain('only for keep-2')
}

for (const where of TWINS) {
test('keep-state: a draft whose card was answered elsewhere does not move to the neighbour' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await typingOnCard2(h)
  await answerElsewhere(h)
  await noDraft(h)
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: a draft whose card was answered before a reload does not move to the neighbour' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await typingOnCard2(h)
  await h.tick()
  h.ids.splice(h.ids.indexOf('keep-2'), 1)
  await h.tick(31_000)
  await h.reload()
  await noDraft(h)
  await h.close()
})
}

for (const where of TWINS) {
test('keep-state: previous before the repaint that shows an inserted card stays where it went' + tag(where), async ($, on) => {
  const h = await host($, on, 34, null, where)
  await onCard3(h)
  const band = await h.mounted()
  const prev = walk(await band.drawn()).find(n => n.type === 'Button' && n.props?.hotkey === 'k')
  h.gate.held = true
  h.ids.unshift('keep-0')
  const frames = h.gate.frames
  await h.tick(31_000)
  await h.tick()
  expect(h.gate.frames - frames, 'FRAMES').toBe(0)
  await band.press({ key: prev.props.key })
  await h.tick(50)
  h.gate.held = false
  const shown = await h.shown()
  expect(cardPos(shown)).toBe('卡 #03 / 4')
  expect(shown).toContain('Question for keep-2?')
  await h.close()
})
}

// ---- Fleet 01M9X56WY2: the 待決/我問 tabs of the two-column 待決 (>= 160 columns; 209 here). Red if the tab row, the t switch or the
// live.nav tab field is reverted. ----

test('decide tab: at 209 columns the page draws two columns with a 待決/我問 tab row', async ($, on) => {
  const h = await host($, on, 34, ASKS_JSON)
  await h.key('2')
  const shown = await h.shown()
  expect(shown, 'inner tab row gone').not.toContain('待決 我問  t 切換')
  // Panewidth 1223: the frame narrows to the drawn columns (~131), so the
  // bottom tab row falls back to digits; the active tab keeps its name and
  // 我問 stays reachable by its digit t.
  expect(shown, 'active bottom tab keeps its name').toContain('2 待決')
  expect(shown, 'column separator').toContain('│')
  expect(shown, 'focused card detail on the 待決 tab').toContain('Question for keep-1?')
  await h.close()
})

test('decide tab: with no asks, t opens the empty 我問 tab', async ($, on) => {
  const h = await host($, on, 34)
  await h.key('2')
  expect(await h.shown(), 'inner tab row gone').not.toContain('待決 我問  t 切換')
  await h.key('t')
  expect(await h.shown(), 't opens the 我問 page').toContain('（沒有未答的提問）')
  expect(JSON.parse(h.store.get(NAV_KEY) as string).panePage).toBe('ask')
  await h.close()
})

test('decide tab: t shows the 我問 list, t again returns to the card', async ($, on) => {
  const h = await host($, on, 34, ASKS_JSON)
  await h.key('2')
  const first = await h.shown()
  expect(first, 'card page by default').toContain('Question for keep-1?')
  expect(first, 'no inner tab switch hint').not.toContain('t 切換')
  await h.key('t')
  const askView = await h.shown()
  expect(askView, 't opens the 我問 page, not an inner layer').toContain('部署要今晚上線？')
  await h.key('2')
  const cardView = await h.shown()
  expect(cardView, '2 returns to the card').toContain('Question for keep-1?')
  expect(cardView, 'no ask item on the 待決 page').not.toContain('部署要今晚上線？')
  await h.close()
})

test('decide tab: the tab rides live.nav across a reload, and an older save without it defaults to 待決', async ($, on) => {
  const h = await host($, on, 34, ASKS_JSON)
  await h.key('2')
  await h.key('t')
  expect(await h.shown(), 'ask page after t').toContain('部署要今晚上線？')
  const nav = JSON.parse(h.store.get(NAV_KEY) as string)
  expect(nav.panePage).toBe('ask')
  expect(nav.cursorCardId).toBe('keep-1')
  expect(nav.decide.cursor).toBe(0)
  await h.reload()
  expect(await h.shown(), 'ask page survives the reload').toContain('部署要今晚上線？')
  // a save from before this ticket (no tab / askCursor / askExpanded) restores to the 待決 tab
  const older = JSON.parse(h.store.get(NAV_KEY) as string)
  delete older.decide.tab
  delete older.decide.askCursor
  delete older.decide.askExpanded
  h.store.set(NAV_KEY, JSON.stringify(older))
  await h.reload()
  const shown = await h.shown()
  expect(shown, 'reload keeps the 我問 page from panePage').toContain('部署要今晚上線？')
  await h.close()
})
