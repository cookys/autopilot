import { test, expect, mock } from 'claude-code/testing'
import { mountSurface, hotkeyOn, cardPos } from './dock-twin.testkit'

const walk = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = n => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])

const longCards = [
  {
    card_id: 'cstyle-1',
    title: 'Long Card 1',
    question: 'Which approach should we take for the migration?',
    background: Array.from({ length: 80 }, (_, n) => 'Background detail line ' + n).join('\n') + '\nBG-END-1',
    options: [
      { label: 'Option Alpha', detail: 'First detailed explanation', recommended: true },
      { label: 'Option Beta', detail: 'Second detailed explanation', recommended: false },
      { label: 'Option Gamma', detail: 'Third detailed explanation', recommended: false },
    ],
  },
  {
    card_id: 'cstyle-2',
    title: 'Long Card 2',
    question: 'Should we enable strict validation by default?',
    background: Array.from({ length: 40 }, (_, n) => 'Context line ' + n).join('\n') + '\nBG-END-2',
    options: [
      { label: 'Enable Strict', detail: 'Catch errors early', recommended: true },
      { label: 'Warn Only', detail: 'Log warnings without blocking', recommended: false },
      { label: 'Disable', detail: 'Skip validation', recommended: false },
    ],
  },
  {
    card_id: 'cstyle-3',
    title: 'Long Card 3',
    question: 'How should we handle legacy configs?',
    background: Array.from({ length: 20 }, (_, n) => 'Legacy note ' + n).join('\n') + '\nBG-END-3',
    options: [
      { label: 'Auto-migrate', detail: 'Convert on load', recommended: false },
      { label: 'Dual-read', detail: 'Support both formats', recommended: true },
      { label: 'Reject', detail: 'Require manual update', recommended: false },
    ],
  },
]

async function host($, on, opts: { cols?: number; rows?: number; store?: Map<string, unknown>; cards?: typeof longCards; style?: 'C' | 'D'; dock?: boolean } = {}) {
  const cols = opts.cols ?? 199
  const rows = opts.rows ?? 50
  const maxRows = Math.min(rows - 16, 34)
  const store = opts.store ?? new Map<string, unknown>()
  if (opts.style !== undefined) store.set('decide.style', opts.style)
  const cards = opts.cards ?? longCards
  const root = '/fixture/v74-cstyle'
  const now = Date.parse('2026-11-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('session.id', () => ({ value: 'v74-cstyle-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'v74-cstyle-fixture' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e) => ({
    value: {
      exitCode: e.argv.includes('decision') ? 0 : 1,
      stdout: e.argv.includes('decision') ? JSON.stringify({
        cards: cards.map(c => ({
          card: {
            card_id: c.card_id,
            title: c.title,
            question: c.question,
            background: c.background,
            options: c.options.map(o => ({ label: o.label, description: o.detail })),
            recommendation: c.options.find(o => o.recommended)?.label ?? null,
          },
        })),
      }) : '',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band
  const draw = async () => {
    if (band) await band.unmount()
    band = await mountSurface($, { dock: opts.dock === true, cols, maxRows, rows })
    return await band.drawn()
  }

  const key = async letter => {
    const tree = await draw()
    const button = await hotkeyOn(band, letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return await draw()
  }
  const openFirst = async () => {
    const tree = await draw()
    const row = walk(tree).find(n => n.type === 'Button' && /^card:0$/.test(String(n.props?.key)))
    if (row === undefined) return tree
    await band.press({ key: row.props.key })
    await clock.advance(50)
    return await draw()
  }

  await draw()
  await key('2')
  await openFirst()
  return {
    draw,
    key,
    restart: async () => {
      await band.unmount()
      band = undefined
      await $.session.end({ reason: 'exit' })
      await $.session.start({ surface: 'terminal', cwd: root })
      await clock.advance(5000)
      await $.command.run({ command: 'live-pane', args: '' })
      await draw()
      await key('2')
      await openFirst()
    },
    close: async () => { await band.unmount(); await $.session.end({ reason: 'exit' }) },
  }
}

// 01MB34RQ: what the person does (scroll, switch, pick, reload) is asked of the box (199 columns) and of the right-side Pane (209)
const TWINS = [{ tag: ' (box 199)', opts: {}, at: { component: 'AbovePrompt', requestId: 'above-prompt' } }, { tag: ' (dock)', opts: { dock: true, cols: 209 }, at: { component: 'Pane', requestId: 'autopilot-live' } }] as const

// One host() per test: hooks (mock.clock, on(...)) may only register before the first $ call,
// so the style-D and style-C passes at one size are separate tests (B120 dropped the v toggle).
test('c-style: 199x50 defaults to style D with the card header', async ($, on) => {
  // Panefix2: the default is D — the two-column head carries the count and the
  // long background scrolls in the right column (the scroll ladder names it).
  const h = await host($, on, { cols: 199, rows: 50 })
  const drawn = text(await h.draw())
  expect(cardPos(drawn)).toBe('卡 #01 / 3')
  expect(drawn, 'the scrollable D body names its unseen rows').toContain('下面還有')
  await h.close()
})

test('c-style: 120x30 defaults to style D with the card header', async ($, on) => {
  // Panefix2: 120 cols is the single-column D draw: the two-column head is off,
  // the count rides the single-card title, and the long background scrolls.
  const h = await host($, on, { cols: 120, rows: 30 })
  const drawn = text(await h.draw())
  expect(drawn).toContain('第 1 張，共 3 張')
  expect(drawn, 'the scrollable D body names its unseen rows').toContain('下面還有')
  await h.close()
})

test('c-style: 199x50 shows question, all options, recommendation, count, 1-line bg without scrolling', async ($, on) => {
  // Panewidth 1223: stored C only keeps the single-card draw at short heights
  // with the background open; at 209x50 the two-column head carries the count
  // and the right column scrolls the long background (options below the fold).
  const c = await host($, on, { cols: 199, rows: 50, style: 'C' })
  const styleC = text(await c.draw())
  expect(styleC).toContain('卡 #01 / 3')
  expect(styleC).toContain('Which approach should we take for the migration?')
  expect(styleC).toContain('背景')
  expect(styleC).toContain('下面還有')
  expect(styleC).not.toContain('BG-END-1')
  expect(styleC).not.toContain('捲卡')
  await c.close()
})

test('c-style: 120x30 shows question, all options, recommendation, count, 1-line bg without scrolling', async ($, on) => {
  // Panewidth 1223: 120 cols is the single-column draw; the 80-line
  // background scrolls and the unseen rows are named (options below the fold).
  const c = await host($, on, { cols: 120, rows: 30, style: 'C' })
  const styleC = text(await c.draw())
  expect(styleC).toContain('第 1 張，共 3 張')
  expect(styleC).toContain('Which approach should we take for the migration?')
  expect(styleC).toContain('背景')
  expect(styleC).toContain('下面還有')
  expect(styleC).not.toContain('BG-END-1')
  expect(styleC).not.toContain('捲卡')
  await c.close()
})

for (const w of TWINS) {
test('c-style: v is not a hotkey; a stored C still draws after restart' + w.tag, async ($, on) => {
  const store = new Map<string, unknown>([['decide.style', 'C']])
  const h = await host($, on, { ...w.opts, store })
  const tree = await h.draw()
  expect(cardPos(text(tree))).toBe('卡 #01 / 3')
  expect(walk(tree).some(n => n.type === 'Button' && n.props?.hotkey === 'v')).toBe(false)
  await h.restart()
  expect(cardPos(text(await h.draw()))).toBe('卡 #01 / 3')
  expect(store.get('decide.style')).toBe('C')
  await h.close()
})
}

test('c-style: e expands background with scroll, Esc returns to card', async ($, on) => {
  const h = await host($, on, { style: 'C' })
  const expanded = text(await h.key('e'))
  expect(expanded).toContain('Background detail line 0')
  expect(expanded).toContain('Esc 回到卡片')

  await $.ui.scroll({
    component: 'AbovePrompt',
    requestId: 'above-prompt',
    by: 50,
    offset: 0,
    bodyRows: 34,
    contentRows: 34,
    origin: { kind: 'person' },
  })
  const scrolled = text(await h.draw())
  expect(scrolled).toContain('上面還有')
  await h.close()
})

for (const w of TWINS) {
test('c-style: j/k switches cards and a/b/c picks option' + w.tag, async ($, on) => {
  const h = await host($, on, { ...w.opts, style: 'C' })
  const card2 = text(await h.key('j'))
  expect(cardPos(card2)).toBe('卡 #02 / 3')
  const picked = text(await h.key('b'))
  if (w.opts.dock !== true) expect(picked).toContain('卡 #02 / 3 · → b')
  else { expect(cardPos(picked)).toBe('卡 #02 / 3'); expect(picked).toContain('已選 b') }
  const card1 = text(await h.key('k'))
  expect(cardPos(card1)).toBe('卡 #01 / 3')
  await h.close()
})
}

for (const w of TWINS) {
test('dual-pane: j and k switch cards like n and p' + w.tag, async ($, on) => {
  // Panewidth 1223: 199 cols draws the two-column head (卡 #01 / 3); j/k switch cards.
  const h = await host($, on, w.opts)
  expect(cardPos(text(await h.draw()))).toBe('卡 #01 / 3')
  expect(cardPos(text(await h.key('j')))).toBe('卡 #02 / 3')
  expect(cardPos(text(await h.key('k')))).toBe('卡 #01 / 3')
  await h.close()
})
}

test('c-style: Esc focus event closes expanded background without changing card', async ($, on) => {
  const h = await host($, on, { style: 'C' })
  await h.key('j')
  const expanded = text(await h.key('e'))
  expect(expanded).toContain('Context line 0')
  expect(expanded).toContain('Esc 回到卡片')

  await $.ui.focus({ component: 'AbovePrompt', requestId: 'above-prompt', element: '', origin: { kind: 'person' } })
  const back = text(await h.draw())
  expect(back).toContain('卡 #02 / 3')
  expect(back).toContain('Should we enable strict validation by default?')
  expect(back).not.toContain('Esc 回到卡片')
  await h.close()
})

test('c-style: options and note sit at bottom of body', async ($, on) => {
  // Short backgrounds so the whole card fits the right column: background,
  // then the options, then the note, then the send row at the bottom.
  const shortCards = [
    {
      card_id: 'order-1',
      title: 'Order Card',
      question: 'Which order?',
      background: 'One-line background',
      options: [
        { label: 'First Choice', detail: '', recommended: true },
        { label: 'Second Choice', detail: '', recommended: false },
      ],
    },
  ]
  const h = await host($, on, { cols: 199, rows: 50, style: 'C', cards: shortCards })
  const t = text(await h.draw())
  const bg = t.indexOf('背景')
  const firstOpt = t.indexOf('First Choice')
  const note = t.indexOf('m 附註：')
  const send = t.indexOf('送出已選')
  expect(bg).toBeGreaterThan(0)
  expect(firstOpt).toBeGreaterThan(bg)
  expect(note).toBeGreaterThan(firstOpt)
  expect(send).toBeGreaterThan(note)
  await h.close()
})

test('c-style: 1-line background hides e expand hint and e is a no-op', async ($, on) => {
  const shortCards = [
    {
      card_id: 'short-1',
      title: 'Short Card',
      question: 'Pick one?',
      background: 'Single line background',
      options: [
        { label: 'Yes', detail: 'Do it', recommended: true },
        { label: 'No', detail: 'Skip it', recommended: false },
      ],
    },
  ]
  const h = await host($, on, { cards: shortCards, style: 'C' })
  const styleC = text(await h.draw())
  expect(styleC).toContain('Single line background')
  expect(styleC).not.toContain('Single line background  · e 展開')
  const afterE = text(await h.key('e'))
  expect(afterE).not.toContain('Esc 回到卡片')
  expect(afterE).toContain('Pick one?')
  await h.close()
})
