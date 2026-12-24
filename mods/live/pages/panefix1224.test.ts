// mods/live/pages/panefix1224.test.ts — 決策頁 panefix1224: the frame never outdraws its window,
// the width>=160 keys and hints say only what really answers, the withdrawn-card guard, the 80-col
// hint and the PgDn walk. Every case measures what is really drawn (the mounted tree or the
// page's rendered rows), the same way panekeys1223.test.ts drives the host.
import { test, expect, mock } from 'claude-code/testing'
import { routeKey } from './keys'

const walk = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])
const nodeText = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(nodeText).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : (n?.children ?? []).map(nodeText).join('')

async function host($: any, on: any, cards: number, firstBgLines: number, geo: { cols: number; rows: number; maxRows: number } = { cols: 200, rows: 30, maxRows: 30 }, bgWide = false) {
  const root = '/fixture/panefix1224'
  const now = Date.parse('2026-12-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  // the card list the mocked decision feed serves; a test mutates it to withdraw a card
  const state = { cards: Array.from({ length: cards }, (_, i) => i), runs: [] as string[] }
  // Panefix2 B: wide background lines end in an END-n marker, so a PgDn walk can assert every
  // line's TAIL was on screen — the top window's last row loses its right half under the
  // unseen-count hint when the page step is a whole window. Each line is one drawn row, padded
  // so its marker sits in the covered right-edge band (see bgLine).
  const bgLine = (n: number) => {
    if (n === 0) return 'Background line 0 END-0'
    // one drawn row per line, padded so the END-n tag sits past the unseen-count hint's keepW
    // (76-cell rows at 80 cols, 100-cell rows at 120): a whole-window PgDn step from the top
    // loses the covered row's tag for good
    const w = geo.cols >= 100 ? 86 : 60
    const head = 'Background line ' + n + ' '
    const tag = ' END-' + n
    return head + 'x'.repeat(Math.max(8, w - head.length - tag.length)) + tag
  }
  const cardBody = (i: number, bgLines: number) => ({ card: { card_id: 'pf-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), background: i === 0 ? Array.from({ length: bgLines }, (_, n) => bgWide ? bgLine(n) : 'Background line ' + n).join('\n') + '\nMOUNTED-END' : 'Short background', options: [{ label: 'Option A', description: 'Option detail' }, { label: 'Option B', description: '' }], recommendation: 'Option A' } })
  on('env.get', (_, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e: any) => { if (e.path.endsWith('/.git/HEAD')) return { value: 'ref: refs/heads/main\n' }; throw new Error('ENOENT') })
  // the bundled scripts exist (the send path checks open-decision.js before it runs it)
  on('fs.exists', (_, e: any) => ({ value: typeof e.path === 'string' && e.path.includes('/scripts/') }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'panefix-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'panefix-fixture' }))
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('process.run', (_, e: any) => {
    state.runs.push((e.argv ?? []).join(' '))
    if ((e.argv ?? []).some((arg: string) => arg.endsWith('decision-claim.js'))) {
      return { value: { exitCode: 0, stdout: '{"ok":true,"answer_id":null,"reason":null}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv.includes('decision')) {
      const ids = state.cards
      return { value: { exitCode: ids.length > 0 ? 0 : 1, stdout: ids.length > 0 ? JSON.stringify({ cards: ids.map(i => cardBody(i, firstBgLines)) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    // every other call (open-decision close, the model-prompt post, the summary publish) succeeds
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  // undomin5-1224: the send's model line has somewhere to land — a host without prompt.submit refuses the post and the
  // answer rolls back whole (nothing counts as sent that never reached the prompt), so the fake host carries one.
  on('prompt.submit', (_, e: any) => ({ text: e.text }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })
  let band: any
  const g = { ...geo }
  const draw = async () => {
    if (band) await band.unmount()
    band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: g.cols, maxRows: g.maxRows }, viewport: { columns: g.cols, rows: g.rows, isFullscreen: true } })
    return await band.drawn()
  }
  const setGeo = (cols: number, maxRows = g.maxRows, rows = g.rows) => { g.cols = cols; g.maxRows = maxRows; g.rows = rows }
  const scroll = async (by: number, bodyRows: number | null = 10) => {
    const before = text(await draw())
    await $.ui.scroll({ component: 'AbovePrompt', requestId: 'above-prompt', by, offset: 0, ...(bodyRows === null ? {} : { bodyRows }), contentRows: 10, origin: { kind: 'person' } })
    await clock.advance(500)
    return { before, after: text(await draw()) }
  }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = walk(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return text(await draw())
  }
  const pressSubmit = async () => {
    const tree = await draw()
    const button = walk(tree).find((n: any) => n.type === 'Button' && nodeText(n).includes('送出已選'))
    expect(button !== undefined, 'the send row button is drawn').toBe(true)
    await band.press({ key: button.props.key })
    await clock.advance(50)
    return text(await draw())
  }
  await draw()
  await key('2')
  return { draw, scroll, key, pressSubmit, setGeo, state, clock, close: async () => { if (band) await band.unmount(); await $.session.end({ reason: 'exit' }) } }
}

// ---- #3 the frame never outdraws the window ----
test('panefix1224: the decide box fits the window at 59..200 columns; at 80 it is exactly 80', async ($: any, on: any) => {
  const h = await host($, on, 3, 2)
  for (const cols of [59, 80, 83, 100, 103, 104, 160, 200]) {
    h.setGeo(cols)
    const tree = await h.draw()
    const widths = walk(tree)
      .filter((n: any) => n.type === 'Box' && n.props?.height === 1 && typeof n.props?.width === 'number')
      .map((n: any) => n.props.width as number)
    expect(widths.length > 0, cols + ' draws fixed-height rows').toBe(true)
    for (const w of widths) expect(w, 'row width at cols ' + cols).toBeLessThanOrEqual(cols)
    if (cols === 80) expect(widths, 'at 80 the box is exactly 80 wide').toContain(80)
  }
  await h.close()
})

// ---- #1 e opens the card at width>=160 with only 5..7 rows, and a then picks ----
test('panefix1224: 200 cols x 6 rows x 3 cards — e opens the card and a picks', async ($: any, on: any) => {
  const h = await host($, on, 3, 2, { cols: 200, rows: 30, maxRows: 6 })
  const list = text(await h.draw())
  expect(list).toContain('‣ 01 Card 1') // the list layer is the first draw (6 rows < 8)
  expect(list).not.toContain('第 1 張，共 3 張')
  await h.key('e')
  const expanded = text(await h.draw())
  expect(expanded, 'e opens the single-column card').toContain('第 1 張，共 3 張')
  const picked = await h.key('a')
  expect(picked, 'a answers the open card: the ready count on the send row turns 1').toContain('送出已選 1 張')
  await h.close()
})

// ---- #2 the withdrawn-card guard ----
test('panefix1224: 200 cols, the cursor card withdrawn — a and send do nothing until a card is picked', async ($: any, on: any) => {
  const h = await host($, on, 4, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 4')
  await h.key('j') // the cursor stands on card 2
  expect(text(await h.draw())).toContain('卡 #02 / 4')
  // card 2 is withdrawn from the feed
  h.state.cards = [0, 2, 3]
  await h.clock.advance(32000) // ticks every 5 s; the decide feed re-fetches once its own 30 s TTL is past
  const after = text(await h.draw())
  expect(after, 'the page names the withdrawal').toContain('原卡已撤回')
  const picked = await h.key('a')
  expect(picked, 'a is dead while the guard holds: no answer mark on the neighbour').not.toContain('→ a')
  expect(picked, 'the guard still names itself').toContain('原卡已撤回')
  const sent = await h.pressSubmit()
  expect(sent, 'the send row answers nothing').not.toContain('已送出')
  expect(sent, 'the guard survives a dead key').toContain('原卡已撤回')
  // one step to another card lifts the guard immediately
  const moved = await h.key('j')
  expect(moved, 'the banner is gone after the user picks a card').not.toContain('原卡已撤回')
  const picked2 = await h.key('a')
  expect(picked2, 'a works again on the card the user chose').toContain('→ a')
  await h.close()
})

// ---- #4 the 80-col bottom hint is not blank ----
test('panefix1224: 80 cols expanded — the bottom border still carries the back-to-list hint', async ($: any, on: any) => {
  const h = await host($, on, 6, 2, { cols: 80, rows: 30, maxRows: 30 })
  await h.key('e')
  const expanded = text(await h.draw())
  expect(expanded).toContain('第 1 張，共 6 張')
  expect(expanded, 'the shortest hint fits again at 80').toContain('l 回清單')
  await h.close()
})

// ---- #5 no 「回清單」 once the draw is two-column ----
test('panefix1224: expanded at 120 then widened to 200 — no back-to-list hint nor button', async ($: any, on: any) => {
  const h = await host($, on, 6, 2, { cols: 120, rows: 30, maxRows: 30 })
  await h.key('e')
  const narrow = text(await h.draw())
  expect(narrow, 'single-column expanded: the guard is the hint').toContain('l 回清單')
  h.setGeo(200)
  const wide = text(await h.draw())
  expect(wide, 'the two-column draw shows the grid').toContain('│')
  expect(wide, 'no list layer to go back to: neither hint nor button').not.toContain('回清單')
  await h.close()
})

// ---- #6 one card at 200 cols: the arrow scrolls the body ----
test('panefix1224: 200 cols with a lone long card — ↓ scrolls the body, never walks cards', async ($: any, on: any) => {
  const h = await host($, on, 1, 30)
  const before = text(await h.draw()).replace(/\d+ 秒前更新/, '')
  const { after } = await h.scroll(1)
  expect(after.replace(/\d+ 秒前更新/, '')).not.toBe(before)
  expect(after, 'still the lone card\'s detail').toContain('卡 #01/1') // still the same card's detail
  await h.close()
})

// ---- #7 PgDn walks every window of a long body ----
test('panefix1224: 30 background lines at 14 rows — repeated PgDn shows every line', async ($: any, on: any) => {
  const h = await host($, on, 1, 30, { cols: 120, rows: 30, maxRows: 14 })
  let seen = text(await h.draw())
  for (let i = 0; i < 12; i++) seen += '\n' + (await h.scroll(10)).after
  for (let n = 0; n < 30; n++) expect(seen, 'line ' + n + ' was on screen at some step').toContain('Background line ' + n)
  expect(seen).toContain('MOUNTED-END')
  await h.close()
})

// ---- #6 (keys) the two-column arrow judgment: at least two cards, never the wide band ----
test('panefix1224: at 160 cols the arrows walk only with 2+ cards and only outside the wide band', () => {
  const base = { page: 'decide', paneFocus: true, focusedButton: false, textMode: false, maxRows: 20, cols: 160 }
  expect(routeKey('ArrowDown', { ...base, cardCount: 2 })).toEqual({ kind: 'move', by: 1 }) // the box: arrows walk the cards
  expect(routeKey('ArrowDown', { ...base, cardCount: 2, wide: true })).toEqual({ kind: 'scroll', by: 1, page: false }) // the wide band scrolls
  expect(routeKey('ArrowDown', { ...base, cardCount: 1 })).toEqual({ kind: 'scroll', by: 1, page: false }) // a lone card scrolls its body
  expect(routeKey('ArrowUp', { ...base, cardCount: 1, wide: true })).toEqual({ kind: 'scroll', by: -1, page: false })
})

// ---- #8 (Panefix2 A) a card the user sent themselves is not a withdrawal: no guard ----
test('panefix1224: 200 cols, the cursor card sent by the user — no withdrawn banner, the next card answers', async ($: any, on: any) => {
  const h = await host($, on, 4, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 4')
  const picked = await h.key('a')
  expect(picked, 'a answers the card under the cursor').toContain('→ a')
  await h.pressSubmit() // the send row: hold + the undo window, then the answer goes out
  await h.clock.advance(12_000) // the undo window (10 s) ends; the tick sends
  // the feed drops the sent card on its next fetch; the cursor falls to the neighbour
  h.state.cards = [1, 2, 3]
  await h.clock.advance(32_000) // the decide feed re-fetches once its own 30 s TTL is past
  const after = text(await h.draw())
  expect(after, 'no withdrawn banner for a card the user sent themselves').not.toContain('原卡已撤回')
  expect(after, 'the page only says the previous card was sent').toContain('上一張已送出')
  expect(after, 'the sent card left the list').not.toContain('Card 1')
  const picked2 = await h.key('a')
  expect(picked2, 'a is live: the neighbour the cursor fell on answers').toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  h.state.cards = [2, 3]
  await h.clock.advance(32_000)
  expect(text(await h.draw()), 'the second card the user answered left the list').not.toContain('Card 2')
  await h.close()
})

// ---- #9 (Panefix2 A) a withdrawal keeps the guard, and e opens the card = picked ----
test('panefix1224: 200 cols, the cursor card withdrawn — e lifts the guard', async ($: any, on: any) => {
  const h = await host($, on, 4, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 4')
  h.state.cards = [1, 2, 3] // the cursor card is withdrawn from the feed
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'the page names the withdrawal').toContain('原卡已撤回')
  const picked = await h.key('a')
  expect(picked, 'a is dead while the guard holds').not.toContain('→ a')
  await h.key('e') // opening the card counts as choosing it
  const lifted = text(await h.draw())
  expect(lifted, 'the banner is gone once e picked the card').not.toContain('原卡已撤回')
  const picked2 = await h.key('a')
  expect(picked2, 'a answers the card e opened').toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  h.state.cards = [2, 3]
  await h.clock.advance(32_000)
  expect(text(await h.draw()), 'Enter sent the card e opened').not.toContain('Card 2')
  await h.close()
})

// ---- #10 (Panefix2 C) two cards, one withdrawn: the guard holds before the remaining card ----
test('panefix1224: 200 cols, two cards one withdrawn — a and Enter stay dead until e', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 2')
  h.state.cards = [1] // the cursor card is withdrawn; one card remains
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'the page names the withdrawal').toContain('原卡已撤回')
  const picked = await h.key('a')
  expect(picked, 'a does not answer the remaining card the user never chose').not.toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the remaining card was not sent while the guard held').toContain('Card 2')
  await h.key('e') // the one lift
  const picked2 = await h.key('a')
  expect(picked2, 'a answers the remaining card once e picked it').toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000) // the undo window ends; the tick sends the answer
  expect(text(await h.draw()), 'the remaining card was sent after the lift').toContain('已送出')
  await h.close()
})

// ---- #11 (Panefix2 C) two cards, one sent by the user: the remaining card answers right away ----
test('panefix1224: 200 cols, two cards one sent by the user — no guard on the remaining card', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 2')
  await h.key('a')
  await h.pressSubmit() // the user answers the cursor card themselves
  await h.clock.advance(12_000)
  h.state.cards = [1]
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'no withdrawn banner for a self-sent card').not.toContain('原卡已撤回')
  expect(after, 'the page says the previous card was sent, not withdrawn').toContain('上一張已送出')
  const picked = await h.key('a')
  expect(picked, 'a answers the remaining card without a lift').toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the remaining card was sent without a lift').toContain('已送出')
  await h.close()
})

// ---- #12 (Panefix2 B) PgDn from the top must surface the tail of every line ----
const pgdnWalk = async (cols: number, $: any, on: any) => {
  const h = await host($, on, 1, 24, { cols, rows: 30, maxRows: 14 }, true)
  await h.key('e') // open the lone card's detail
  let seen = text(await h.draw())
  let prev = ''
  for (let i = 0; i < 40; i++) {
    const { after } = await h.scroll(14, 14) // a PgDn: a whole page
    if (after === prev) break // the bottom clamps
    prev = after
    seen += '\n' + after
  }
  for (let n = 0; n < 24; n++) expect(seen, cols + ' cols: the tail of line ' + n + ' was on screen').toContain('END-' + n)
  expect(seen, cols + ' cols: the body end was reached').toContain('MOUNTED-END')
  await h.close()
}
test('panefix1224: 80 cols x 14 rows — PgDn shows the tail of every background line', async ($: any, on: any) => pgdnWalk(80, $, on))
test('panefix1224: 120 cols x 14 rows — PgDn shows the tail of every background line', async ($: any, on: any) => pgdnWalk(120, $, on))

// ---- #13 (Panefix2 C) 120 cols expanded: the bottom hint names the scroll keys ----
test('panefix1224: 120 cols expanded — the hint keeps ↑↓ and PgUp/PgDn', async ($: any, on: any) => {
  const h = await host($, on, 3, 2, { cols: 120, rows: 30, maxRows: 30 })
  await h.key('e')
  const expanded = text(await h.draw())
  expect(expanded, 'still the back-to-list rung').toContain('l 回清單')
  expect(expanded, 'the scroll keys survive the narrow border').toContain('PgUp/PgDn')
  expect(expanded, 'the arrow keys survive the narrow border').toContain('↑↓')
  await h.close()
})

// ---- #14 (Panefix2 C) a lone card: the hint never promises j/k ----
test('panefix1224: 200 cols with a lone card — the hint has no j/k', async ($: any, on: any) => {
  const h = await host($, on, 1, 30, { cols: 200, rows: 30, maxRows: 30 })
  const drawn = text(await h.draw())
  expect(drawn).toContain('卡 #01/1')
  expect(drawn, 'one card: nothing to walk, the hint drops j/k').not.toContain('j/k')
  await h.close()
})

// ---- #15 (Panefix3) a narrow window is never two-column: the lone remaining card is guarded too ----
// 80/120 cols never meet decideTwoColumnNav's width, so the old judgment left a 2-card draw that
// lost one unguarded — a/Enter answered the remaining card the user never chose.
const loneGuardNarrow = async (cols: number, $: any, on: any) => {
  const h = await host($, on, 2, 2, { cols, rows: 30, maxRows: 30 })
  expect(text(await h.draw()), 'both cards are listed').toContain('Card 1')
  h.state.cards = [1] // the cursor card is withdrawn; one card remains
  await h.clock.advance(32_000) // ticks every 5 s; the decide feed re-fetches once its own 30 s TTL is past
  const after = text(await h.draw())
  expect(after, 'the guard names the withdrawal').toContain('原卡已撤回')
  expect(after, 'the banner says how to leave the dead state').toContain('按 e 繼續')
  expect(after, 'the hint does not promise the blocked Enter send').not.toContain('Enter 送出')
  expect(after, 'the hint does not promise the blocked option keys').not.toContain('選項')
  const picked = await h.key('a')
  expect(picked, 'a does not answer the remaining card the user never chose').not.toContain('Option A →')
  const sent = await h.pressSubmit()
  expect(sent, 'Enter sends nothing while the guard holds').not.toContain('已送出')
  await h.key('e') // the one lift
  const picked2 = await h.key('a')
  expect(picked2, 'a answers the card on screen once e picked it').toContain('Option A →')
  await h.pressSubmit()
  await h.clock.advance(12_000) // the undo window ends; the tick sends the answer
  expect(text(await h.draw()), 'the card on screen was sent after the lift').toContain('已送出')
  await h.close()
}
test('panefix1224: 80 cols, two cards one withdrawn — guarded, banner and hint name e', async ($: any, on: any) => loneGuardNarrow(80, $, on))
test('panefix1224: 120 cols, two cards one withdrawn — guarded, banner and hint name e', async ($: any, on: any) => loneGuardNarrow(120, $, on))

// ---- #16 (Panefix3) 200 cols, two cards one withdrawn: the lone banner names e too ----
test('panefix1224: 200 cols, two cards one withdrawn — the lone banner names e', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 2')
  h.state.cards = [1]
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'the lone banner names the e lift').toContain('按 e 繼續')
  expect(after, 'the lone hint drops the blocked keys too').not.toContain('Enter 送出')
  await h.close()
})

// ---- #17 (Panefix3) two cards remaining keep the original texts and behavior ----
test('panefix1224: 200 cols, three cards one withdrawn — two remain: the original texts stay', async ($: any, on: any) => {
  const h = await host($, on, 3, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 3')
  h.state.cards = [1, 2] // the cursor card is withdrawn; two remain
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'the original banner asks for a pick').toContain('請先選卡')
  expect(after, 'no lone-card banner while two cards remain').not.toContain('按 e 繼續')
  const picked = await h.key('a')
  expect(picked, 'a is dead while the guard holds').not.toContain('→ a')
  const moved = await h.key('j')
  expect(moved, 'a move lifts the guard as before').not.toContain('原卡已撤回')
  const picked2 = await h.key('a')
  expect(picked2, 'a answers the card the user chose').toContain('→ a')
  await h.close()
})
