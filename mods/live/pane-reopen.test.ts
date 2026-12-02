// mods/live/pane-reopen.test.ts — Fleet 01M8W0SR37: the person's pane choice survives a session restart
// and a plugin reload, without the pane ever opening on its own:
//   1. startLive restores an open pane (stored 1 → markPaneOpen → the v7.4 band draws expanded).
//   2. a stored/absent closed choice keeps it closed (▾展開, no v7.4 frame).
//   3. the tick persists the open/closed choice to the `live_pane_open` atom on change (w toggle drives it)
//      and a restart restores either value.
//   4. After a plugin reload (resetLiveStart), the first band render re-runs startLive: the /live-pane
//      command re-registers and the stored open choice re-opens the pane — the ctl incident scenario.
// The kit's top-level `$` has no state API of its own (see live.test.ts), so the tests never touch
// `$.state` directly: the band's own tick persists the choice and startLive restores it — the real
// write/read paths, end to end.
// Run through `bash mods/live/run-tests.sh`.
import { test, expect, mock } from 'claude-code/testing'
import type { On } from 'claude-code'
import { makeT } from './i18n'
import { resetLiveStart } from './register'

const HOME = '/fake/pane-reopen-home'
const LIVE = '/fake/pane-reopen-live'
const REPO = '/work/pane-reopen-repo'
const SID = 'pane-reopen-1'
const KEY = '[REDACTED]'
const PUBLISHED = '2026-10-04T10:00:00.000Z'
const NOW = Date.parse(PUBLISHED) + 30_000
const PANE = 'autopilot-live'

const text = (n: any): string => (typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join('') : n?.props?.label ?? text(n?.children ?? []))
const walk = (n: any): Node[] => (!n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)])
const byKey = (n: any, key: string): Node | undefined => walk(n).find(x => x.props?.key === key)
type Node = { type?: string; props?: Record<string, any>; children?: any[] }

function host(on: On) {
  const now = NOW
  const published = new Date(now - 30_000).toISOString()
  const files: Record<string, string> = {
    [HOME + '/.autopilot/live-pointer.json']: JSON.stringify({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: HOME + '/.autopilot' }),
    [LIVE + '/runs/' + KEY + '.json']: JSON.stringify({
      schema: 'autopilot.runs-live/1',
      scope: { project_key: KEY, root_run_id: null },
      published_at: published,
      valid_for_s: 180,
      runs: [],
      counts: { confirmed_live: 0, exited: 0, unknown: 0 },
    }),
    [LIVE + '/load-source.json']: JSON.stringify({ schema: 'autopilot.load-source/1', source: 'dev', flags: [] }),
    [REPO + '/.git/HEAD']: 'ref: refs/heads/main\n',
    [HOME + '/.autopilot/session-mode/' + SID + '.json']: JSON.stringify({ session_id: SID, project_key: KEY, expires_at: '2026-10-05T10:00:00.000Z' }),
    [LIVE + '/codeforge/pet.json']: JSON.stringify({ schema: 'codeforge.pet-view/1', pet: { name: 'Ferris', level: 1 } }),
  }
  const pmJson = JSON.stringify({
    schema: 'fleet.pm.status',
    schema_version: 1,
    generated_at_ms: now,
    selector: null,
    projects: [{ project: 'autopilot', root_id: 'r1', counts: { stuck: 1, overdue: 0, running: 2, waiting: 1, total: 4 }, tasks: [] }],
  })
  const decideJson = JSON.stringify({ cards: [] })
  const commands: string[] = []
  const clock = mock.clock(on, { now })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? HOME : e.name === 'AUTOPILOT_LOCALE' ? 'zh-TW' : undefined }))
  on('fs.read', (_, e) => { if (!(e.path in files)) throw new Error('ENOENT'); return { value: files[e.path] } })
  on('fs.exists', (_, e) => ({ value: e.path in files }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', () => ({ value: [] }))
  on('fs.stat', (_, e) => {
    if (!(e.path in files) && e.path !== REPO) throw new Error('ENOENT')
    return { value: { kind: e.path === REPO ? 'dir' : 'file', size: files[e.path]?.length ?? 1, mtimeMs: now, isLink: false, realPath: e.path } }
  })
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: SID }))
  on('session.cwd', () => ({ value: REPO }))
  on('session.root', () => ({ value: REPO }))
  on('session.start', () => ({ cwd: REPO }))
  on('session.end', () => ({ sessionId: SID }))
  on('command.register', (_, e) => { commands.push(e.name); return { value: { command: e.name } } })
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine' as const, ref: 0 }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.scroll', () => ({ value: undefined }))
  on('ui.focus', () => ({ value: undefined }))
  on('process.run', (_, e0) => {
    const e = { ...e0, argv: e0.argv[0] === 'nice' ? e0.argv.slice(3) : e0.argv } // the band polls run behind `nice -n 10` (pollgate.ts)
    if (e.argv[0] === 'fleet' && e.argv[1] === 'pm') {
      return { value: { exitCode: 0, stdout: pmJson, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[0] === 'fleet' && e.argv[1] === 'decision') {
      return { value: { exitCode: 0, stdout: decideJson, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { clock, commands }
}

const mountBand = ($: any, columns = 195, maxRows = 20) => $.ui.mount({
  plugin: 'autopilot',
  surface: 'terminal',
  component: 'AbovePrompt',
  props: { bodyColumns: columns, maxRows, view: { agentId: undefined } },
  viewport: { columns, rows: 50, isFullscreen: true },
})

const settle = async (h: { clock: ReturnType<typeof mock.clock> }) => {
  await Promise.resolve()
  await Promise.resolve()
  await h.clock.advance(0)
  await Promise.resolve()
}

const boot = async ($: any, h: { clock: ReturnType<typeof mock.clock> }) => {
  await $.session.start({ surface: 'terminal', cwd: REPO })
  await h.clock.advance(5000)
  await h.clock.advance(5000)
}

// a full restart: the session ends and a fresh session.start fires (the first hook of a new session)
const restart = async ($: any, h: { clock: ReturnType<typeof mock.clock> }) => {
  resetLiveStart()
  await boot($, h)
}

const expandOnce = async ($: any, h: { clock: ReturnType<typeof mock.clock> }) => {
  const band = await mountBand($)
  await band.drawn()
  await band.press({ key: 'band-hotkey:w' }) // collapsed -> expanded
  await settle(h)
  await h.clock.advance(5000) // the tick persists the open choice
  await band.unmount()
  await $.session.end({ reason: 'exit' })
  return band
}

test('pane-reopen 1: a stored open choice re-opens the pane on session start', async ($, on) => {
  const h = host(on)
  await boot($, h)
  await expandOnce($, h) // the person opens the pane; the tick stores 1

  await restart($, h) // startLive: markPaneClosed first, then the stored 1 re-opens it
  const band = await mountBand($)
  const tree = await band.drawn()
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▴收合')
  expect(text(byKey(tree, 'v74-top'))).toMatch(/^╭─ 現況/)
  await band.unmount()
  await $.session.end({ reason: 'exit' })
})

test('pane-reopen 2: a stored closed choice (and an absent one) keeps the pane closed', async ($, on) => {
  const h = host(on)
  await boot($, h) // no stored choice yet: the absent case
  const band = await mountBand($)
  let tree = await band.drawn()
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▾展開')
  expect(byKey(tree, 'v74-top')).toBeUndefined()
  await band.unmount()
  await $.session.end({ reason: 'exit' })

  await restart($, h) // the first boot's ticks have stored 0: the stored-closed case
  const band2 = await mountBand($)
  tree = await band2.drawn()
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▾展開')
  expect(byKey(tree, 'v74-top')).toBeUndefined()
  await band2.unmount()
  await $.session.end({ reason: 'exit' })
})

test('pane-reopen 3: the tick persists the choice on change; a restart restores open and closed alike', async ($, on) => {
  const h = host(on)
  await boot($, h)
  await expandOnce($, h) // w -> the tick stores 1

  await restart($, h)
  const band = await mountBand($)
  let tree = await band.drawn()
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▴收合') // the stored 1 restored
  await band.press({ key: 'letter:w' }) // expanded -> collapsed
  await settle(h)
  await h.clock.advance(5000) // the tick stores 0
  await band.unmount()
  await $.session.end({ reason: 'exit' })

  await restart($, h)
  const band2 = await mountBand($)
  tree = await band2.drawn()
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▾展開') // the stored 0 restored
  await band2.unmount()
  await $.session.end({ reason: 'exit' })
})

test('pane-reopen 4: after a plugin reload the first band render re-inits and restores the open pane', async ($, on) => {
  const h = host(on)
  await boot($, h)
  expect(h.commands.filter(c => c === 'live-pane').length).toBe(1)
  const band = await mountBand($)
  await band.drawn()
  await band.press({ key: 'band-hotkey:w' }) // the person opens the pane; the next tick persists the choice
  await settle(h)
  await h.clock.advance(5000)
  await settle(h) // the tick's store write is fire-and-forget: let it land before the reload reads it
  await band.unmount()

  resetLiveStart() // /reload-plugins re-runs `register` but not `session.start`
  const band2 = await mountBand($) // the first hook after the reload
  const tree = await band2.drawn()
  // no session.start fired, so the restored open band proves startLive re-ran and read the stored choice
  // (the kit does not re-report a re-registered command, so the command count is not evidence here)
  expect(text(byKey(tree, 'pane-toggle')).trim()).toBe('▴收合')
  await band2.unmount()
  await $.session.end({ reason: 'exit' })
})
