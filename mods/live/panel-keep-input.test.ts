// mods/live/panel-keep-input.test.ts — Fleet 01MAMYW4NADBTXNDF99J83XJ4D: the panel never loses or misroutes what the operator types.
// (1) the mod never clears or rewrites the prompt box while cards pop, the panel opens and closes, or an answer goes out (so there is no draft to park);
// (2) on the narrow draw m draws the note Input and asks for the focus; (3) m on a card that takes no note draws an Input that drops what is typed.
// Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'
import { mountSurface, hotkeyOn } from './dock-twin.testkit'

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

type Opts = { cols: number; dock?: boolean; cards?: string[]; claim?: 'lost' }
const DRAFT = 'half typed draft'

async function host($: any, on: any, o: Opts) {
  const root = '/fixture/keep-input'
  const store = new Map<string, unknown>()
  const ids = o.cards ?? ['keep-1']
  const fills: { text: string; mode: string }[] = []
  const submits: string[] = []
  const focused: string[] = []
  const box = { text: DRAFT }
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
  on('session.id', () => ({ value: 'keep-input' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'keep-input' }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', { plugin: '*' }, (_: any, e: any) => { focused.push(String(e.key ?? e.element)); return { value: undefined } })
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.read', () => ({ value: { text: box.text, cursor: 4 } }))
  on('prompt.fill', (_: any, e: any) => { fills.push({ text: e.text, mode: e.mode }); box.text = e.mode === 'append' ? box.text + e.text : String(e.text); return { isFilled: true } })
  on('prompt.submit', (_: any, e: any) => { submits.push(String(e.text)); return { text: e.text } })
  on('process.run', (_: any, e: any) => {
    const argv = e.argv.map(String) as string[]
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv.some(a => a.endsWith('decision-claim.js'))) return out(o.claim === 'lost' ? '{"ok":false,"answer_id":null,"reason":"already answered","answered":{"option":"Beta"}}' : '{"ok":true,"answer_id":"a-1","reason":null}')
    if (argv.some(a => a.endsWith('open-decision.js')) && argv.includes('close')) return out(o.claim === 'lost' ? 'already answered on the console: Beta' : '{"ok":true}', o.claim === 'lost' ? 1 : 0)
    return argv.includes('decision') ? out(JSON.stringify({ cards: ids.map(card) })) : out('', 1)
  })

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  // the band has drawn before anyone types /live-pane, so a dock-width terminal is known by then
  if (o.dock === true) await (await mountSurface($, { dock: false, cols: o.cols, maxRows: 34, rows: 50 })).unmount()
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  const draw = async () => {
    if (band) await band.unmount()
    band = await mountSurface($, { dock: o.dock === true, cols: o.cols, maxRows: 34, rows: 50 })
    return await band.drawn()
  }
  const settle = async (ms = 50) => { await clock.advance(ms) }
  const nodes = async () => walk(await draw())
  const press = async (key: string) => { await draw(); await band.press({ key }); await settle() }
  const key = async (letter: string) => {
    await draw()
    const button = await hotkeyOn(band, letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await press(button.props.key)
    if (letter === '2') {
      const row = (await nodes()).find(n => n.type === 'Button' && /^card:/.test(String(n.props?.key)) && text(n).includes('‣'))
      if (row !== undefined) await press(row.props.key)
    }
  }
  const send = async () => {
    if (o.dock !== true) return key('s')
    const row = (await nodes()).find(n => n.type === 'Button' && text(n).includes('送出已選'))
    expect(row !== undefined, 'the send row is a Button').toBe(true)
    await press(row.props.key)
  }
  const input = async () => (await nodes()).find(n => n.type === 'Input' && n.props?.key === 'v74-note')
  const type = async (value: string, kind = 'change') => { await draw(); await band.input({ key: 'v74-note', text: value, kind }); await settle() }
  const shown = async () => text(await draw())
  const close = async () => { if (band) await band.unmount(); await $.session.end({ reason: 'exit' }) }
  await draw()
  // 01MB34RQ: the box path never writes the prompt box. The dock parks the draft on purpose (PM ruling: opening the panel folds
  // the draft away) and must put exactly it back when the panel is folded.
  const untouched = async () => {
    if (o.dock !== true) { expect(fills, 'no prompt.fill: the draft is never cleared, so it needs no parking').toEqual([]); return }
    if ((await input()) !== undefined) await press('note:cancel')
    expect(box.text, 'the draft is parked while the panel is open').toBe('')
    await key('w')
    await settle()
    expect(box.text, 'folding the panel puts the draft back').toBe(DRAFT)
    expect(fills.map(f => f.text).filter(t => t !== '' && t !== DRAFT), 'nothing but the draft is ever written').toEqual([])
  }
  return { send, fills, submits, focused, key, input, type, shown, settle, close, untouched }
}

for (const where of [{ cols: 199 }, { cols: 100 }, { cols: 209, dock: true }] as { cols: number; dock?: boolean }[]) {
  const cols = where.dock ? '209 dock' : String(where.cols)
  test(`keep-input ${cols}: card list, open, pick, send and close never touch the prompt box; one [待決回覆] goes out`, async ($, on) => {
    const h = await host($, on, where)
    await h.key('2')
    await h.key('a')
    await h.send()
    await h.settle(15000)
    await h.key('2')
    await h.untouched()
    await h.close()
    expect(h.submits.length, 'the answer is submitted once').toBe(1)
    expect(h.submits[0]).not.toContain('half typed draft')
  })

  test(`keep-input ${cols}: m draws the note Input and asks for the focus, what is typed lands in the note`, async ($, on) => {
    const h = await host($, on, where)
    await h.key('2')
    await h.key('m')
    expect((await h.input())?.props.autoFocus, 'note Input holds autoFocus').toBe(true)
    expect(h.focused).toContain('v74-note')
    await h.type('note1')
    expect((await h.input())?.props.value).toBe('note1')
    await h.untouched()
    await h.close()
  })

  for (const state of ['countdown', 'sent'] as const) { // sent: the answered card has left the list
    test(`keep-input ${cols}: m on a ${state} card draws an Input that drops the typing; Enter leaves`, async ($, on) => {
      const h = await host($, on, where)
      await h.key('2')
      await h.key('a')
      await h.send()
      if (state === 'sent') await h.settle(15000)
      await h.key('m')
      expect((await h.input())?.props.autoFocus, 'the sink Input holds autoFocus: ' + (await h.shown()).replace(/[ ─│​]+/g, ' ')).toBe(true)
      expect(await h.shown()).toContain('打的字不會留下')
      expect(h.focused).toContain('v74-note')
      await h.type('zzqq')
      expect((await h.input())?.props.value, 'nothing is kept').toBe('')
      await h.type('zzqq', 'submit')
      expect(await h.input(), 'Enter leaves').toBe(undefined)
      await h.settle(15000)
      expect(h.submits.length).toBe(1)
      expect(h.submits[0]).not.toContain('zzqq')
      await h.untouched()
      await h.close()
    })
  }

  test(`keep-input ${cols}: m on a card answered elsewhere keeps the typing off the prompt box`, async ($, on) => {
    const h = await host($, on, { ...where, claim: 'lost' })
    await h.key('2')
    await h.key('a')
    await h.send()
    await h.settle(15000)
    expect(await h.shown(), 'the card is answered elsewhere').toContain('Beta')
    await h.key('m')
    expect((await h.input())?.props.autoFocus, 'an Input (note or sink) takes the keyboard').toBe(true)
    await h.type('zzqq')
    await h.type('zzqq', 'submit')
    expect(await h.input()).toBe(undefined)
    expect(h.submits.filter(s => s.includes('zzqq'))).toEqual([])
    await h.untouched()
    await h.close()
  })

  test(`keep-input ${cols}: m with no card left still takes the keyboard`, async ($, on) => {
    const h = await host($, on, { ...where, cards: [] })
    await h.key('2')
    await h.key('m')
    expect((await h.input())?.props.autoFocus).toBe(true)
    await h.type('vvww', 'submit')
    expect(await h.input()).toBe(undefined)
    await h.close()
  })
}
