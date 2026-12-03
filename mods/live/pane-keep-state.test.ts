// mods/live/pane-keep-state.test.ts — Fleet 01M8X2KS5Q: the operator's tab, 待決 card cursor, unsent note text and scroll position
// survive a plugin reload, a session restart, a new decision card and a repaint. Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'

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

async function host($: any, on: any, maxRows = 34) {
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
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_: any, e: any) => {
    const ok = e.argv.includes('decision')
    return { value: { exitCode: ok ? 0 : 1, stdout: ok ? JSON.stringify({ cards: ids.map(card) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  const draw = async () => {
    if (band) await band.unmount()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: 209, maxRows }, viewport: { columns: 209, rows: 50, isFullscreen: true } })
    return await band.drawn()
  }
  const settle = async () => { await clock.advance(50) }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = walk(tree).find(n => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await settle()
    return await draw()
  }
  const type = async (value: string) => {
    await draw()
    await band.input({ key: 'v74-note', text: value, kind: 'change' })
    await settle()
  }
  const noteValue = async () => walk(await draw()).find(n => n.type === 'Input' && n.props?.key === 'v74-note')?.props.value
  const title = async () => text(walk(await draw()).find(n => n.props?.key === 'v74-top'))
  const shown = async () => text(await draw())
  const drop = async () => { if (band) await band.unmount(); band = undefined }
  const tick = async (ms = 5000) => { await clock.advance(ms); await settle() }
  // a reload re-runs startLive with no session.end (register.ts ensureLiveStart). The test file's own import of register is another module instance, so
  // resetLiveStart() from here would reach nothing: session.start is the way to run startLive in the plugin under test.
  const reload = async () => { await tick(); await drop(); await $.session.start({ surface: 'terminal', cwd: root }); await draw(); await tick() }
  const restart = async () => { await tick(); await drop(); await $.session.end({ reason: 'exit' }); await $.session.start({ surface: 'terminal', cwd: root }); await tick() }
  const close = async () => { await drop(); await $.session.end({ reason: 'exit' }) }
  await draw()
  return { ids, draw, key, type, noteValue, title, shown, tick, reload, restart, close }
}

// tab 2 (待決, not 'now'), cursor on card 3
async function onCard3(h: Awaited<ReturnType<typeof host>>) {
  await h.key('2')
  await h.key('j')
  await h.key('j')
  expect(await h.shown()).toContain('卡 #03 / 3')
}

test('keep-state: reload keeps the tab and the cursor on card 3', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.reload()
  expect(await h.title()).toMatch(/^╭─ 待決/)
  expect(await h.shown()).toContain('卡 #03 / 3')
  await h.close()
})

test('keep-state: session restart keeps the tab and the cursor on card 3', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.restart()
  expect(await h.title()).toMatch(/^╭─ 待決/)
  expect(await h.shown()).toContain('卡 #03 / 3')
  await h.close()
})

test('keep-state: reload keeps unsent note text', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  await h.reload()
  expect(await h.noteValue()).toBe('half typed')
  await h.close()
})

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

test('keep-state: a card inserted before the cursor does not move it off its card', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  h.ids.unshift('keep-0')
  await h.tick(31_000)
  await h.tick()
  const after = await h.shown()
  expect(after).toContain('卡 #04 / 4')
  expect(after).toContain('Question for keep-3?')
  await h.close()
})

test('keep-state: cards inserted while reloading do not move the cursor off its card', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.tick()
  h.ids.unshift('keep-0')
  await h.tick(31_000)
  await h.reload()
  expect(await h.shown()).toContain('卡 #04 / 4')
  await h.close()
})

test('keep-state: a new card keeps the tab and unsent text', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  h.ids.push('keep-4')
  await h.tick(31_000)
  await h.tick()
  expect(await h.title()).toMatch(/^╭─ 待決/)
  expect(await h.noteValue()).toBe('half typed')
  await h.close()
})

test('keep-state: repaints keep tab, cursor and unsent text', async ($, on) => {
  const h = await host($, on)
  await onCard3(h)
  await h.key('m')
  await h.type('half typed')
  expect(await h.noteValue(), 'typed').toBe('half typed')
  for (let i = 0; i < 6; i++) { await h.tick(); await h.draw() }
  expect(await h.title()).toMatch(/^╭─ 待決/)
  expect(await h.noteValue()).toBe('half typed')
  expect(await h.shown()).toContain('卡 #03 / 3')
  await h.close()
})

test('keep-state: repaints keep the scroll position', async ($, on) => {
  const h = await host($, on, 9)
  await h.key('9')
  await h.key('j')
  await h.key('j')
  for (let i = 0; i < 6; i++) { await h.tick(); await h.draw() }
  expect(await h.shown()).toMatch(/↑ 還有 2 列/)
  await h.close()
})
