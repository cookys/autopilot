// mods/live/dock-painter.test.ts - 01MB34RQ: the docked panel's drawing is one swappable file (dock/). These tests run the second painter (AUTOPILOT_LIVE_PAINTER=probe)
// over the untouched base, so what they see is what any design gets: keys, the will-send list, per-card send results, the waiting entries.
import { test, expect, mock } from 'claude-code/testing'
import { waitingOf } from './dock/view'
import type { PmTask } from './v74/contract'

const walk = (n: any): any[] => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)]
const NOW = Date.parse('2026-12-01T00:00:00Z')

async function host($: any, on: any, o: { painter?: string; claimFails?: readonly string[] } = {}) {
  const root = '/fixture/base'
  const clock = mock.clock(on, { now: NOW })
  const store = new Map<string, unknown>()
  const cards = [
    ['d-demo0001', '合併 plan', '要不要把 shared-tui plan 合進 develop？', '兩家審查都 SHIP，suite 全綠。合併後其他分支要重接一次。', [['合併', '現在合進 develop'], ['再審一輪', '多一家審查']], '合併'],
    ['d-demo0002', '外掛更新時機', 'forge-stats 外掛今晚還是明早更新？', '更新要重開工作階段。', [['今晚', '收工後換版'], ['明早', '開工前換版']], '明早'],
    ['d-demo0003', '預覽先拍幾欄', '預覽先拍 80 欄還是 120 欄？', Array.from({ length: 30 }, (_, i) => '長說明第 ' + i + ' 行，寬螢幕與筆電各有需要。').join('\n'), [['80 欄', '先顧筆電'], ['120 欄', '先顧桌機']], '120 欄'],
  ].map(([id, title, q, b, o, r]: any) => ({ card: { card_id: id, title, question: q, background: b, options: o.map(([l, d]: any) => ({ label: l, description: d })), recommendation: r, expires_at: '2027-12-30T00:00:00Z' } }))
  const task = (id: string, state: string, w: string | null, due: number | null) => ({ id, short_id: id, title: '任務 ' + id, state, owner: 'demo/甲', last_progress_at_ms: NOW - 600000, last_progress: '進行中', next_evidence_due_ms: due, waiting_on: w, overdue: false, stuck: state === 'blocked' })
  const pm = JSON.stringify({ schema: 'fleet.pm.status', schema_version: 1, generated_at_ms: NOW, selector: null, projects: [
    { project: '甲線', root_id: 'a', counts: { stuck: 1, overdue: 1, running: 1, waiting: 0, total: 2 }, tasks: [task('t1', 'running', null, NOW + 3600000), task('t2', 'blocked', 'task:t1', null)] },
    { project: '乙線', root_id: 'b', counts: { stuck: 0, overdue: 0, running: 0, waiting: 1, total: 1 }, tasks: [task('t3', 'waiting', 'person:demo/pm msg:X', NOW + 7200000)] }] })
  const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  const files: Record<string, string> = {
    [root + '/.git/HEAD']: 'ref: refs/heads/main\n',
    [root + '/.autopilot/live-pointer.json']: JSON.stringify({ schema: 'autopilot.live-pointer/1', live_base: root + '/live', autopilot_home: root + '/.autopilot' }),
  }
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? root : e.name === 'AUTOPILOT_STATE_DIR' ? root : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : e.name === 'AUTOPILOT_LIVE_PAINTER' ? o.painter : undefined }))
  on('fs.read', (_: any, e: any) => { if (files[e.path] !== undefined) return { value: files[e.path] }; throw new Error('ENOENT ' + e.path) })
  on('fs.exists', (_: any, e: any) => ({ value: files[e.path] !== undefined || String(e.path).includes('/scripts/') }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_: any, e: any) => ({ value: { kind: e.path === root ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'base' }))
  on('session.cwd', () => ({ value: root }))
  on('session.root', () => ({ value: root }))
  on('session.start', () => ({ cwd: root }))
  on('session.end', () => ({ sessionId: 'base' }))
  on('command.register', (_: any, e: any) => ({ value: { command: e.name } }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', { plugin: '*' }, () => ({}))
  const opens: unknown[] = []
  on('ui.open', (_: any, e: any) => { opens.push(e); return { value: { isPlaced: true } } })
  on('ui.panes', () => ({ value: [{ id: 'autopilot-live' }] }))
  on('ui.close', () => ({ value: undefined }))
  on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
  on('prompt.fill', () => ({ isFilled: true, text: '', cursor: 0 }))
  on('store.get', (_: any, e: any) => ({ value: store.get(e.key) }))
  on('store.set', (_: any, e: any) => { store.set(e.key, e.value); return { value: undefined } })
  on('process.run', (_: any, e: any) => {
    const a: string[] = e.argv ?? []
    if (a.some(x => x.endsWith('scripts/decision-claim.js'))) return (o.claimFails ?? ['d-demo0002']).some(id => a.includes(id)) ? { value: { exitCode: 1, stdout: '', stderr: 'disk full', isStdoutTruncated: false, isStderrTruncated: false } } : ok(JSON.stringify({ ok: true, answer_id: null, reason: null }))
    if (a.includes('decision')) return ok(JSON.stringify({ cards }))
    if (a.includes('pm')) return ok(pm)
    return ok('')
  })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine', ref: 0 }))
  const posts: string[] = []
  on('prompt.submit', (_: any, e: any) => { posts.push(e.text); return { text: e.text } })
  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })
  return { clock, posts, opens }
}

// the docked panel at 209x51 (the host gives 93 x 44), driven only through what is on screen
async function dock($: any, on: any, o: { painter?: string; claimFails?: readonly string[] } = {}) {
  const h = await host($, on, o)
  let pane: any
  const draw = async () => {
    await h.clock.advance(0)
    if (pane) await pane.unmount()
    pane = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { bodyColumns: 93, scroll: { bodyRows: 44, offset: 0 }, isFocused: true, placement: 'dock' }, viewport: { columns: 209, rows: 51, isFullscreen: true } })
    return await pane.drawn()
  }
  const band = async () => { const b = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: 209, maxRows: 20 }, viewport: { columns: 209, rows: 51, isFullscreen: true } }); await b.drawn(); await b.unmount() }
  await band(); await draw()
  const press = async (letter: string) => {
    const btn = walk(await draw()).find((n: any) => n.type === 'Button' && n.props?.hotkey === letter)
    if (!btn) throw new Error('no button for key ' + letter)
    await pane.press({ key: btn.props.key })
    await h.clock.advance(50)
  }
  const text = async () => walk(await draw()).filter((n: any) => n.type === 'Text').map((n: any) => (n.children ?? []).filter((c: any) => typeof c === 'string').join('')).join('\n')
  const lines = async (re: RegExp) => (await text()).split('\n').filter(l => re.test(l))
  return { ...h, draw, press, text, lines }
}
const sendAndWait = async (d: { press: (k: string) => Promise<void>; clock: any }) => { await d.press('s'); await d.clock.advance(13000); await d.clock.advance(1000) }
const idsIn = (posts: readonly string[]) => posts.flatMap(p => p.match(/d-demo000\d(?=｜)/g) ?? [])

test('a second painter swaps in: its cells are drawn, and the base still binds every key', async ($, on) => {
  const d = await dock($, on, { painter: 'probe' })
  await d.press('2')
  const tree = await d.draw()
  expect(await d.text()).toContain('PROBE decide')
  const keys = walk(tree).filter((n: any) => n.type === 'Button').map((n: any) => n.props.hotkey)
  for (const k of ['a', 'b', 'c', 'd', 'e', 'j', 'k', 'm', 's', 'u', 'w', '1', '5', '9']) expect(keys).toContain(k)
  expect(walk(tree).some((n: any) => n.type === 'Text' && n.props?.backgroundColor === '#ffcc00')).toBe(true)
  await d.press('5') // a page the painter leaves alone keeps the built-in drawing
  expect((await d.text()).includes('PROBE')).toBe(false)
})

test('the painter is told what a press will send, and an unpicked card is never sent', async ($, on) => {
  const d = await dock($, on, { painter: 'probe', claimFails: [] })
  await d.press('2')
  expect(await d.lines(/^will=/)).toEqual(['will='])
  await d.press('a')
  const will = (await d.lines(/^will=/))[0]
  expect(will.match(/d-demo000\d/g)?.length).toBe(1)
  await sendAndWait(d)
  expect(idsIn(d.posts)).toEqual([will.match(/d-demo000\d/)![0]])
  expect((await d.lines(/^result /)).length).toBe(1)
})

test('two sends: each card says its own result, and pressing again sends neither a sent one nor anything unpicked', async ($, on) => {
  const d = await dock($, on, { painter: 'probe' }) // the registration of d-demo0002 fails
  await d.press('2')
  for (let i = 0; i < 3; i++) {
    const current = (await d.lines(/^> d-demo/))[0]
    if (!current.includes('d-demo0003')) await d.press('a')
    await d.press('j')
  }
  expect((await d.lines(/^will=/))[0].match(/d-demo000\d/g)?.sort()).toEqual(['d-demo0001', 'd-demo0002'])
  await sendAndWait(d)
  const results = await d.lines(/^result /)
  expect(results.find(l => l.includes('d-demo0001'))).toContain('sent')
  expect(results.find(l => l.includes('d-demo0002'))).toContain('failed ')
  expect(results.some(l => l.includes('d-demo0003'))).toBe(false)
  expect(results.join('').includes('disk full')).toBe(false) // the plain sentence, not the raw error
  expect((await d.lines(/^will=/))[0].match(/d-demo000\d/g)).toEqual(['d-demo0002']) // only the failed one goes again
  await sendAndWait(d)
  expect(idsIn(d.posts).filter(id => id === 'd-demo0001').length).toBe(1)
  expect(idsIn(d.posts).includes('d-demo0003')).toBe(false)
})

test('a waiting entry says only what the task says: missing values are null', () => {
  const base: PmTask = { id: 't', short_id: 't', title: '甲', state: 'waiting', owner: '', last_progress_at_ms: null, last_progress: null, next_evidence_due_ms: null, waiting_on: null, overdue: false, stuck: false }
  const none = waitingOf(base, new Map(), 1000)
  expect([none.owner, none.who, none.what, none.etaMs, none.progress, none.progressAgeMs]).toEqual([null, null, null, null, null, null])
  const person = waitingOf({ ...base, waiting_on: 'person:demo/pm msg:X', next_evidence_due_ms: 4000 }, new Map(), 1000)
  expect([person.who, person.what, person.etaMs]).toEqual(['demo/pm', null, 3000])
  const other = { ...base, id: 'u', title: '乙', owner: 'demo/丙' }
  const ref = waitingOf({ ...base, waiting_on: 'task:u@merged' }, new Map([['u', other]]), 1000)
  expect([ref.who, ref.what]).toEqual(['demo/丙', '乙'])
  const unknownRef = waitingOf({ ...base, waiting_on: 'task:zzz' }, new Map(), 1000)
  expect([unknownRef.who, unknownRef.what]).toEqual([null, 'task:zzz'])
  const card = waitingOf({ ...base, waiting_on: 'card:d-1' }, new Map(), 1000)
  expect([card.who, card.what, card.etaMs]).toEqual([null, 'card:d-1', null])
})

test('m on a sent card still gets a typing field from the base, so nothing typed reaches the prompt', async ($, on) => {
  const d = await dock($, on, { painter: 'probe', claimFails: [] })
  await d.press('2')
  await d.press('a')
  await sendAndWait(d)
  await d.press('m')
  const tree = await d.draw()
  expect(walk(tree).filter((n: any) => n.type === 'Input' && n.props?.key === 'v74-note').length).toBe(1)
  expect(walk(tree).some((n: any) => n.type === 'Button' && n.props?.hotkey !== undefined), 'no letter is bound while typing').toBe(false)
})

test('the folded row is the painter\'s own too: it draws it, the page keys stay bound, and its collapse action opens the panel', async ($, on) => {
  const h = await host($, on, { painter: 'probe' })
  const mount = () => $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: 209, maxRows: 20 }, viewport: { columns: 209, rows: 51, isFullscreen: true } })
  let band = await mount()
  const open = await band.drawn()
  if (!walk(open).some((n: any) => n.type === 'Text' && String(n.children?.[0]).startsWith('PROBE folded'))) {
    await band.press({ key: 'pane-toggle' }) // /live-pane left the panel open: fold it
    await h.clock.advance(50)
  }
  await band.unmount()
  band = await mount()
  const tree = await band.drawn()
  expect(walk(tree).filter((n: any) => n.type === 'Text').map((n: any) => String(n.children?.[0])).some(x => x.startsWith('PROBE folded'))).toBe(true)
  const digit = walk(tree).find((n: any) => n.type === 'Button' && n.props?.hotkey === '2')
  expect(digit !== undefined, 'the key that opens the panel is still bound').toBe(true)
  const before = h.opens.length
  await band.press({ key: walk(tree).find((n: any) => n.type === 'Button' && String(n.props?.key).startsWith('dk:')).props.key })
  await h.clock.advance(50)
  expect(h.opens.length).toBeGreaterThan(before)
})
