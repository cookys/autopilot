// mods/live/pane-draft.test.ts - 01MB34RQ: the docked right-side pane takes the keyboard; a half-typed prompt draft is
// parked while it is open and put back on close. Rewritten from the old build's sidepane-host tests (007e98187).
// The fake host follows the real host: a focus is refused unless that surface holds the keyboard and has drawn the
// element; ui.open with focus:true takes the keyboard only from an empty prompt input.
import { test, expect, mock } from 'claude-code/testing'
import { widePaneFocusLeft, paneKey, registerLive, stashPromptDraft } from './register'

const walk = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])
const inputsOf = (n: any): any[] => walk(n).filter((x: any) => x.type === 'Input')
const hotkeyButtons = (n: any): any[] => walk(n).filter((x: any) => x.type === 'Button' && typeof x.props?.hotkey === 'string')
const anchorOf = (n: any): any => walk(n).find((x: any) => x.type === 'Button' && x.props?.autoFocus === true && typeof x.props?.key === 'string' && x.props.key.startsWith('focus'))
// the mod's retry timers are real: the kit's virtual clock does not age them, so the sidepaneg-1226 tests
// settle the attempt's rounds with real sleeps
const realMs = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

const NOW = Date.parse('2026-12-25T00:00:00Z')

async function wideHost($: any, on: any, opts: { cards?: number; optCount?: number } = {}) {
  const root = '/fixture/pane-draft'
  const now = Date.parse('2026-12-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  const store = new Map<string, unknown>(Object.entries((opts as any).store ?? {}))
  const state = {
    cards: Array.from({ length: opts.cards ?? 2 }, (_, i) => i),
    bgLines: 2 as number, // the cursor card's background line count — a test mutates it to force a redraw with a different height
    focusCalls: [] as any[],
    focused: null as { requestId: string; key: string } | null, // the last focus the host ACCEPTED (the element was drawn)
    opens: [] as any[],
    writes: [] as string[],
    focusLogs: [] as any[],
    keylog: [] as any[],
    runs: [] as string[],
    toasts: [] as string[],
    pmRunning: 0 as number, // the 艦隊 row's running-subagent count the pm status feed reports
    closes: [] as any[],
    // sidepaneg-1226: where the keyboard rests now — the prompt input, the band's own buttons, or the pane.
    // One place at a time; the rules below move it exactly the way the real host does.
    kbd: 'input' as 'input' | 'band' | 'pane',
    inputText: '' as string, // the prompt input's text: a non-empty one keeps the keyboard off the pane
    inputCursor: 0 as number, // the prompt input's cursor (panelfix1-1227)
    fills: [] as any[], // every prompt.fill the mod made, in order
    fillRefused: false as boolean, // prompt.fill answers { isFilled:false }
    fillThrows: false as boolean, // prompt.fill throws
    typeOnStash: '' as string, // keys the person types while the stash is being written to the store
    typeBeforeRestore: '' as string, // keys that land just before the draft is filled back
    focusThrows: false as boolean, // (g): a host with no focus API at all — the ask throws instead of resolving
    paneListed: false as boolean, // ui.panes names the docked pane (the host's ledger says it is up)
    failClose: false as boolean, // the card store close (open-decision.js close) exits non-zero
    hangClose: false as boolean, // that close never settles: the card stays 送出中
  }
  const drawn: Record<string, Set<string>> = { 'above-prompt': new Set(), 'autopilot-live': new Set() }
  const cardBody = (i: number) => ({ card: { card_id: 'pf-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), expires_at: '2026-12-02T00:00:00Z', background: i === 0 ? Array.from({ length: state.bgLines }, (_, n) => 'Background line ' + n).join('\n') + '\nMOUNTED-END' : 'Short background', options: (() => { const two = [{ label: 'Option A', description: 'Option detail' }, { label: 'Option B', description: '' }]; return (opts.optCount ?? 2) > two.length ? [...two, ...Array.from({ length: (opts.optCount ?? 2) - 2 }, (_, k) => ({ label: 'Option ' + String.fromCharCode(67 + k), description: 'Detail ' + (k + 2) }))] : two })(), recommendation: 'Option A' } })
  const ah = root + '/.autopilot'
  void ah
  const files: Record<string, string> = {
    [root + '/.git/HEAD']: 'ref: refs/heads/main\n',
    [root + '/.autopilot/live-pointer.json']: JSON.stringify({ schema: 'autopilot.live-pointer/1', live_base: root + '/live', autopilot_home: root + '/.autopilot' }),
  }
  const pmJson = () => JSON.stringify({ schema: 'fleet.pm.status', schema_version: 1, generated_at_ms: now, selector: null, projects: state.pmRunning === 0 ? [] : Array.from({ length: state.pmRunning }, (_, i) => ({ project: 'proj-' + i, root_id: 'r' + i, counts: { stuck: 0, overdue: 0, running: 1, waiting: 0, total: 1 }, tasks: [] })) })
  on('env.get', (_, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_STATE_DIR' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : e.name === 'AUTOPILOT_V74_KEYLOG' ? root + '/v74-keylog.log' : undefined }))
  on('fs.read', (_, e: any) => {
    const hit = files[e.path]
    if (hit !== undefined) return { value: hit }
    throw new Error('ENOENT ' + e.path)
  })
  on('fs.exists', (_, e: any) => ({ value: files[e.path] !== undefined || (typeof e.path === 'string' && e.path.includes('/scripts/')) }))
  on('fs.write', (_, e: any) => {
    // the mod's own ui.focus handler logs every focus event it sees (band-focus.log): the observable
    // trail of the outbound $.ui.focus calls the page-open path makes
    if (String(e.path).includes('band-focus.log')) for (const line of String(e.text).split('\n').filter(Boolean)) state.focusLogs.push(JSON.parse(line))
    if (String(e.path).includes('v74-keylog.log')) for (const line of String(e.text).split('\n').filter(Boolean)) state.keylog.push(JSON.parse(line))
    if (String(e.path).includes('band-reload.log')) state.writes.push(String(e.text))
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'sidepane-host-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'sidepane-host-fixture' }))
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', (_, e: any) => { state.toasts.push(JSON.stringify(e)); return { value: undefined } })
  // real-host rules (sidepaneg-1226): the keyboard rests in exactly one place; a focus whose surface does
  // not hold it is refused with a resolved `{ deny }` (never a throw), and so is a focus naming an element
  // the surface has not drawn. An accepted focus is what `state.focused` reports.
  on('ui.focus', { plugin: '*' }, (_: any, e: any) => {
    if (state.focusThrows) throw new Error('this host has no focus API')
    const owner = String(e.requestId) === 'autopilot-live' ? 'pane' : String(e.requestId) === 'above-prompt' ? 'band' : 'other'
    const have = drawn[String(e.requestId)]
    if (state.kbd !== owner || have === undefined || !have.has(String(e.key ?? e.element))) {
      state.rejected.push({ requestId: String(e.requestId), key: String(e.key ?? e.element), kbd: state.kbd, have: have ? [...have] : null })
      return { deny: 'that site does not hold the keyboard' }
    }
    state.focusCalls.push(e)
    state.focused = { requestId: String(e.requestId), key: String(e.key ?? e.element) }
    return {}
  })
  // real-host rules: an open places the pane but materializes no element (the next draw does), and its
  // focus:true takes the keyboard only while it rests on an EMPTY prompt input — a band that drew its own
  // buttons keeps it, and so does an input with text. The pane otherwise earns the keyboard via `ui.focus`.
  on('ui.open', (_, e: any) => {
    state.opens.push(e)
    if ((e as { focus?: boolean }).focus === true && state.kbd === 'input' && !state.inputText) state.kbd = 'pane'
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: state.paneListed ? [{ id: 'autopilot-live' }] : [] }))
  on('ui.close', (_, e: any) => { state.closes.push(e); return { value: undefined } })
  // panelfix1-1227: the real prompt API the draft stash uses. read reports the input as-is; fill
  // applies replace/append to state.inputText and records itself, or refuses / throws on demand.
  const applyFill = (e: any) => {
    state.fills.push({ ...e })
    if (state.fillRefused) return { isFilled: false, refusal: 'refused', text: state.inputText, cursor: state.inputCursor }
    if (state.typeBeforeRestore && e.text) { state.inputText += state.typeBeforeRestore; state.typeBeforeRestore = '' } // a key between the mod's read and its fill
    if (e.mode === 'append') { state.inputText += String(e.text ?? ''); state.inputCursor = typeof e.cursor === 'number' ? e.cursor : state.inputText.length }
    else { state.inputText = String(e.text ?? ''); state.inputCursor = typeof e.cursor === 'number' ? e.cursor : state.inputText.length }
    return { isFilled: true, text: state.inputText, cursor: state.inputCursor }
  }
  on('prompt.read', () => ({ value: { text: state.inputText, cursor: state.inputCursor } }))
  on('prompt.fill', (_, e: any) => { if (state.fillThrows) throw new Error('prompt.fill failed'); return applyFill(e) })
  on('state.set', (_: any, e: any, next: any) => {
    if (state.typeOnStash && e.value?.text === state.inputText) { state.inputText += state.typeOnStash; state.inputCursor = state.inputText.length; state.typeOnStash = '' }
    return next(e)
  })
  on('store.get', (_, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('process.run', (_, e: any) => {
    if (state.hangClose && e.argv.includes('close') && e.argv.some((x: string) => x.endsWith('open-decision.js'))) return new Promise(() => {})
    state.runs.push((e.argv ?? []).join(' '))
    if (state.failClose && e.argv.includes('close') && e.argv.some((x: string) => x.endsWith('open-decision.js'))) return { value: { exitCode: 1, stdout: '', stderr: '\n  disk full  \nmore detail', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv.some((x: string) => x.endsWith('scripts/decision-claim.js'))) return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, answer_id: null, reason: null }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv.includes('decision')) return { value: { exitCode: 0, stdout: JSON.stringify({ cards: state.cards.map(i => cardBody(i)) }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv.includes('fleet') && e.argv.includes('pm')) return { value: { exitCode: 0, stdout: pmJson(), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  on('prompt.submit', (_, e: any) => ({ text: e.text }))
  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  let paneHold: any
  let bandCols = 200 // sidepanex-1226: the narrow→wide resize tests redraw the band at a smaller width first
  // the drawn-element ledger per surface: every draw ADDS its keys (the real host keeps a mounted surface's
  // elements addressable across redraws); an unmount drops them, and only a draw brings them back.
  state.rejected = [] as any[]
  const forget = (id: string) => { drawn[id] = new Set() }
  const remember = (requestId: string, tree: any) => { for (const k of walk(tree).map((n: any) => n.props?.key).filter((k: any) => typeof k === 'string')) drawn[requestId].add(k) }
  const drawPane = async () => {
    if (paneHold) await paneHold.unmount()
    drawn['autopilot-live'] = new Set() // unmount took the elements: a draw is the only way back
    paneHold = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { bodyColumns: 94, scroll: { bodyRows: 26, offset: 0 }, isFocused: true, placement: 'dock' }, viewport: { columns: 200, rows: 30, isFullscreen: true } })
    const tree = await paneHold.drawn()
    remember('autopilot-live', tree)
    await clock.advance(0) // a focus owed by this draw settles its host round-trip on the next turn
    return tree
  }
  const drawBand = async (cols?: number) => {
    if (cols !== undefined) bandCols = cols
    if (band) await band.unmount()
    drawn['above-prompt'] = new Set()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: bandCols, maxRows: 30 }, viewport: { columns: bandCols, rows: 50, isFullscreen: true } })
    const tree = await band.drawn()
    remember('above-prompt', tree)
    // real-host rules: a band draw that carries none of its own buttons (the mod's yield) hands the keyboard
    // back to the prompt input; a draw with buttons takes it from an idle EMPTY input (the autoFocus anchor)
    // and keeps it — a typing input and the pane are not stolen from.
    if (walk(tree).some((n: any) => n.type === 'Button')) {
      if (state.kbd === 'input' && !state.inputText) state.kbd = 'band'
    } else {
      state.kbd = 'input'
    }
    return tree
  }
  const pressOn = async (tree: any, letter: string) => {
    const button = walk(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await paneHold.press({ key: button.props.key })
    await clock.advance(50)
  }
  const pressPaneKey = async (key: string) => {
    await paneHold.press({ key })
    await clock.advance(50)
  }
  const key = async (letter: string) => {
    await drawBand()
    // prefer the hidden page-open digit; a framed strip tab with the same hotkey routes through onTab
    const bandButton = walk(await band.drawn()).find((n: any) => n.type === 'Button' && n.props?.key === 'band-hotkey:' + letter)
      ?? walk(await band.drawn()).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    if (bandButton !== undefined) {
      await band.press({ key: bandButton.props.key })
      await clock.advance(50)
      return
    }
    await drawPane()
    await pressOn(await paneHold.drawn(), letter)
  }
  // the person's Esc on the focused pane (band-onerow-c-fit's fakeEngine precedent): the real module state
  // runs the close — markPaneClosed + the host close — without a second host engine in the test.
  const escKey = async () => {
    // the Escape travels the mod's real key path (paneKey -> routeKey -> markPaneClosed + closePane) on a
    // minimal engine: env/fs shims so the keylog still lands, stubs for the two ui calls the close makes.
    // The kit engine's own ui calls are avoided on purpose — they leave the kit's press routing dead.
    const engine = {
      env: { get: async (n: string) => n === 'AUTOPILOT_V74_KEYLOG' ? root + '/v74-keylog.log' : undefined },
      fs: { read: async () => { throw new Error('ENOENT') }, write: async (_: string, t: string) => { for (const line of String(t).split('\n').filter(Boolean)) state.keylog.push(JSON.parse(line)); return {} } },
      ui: { invalidate: () => {}, close: async () => { state.closes.push({}) } },
      prompt: { read: async () => ({ text: state.inputText, cursor: state.inputCursor }), fill: async (e: any) => applyFill(e) },
    } as any
    await paneKey(engine, 'Escape')
    await clock.advance(50)
  }
  const pressBand = async (letter: string) => {
    await drawBand()
    await clock.advance(50) // let the kit settle its render queue before the press resolves its element
    await drawBand()
    // the band's page-open digit: the hidden always-reachable Button (band-hotkey:N) when the box is
    // not drawn, else the framed page's own digit hotkey — both route a band '2' to the page open
    const tree = await band.drawn()
    const button = walk(tree).find((n: any) => n.type === 'Button' && n.props?.key === 'band-hotkey:' + letter)
      ?? walk(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered band hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
  }
  // a press on an already-mounted band surface by element key — no redraw first: mid-yield the band draws
  // none of its own buttons, so the collapse toggle can only be pressed via its pre-yield element key
  const pressBandKey = async (key: string) => {
    await band.press({ key })
    await clock.advance(50)
  }
  const pressKey = async (key: string) => {
    await drawBand()
    await band.press({ key })
    await clock.advance(50)
  }
  // the harness's input API: kind 'change' fires the Input's onInput, kind 'submit' fires onSubmit
  const paneHoldInput = async (key: string, text: string, kind: 'change' | 'submit' = 'change') => {
    await drawPane()
    await paneHold.input({ key, text, kind })
    await clock.advance(50)
  }
  const bandInput = async (key: string, text: string) => {
    await band.input({ key, text, kind: 'change' })
    await clock.advance(50)
  }
  const close = async () => {
    if (paneHold) await paneHold.unmount()
    if (band) await band.unmount()
    forget('autopilot-live')
    forget('above-prompt')
    await $.session.end({ reason: 'exit' })
  }
  return { $, clock, state, drawn, drawBand, drawPane, pressOn, pressPaneKey, pressBand, pressBandKey, pressKey, key, paneHoldInput, bandInput, escKey, close }
}


// the docked pane open from the band's own `2`, with `draft` in the prompt box
async function openWith($: any, on: any, draft: string, cursor = draft.length, opts: any = {}) {
  const h = await wideHost($, on, opts)
  await h.drawBand()
  await h.pressBand('w') // shut whatever the harness's /live-pane opened: the press below starts from a shut pane
  h.state.inputText = draft
  h.state.inputCursor = cursor
  h.state.kbd = 'band'
  await h.pressBand('2')
  return h
}
// the real host redraws the band on invalidate: the yield draw (no band buttons) hands the keyboard back to the prompt
const settleOpen = async (h: any) => { await h.drawPane(); await realMs(80); await h.drawBand(); await realMs(450); await h.clock.advance(50) }
const log = (h: any, event: string) => h.state.keylog.filter((l: any) => l.handler === 'focus_wide_pane' && l.event === event)

test('pane-draft: a draft is parked, the pane takes the keyboard, closing restores text and cursor', async ($: any, on: any) => {
  const h = await openWith($, on, '打到一半的半句', 3)
  expect(h.state.inputText, 'parked: the prompt box is empty while the pane is open').toBe('')
  await settleOpen(h)
  expect(h.state.kbd, 'the keyboard is in the pane').toBe('pane')
  await h.pressOn(await h.drawPane(), 'a')
  expect(text(await h.drawPane())).toContain('選 a')
  await h.pressBand('w')
  expect(h.state.inputText).toBe('打到一半的半句')
  expect(h.state.inputCursor).toBe(3)
  await h.close()
})

test('pane-draft: a multi-line CJK draft with a mid-text cursor round-trips', async ($: any, on: any) => {
  const h = await openWith($, on, '第一行\n第二行', 7)
  expect(h.state.inputText).toBe('')
  await settleOpen(h)
  await h.pressBand('w')
  expect(h.state.inputText).toBe('第一行\n第二行')
  expect(h.state.inputCursor).toBe(7)
  await h.close()
})

test('pane-draft: text that appeared while the pane was open is kept, the draft goes under it on its own line', async ($: any, on: any) => {
  const h = await openWith($, on, '原草稿')
  await settleOpen(h)
  h.state.inputText = '卡片行'
  await h.pressBand('w')
  expect(h.state.inputText).toBe('卡片行\n原草稿')
  expect(h.state.toasts.some(t => t.includes('草稿已追加'))).toBe(true)
  await h.close()
})

test('pane-draft: the draft is filled back exactly once', async ($: any, on: any) => {
  const h = await openWith($, on, '只貼一次')
  await settleOpen(h)
  await h.pressBand('w')
  await h.pressBand('2')
  await settleOpen(h)
  await h.pressBand('w')
  expect(h.state.inputText).toBe('只貼一次')
  await h.close()
})

test('pane-draft: a refused fill opens no pane, leaves the input alone and says why', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.inputText = '草稿'
  h.state.fillRefused = true
  h.state.kbd = 'band'
  const opensAt = h.state.opens.length
  await h.pressBand('2')
  expect(h.state.opens.length).toBe(opensAt)
  expect(h.state.inputText).toBe('草稿')
  expect(h.state.toasts.some(t => t.includes('收不起來'))).toBe(true)
  await h.close()
})

test('pane-draft: a throwing fill opens no pane and leaves the input alone', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.inputText = '草稿'
  h.state.fillThrows = true
  h.state.kbd = 'band'
  const opensAt = h.state.opens.length
  await h.pressBand('2')
  expect(h.state.opens.length).toBe(opensAt)
  expect(h.state.inputText).toBe('草稿')
  await h.close()
})

test('pane-draft: band 2 with the keyboard on the band hands it to the pane (the band yields once)', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.kbd = 'band'
  await h.pressBand('2')
  await h.drawPane()
  await realMs(80) // the first ask is refused while the band holds the keyboard: the yield starts
  await h.drawBand()
  await realMs(450)
  expect(h.state.kbd, JSON.stringify(h.state.keylog.filter((l: any) => l.handler === 'focus_wide_pane'))).toBe('pane')
  expect(log(h, 'exhausted').length).toBe(0)
  expect(hotkeyButtons(await h.drawBand()).length, 'the band came back').toBeGreaterThan(0)
  await h.close()
})

test('pane-draft: every ask refused - the pane is shut, the draft comes back, a toast says so', async ($: any, on: any) => {
  const h = await openWith($, on, '半句')
  h.state.kbd = 'other' // the host never gives the pane the keyboard
  await h.drawPane()
  await realMs(600)
  expect(log(h, 'exhausted').length).toBe(1)
  expect(h.state.inputText).toBe('半句')
  expect(h.state.toasts.some(t => t.includes('面板拿不到鍵盤'))).toBe(true)
  await h.close()
})

test('pane-draft: closing during the yield stands the attempt down', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.kbd = 'band'
  await h.pressBand('2')
  const pre = await h.drawBand()
  const collapse = walk(pre).find((n: any) => n.type === 'Button' && n.props.hotkey == 'w')
  expect(collapse).toBeDefined()
  h.state.kbd = 'other'
  await h.drawPane()
  await realMs(80)
  const opensAt = h.state.opens.length
  await h.pressBandKey(collapse.props.key)
  await realMs(450)
  expect(h.state.opens.length, 'no open after the person closed the pane').toBe(opensAt)
  expect(log(h, 'exhausted').length).toBe(0)
  await h.close()
})

test('pane-draft: the host closing the pane on the person Esc restores the draft; the mod\'s own close does not repeat it', async () => {
  // the kit's test `$` cannot raise ui.close: take the mod's own handler and hand it the host's event
  let onClose: any
  registerLive(((name: string, ...rest: any[]) => { if (name === 'ui.close') onClose = rest[rest.length - 1] }) as never)
  expect(onClose, 'the mod hooks ui.close').toBeDefined()
  const box = { text: 'esc 之後要回來', cursor: 2 }
  const engine = { ui: { invalidate: () => {}, toast: () => {} }, prompt: { read: async () => ({ ...box }), fill: async (e: any) => { box.text = e.mode === 'append' ? box.text + e.text : e.text; box.cursor = typeof e.cursor === 'number' ? e.cursor : box.text.length; return { isFilled: true } } } } as never
  expect(await stashPromptDraft(engine)).toBe(true)
  expect(box.text).toBe('')
  await onClose(engine, { id: 'autopilot-live', origin: { kind: 'plugin' } }, async () => ({}))
  expect(box.text).toBe('')
  await onClose(engine, { id: 'autopilot-live', origin: { kind: 'person' } }, async () => ({}))
  expect(box).toEqual({ text: 'esc 之後要回來', cursor: 2 })
})
// hand a unit test's parked draft back so the module's stash does not leak into the next test
async function restoreParked(engine: any) {
  let onClose: any
  registerLive(((name: string, ...rest: any[]) => { if (name === 'ui.close') onClose = rest[rest.length - 1] }) as never)
  await onClose(engine, { id: 'autopilot-live', origin: { kind: 'person' } }, async () => ({}))
}

test('pane-draft: /live-pane lands the keyboard in the docked pane', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.kbd = 'input'
  await h.$.command.run({ command: 'live-pane', args: '' })
  await h.drawPane()
  await realMs(450)
  expect(h.state.kbd).toBe('pane')
  expect(log(h, 'armed').length).toBeGreaterThanOrEqual(1)
  await h.close()
})

test('pane-draft: a host with no focus API is asked once, the band keeps its buttons', async ($: any, on: any) => {
  const h = await wideHost($, on)
  h.state.focusThrows = true
  await h.drawBand()
  await h.pressBand('w')
  await h.pressBand('2')
  await h.drawPane()
  await realMs(80)
  expect(hotkeyButtons(await h.drawBand()).length).toBeGreaterThan(0)
  expect(log(h, 'retry').length).toBe(0)
  expect(log(h, 'exhausted').length).toBe(0)
  await h.close()
})

test('pane-draft: a withdrawn card in the docked pane - s does not send the neighbour', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.kbd = 'band'
  await h.pressBand('2')
  await settleOpen(h)
  await h.pressOn(await h.drawPane(), 'j') // the cursor on card 2
  await h.pressOn(await h.drawPane(), 'a')
  h.state.cards = [0] // card 2 is withdrawn
  await h.clock.advance(35_000)
  await h.drawBand()
  const pane = await h.drawPane()
  const runsAt = h.state.runs.length
  const s = walk(pane).find((n: any) => n.type === 'Button' && n.props?.hotkey === 's')
  if (s !== undefined) await h.pressPaneKey(s.props.key)
  await h.clock.advance(35_000)
  expect(h.state.runs.slice(runsAt).filter(r => /open-decision\.js.* close |decision-claim/.test(r))).toEqual([])
  await h.close()
})

test('pane-draft: widePaneFocusLeft - a person focus outside the pane is a leave, the pane own ring is not', () => {
  expect(widePaneFocusLeft('tab:now', 'above-prompt')).toBe(true)
  expect(widePaneFocusLeft('card:3', 'above-prompt')).toBe(true)
  expect(widePaneFocusLeft('card:3', 'autopilot-live')).toBe(false)
  expect(widePaneFocusLeft(undefined, 'above-prompt')).toBe(false)
  expect(widePaneFocusLeft('focus:2', 'above-prompt')).toBe(false)
  expect(widePaneFocusLeft('v74-note', 'above-prompt')).toBe(false)
})

test('pane-draft: a second open with new text folds it under the parked draft, nothing is lost', async ($: any, on: any) => {
  const h = await openWith($, on, '第一次')
  await settleOpen(h)
  h.state.inputText = '第二次'
  h.state.kbd = 'band'
  await h.pressBand('2')
  await settleOpen(h)
  expect(h.state.inputText).toBe('')
  await h.pressBand('w')
  expect(h.state.inputText).toBe('第一次\n第二次')
  await h.close()
})

test('pane-draft: with the docked pane listed another page draws one line above, not a second copy', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  h.state.paneListed = true
  await h.$.command.run({ command: 'live-pane', args: '' })
  await h.pressBand('6')
  const boxed = walk(await h.drawBand()).filter((n: any) => n.type === 'Button' && String(n.props?.key).startsWith('tab:'))
  expect(boxed.length, 'no framed tab strip above while the pane is up').toBe(0)
  h.state.paneListed = false
  const fallback = walk(await h.drawBand()).filter((n: any) => n.type === 'Button' && String(n.props?.key).startsWith('tab:'))
  expect(fallback.length, 'a pane the host does not list: the box stays (never nothing)').toBeGreaterThan(0)
  await h.close()
})

test('pane-draft: m in the docked pane keeps a half-typed note across a band 2', async ($: any, on: any) => {
  const h = await openWith($, on, '半句')
  await settleOpen(h)
  await h.pressOn(await h.drawPane(), 'a')
  await h.pressOn(await h.drawPane(), 'm')
  const input = inputsOf(await h.drawPane())[0]
  expect(input).toBeDefined()
  await h.paneHoldInput(input.props.key, 'hello')
  h.state.kbd = 'band'
  await h.pressBand('2')
  await settleOpen(h)
  expect(inputsOf(await h.drawPane())[0]?.props.value).toBe('hello')
  await h.pressBand('w')
  expect(h.state.inputText).toBe('半句')
  await h.close()
})

test('pane-draft: a key typed while the draft is being saved is parked with it, not wiped', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand()
  await h.pressBand('w')
  h.state.inputText = '半句'
  h.state.inputCursor = 2
  h.state.kbd = 'band'
  h.state.typeOnStash = '新'
  await h.pressBand('2')
  expect(h.state.typeOnStash, 'the key landed during the save').toBe('')
  expect(h.state.inputText).toBe('')
  await settleOpen(h)
  await h.pressBand('w')
  expect(h.state.inputText).toBe('半句新')
  await h.close()
})

test('pane-draft: a key that lands just before the draft is filled back stays, and it is said', async ($: any, on: any) => {
  const h = await openWith($, on, '原草稿')
  await settleOpen(h)
  h.state.typeBeforeRestore = '新'
  await h.pressBand('w')
  expect(h.state.inputText).toContain('新')
  expect(h.state.inputText).toContain('原草稿')
  expect(h.state.toasts.some(t => t.includes('正好在打字'))).toBe(true)
  await h.close()
})

test('pane-draft: a key wiped by the emptying itself joins the parked draft and is named in a toast', async () => {
  let onEdit: any
  registerLive(((name: string, ...rest: any[]) => { if (name === 'prompt.edit') onEdit = rest[rest.length - 1] }) as never)
  const toasts: string[] = []
  const box = { text: '半句', cursor: 2 }
  const engine = { ui: { invalidate: () => {}, toast: (t: string) => { toasts.push(t) } }, prompt: { read: async () => ({ ...box }), fill: async (e: any) => {
    if (e.mode === 'replace') await onEdit(engine, { inputText: '漏' }, async () => ({})) // typed after the last read, applied before the replace
    box.text = e.mode === 'append' ? box.text + e.text : e.text
    return { isFilled: true }
  } } } as never
  expect(await stashPromptDraft(engine)).toBe(true)
  expect(toasts.some(t => t.includes('漏'))).toBe(true)
  expect(box.text).toBe('')
  await restoreParked(engine)
  expect(box.text, 'closing the pane gives the key back').toBe('半句漏')
})

test('pane-draft: the same letter typed just before and just after the emptying - the first one is kept too', async () => {
  let onEdit: any
  registerLive(((name: string, ...rest: any[]) => { if (name === 'prompt.edit') onEdit = rest[rest.length - 1] }) as never)
  const box = { text: '半句', cursor: 2 }
  const engine = { ui: { invalidate: () => {}, toast: () => {} }, prompt: { read: async () => ({ ...box }), fill: async (e: any) => {
    if (e.mode === 'append') { box.text += e.text; return { isFilled: true } }
    await onEdit(engine, { inputText: 'a' }, async () => ({})) // wiped by the replace
    box.text = e.text
    await onEdit(engine, { inputText: 'a' }, async () => ({})) // typed after it, stays in the box
    box.text += 'a'
    return { isFilled: true }
  } } } as never
  expect(await stashPromptDraft(engine)).toBe(true)
  expect(box.text).toBe('a')
  await restoreParked(engine)
  expect(box.text).toBe('a\n半句a')
})

test('pane-draft: widening a narrow open panel parks the draft before the pane takes the keyboard', async ($: any, on: any) => {
  const h = await wideHost($, on)
  await h.drawBand(120)
  await h.pressBand('w')
  await h.drawBand(120)
  await h.pressBand('2') // the narrow boxed panel, no host pane
  h.state.inputText = '窄畫面打到一半'
  h.state.inputCursor = 3
  h.state.kbd = 'input'
  await h.drawBand(120)
  await h.drawBand(209)
  await h.clock.advance(50)
  expect(h.state.inputText, 'parked').toBe('')
  await settleOpen(h)
  expect(h.state.kbd).toBe('pane')
  expect(log(h, 'exhausted').length).toBe(0)
  await h.pressBand('w')
  expect(h.state.inputText).toBe('窄畫面打到一半')
  await h.close()
})
