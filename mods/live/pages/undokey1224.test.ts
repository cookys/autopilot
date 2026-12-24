// mods/live/pages/undokey1224.test.ts — 決策頁 undokey1224: the send row's 「N 秒後送出，按 u 收回」
// promise is real — pressing u inside the 10 s window takes the answer back — the withdrawn-card
// guard is only set while the user is LOOKING at the decide page, and e under the guard only lifts
// the guard instead of also opening the background. Every case measures what is really drawn (the
// mounted tree), the same way panefix1224.test.ts drives the host.
import { test, expect, mock } from 'claude-code/testing'
import { decidePage, decideReduce, NO_NAV } from './decide'
import type { DecideNav } from './decide'
import { makeT } from '../i18n'
import { newScroll } from '../scrollmath'

const t = makeT('zh-TW')
const nowMs = 1794200000000

const walk =(n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const text = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : text(n?.children ?? [])
const nodeText = (n: any): string => typeof n === 'string' ? n : Array.isArray(n) ? n.map(nodeText).join('') : n?.props?.width === 0 || n?.props?.height === 0 ? '' : (n?.children ?? []).map(nodeText).join('')

// The one store of the held answers is the main line's: `decide.pending` holds the frozen jobs as one JSON list (register.ts mirrorPending). These two read and seed it.
const stored = (h: any): Record<string, any> => Object.fromEntries((JSON.parse((h.state.store.get('decide.pending') as string | undefined) ?? '[]') as any[]).map(j => [j.id, j]))
const storedJob = (id: string, n: number, pick: number, until: number): string => {
  const options = [{ label: 'Option A', description: 'Option detail' }, { label: 'Option B', description: '' }]
  const card = { id, title: 'Card ' + n, question: 'Question ' + n, background: null, options, recommendation: 'Option A', why: null }
  return JSON.stringify([{ id, seq: 1, title: card.title, card, answer: { option: options[pick].label }, entry: 'page', correction: false, until, stage: 'holding' }])
}

async function host($: any, on: any, cards: number, firstBgLines: number, geo: { cols: number; rows: number; maxRows: number } = { cols: 200, rows: 30, maxRows: 30 }, bgWide = false, allBg = false, opts: { ids?: string[]; liveWorld?: boolean; seedStore?: Record<string, unknown>; decisionFail?: boolean } = {}) {
  const root = '/fixture/undokey1224'
  const now = Date.parse('2026-12-01T00:00:00Z')
  const clock = mock.clock(on, { now })
  // the card list the mocked decision feed serves; a test mutates it to withdraw a card
  const state = {
    cards: Array.from({ length: cards }, (_, i) => i),
    runs: [] as string[],
    submits: [] as string[],
    toasts: [] as string[],
    store: new Map<string, unknown>(Object.entries(opts.seedStore ?? {})),
    decisionFail: opts.decisionFail === true,
    claimFails: false,
    claimHang: false,
    claimGate: null as null | Promise<void>,
    claim: null as null | { ok: boolean; answer_id?: string | null; reason?: string | null; answered?: { option?: string } | null; exitCode?: number },
    // per-card claim replies (card id -> reply): a card the courier rejects as already answered while another card's claim settles ok
    claimById: {} as Record<string, { ok: boolean; answer_id?: string | null; reason?: string | null; answered?: { option?: string } | null } | null>,
    query: null as null | { ok: boolean; answered?: { option?: string } | null },
    queryRc: 0, // the --query process exit code (rule 1: non-zero proves nothing)
    queryHang: false, // the --query run never settles until queryGate resolves (rule 10: a slow lookup)
    queryGate: null as null | Promise<void>,
    setGate: null as null | Promise<void>, // every store.set waits on this before it lands (rule 3: one queue over the pending store)
  }
  const bgLine = (n: number) => {
    if (n === 0) return 'Background line 0 END-0'
    const w = geo.cols >= 100 ? 86 : 60
    const head = 'Background line ' + n + ' '
    const tag = ' END-' + n
    return head + 'x'.repeat(Math.max(8, w - head.length - tag.length)) + tag
  }
  const cardBody = (i: number, bgLines: number) => ({ card: { card_id: opts.ids?.[i] ?? 'pf-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), background: i === 0 || allBg ? Array.from({ length: bgLines }, (_, n) => bgWide ? bgLine(n) : 'Background line ' + n).join('\n') + '\nMOUNTED-END' : 'Short background', options: [{ label: 'Option A', description: 'Option detail' }, { label: 'Option B', description: '' }], recommendation: 'Option A' } })
  const ah = root + '/.autopilot'
  const liveBase = root + '/live'
  const files: Record<string, string> = { [root + '/.git/HEAD']: 'ref: refs/heads/main\n' }
  if (opts.liveWorld) {
    files[ah + '/live-pointer.json'] = JSON.stringify({ schema: 'autopilot.live-pointer/1', live_base: liveBase, autopilot_home: ah, written_at: new Date(now).toISOString() })
    const KEY = 'a1b2c3d4e5f60718'
    files[ah + '/session-mode/undokey-fixture.json'] = JSON.stringify({ session_id: 'undokey-fixture', level: 'l5', project_key: KEY, root_run_id: 'root', expires_at: '2027-01-01T00:00:00.000Z' })
    files[liveBase + '/runs/' + KEY + '--root.json'] = JSON.stringify({ schema: 'autopilot.runs-live/1', scope: { project_key: KEY, repo_identity: 'git-common-dir:' + root + '/.git', root_run_id: 'root' }, published_at: new Date(now).toISOString(), observed_at: new Date(now).toISOString(), valid_for_s: 600, writer: 'test', runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 }, sessions: {} })
  }
  on('env.get', (_, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_STATE_DIR' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e: any) => {
    const text = files[e.path]
    if (text !== undefined) return { value: text }
    throw new Error('ENOENT ' + e.path)
  })
  on('fs.exists', (_, e: any) => ({ value: files[e.path] !== undefined || (typeof e.path === 'string' && e.path.includes('/scripts/')) }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'undokey-fixture' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'undokey-fixture' }))
  on('command.register', (_, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', (_, e: any) => { state.toasts.push(String(e?.text ?? e?.message ?? '')); return { value: undefined } })
  on('ui.focus', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.close', () => ({ value: undefined }))
  on('store.get', (_, e: any) => ({ value: state.store.get(e.key) }))
  on('store.set', (_, e: any) => {
    const put = () => { state.store.set(e.key, e.value); return { value: undefined } }
    return state.setGate === null ? put() : state.setGate.then(put) // gated: a write lands only when the test releases it (rule 3)
  })
  on('process.run', (_, e: any) => {
    state.runs.push((e.argv ?? []).join(' '))
    if (e.argv.some((x: string) => x.endsWith('scripts/decision-claim.js'))) {
      if (e.argv.includes('--query')) {
        const queryReply = () => ({ value: { exitCode: state.queryRc, stdout: state.queryRc === 0 ? JSON.stringify(state.query ?? { ok: true, answered: null }) : 'not json', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
        if (state.queryHang) return new Promise(() => undefined)
        return state.queryGate === null ? queryReply() : state.queryGate.then(queryReply)
      }
      const claimReply = () => {
        const idAt = (e.argv as string[]).findIndex(x => String(x).endsWith('decision-claim.js'))
        const per = idAt >= 0 ? state.claimById[String(e.argv[idAt + 1] ?? '')] : undefined
        const c = per !== undefined ? per : state.claim
        if (c !== null && c !== undefined) {
          return { value: { exitCode: c.exitCode ?? 0, stdout: JSON.stringify(c), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
        }
        // the courier claim runs when the send goes out (PM 2026-12-23), not at the press: a host with no courier answers ok with no id, so the sent mark stays.
        // state.claimFails = true makes the registration fail after the send: the card is taken back to not sent (undokey1224 必修3/4).
        const rc = state.claimFails === true ? 1 : 0
        return { value: { exitCode: rc, stdout: JSON.stringify({ ok: rc === 0, answer_id: null, reason: rc === 0 ? null : 'claim failed' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      if (state.claimHang) return new Promise(() => undefined)
      return state.claimGate === null ? claimReply() : state.claimGate.then(claimReply)
    }
    if (e.argv.includes('decision')) {
      if (state.decisionFail) return { value: { exitCode: 1, stdout: '', stderr: 'feed down', isStdoutTruncated: false, isStderrTruncated: false } }
      const ids = state.cards
      // an empty list is a SUCCESSFUL fetch that found no cards: the pane must drop them from its list (rule 1's off-list path needs the card really gone)
      return { value: { exitCode: 0, stdout: JSON.stringify({ cards: ids.map(i => cardBody(i, firstBgLines)) }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  on('prompt.submit', (_, e: any) => { state.submits.push(e.text); return { text: e.text } })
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
  const unmount = async () => { if (band) { await band.unmount(); band = undefined } }
  const setGeo = (cols: number, maxRows = g.maxRows, rows = g.rows) => { g.cols = cols; g.maxRows = maxRows; g.rows = rows }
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
  return { draw, key, pressSubmit, setGeo, unmount, state, clock, close: async () => { if (band) await band.unmount(); band = undefined; await $.session.end({ reason: 'exit' }) } }
}

// ---- #1 the send row's u really takes the answer back ----
// 2 cards, pick a, Enter (the send row) — the page says 「10 秒後送出，按 u 收回」 with 10 s to recall.
// Pressing u inside the window must leave the answer unsent and the card answerable again.
const undoRepro = async (cols: number, cards: number, $: any, on: any) => {
  const h = await host($, on, cards, 2, { cols, rows: 30, maxRows: 30 })
  await h.key('e') // 80/120 draw the list layer first: e opens the card (a no-op in the 200-col two-column draw)
  const picked = await h.key('a')
  expect(picked, 'a answers the card under the cursor: the send row counts it').toContain('送出已選 1 張')
  const sent = await h.pressSubmit()
  expect(sent, 'the page names the undo window with the seconds left').toContain('10 秒後送出，按 u 收回')
  await h.key('u') // inside the 10 s window
  await h.clock.advance(12_000) // the window (10 s) ends; the tick would send
  const after = text(await h.draw())
  expect(after, 'u took the answer back: nothing was sent').not.toContain('已送出')
  expect(after, 'the card left the undo window').not.toContain('送出中')
  await h.pressSubmit() // the card answers again
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the answered card was sent after the take-back').toContain('已送出')
  await h.close()
}
test('undokey1224: 200 cols, 2 cards — u inside the window takes the answer back', async ($: any, on: any) => undoRepro(200, 2, $, on))
test('undokey1224: 120 cols, 2 cards — u inside the window takes the answer back', async ($: any, on: any) => undoRepro(120, 2, $, on))
test('undokey1224: 80 cols, 2 cards — u inside the window takes the answer back', async ($: any, on: any) => undoRepro(80, 2, $, on))
test('undokey1224: 200 cols, 1 card — u inside the window takes the answer back', async ($: any, on: any) => undoRepro(200, 1, $, on))

// ---- #1c 必修3: the real pending page counts the window down, and a card whose send was taken back reads 這張還沒送出 and is answerable again ----
test('undokey1224: 200 cols, 2 cards — the page counts the window down; a taken-back card reads 這張還沒送出', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  await h.key('a')
  await h.pressSubmit()
  expect(await h.draw().then(text), 'the countdown on the card under the cursor').toContain('10 秒後送出，按 u 收回')
  h.state.claimFails = true
  await h.clock.advance(12_000) // the window ends; the registration fails: the send is taken back
  const after = text(await h.draw())
  expect(after, 'the taken-back card reads 還沒送出 on the page').toContain('這張還沒送出')
  expect(after, 'it does not read sent').not.toContain('已送出')
  const picked = await h.key('a')
  expect(picked, 'the card is answerable again').toContain('→ a')
  h.state.claimFails = false
  await h.pressSubmit()
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the card can be sent again').toContain('已送出')
  await h.close()
})

// ---- #1b the cursor moved after the send: u still takes the held card back ----
test('undokey1224: 200 cols, 2 cards — u takes back the held card after the cursor moved on', async ($: any, on: any) => {  const h = await host($, on, 2, 2)
  const picked = await h.key('a')
  expect(picked, 'a answers the first card').toContain('→ a')
  await h.pressSubmit() // card 1 enters its undo window
  await h.key('j') // the cursor walks to card 2
  await h.key('u') // takes card 1 back, not the card under the cursor
  await h.clock.advance(12_000)
  const after = text(await h.draw())
  expect(after, 'card 1 was not sent: the window was undone').not.toContain('已送出')
  expect(after, 'no card sits in a window any more').not.toContain('送出中')
  expect(h.state.submits, 'nothing was posted: the answer was taken back').toEqual([])
  await h.close()
})

// ---- #2 a withdrawal while the user is on another page sets no guard ----
test('undokey1224: 200 cols, the card withdrawn while 現況 is open — the first decide open answers', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  await h.key('1') // the 現況 page; the decide page is never opened
  h.state.cards = [1] // the cursor card is withdrawn from the feed
  await h.clock.advance(32_000) // ticks every 5 s; the decide feed re-fetches once its own 30 s TTL is past
  await h.key('2') // the first look at 待決
  const first = text(await h.draw())
  expect(first, 'no guard for a withdrawal the user never saw').not.toContain('原卡已撤回')
  const picked = await h.key('a')
  expect(picked, 'a answers the remaining card right away').toContain('→ a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the remaining card was sent').toContain('已送出')
  await h.close()
})

// ---- #2 control: the same withdrawal on the decide page still guards ----
test('undokey1224: 200 cols, the card withdrawn on the decide page — the guard holds', async ($: any, on: any) => {
  const h = await host($, on, 2, 2)
  expect(text(await h.draw())).toContain('卡 #01 / 2') // the decide page is on screen
  h.state.cards = [1]
  await h.clock.advance(32_000)
  const after = text(await h.draw())
  expect(after, 'the page names the withdrawal').toContain('原卡已撤回')
  const picked = await h.key('a')
  expect(picked, 'a is dead while the guard holds').not.toContain('→ a')
  await h.key('e') // the lift
  const picked2 = await h.key('a')
  expect(picked2, 'a answers once e picked the card').toContain('→ a')
  await h.close()
})

// ---- #3 e under the guard only lifts: no jump into the background-only draw ----
test('undokey1224: 120 cols, guarded card with a long background — e lifts and the card stays answerable', async ($: any, on: any) => {
  const h = await host($, on, 2, 24, { cols: 120, rows: 30, maxRows: 30 }, false, true) // both cards carry 24 background lines
  await h.key('e') // open the card view (the list layer draws first at 120)
  expect(text(await h.draw()), 'the card view is open').toContain('第 1 張，共 2 張')
  h.state.cards = [1] // the cursor card is withdrawn; the lone-left guard holds over the remaining card
  await h.clock.advance(32_000)
  const guarded = text(await h.draw())
  expect(guarded, 'the guard names the withdrawal').toContain('原卡已撤回')
  await h.key('e') // the lift — and nothing else
  const lifted = text(await h.draw())
  expect(lifted, 'the guard is gone').not.toContain('原卡已撤回')
  expect(lifted, 'the card view is still on screen (the bg-only draw has no send row)').toContain('送出已選')
  await h.key('a') // answers without a second e
  await h.pressSubmit()
  await h.clock.advance(12_000)
  expect(h.state.submits.some(s => s.includes('Question 2')), 'the card answered and sent without a second e').toBe(true)
  await h.close()
})

// ---- #3 (reducer) e under the guard only lifts: the background never opens ----
// The mounted flow re-opens the card from the list layer (clearCardLayer resets the view), so the
// guard-visible expand state is pinned here directly: card view open (compactExpanded), the guard
// flag on, a multi-line background — e must lift and nothing else.
test('undokey1224: reducer — e under the guard does not expand the background', () => {
  const cards = [{ id: 'pf-1', title: 'Card 2', question: 'Question 2', background: 'bg 1\nbg 2\nbg 3', options: [{ label: 'Option A', detail: '', recommended: true }, { label: 'Option B', detail: '', recommended: false }] }]
  const ctx = { live: null, console: null, size: { cols: 120, rows: 30 }, t, nowMs, v74: { decide: cards, awaiting: [], pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } } } as never
  const nav = { ...NO_NAV, compactExpanded: true, cursor: 0, anchorGone: true } as DecideNav
  const r = decideReduce(nav, { kind: 'expand' }, ctx, nowMs)
  expect(r.nav.bgOpen, 'e under the guard does not expand the background').not.toBe(true)
  expect(r.nav.compactExpanded, 'the card view stays open').toBe(true)
})

// ---- #4 two quick sends: u takes the LATER one back first ----
// 3 cards, card 1 and card 2 sent 2 s apart, the cursor resting on card 3. The first u must take
// card 2 (the later send) back while card 1's window keeps running; the second u takes card 1.
// The band draws the countdown on the cursor card only, so with the cursor parked on
// card 3 nothing on screen names a card — the take-back goes to the most recent send.
const twoSends = async ($: any, on: any) => {
  const h = await host($, on, 3, 2)
  await h.key('a') // card 1 answered
  await h.pressSubmit() // card 1 enters its window
  await h.clock.advance(2000) // the second send lands 2 s later
  await h.key('j') // the cursor walks to card 2
  await h.key('a')
  await h.pressSubmit() // card 2 enters its window
  await h.key('j') // the cursor rests on card 3 — no held card under it
  return h
}
test('undokey1224: 200 cols, 3 cards — two sends 2 s apart: u takes card 2 back, then card 1, nothing goes out', async ($: any, on: any) => {
  const h = await twoSends($, on)
  await h.key('u') // takes card 2, the later send, back
  await h.key('k') // walk to card 2: its own head must no longer say 送出中
  expect(text(await h.draw()), 'card 2 left its window: the head shows the answer, not 送出中').not.toContain('送出中')
  await h.key('j') // back to card 3
  await h.key('u') // takes card 1 back
  await h.clock.advance(12_000)
  expect(h.state.submits, 'both answers were taken back: nothing went out').toEqual([])
  await h.close()
})
test('undokey1224: 200 cols, 3 cards — one u after two sends: card 2 is taken back, card 1 still goes out', async ($: any, on: any) => {
  const h = await twoSends($, on)
  await h.key('u') // takes card 2, the later send, back
  await h.clock.advance(12_000) // card 1's window ends: its answer goes out
  expect(h.state.submits.some(s => s.includes('Question 1')), 'card 1 still went out').toBe(true)
  expect(h.state.submits.some(s => s.includes('Question 2')), 'card 2 was taken back before its window ended').toBe(false)
  await h.close()
})
test('undokey1224: 200 cols, 3 cards — the cursor on the older held card: u takes the card the hint is on', async ($: any, on: any) => {
  const h = await twoSends($, on)
  await h.key('k') // the cursor back to card 2
  await h.key('k') // and onto card 1 — the countdown 「10 秒後送出，按 u 收回」 shows here
  await h.key('u') // takes card 1, the card the visible hint sits on
  await h.clock.advance(12_000) // card 2's window ends: its answer goes out
  expect(h.state.submits.some(s => s.includes('Question 2')), 'card 2 still went out').toBe(true)
  expect(h.state.submits.some(s => s.includes('Question 1')), 'card 1 was taken back under the cursor').toBe(false)
  await h.close()
})
test('undokey1224: 120 cols, 3 cards — the list draw: u takes the later send back, the earlier still goes out', async ($: any, on: any) => {
  const h = await host($, on, 3, 2, { cols: 120, rows: 30, maxRows: 30 })
  await h.key('e') // the list layer draws first at 120: e opens the card
  await h.key('a')
  await h.pressSubmit() // card 1 enters its window
  await h.clock.advance(2000)
  await h.key('j') // the cursor walks to card 2
  await h.key('a')
  await h.pressSubmit() // card 2 enters its window
  await h.key('e') // fold back to the list (card 2's background is short)
  await h.key('j') // the cursor onto card 3 — no held card under it
  await h.key('u') // the list branch: card 2, the later send, is taken back
  await h.clock.advance(12_000)
  expect(h.state.submits.some(s => s.includes('Question 1')), 'card 1 still went out').toBe(true)
  expect(h.state.submits.some(s => s.includes('Question 2')), 'card 2 was taken back before its window ended').toBe(false)
  await h.close()
})

// ---- undokey1224 follow-up (review): the four must-fixes and the two leftover cleanups, all on the real pending page ----
const OWN1 = 'd-own-1'
const OTHER = 'd-other-seat-2' // another seat's card: only on the pending page's v74 list, never in this seat's pending snapshot
const WIDTHS = [80, 120, 200] as const
const geoAt = (cols: number) => ({ cols, rows: 30, maxRows: 30 })
const openSecondCard = async (h: any, cols: number, letter = 'b') => {
  await h.key('j')
  if (cols < 160) await h.key('e')
  const picked = await h.key(letter)
  expect(picked, 'the pick registered on the other-seat card').toContain('送出已選 1 張')
}

for (const cols of [80, 120] as const) {
  test(`undokey1224 必修3: ${cols} cols, 2 cards (one other-seat) — list row tail names the countdown and the in-flight registration`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    await h.pressSubmit()
    const listHeld = await h.key('e') // card 2 has a short background: e folds back to the list layer
    expect(listHeld, 'the list row names the countdown and the u key').toContain('10 秒後送出 u 收回')
    expect(listHeld, 'the other-seat card is on the list').toContain('Card 2')
    let settle!: () => void
    h.state.claim = { ok: true, answer_id: 'AID', reason: null }
    h.state.claimGate = new Promise<void>(r => { settle = r })
    await h.clock.advance(12_000)
    const sending = text(await h.draw())
    expect(sending, 'the list row names the in-flight registration').toContain('送出中')
    settle()
    await h.clock.advance(50)
    await h.close()
  })

  test(`undokey1224 必修3: ${cols} cols, 2 cards (one other-seat) — list row tail names 還沒送出 after a failed send / leftover`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    await h.pressSubmit()
    h.state.claimFails = true
    await h.clock.advance(12_000)
    const failed = await h.key('e')
    expect(failed, 'a failed send / leftover says 還沒送出 on the list row').toContain('還沒送出')
    expect(failed).not.toContain('這張還沒送出')
    await h.close()
  })
}

for (const cols of WIDTHS) {
  // 必修1a: another session answers a held card first while the pending page is watching: the header says so (unknown
  // answer first, then the other side's), survives the cursor moving, a one-card list, and leaving for 待辦 and back.
  test(`undokey1224 必修1: ${cols} cols, 2 cards (one other-seat) — answered first elsewhere names the winner in the page header across cursor / one-card / 待辦`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    await h.clock.advance(20_850) // start the window around t=26s; the 30 s feed TTL fires at t=35s, inside the 10 s window
    await h.pressSubmit()
    if (cols < 160) await h.key('e') // fold to the list
    await h.key('k') // move the cursor to the OTHER card before the held one disappears
    h.state.cards = [0] // the other seat answered OTHER: it leaves the v74 list while the window runs
    await h.clock.advance(9_000) // t≈35s: the feed refetches with only Card 1
    const unknown = text(await h.draw())
    // undokey1224 必修5: the courier has no registration yet — one short-list refresh proves nothing, so nothing
    // is marked and the placeholder misreport (「已有人先答了（答案讀不到）」 for a card nobody answered) is gone.
    expect(unknown, 'no registration yet: nothing is misreported while the list is short').not.toContain('已有人先答了')
    expect(Object.keys(stored(h)), 'the leftover is kept until the lookup settles the card').toContain(OTHER)
    h.state.query = { ok: true, answered: { option: '要' } }
    await h.clock.advance(12_000) // the window ends: the off-list read-only lookup names the winner
    const named = text(await h.draw())
    expect(named, 'the header names what the other side answered and the losing pick').toContain('已有人先答了 要，你的 b 沒有送出')
    expect(named, 'the own pick is not named as the winner').not.toContain('已有人先答了 Option B')
    expect(named, 'the winner is the other side answer, not the owner label').not.toContain('已有人先答了 要，Option')
    expect(named).not.toContain('這張還沒送出')
    expect(named).not.toContain('可再按一次')
    expect(h.state.submits, 'the off-list card sends nothing').toEqual([])
    expect(h.state.runs.filter(r => r.includes('--query')).length, 'the feed refresh and the snapshot rebuild each ask once while the window runs, the window end asks once more').toBe(3)
    await h.key('8') // leave for 待辦
    const back = await h.key('2') // and return to 待決
    expect(back, 'the header line survives leaving for 待辦 and coming back').toContain('已有人先答了 要，你的 b 沒有送出')
    await h.close()
  })

  // 必修1b: the courier rejects the claim as already answered: name the winner, never show 這張還沒送出 / 可再按一次.
  test(`undokey1224 必修1: ${cols} cols, 2 cards (one other-seat) — an already-answered claim rejection shows the answered-first line, not 這張還沒送出 or 可再按一次`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    h.state.claim = { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } }
    await h.pressSubmit()
    await h.clock.advance(12_000)
    await h.clock.advance(50)
    const drawn = text(await h.draw())
    expect(drawn, 'the rejection names the other side\'s answer and the losing pick').toContain('已有人先答了 要，你的 b 沒有送出')
    expect(drawn).not.toContain('這張還沒送出')
    expect(drawn).not.toContain('可再按一次')
    expect(h.state.toasts.join(' | '), 'no failure toast asks to press again').not.toContain('可再按一次')
    expect(drawn, 'the own pick is never the winner').not.toContain('已有人先答了 Option B')
    expect(drawn, 'the winner is the other side answer, not the owner label').not.toContain('已有人先答了 要，Option')
    expect(Object.keys(stored(h)), 'the leftover is dropped for an already-answered card').not.toContain(OTHER)
    await h.close()
  })

  // 必修4: the 200-col title and the single-column state line say 送出中 while the claim is in flight; 已送出 only once it settles.
  test(`undokey1224 必修4: ${cols} cols, 2 cards (one other-seat) — the title says 送出中 until the claim settles, then 已送出`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    let settle!: () => void
    h.state.claim = { ok: true, answer_id: 'AID', reason: null }
    h.state.claimGate = new Promise<void>(r => { settle = r })
    await h.pressSubmit()
    await h.clock.advance(12_000)
    const inFlight = text(await h.draw())
    expect(inFlight, 'in flight says 送出中').toContain('送出中')
    expect(inFlight, 'in flight does not say 已送出').not.toContain('已送出')
    settle()
    await h.clock.advance(50)
    const settled = text(await h.draw())
    expect(settled, 'a settled claim says 已送出').toContain('已送出')
    expect(settled, 'no 送出中 after it settled').not.toContain('送出中')
    await h.close()
  })

  // 必修2: pruneDecide on the live pending page keeps another seat's card from the v74 list (unsent + pick), prunes
  // nothing before the list is read (null), and only clears it when it is off the list and not this seat's card.
  test(`undokey1224 必修2: ${cols} cols, other-seat card — prune keeps its unsent + pick while listed, prunes nothing on a null list, and keeps the unsent answer while the card is absent`, async ($: any, on: any) => {
    const seedAt = Date.parse('2026-12-01T00:00:00Z')
    const h = await host($, on, 2, 2, geoAt(cols), false, false, {
      ids: [OWN1, OTHER], liveWorld: true, decisionFail: true, // the v74 list is not read yet (null): nothing may be pruned
      seedStore: { 'decide.pending': storedJob(OTHER, 2, 1, seedAt + 10_000) },
    })
    h.state.decisionFail = false
    await h.clock.advance(35_000)
    await h.clock.advance(5_000)
    const listed = await h.key('j') // focus the other-seat card once the v74 list has been read
    expect(listed, 'the listed other-seat card kept its unsent mark + pick across prune').toContain('Card 2')
    expect(listed, 'the other-seat card kept its unsent mark').toMatch(/還沒送出/)
    expect(listed, 'the other-seat card kept its pick').toMatch(/→\s*b/)
    expect(listed, 'the pick is still sendable').toContain('送出已選 1 張')
    h.state.cards = [0] // absent from the v74 list and never in this seat's pending snapshot
    await h.clock.advance(35_000)
    await h.clock.advance(5_000)
    // The main line keeps a send that did not go out even when its card left the list (undomin3-1224, test t): the card itself is gone, its one notice row stays.
    const off = text(await h.draw())
    expect(off, 'the removed card is off the list').not.toContain('Question 2')
    expect((off.match(/Card 2/g) ?? []).length, 'only the notice still names it').toBe(1)
    expect(off).toContain('Card 2：這張還沒送出')
    h.state.cards = [0, 1] // back on the list: the answer that never went out is still there
    await h.clock.advance(35_000)
    await h.clock.advance(5_000)
    const back = await h.key('j')
    expect(back, 'the other-seat card is back on the list').toContain('Card 2')
    expect(back, 'its pick was kept with the unsent job').toMatch(/→\s*b/)
    expect(back, 'it still reads not sent').toMatch(/還沒送出/)
    expect(back, 'it can still be sent').toContain('送出已選 1 張')
    expect(claimsOf(h).length, 'nothing registered by itself').toBe(0)
    await h.close()
  })

  // 順手1: the $.store leftover is kept while the claim is in flight and removed only when the registration succeeds.
  test(`undokey1224 順手: ${cols} cols, 2 cards (one other-seat) — the store leftover is kept until the claim succeeds`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    let settle!: () => void
    h.state.claim = { ok: true, answer_id: 'AID', reason: null }
    h.state.claimGate = new Promise<void>(r => { settle = r })
    await h.pressSubmit()
    expect(stored(h)[OTHER], 'the held answer is in the store').toBeDefined()
    await h.clock.advance(12_000)
    expect(stored(h)[OTHER], 'still kept while the registration is in flight').toBeDefined()
    settle()
    await h.clock.advance(50)
    expect(stored(h)[OTHER], 'removed once the registration succeeded').toBeUndefined()
    await h.close()
  })

  // 順手2: a card answered first elsewhere drops its store leftover instead of accumulating it.
  test(`undokey1224 順手: ${cols} cols, 2 cards (one other-seat) — an answered-elsewhere card's store leftover is removed`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    await openSecondCard(h, cols, 'b')
    h.state.claim = { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } }
    await h.pressSubmit()
    expect(stored(h)[OTHER], 'the held answer is in the store').toBeDefined()
    await h.clock.advance(12_000)
    await h.clock.advance(50)
    expect(Object.keys(stored(h)), 'the answered-elsewhere leftover is gone').not.toContain(OTHER)
    await h.close()
  })

  // 另補一題: the bottom panel is fully unmounted (component no longer renders) inside the countdown: the window still
  // sends and registers exactly once.
  test(`undokey1224 另補: ${cols} cols, 2 cards (one other-seat) — unmounting the panel inside the window still sends and registers once`, async ($: any, on: any) => {
    const h = await host($, on, 2, 2, geoAt(cols), false, false, { ids: [OWN1, OTHER] })
    h.state.claim = { ok: true, answer_id: 'AID', reason: null }
    await openSecondCard(h, cols, 'b')
    await h.pressSubmit()
    await h.unmount() // the panel is closed and the component is no longer rendered
    await h.clock.advance(12_000)
    const claims = () => h.state.runs.filter(r => r.includes('decision-claim.js') && !r.includes('--query')).length
    expect(h.state.submits.length, 'the send still goes out with no panel mounted').toBe(1)
    expect(claims(), 'registered exactly once').toBe(1)
    await h.clock.advance(10_000)
    expect(h.state.submits.length, 'never a second send').toBe(1)
    expect(claims(), 'never a second registration').toBe(1)
    const reopened = text(await h.draw())
    expect(reopened, 'the reopened page says 已送出').toContain('已送出')
    await h.close()
  })
}

// ---- undokey1224 複審必修 (fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ, lane undokey7-1224) ----

// 必修1a: the answered-first banner names the card it talks about — a bare 「已有人先答了」 reads as
// "the card I just sent failed". The claim rejection carries the other seat's answer; the banner
// must lead with the card's title.
test('undokey1224 必修1: 200 cols — the answered-first banner names the card', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  h.state.claim = { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } }
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  const drawn = text(await h.draw())
  expect(drawn, 'the banner leads with the card title').toContain('Card 2：已有人先答了 要，你的 b 沒有送出')
  await h.close()
})

// 必修1b: the banner is an acknowledgement, not a state: a cursor move clears it …
test('undokey1224 必修1: 200 cols — a cursor move clears the answered-first banner', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  h.state.claimById = { [OTHER]: { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } } }
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'the banner is up').toContain('已有人先答了')
  await h.key('j') // any move: the user has seen it
  expect(text(await h.draw()), 'the move cleared the banner').not.toContain('已有人先答了')
  await h.close()
})

// 必修1c: … and submitting the next card clears it — the banner must never read as "that next card failed".
test('undokey1224 必修1: 200 cols, 3 cards — submitting the next card clears the answered-first banner', async ($: any, on: any) => {
  const h = await host($, on, 3, 2, geoAt(200), false, false, { ids: [OWN1, OTHER, 'd-own-3'] })
  await h.key('a') // card 1 answered
  await h.key('j')
  await h.key('b') // card 2 answered (the cursor rests on card 2)
  h.state.claimById = { [OTHER]: { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } } }
  await h.pressSubmit() // both enter their windows; card 1 registers, card 2 is rejected
  await h.key('j') // the cursor onto card 3 — a move, so the banner is not up yet; this is not the clear under test
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'the banner is up').toContain('已有人先答了')
  await h.key('a') // card 3 answered — a pick is not an acknowledgement
  expect(text(await h.draw()), 'a pick alone keeps the banner').toContain('已有人先答了')
  await h.pressSubmit() // card 3 enters its window: the next send
  expect(text(await h.draw()), 'submitting the next card cleared the banner').not.toContain('已有人先答了')
  await h.close()
})

// 必修2: the 200-col two-column left list carries the same per-card status the compact list has:
// the countdown while the window runs, 送出中 while the registration is in flight.
test('undokey1224 必修2: 200 cols — the left list row names the countdown and the in-flight registration', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  let settle!: () => void
  h.state.claim = { ok: true, answer_id: 'AID', reason: null }
  h.state.claimGate = new Promise<void>(r => { settle = r })
  await h.pressSubmit()
  expect(text(await h.draw()), 'the list row names the countdown and the u key (the compact string, unique to list rows)').toContain('10 秒後送出 u 收回')
  await h.clock.advance(12_000)
  expect(text(await h.draw()), 'the list row names the in-flight registration').toContain('送出中')
  settle()
  await h.clock.advance(50)
  await h.close()
})

// 必修3: during the undo window nothing is being sent — the 200-col title counts down
// (「N 秒後送出，按 u 收回」) instead of saying 送出中; 已送出 comes only after the registration settles.
test('undokey1224 必修3: 200 cols — the title counts down during the window instead of saying 送出中', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  await h.pressSubmit()
  const during = text(await h.draw())
  expect(during, 'the window counts down on the title').toContain('秒後送出，按 u 收回')
  expect(during, 'nothing is in flight yet: no 送出中 during the undo window').not.toContain('送出中')
  await h.close()
})

// 必修4: two cards registering in the same tick both drop their store leftover — the second write
// must not resurrect the first card's entry.
test('undokey1224 必修4: 200 cols, 2 cards — two registrations settling together leave no store leftover', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await h.key('a')
  await h.key('j')
  await h.key('b') // both cards answered
  let settle!: () => void
  h.state.claim = { ok: true, answer_id: 'AID', reason: null }
  h.state.claimGate = new Promise<void>(r => { settle = r })
  await h.pressSubmit()
  expect(stored(h)[OWN1], 'card 1 leftover held').toBeDefined()
  expect(stored(h)[OTHER], 'card 2 leftover held').toBeDefined()
  await h.clock.advance(12_000) // both windows end; both claims are gated
  settle() // both registrations settle in the same tick
  await h.clock.advance(50)
  expect(Object.keys(stored(h)), 'both leftovers are gone').toEqual([])
  await h.close()
})

// 必修5: a held card that vanishes from the list is not proof of an answer elsewhere — the asker may
// have withdrawn it, and one stale refresh misses briefly. The read-only courier lookup arbitrates:
// no registration → no answered-first mark, and an earlier placeholder is taken back.
test('undokey1224 必修5: 200 cols — a withdrawn / stale-list held card is not misreported as answered first', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  await h.clock.advance(20_850) // start the window around t=26s; the 30 s feed TTL fires at t=35s, inside the 10 s window
  await h.pressSubmit() // card 2 enters its undo window
  await h.key('k') // the cursor off card 2
  h.state.cards = [0] // card 2 withdrawn: nobody answered it, the courier has nothing registered (the default query)
  await h.clock.advance(9_000) // t≈35s: the feed re-fetches with only card 1, the window still runs
  const refreshed = text(await h.draw())
  expect(refreshed, 'no registration: no answered-first mark while the window runs').not.toContain('已有人先答了')
  await h.clock.advance(12_000) // the window ends: the off-list path looks the card up and retracts its placeholder
  const after = text(await h.draw())
  expect(after, 'the withdrawal is not misreported after the window ends').not.toContain('已有人先答了')
  h.state.cards = [0, 1] // the stale-list variant: the card comes back
  await h.clock.advance(35_000)
  const back = text(await h.draw())
  expect(back, 'the card is back on the list').toContain('Card 2')
  expect(back, 'its pick survived, still answerable').toMatch(/→\s*b/)
  expect(back, 'no answered-first mark survived a stale refresh').not.toContain('已有人先答了')
  await h.close()
})

// 必修6: after the courier rejects the registration (someone answered first), the card is answered —
// it is not counted into 「送出已選 N 張」 again and a second press does not register it again.
test('undokey1224 必修6: 200 cols — a rejected registration leaves the send count and does not register twice', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  h.state.claim = { ok: false, answer_id: null, reason: 'already answered', answered: { option: '要' } }
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  const drawn = text(await h.draw())
  expect(drawn, 'the rejected card is not counted into the send row').toContain('送出已選 0 張')
  const claims = () => h.state.runs.filter(r => r.includes('decision-claim.js') && !r.includes('--query')).length
  await h.pressSubmit() // a second press: the card is held again, but a registration fires only when a window ends
  await h.clock.advance(50)
  expect(claims(), 'no second registration at the press itself').toBe(1)
  await h.clock.advance(12_000) // rule 5: the second window ends — the lost card is not in it, no matter how much time passes
  await h.clock.advance(50)
  expect(text(await h.draw()), 'the card still reads answered first').toContain('已有人先答了')
  expect(claims(), 'a lost card never registers again, not even when a later window ends').toBe(1)
  await h.close()
})

// ---- rule 1: a card no longer on the list ends its window into unsent — one read-only lookup arbitrates, the store answer stays ----
const claimsOf = (h: any): string[] => h.state.runs.filter((r: string) => r.includes('decision-claim.js') && !r.includes('--query'))
const queriesOf = (h: any): string[] => h.state.runs.filter((r: string) => r.includes('--query'))

test('undokey1224 rule 1: the list-miss window end queries read-only, keeps the answer, and never registers off-list', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1] })
  await h.key('a')
  await h.clock.advance(20_850) // the window straddles the 30 s feed TTL (t≈35s), like 必修5
  await h.pressSubmit() // t≈26s: the window runs to t≈36s
  h.state.cards = [] // the asker withdrew the card: the pane lists nothing, the page shows no card at all
  await h.clock.advance(9_000) // t≈35s: the feed refetches without the card
  await h.clock.advance(12_000) // t≈47s: the window ended off-list
  await h.clock.advance(50)
  const drawn = text(await h.draw())
  expect(drawn, 'nobody registered: no answered-first notice').not.toContain('已有人先答了')
  expect(queriesOf(h).length, 'the read-only lookup ran (syncs may repeat it; it is read-only)').toBeGreaterThanOrEqual(1)
  expect(claimsOf(h).length, 'no registration went out off-list').toBe(0)
  expect(stored(h)[OWN1], 'the store answer is kept for the resend').toBeDefined()
  h.state.cards = [0] // the card comes back: the page draws it, reading not sent with the pick kept
  await h.clock.advance(35_000) // past the next feed TTL (t≈65s)
  const back = text(await h.draw())
  expect(back, 'the card is listed again and reads not sent').toContain('還沒送出')
  expect(back, 'its pick survived').toMatch(/→\s*a/)
  expect(back, 'still no answered-first notice').not.toContain('已有人先答了')
  await h.close()
})

test('undokey1224 rule 1: after a list-miss window end a blank engine reads the store, shows 還沒送出, and one send registers exactly once', async ($: any, on: any) => {
  const at = 1794200000000
  const h = await host($, on, 1, 2, geoAt(200), false, false, {
    ids: [OWN1],
    seedStore: {
      // the whole decide state a previous process left: the card unsent, its run over
      decide: { picks: { [OWN1]: 0 }, notes: {}, sent: {}, unsent: { [OWN1]: at }, seq: {} },
      'decide.pending': storedJob(OWN1, 1, 0, 0),
    },
  })
  expect(text(await h.draw()), 'the restart reads the store: the card reads not sent').toContain('這張還沒送出')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'the resend landed').toContain('已送出')
  expect(claimsOf(h).length, 'exactly one registration').toBe(1)
  await h.close()
})

test('undokey1224 rule 1: a failed or unreadable lookup proves nothing — both cards stay unsent with their answers kept', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await h.key('a')
  await h.key('j')
  await h.key('b')
  await h.clock.advance(20_850)
  await h.pressSubmit()
  h.state.cards = []
  h.state.queryRc = 1 // the lookup exits non-zero with unreadable stdout
  await h.clock.advance(9_000)
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'a failed lookup shows no notice').not.toContain('已有人先答了')
  const leftovers = stored(h)
  expect(leftovers[OWN1], 'card 1 answer kept').toBeDefined()
  expect(leftovers[OTHER], 'card 2 answer kept').toBeDefined()
  expect(claimsOf(h).length, 'nothing registered').toBe(0)
  h.state.cards = [0, 1] // both cards come back: both read not sent, picks kept
  await h.clock.advance(35_000)
  const back = text(await h.draw())
  expect(back, 'the cards read not sent').toContain('還沒送出')
  expect(back, 'no notice survived the failed lookup').not.toContain('已有人先答了')
  expect(back, 'the picks survived').toMatch(/→\s*a/)
  await h.close()
})

test('undokey1224 rule 1: a lookup that never settles keeps the card unsent with no notice, however long it runs', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1] })
  await h.key('a')
  await h.clock.advance(20_850)
  await h.pressSubmit()
  h.state.cards = []
  h.state.queryHang = true // the lookup's process is stuck
  await h.clock.advance(9_000)
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'no notice while the lookup runs').not.toContain('已有人先答了')
  await h.clock.advance(120_000) // however long it runs: no late misreport without a settled result
  expect(text(await h.draw()), 'still no notice').not.toContain('已有人先答了')
  h.state.cards = [0] // the card comes back: it still reads not sent, the lookup still hanging
  await h.clock.advance(35_000)
  const back = text(await h.draw())
  expect(back, 'the card reads not sent while the lookup never settled').toContain('還沒送出')
  expect(back, 'still no notice').not.toContain('已有人先答了')
  await h.close()
})

// ---- rule 3: every decide.pending read-modify-write runs through the one queue; a read that fails writes nothing ----
test('undokey1224 rule 3: an unreadable pending store is never written — the send still goes out, the garbage stays', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1], seedStore: { 'decide.pending': 'not-an-object' } })
  await h.key('a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(h.state.store.get('decide.pending'), 'the unreadable entry is left untouched: a failed read writes nothing').toBe('not-an-object')
  expect(text(await h.draw()), 'the send itself still went out').toContain('已送出')
  await h.close()
})

test('undokey1224 rule 3: a slow store.set holds the queue, and the drop lands exactly once once it answers', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1] })
  await h.key('a')
  await h.pressSubmit()
  let release!: () => void
  h.state.setGate = new Promise<void>(r => { release = r }) // every store.set now waits in the queue
  await h.clock.advance(12_000) // the window ends, the registration settles, the store writes queue behind the gate
  await h.clock.advance(50)
  expect(stored(h)[OWN1], 'the leftover is still held while the write waits').toBeDefined()
  release()
  await h.clock.advance(50)
  expect(Object.keys(stored(h)).length, 'the queued drop landed once the store answered').toBe(0)
  await h.close()
})

// ---- rule 4: only registered-ok answers go into the one [待決回覆]; a rejected card-mate reads answered first instead ----
test('undokey1224 rule 4: the rejected card stays out of the posted batch while its batch-mate goes out', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await h.key('a')
  await h.key('j')
  await h.key('b')
  h.state.claimById = { [OTHER]: { ok: false, answer_id: null, reason: 'already answered', answered: { option: 'Option A' } } }
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  const posted = h.state.submits.filter((s: string) => s.startsWith('[待決回覆]'))
  expect(posted.length, 'one batch reply').toBe(1)
  expect(posted[0], 'card 1 line went out').toContain(OWN1)
  expect(posted[0], 'the rejected card 2 line never went out').not.toContain(OTHER)
  expect(text(await h.draw()), 'card 2 reads answered first').toContain('已有人先答了')
  await h.close()
})

// ---- rule 7: the two-column draw names each stage on BOTH surfaces — the left list row and the right title ----
test('undokey1224 rule 7: 200 cols — the left list row and the right title separately name the countdown, 送出中 and 已送出', async ($: any, on: any) => {
  const h = await host($, on, 2, 2, geoAt(200), false, false, { ids: [OWN1, OTHER] })
  await openSecondCard(h, 200, 'b')
  let settle!: () => void
  h.state.claim = { ok: true, answer_id: 'AID', reason: null }
  h.state.claimGate = new Promise<void>(r => { settle = r })
  await h.pressSubmit()
  const countdown = text(await h.draw())
  expect(countdown, 'the left row counts down (the compact string, unique to list rows)').toContain('10 秒後送出 u 收回')
  expect(countdown, 'the right title counts down (the full string with the u hint)').toContain('10 秒後送出，按 u 收回')
  await h.clock.advance(12_000)
  const claiming = text(await h.draw())
  expect(claiming, 'nothing reads sent while the registration runs').not.toContain('已送出')
  expect((claiming.match(/送出中/g) ?? []).length, 'the list row and the title both say 送出中').toBeGreaterThanOrEqual(2)
  settle()
  await h.clock.advance(50)
  const sent = text(await h.draw())
  expect((sent.match(/已送出/g) ?? []).length, 'the list row and the title both say 已送出').toBeGreaterThanOrEqual(2)
  expect(sent, 'the in-flight word is gone').not.toContain('送出中')
  await h.close()
})

// ---- rule 10: a slow lookup of a card the owner re-sent is dropped — the self-registration is not misreported as someone else's ----
test('undokey1224 rule 10: a slow lookup landing after a self-registration shows no answered-first banner', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1] })
  await h.key('a')
  await h.clock.advance(20_850)
  await h.pressSubmit()
  h.state.cards = []
  let settleQuery!: () => void
  h.state.queryGate = new Promise<void>(r => { settleQuery = r })
  h.state.query = { ok: true, answered: { option: 'Option A' } } // what the lookup will report: the card's OWN pick, registered by the resend
  await h.clock.advance(9_000) // t≈35s: the feed refetches without the card
  await h.clock.advance(12_000) // the window ends off-list; the lookup hangs on the gate
  await h.clock.advance(50)
  h.state.cards = [0] // the card is back on the list: it reads not sent while the lookup runs
  await h.clock.advance(35_000) // past the next feed TTL
  expect(text(await h.draw()), 'the card reads not sent while the lookup runs').toContain('還沒送出')
  await h.pressSubmit() // the owner re-sends it
  await h.clock.advance(12_000) // the resend's window ends; the registration settles ok
  await h.clock.advance(50)
  expect(text(await h.draw()), 'the resend is sent').toContain('已送出')
  settleQuery() // the slow lookup lands now, carrying the self-registration
  await h.clock.advance(50)
  const after = text(await h.draw())
  expect(after, 'the stale lookup is not an answered-first banner').not.toContain('已有人先答了')
  expect(after, 'the card stays sent').toContain('已送出')
  await h.close()
})

// ---- the recall-then-rechoose run: a → 送出 → u → b → 送出 registers and posts B only, once ----
test('undokey1224: a, send, u, b, send — only B is registered and posted, once each', async ($: any, on: any) => {
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1] })
  await h.key('a')
  await h.pressSubmit() // the first window
  await h.key('u') // recalled: nothing registered, nothing posted
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(queriesOf(h).length, 'the recalled run registered nothing and looked nothing up').toBe(0)
  await h.key('b') // re-choose B
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(text(await h.draw()), 'B went out').toContain('已送出')
  const claims = claimsOf(h)
  expect(claims.length, 'exactly one registration').toBe(1)
  expect(claims[0], 'the registration carries B').toContain('Option B')
  expect(claims[0], 'the registration never carries A').not.toContain('Option A')
  const posted = h.state.submits.filter((s: string) => s.startsWith('[待決回覆]'))
  expect(posted.length, 'one batch reply').toBe(1)
  expect(posted[0], 'the reply carries B').toContain('Option B')
  expect(posted[0], 'the reply never carries A').not.toContain('Option A')
  await h.close()
})

// ---- codex review of the merge (2026-12-24): one unreadable entry, the deadline clock, the queue summary row ----
const goodJob = JSON.parse(storedJob('d-bad', 3, 0, 0))[0]
const badJobs: [string, unknown][] = [
  ['only an id', { id: 'unknown' }],
  ['card null', { ...goodJob, card: null }],
  ['answer null', { ...goodJob, answer: null }],
  ['card id null', { ...goodJob, card: { ...goodJob.card, id: null } }],
  ['card question null', { ...goodJob, card: { ...goodJob.card, question: null } }],
  ['card options null', { ...goodJob, card: { ...goodJob.card, options: null } }],
  ['an option null', { ...goodJob, card: { ...goodJob.card, options: [null] } }],
  ['an option label null', { ...goodJob, card: { ...goodJob.card, options: [{ label: null }] } }],
  ['answer empty', { ...goodJob, answer: {} }],
  ['answer option null', { ...goodJob, answer: { option: null } }],
  ['answer freeText null', { ...goodJob, answer: { option: 'Option A', freeText: null } }],
]
for (const [what, bad] of badJobs) test('undokey1224 rule 3: one unreadable entry in the stored list makes the whole store unreadable — it is never overwritten: ' + what, async ($: any, on: any) => {
  const raw = JSON.stringify([...JSON.parse(storedJob(OTHER, 2, 1, 0)), bad])
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1], seedStore: { 'decide.pending': raw } })
  await h.key('a')
  await h.pressSubmit()
  await h.clock.advance(12_000)
  await h.clock.advance(50)
  expect(h.state.store.get('decide.pending'), 'the original content is untouched').toBe(raw)
  expect(text(await h.draw()), 'the send itself still went out').toContain('已送出')
  await h.close()
})
test('undokey1224 rule 3: a stored free-text answer (no option) is readable — it comes back unsent', async ($: any, on: any) => {
  const job = { ...goodJob, card: { ...goodJob.card, options: [] }, answer: { freeText: 'typed words' } }
  const h = await host($, on, 1, 2, geoAt(200), false, false, { ids: [OWN1], seedStore: { 'decide.pending': JSON.stringify([job]) } })
  expect(text(await h.draw())).toContain('還沒送出')
  await h.close()
})

const twoCards = [0, 1].map(i => ({ id: 'pf-' + i, title: 'Card ' + (i + 1), question: 'Question ' + (i + 1), background: 'bg', options: [{ label: 'Option A', detail: '', recommended: true }, { label: 'Option B', detail: '', recommended: false }] }))
const pureCtx = (at: number, cols: number, extra: object = {}) => ({ live: null, console: null, size: { cols, rows: 30 }, t, nowMs: at, v74: { decide: twoCards, awaiting: [], pm: null, todo: null, nav: { cursor: 0, picks: {}, notes: {}, noteMode: false } }, ...extra }) as never
const heldJob = (id: string, until: number, resent: boolean) => ({ ...JSON.parse(storedJob(id, 1, 0, until))[0], ...(resent ? { resent: true } : {}) })
test('undokey1224: u compares the clock with the deadline — an expired card under the cursor is passed over for the one still counting down (list and card draw)', () => {
  for (const cols of [120, 200]) {
    const nav = { ...NO_NAV, cursor: 0, hold: { 'pf-0': nowMs, 'pf-1': nowMs + 2000 } } as DecideNav
    const late = decideReduce(nav, { kind: 'undo' }, pureCtx(nowMs + 500, cols), nowMs + 500)
    expect(late.effect, 'pf-0 ended 0.5 s ago, pf-1 has 1.5 s left at ' + cols).toEqual({ kind: 'undo', id: 'pf-1' })
    const inTime = decideReduce(nav, { kind: 'undo' }, pureCtx(nowMs - 1, cols), nowMs - 1)
    expect(inTime.effect, 'still inside its own window: the cursor card').toEqual({ kind: 'undo', id: 'pf-0' })
    const over = decideReduce(nav, { kind: 'undo' }, pureCtx(nowMs + 2000, cols), nowMs + 2000)
    expect(over.effect, 'both windows ended').toBe(null)
  }
})
test('undokey1224: a resend no card carries is taken back only before its own deadline', () => {
  const nav = { ...NO_NAV, pending: [heldJob('gone', nowMs, true)] } as DecideNav
  expect(decideReduce(nav, { kind: 'undo' }, pureCtx(nowMs - 1, 120), nowMs - 1).effect).toEqual({ kind: 'undo', id: 'gone' })
  expect(decideReduce(nav, { kind: 'undo' }, pureCtx(nowMs, 120), nowMs).effect, 'the window ended').toBe(null)
})
test('undokey1224: a send press marks the hold with the deadline, ten seconds on', () => {
  const nav = { ...NO_NAV, picks: { 'pf-0': 0 } } as DecideNav
  const r = decideReduce(nav, { kind: 'submit' }, pureCtx(nowMs, 200), nowMs)
  expect(r.nav.hold?.['pf-0']).toBe(nowMs + 10_000)
})
const summaryOf = (over: Partial<DecideNav>, at = nowMs): string => {
  const r = decidePage.render(pureCtx(at, 100, { pendingScroll: { list: newScroll(), detail: newScroll(), cursor: '' }, decide: { ...NO_NAV, cursor: 0, picks: { 'pf-1': 1 }, ...over } })) as { body: { text: string }[][] }
  return r.body.map(row => row.map(x => x.text).join('')).find(x => x.includes('2. Card 2')) ?? ''
}
test('undokey1224: the queue row of a card not under the cursor counts its window down and names an unsent answer', () => {
  expect(summaryOf({ hold: { 'pf-1': nowMs + 5000 } }), '5 s left').toContain('5 秒後送出 u 收回')
  expect(summaryOf({ hold: { 'pf-1': nowMs + 5000 } }, nowMs + 3000), 'it runs down').toContain('2 秒後送出 u 收回')
  const unsent = summaryOf({ pending: [{ ...heldJob('pf-1', 0, false), stage: 'unsent' }] })
  expect(unsent, 'a restored unsent answer says so').toContain('還沒送出')
  expect(unsent, 'and keeps its pick').toContain('Option B')
})
