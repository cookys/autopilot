// mods/live/pane-keep-store-only.test.ts — Fleet 01M8X2KS5Q: a draft on a card that exists only in the card store survives a snapshot refresh and a startup.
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

async function host($: any, on: any, maxRows = 34, where: 'box' | 'dock' = 'box') {
  const hold = { on: false, hits: 0, release: [] as (() => void)[] }
  const root = '/fixture/keep-state'
  const seen: string[] = []
  const AH = root + '/.autopilot', LIVE = '/fixture/live', PROJ = '0123456789abcdef', PUB = '2026-11-01T00:00:00.000Z'
  const ident = 'git-common-dir:' + root + '/.git'
  const files: Record<string, string> = {
    [AH + '/live-pointer.json']: JSON.stringify({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AH, written_at: PUB }),
    [AH + '/session-mode/keep-state.json']: JSON.stringify({ session_id: 'keep-state', level: 'l5', project_key: PROJ, root_run_id: 'root-1', expires_at: '2026-11-05T00:00:00.000Z' }),
    [LIVE + '/runs/' + PROJ + '--root-1.json']: JSON.stringify({ schema: 'autopilot.runs-live/1', scope: { project_key: PROJ, repo_identity: ident, root_run_id: 'root-1' }, published_at: PUB, observed_at: PUB, valid_for_s: 100000, writer: null, runs: [], counts: { confirmed_live: 0, exited: 0, unknown: 0, fresh_bound_s: 30 }, sessions: {} }),
    [root + '/.git/HEAD']: 'ref: refs/heads/main\n',
    [root + '/.git/autopilot/decisions/' + PROJ + '.json']: JSON.stringify({ schema: 'autopilot.decision/2', project_key: PROJ, repo_identity: ident, root_run_id: 'root-1', updated_at: PUB, decisions: [{ id: 'store-only', question: 'Question for store-only?', status: 'open', options: [{ label: 'Alpha', description: 'a' }], opened_at: PUB }] }),
  }
  const store = new Map<string, unknown>()
  const failRead = new Set<string>() // fs.read throws; fs.exists stays on `files`
  const ids = ['keep-1', 'keep-2', 'keep-3']
  const clock = mock.clock(on, { now: Date.parse('2026-11-01T00:00:00Z') })
  const homeOff = { on: false } // the HOME env read is unavailable: env.get('HOME') has no value
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? (homeOff.on ? undefined : root) : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  const broken = new Set<string>() // a dead mount: exists says false, list throws, stat refuses with EIO
  on('fs.read', async (_: any, e: any) => {
    if (failRead.has(e.path)) throw new Error('EIO')
    if (hold.on && e.path.includes('/autopilot/decisions/')) { hold.hits++; await new Promise<void>(r => hold.release.push(r)) }
    seen.push(e.path)
    if (files[e.path] === undefined) throw new Error('ENOENT')
    return { value: files[e.path] }
  })
  on('fs.exists', (_: any, e: any) => ({ value: !broken.has(e.path) && files[e.path] !== undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', (_: any, e: any) => {
    if (failRead.has(e.path) || broken.has(e.path)) throw new Error('ENOENT')
    seen.push('LIST ' + e.path)
    const p = e.path + '/'
    const names = Object.keys(files).filter(k => k.startsWith(p) && !k.slice(p.length).includes('/')).map(k => ({ name: k.slice(p.length), kind: 'file', size: 1, mtimeMs: 0, isLink: false }))
    return { value: names }
  })
  on('fs.stat', (_: any, e: any) => {
    if (broken.has(e.path)) return { deny: e.path + ' failed: EIO' }
    if (Object.keys(files).some(k => e.path.startsWith(k + '/'))) return { deny: e.path + ' failed: ENOTDIR' }
    const isDir = e.path === root || Object.keys(files).some(k => k.startsWith(e.path + '/'))
    if (!isDir && files[e.path] === undefined) return { deny: e.path + ' failed: ENOENT' }
    return { value: { kind: isDir ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false, realPath: e.path } }
  })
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
    const ok = e.argv.includes('decision')
    return { value: { exitCode: ok ? 0 : 1, stdout: ok ? JSON.stringify({ cards: ids.map(card) }) : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.session.start({ surface: 'terminal', cwd: root })
  await clock.advance(5000)
  await $.command.run({ command: 'live-pane', args: '' })

  let band: any
  const draw = async () => {
    if (band) await band.unmount()
    band = await mountSurface($, { dock: where === 'dock', cols: where === 'dock' ? 209 : 199, maxRows, rows: 50 })
    return await band.drawn()
  }
  const settle = async () => { await clock.advance(50) }
  const key = async (letter: string) => {
    const tree = await draw()
    const button = await hotkeyOn(band, letter)
    expect(button !== undefined, 'registered hotkey ' + letter).toBe(true)
    await band.press({ key: button.props.key })
    await settle()
    return await draw()
  }
  const openCard = async (needle = 'store-only') => {
    let tree = await draw()
    const row = walk(tree).find(n => n.type === 'Button' && /^card:/.test(String(n.props?.key)) && text(n).includes(needle))
    // the Pane's list rows are not Buttons: the person walks up to the card with k
    for (let i = 0; where === 'dock' && i < ids.length + 1 && !new RegExp('‣\\s*\\d+\\.[^‣]*' + needle).test(text(await band.drawn())); i++) await key('k')
    if (where === 'dock') tree = await draw()
    if (row === undefined && where === 'dock') { expect(new RegExp('‣\\s*\\d+\\.[^‣]*' + needle).test(text(tree)), 'the cursor is on ' + needle + ': ' + text(tree)).toBe(true); return tree }
    expect(row !== undefined, 'card row ' + needle).toBe(true)
    await band.press({ key: row.props.key })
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
  const mounted = async () => { await draw(); return band }
  return { seen, hold, drop, store, ids, files, failRead, broken, homeOff, mounted, gate, draw, key, openCard, type, noteValue, title, shown, tick, reload, restart, close }
}


// 01MB34RQ: each test runs twice: the band box (199 columns, below the dock width) and the right-side Pane (209 columns)
const tag = (w: 'box' | 'dock') => (w === 'dock' ? ' (dock)' : ' (box 199)')
for (const where of ['box', 'dock'] as const) {


for (const heldTick of [false, true]) {
  test('probe: draft on a store-only card, draw ' + (heldTick ? 'during an in-flight refresh' : 'idle (control)') + tag(where), async ($, on) => {
    const h = await host($, on, undefined, where)
    await h.tick(); await h.tick()
    await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
    await h.openCard()
    if (!(await h.shown()).includes('store-only')) expect([...new Set(h.seen)].join(' | '), 'PATHS').toBe('')
    expect(await h.shown(), 'on store card').toContain('Question for store-only?')
    await h.key('m'); await h.type('store draft')
    expect(await h.noteValue(), 'typed').toBe('store draft')
    if (heldTick) {
      h.hold.on = true
      await h.tick()
      expect(h.hold.hits > 0, 'HELD').toBe(true)
      await h.draw()
      h.hold.on = false
      for (const r of h.hold.release.splice(0)) r()
      await h.tick()
    }
    await h.tick(); await h.draw()
    expect(await h.noteValue(), 'draft after').toBe('store draft')
    await h.close()
  })
}

test('keep-state: startup before the card store has loaded keeps the draft of a store-only card' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  await h.key('m'); await h.type('store draft')
  await h.tick(); await h.drop()
  h.hold.on = true
  const started = $.session.start({ surface: 'terminal', cwd: '/fixture/keep-state' })
  await h.tick()
  await h.draw()
  expect(h.hold.hits > 0, 'HELD').toBe(true)
  h.hold.on = false
  for (const r of h.hold.release.splice(0)) r()
  await started
  await h.tick(); await h.tick()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue()).toBe('store draft')
  await h.close()
})

test('pointer read fails transiently: draft on a store-only card survives after recovery' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  expect(await h.shown(), 'on store card').toContain('Question for store-only?')
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  const pointer = '/fixture/keep-state/.autopilot/live-pointer.json'
  h.failRead.add(pointer)
  await h.tick()
  await h.draw()
  expect(await h.noteValue(), 'draft while pointer unreadable').toBe('store draft')
  h.failRead.delete(pointer)
  await h.tick(); await h.draw()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue(), 'draft after pointer recovery').toBe('store draft')
  await h.close()
})

test('HOME read unavailable: the store is not read, so the draft of a store-only card survives after recovery' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  expect(await h.shown(), 'on store card').toContain('Question for store-only?')
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  h.homeOff.on = true // no HOME: buildSnapshotInto returns the no-pointer snapshot without reading anything
  await h.tick()
  await h.draw()
  expect(await h.noteValue(), 'draft while HOME unreadable').toBe('store draft')
  h.homeOff.on = false
  await h.tick(); await h.draw()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue(), 'draft after HOME recovery').toBe('store draft')
  await h.close()
})

test('common dir unreadable: draft on a store-only card survives after recovery' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  // Null scope identity forces commonDirAt. The store file's repo_identity is still accepted.
  const runs = '/fixture/live/runs/0123456789abcdef--root-1.json'
  const env = JSON.parse(h.files[runs])
  env.scope.repo_identity = null
  h.files[runs] = JSON.stringify(env)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  expect(await h.shown(), 'on store card').toContain('Question for store-only?')
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  const head = '/fixture/keep-state/.git/HEAD'
  h.failRead.add(head)
  await h.tick()
  await h.draw()
  expect(await h.noteValue(), 'draft while common dir unreadable').toBe('store draft')
  h.failRead.delete(head)
  await h.tick(); await h.draw()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue(), 'draft after common dir recovery').toBe('store draft')
  await h.close()
})

test('absent decisions directory counts as read: the draft of a vanished store-only card is dropped' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  const dir = '/fixture/keep-state/.git/autopilot/decisions'
  delete h.files[dir + '/0123456789abcdef.json']
  h.failRead.add(dir) // list of a directory that is not there throws
  await h.tick(); await h.draw(); await h.tick()
  expect(await h.shown()).not.toContain('Question for store-only?')
  expect(await h.noteValue() === 'store draft', 'draft dropped').toBe(false)
  await h.close()
})

test('more store files than the 256-name cap: the store is not fully read, so the draft of a store-only card survives after recovery' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  expect(await h.shown(), 'on store card').toContain('Question for store-only?')
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  // 256 matching names that sort before the store-only card's file: after the cap, its file is not read.
  // They read as valid empty stores, so only the cap itself keeps the store unread.
  const capDir = '/fixture/keep-state/.git/autopilot/decisions'
  const decoys: string[] = []
  for (let i = 0; i < 256; i++) {
    const p = capDir + '/0123456789abcdef--cap' + String(i).padStart(3, '0') + '.json'
    h.files[p] = JSON.stringify({ schema: 'autopilot.decision/2', project_key: '0123456789abcdef', repo_identity: 'git-common-dir:/fixture/keep-state/.git', root_run_id: 'root-1', updated_at: '2026-11-01T00:00:00.000Z', decisions: [] })
    decoys.push(p)
  }
  await h.tick(); await h.draw()
  expect(await h.shown(), 'the card fell past the cap and was not read').not.toContain('Question for store-only?')
  for (const p of decoys) delete h.files[p]
  await h.tick(); await h.draw()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue(), 'draft after recovery').toBe('store draft')
  await h.close()
})

const STORE_DIR = '/fixture/keep-state/.git/autopilot/decisions'
const STORE_FILE = STORE_DIR + '/0123456789abcdef.json'
const faults: [string, (h: any) => () => void][] = [
  ['decisions dir list, exists and stat fail together (not ENOENT)', h => { h.broken.add(STORE_DIR); return () => h.broken.delete(STORE_DIR) }],
  ['one card file cannot be read', h => { h.failRead.add(STORE_FILE); return () => h.failRead.delete(STORE_FILE) }],
  ['one card file does not parse', h => { const was = h.files[STORE_FILE]; h.files[STORE_FILE] = was.slice(0, 20); return () => { h.files[STORE_FILE] = was } }],
]
for (const [name, fault] of faults) {
  test(name + ': draft on a store-only card survives after recovery', async ($, on) => {
    const h = await host($, on, undefined, where)
    await h.tick(); await h.tick()
    await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
    await h.openCard()
    expect(await h.shown(), 'on store card').toContain('Question for store-only?')
    await h.key('m'); await h.type('store draft')
    expect(await h.noteValue(), 'typed').toBe('store draft')
    const heal = fault(h)
    await h.tick(); await h.draw(); await h.tick()
    await h.draw()
    heal()
    await h.tick(); await h.draw()
    expect(await h.shown()).toContain('Question for store-only?')
    expect(await h.noteValue(), 'draft after recovery').toBe('store draft')
    await h.close()
  })
}

test('linked worktree: the HEAD probe under a .git file (ENOTDIR) is absent, so the store is still found' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  const root = '/fixture/keep-state'
  const runs = '/fixture/live/runs/0123456789abcdef--root-1.json'
  const env = JSON.parse(h.files[runs])
  env.scope.repo_identity = null
  h.files[runs] = JSON.stringify(env)
  const was = root + '/.git/autopilot/decisions/0123456789abcdef.json'
  h.files['/fixture/common/autopilot/decisions/0123456789abcdef.json'] = h.files[was]
  delete h.files[was]
  delete h.files[root + '/.git/HEAD']
  h.files[root + '/.git'] = 'gitdir: /fixture/common/worktrees/wt\n'
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  expect(await h.shown()).toContain('Question for store-only?')
  await h.close()
})

test('malformed .git file: draft on a store-only card survives after recovery' + tag(where), async ($, on) => {
  const h = await host($, on, undefined, where)
  const root = '/fixture/keep-state'
  // Null scope identity forces commonDirAt; the marker names no repo_root, so there is no fallback.
  const runs = '/fixture/live/runs/0123456789abcdef--root-1.json'
  const env = JSON.parse(h.files[runs])
  env.scope.repo_identity = null
  h.files[runs] = JSON.stringify(env)
  await h.tick(); await h.tick()
  await h.key('2'); await h.key('j'); await h.key('j'); await h.key('j')
  await h.openCard()
  await h.key('m'); await h.type('store draft')
  expect(await h.noteValue(), 'typed').toBe('store draft')
  const head = h.files[root + '/.git/HEAD']
  delete h.files[root + '/.git/HEAD']
  h.files[root + '/.git'] = 'gitd' // caught mid-write
  await h.tick(); await h.draw(); await h.tick()
  await h.draw()
  delete h.files[root + '/.git']
  h.files[root + '/.git/HEAD'] = head
  await h.tick(); await h.draw()
  expect(await h.shown()).toContain('Question for store-only?')
  expect(await h.noteValue(), 'draft after recovery').toBe('store draft')
  await h.close()
})
}
