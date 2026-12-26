// mods/live/pane-poll.test.ts — the console / seat-quota polls run on the real tick (register.ts liveTick -> fleetTick), whatever page the pane shows and with the pane closed.
// Regression (codeforge, feat/pane-batch2 046c8dc62 vs batch1 r4 083cf2e91): with a recording fake `fleet`, batch2 ran only `fleet tasks`; `fleet console --json` and
// `fleet seats --quota --json` were never run, so every framed page drew 「待決 ? 張（無來源：沒有 console 快照）」 and 「花費 ✗ 無來源：fleet seats --quota 還沒有結果」.
// Root cause: fleetTick / consoleTick gated both polls on `consoleOn` (a repo with .claude/console.json mode program), while batch2 draws the framed pages (which read
// both sources) in EVERY session. The world below has NO console.json, like the codeforge repro: red before the fix, green after.
// The last case (console.json present) is the positive control: the recorder sees the calls when the old gate is open, so a green run is not a deaf recorder.
// Run through `bash mods/live/run-tests.sh`.
import type { EngineInterface, On } from 'claude-code'
import { test, expect, mock } from 'claude-code/testing'
import { frameKey, liveTick, v74CtxOf } from './register'
import { seatQuota } from './pages/now'

const SURFACE = 'terminal'
const HOME = '/fake/home'
const AHOME = HOME + '/.autopilot'
const LIVE = '/fake/live'
const REPO = '/work/repo'
const CWD = REPO + '/sub'
const KEY = '0000000000000001'
const ROOT = 'root-1'
const SID = 'sid-aaaa'
const PUBLISHED = '2026-10-04T10:00:00.000Z'
const NOW_FRESH = Date.parse('2026-10-04T10:00:30.000Z')
const PANE_ID = 'autopilot-live'
const TICK_MS = 5000
const TICKS = 3 // "within a few ticks": the first tick runs both (the feeds' 60 s throttle starts empty); three leave room for a slow first one

type Tree = Record<string, string>
const j = (v: unknown): string => JSON.stringify(v)

function envelope(rootRunId: string | null) {
  return {
    schema: 'autopilot.runs-live/1',
    scope: { project_key: KEY, repo_identity: 'git-common-dir:' + REPO + '/.git', root_run_id: rootRunId },
    published_at: PUBLISHED, observed_at: PUBLISHED, valid_for_s: 180, writer: null,
    runs: [{ run_id: 'r1', role: 'implementer', runner: 'codex', model: 'gpt', root_run_id: ROOT, started_at: '2026-10-04T09:50:00.000Z', fact_at: '2026-10-04T09:50:00.000Z', elapsed_s: 600, phase: 'running', alive: true, probe_age_s: 5, stall: false, rc: null, final_status: null }],
    counts: { confirmed_live: 1, exited: 0, unknown: 0, fresh_bound_s: 30 },
    sessions: { [SID]: { session_usd: 0.42, as_of: PUBLISHED } },
    host_today_usd: 3.1, host_today_as_of: PUBLISHED,
  }
}

function baseFiles(extra: Tree = {}): Tree {
  return {
    [AHOME + '/config.json']: j({ live: { consolefeed_seats: ['pm--claude'] } }),
    [AHOME + '/live-pointer.json']: j({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AHOME, written_at: PUBLISHED }),
    [AHOME + '/session-mode/' + SID + '.json']: j({ session_id: SID, level: 'l5', project_key: KEY, root_run_id: ROOT, expires_at: '2026-10-05T10:00:00.000Z' }),
    [LIVE + '/runs/' + KEY + '--' + ROOT + '.json']: j(envelope(ROOT)),
    [LIVE + '/runs/' + KEY + '.json']: j(envelope(null)),
    [LIVE + '/context/' + SID + '.json']: j({ schema_version: 1, written_at: '2026-10-04T10:00:20.000Z', context_window: { used_percentage: 37 } }),
    [REPO + '/.git/HEAD']: 'ref: refs/heads/main\n', // the repo root: findConsoleConfig stops here and reads .claude/console.json (absent unless `extra` puts it there)
    ...extra,
  }
}

type World = { seat: string; files: Tree; runs: string[][]; panes: string[]; clock: ReturnType<typeof mock.clock>; tmuxRuns: string[][]; tmux: { env: boolean; answer: { exitCode: number; stdout: string } } }

function listDir(files: Tree, dirPath: string) {
  const prefix = dirPath.replace(/\/$/, '') + '/'
  const seen = new Map<string, 'file' | 'dir'>()
  for (const p of Object.keys(files)) {
    if (!p.startsWith(prefix)) continue
    const rest = p.slice(prefix.length)
    const slash = rest.indexOf('/')
    if (slash === -1) seen.set(rest, 'file')
    else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), 'dir')
  }
  if (seen.size === 0) throw new Error('ENOENT ' + dirPath)
  return [...seen].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false as const }))
}

function statPath(files: Tree, p: string, resolve?: boolean) {
  if (files[p] !== undefined) return { kind: 'file' as const, isLink: false as const, size: files[p].length, mtimeMs: 0 }
  const prefix = p.replace(/\/$/, '') + '/'
  if (p === CWD || p === REPO || Object.keys(files).some(k => k.startsWith(prefix))) return { kind: 'dir' as const, isLink: false as const, size: 0, mtimeMs: 0, realPath: resolve ? p : undefined }
  throw new Error('ENOENT ' + p)
}

// the engine below the mod; the fake `fleet` records every argv it is asked to run and fails each one (exit 1, no output), as a host without a fleet bus would
function world(on: On, files: Tree, fleet?: (argv: readonly string[]) => string | null, extraEnv: Record<string, string> = {}): World {
  const w: World = { seat: 'pm--claude', files, runs: [], panes: [], clock: undefined as never, tmuxRuns: [], tmux: { env: false, answer: { exitCode: 0, stdout: '1 1\n' } } }
  w.clock = mock.clock(on, { now: NOW_FRESH })
  on('env.get', (_$, e) => ({ value: ({ HOME, FLEET_SEAT: w.seat, AUTOPILOT_LOCALE: 'zh-TW', ...extraEnv, ...(w.tmux.env ? { TMUX: '/tmp/tmux-1/default,1,0', TMUX_PANE: '%1' } : {}) } as Record<string, string>)[e.name] }))
  on('fs.read', (_$, e) => {
    const t = w.files[e.path]
    if (t === undefined) throw new Error('ENOENT ' + e.path)
    return { value: t }
  })
  on('fs.exists', (_$, e) => ({ value: w.files[e.path] !== undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', (_$, e) => ({ value: listDir(w.files, e.path) }))
  on('fs.stat', (_$, e) => ({ value: statPath(w.files, e.path, e.resolve) }))
  on('config.list', () => ({ value: [] }))
  on('session.id', () => ({ value: SID }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.root', () => ({ value: REPO }))
  on('session.start', () => ({ cwd: CWD }))
  on('session.end', () => ({ sessionId: SID }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine' as const, ref: 0 }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', (_$, e) => { if (!w.panes.includes(e.id)) w.panes.push(e.id); return { value: { isPlaced: true } } })
  on('ui.close', (_$, e) => { w.panes = w.panes.filter(id => id !== e.id); return { value: undefined } })
  on('ui.panes', () => ({ value: w.panes.map(id => ({ id, title: 'Autopilot', isShown: true, isFocused: false, isPlaced: true })) }))
  on('process.run', (_$, e) => {
    if (e.argv[0] === 'tmux') { w.tmuxRuns.push([...e.argv]); return { value: { ...w.tmux.answer, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } }
    w.runs.push([...e.argv])
    const ok = fleet?.(e.argv) ?? null // null = fail, as every case without a `fleet` answerer
    return { value: { exitCode: ok === null ? 1 : 0, stdout: ok ?? '', stderr: ok === null ? 'fake fleet: no bus' : '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return w
}

// frameKey only needs a redraw call from the engine it is handed (panePagePress); the page state it sets is the loaded mod's own (same module instance as the hooks)
const keyEngine = { ui: { invalidate: () => undefined } } as unknown as EngineInterface

// the framed pane (no legacyTabs: the batch2 pane every session draws)
const PANE_PROPS = { title: 'Autopilot', isFocused: false, bodyColumns: 120, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 40 }, view: { agentId: undefined } }
const mountPane = ($: any) => $.ui.mount({ plugin: 'autopilot', surface: SURFACE, component: 'Pane', requestId: PANE_ID, props: PANE_PROPS, viewport: { columns: 160, rows: 50, isFullscreen: true } })
async function drawPane($: any, errors: string[], at: string): Promise<void> {
  try {
    const pane = await mountPane($)
    await pane.drawn()
    await pane.unmount()
  } catch (e) {
    errors.push(at + ': ' + (e instanceof Error ? e.message : String(e)))
  }
}

const unnice = (a: string[]): string[] => {
  // the band polls run behind the per-host cache's flock wrapper (fleetcache.ts) or, degraded, bare `nice -n 10` (pollgate.ts)
  if (a[0] === 'flock') {
    const i = a.indexOf('nice')
    if (i !== -1) return a.slice(i + 3)
  }
  return a.slice(0, 3).join(' ') === 'nice -n 10' ? a.slice(3) : a
}
const isConsoleRun = (a: string[]): boolean => a.join(' ').endsWith('fleet console --json') // plain, or behind `env FLEET_CONSOLE_INGEST_FROM=...`
const isSeatsRun = (a: string[]): boolean => a.join(' ') === 'fleet seats --quota --json'
const isTasksRun = (a: string[]): boolean => { const u = unnice(a); return u[0] === 'node' && u[1].endsWith('/scripts/fleet-rows.js') } // the Fleet tab's slimming script (fleet.ts fleetArgv)
const isPmRun = (a: string[]): boolean => a.join(' ').endsWith('fleet pm status --json')

async function runTicks($: any, w: World, page: string | null): Promise<{ console: number; seats: number; tasks: number; pm: number; drawErrors: string[] }> {
  const drawErrors: string[] = []
  for (let i = 0; i < TICKS; i++) {
    await w.clock.advance(TICK_MS)
    if (page !== null) await drawPane($, drawErrors, page + ' tick ' + (i + 1))
  }
  const got = { console: w.runs.filter(isConsoleRun).length, seats: w.runs.filter(isSeatsRun).length, tasks: w.runs.filter(isTasksRun).length, pm: w.runs.filter(isPmRun).length, drawErrors }
  // a real exit cancels the mod's 5 s timer (register.ts session.end), so the next case's session.start arms a timer on ITS clock
  try { await $.session.end({ reason: 'exit' }) } catch (_e) { /* a kit that cannot end the session: the next start still runs */ }
  return got
}

// the start of a case: an empty seat-feed throttle (module state shared by every test in this file, as a fresh session would have) and the session started
async function begin($: any): Promise<void> {
  seatQuota.reset()
  await $.session.start({ surface: SURFACE, cwd: CWD })
}

const PAGES_OPEN = ['now', 'decide', 'fleet', 'quota', 'dispatch', 'hygiene', 'review', 'spend'] as const

for (const page of PAGES_OPEN) {
  test('pane-poll: pane open on ' + page + ', no console.json: `fleet console --json` and `fleet seats --quota --json` each run within ' + TICKS + ' ticks', async ($, on) => {
    const w = world(on, baseFiles())
    await begin($)
    w.panes.push(PANE_ID) // the pane is open: $.ui.panes() lists it, as after the i or /live-pane
    await frameKey(keyEngine, { kind: 'page', to: page })
    const errors: string[] = []
    await drawPane($, errors, page + ' before the first tick')
    const got = await runTicks($, w, page)
    expect(got.tasks, page + ': control: the tick ran (fleet tasks) ' + j(w.runs)).toBeGreaterThan(0)
    expect(got.console, page + ': fleet console --json runs ' + j(w.runs)).toBeGreaterThan(0)
    expect(got.seats, page + ': fleet seats --quota --json runs ' + j(w.runs)).toBeGreaterThan(0)
    expect([...errors, ...got.drawErrors], page + ': the page draws without throwing').toEqual([])
  })
}

test('pane-poll: pane closed, no console.json: `fleet console --json` and `fleet seats --quota --json` each run within ' + TICKS + ' ticks', async ($, on) => {
  const w = world(on, baseFiles())
  await begin($)
  const got = await runTicks($, w, null)
  expect(w.panes, 'the pane was never opened').toEqual([])
  expect(got.tasks, 'control: the tick ran (fleet tasks) ' + j(w.runs)).toBeGreaterThan(0)
  expect(got.console, 'fleet console --json runs ' + j(w.runs)).toBeGreaterThan(0)
  expect(got.seats, 'fleet seats --quota --json runs ' + j(w.runs)).toBeGreaterThan(0)
})

test('pane-poll: an unlisted seat skips fleet console and still polls seat quota within three ticks', async ($, on) => {
  const w = world(on, baseFiles())
  w.seat = 'autopilot--claude'
  await begin($)
  const got = await runTicks($, w, null)
  expect(got.console).toBe(0)
  expect(got.seats).toBeGreaterThan(0)
})

test('pane-poll positive control: with .claude/console.json mode program the recorder sees both polls (pane closed), so a green case above is not a deaf recorder', async ($, on) => {
  const w = world(on, baseFiles({ [REPO + '/.claude/console.json']: j({ schema: 'autopilot.console/1', mode: 'program' }) }))
  await begin($)
  const got = await runTicks($, w, null)
  expect(got.console, 'console mode: fleet console --json runs ' + j(w.runs)).toBeGreaterThan(0)
  expect(got.seats, 'console mode: fleet seats --quota --json runs ' + j(w.runs)).toBeGreaterThan(0)
})

// ---- the attach gate (fleet 01M8RG3KP61KP8RJ9QPC95NZ7K): fleet tasks / fleet pm status / fleet console run only while a tmux client watches this pane, behind `nice -n 10` ----
const polls = (w: World) => ({ tasks: w.runs.filter(isTasksRun), pm: w.runs.filter(isPmRun), console: w.runs.filter(isConsoleRun) })

test('attach gate: tmux in use, no client attached -> none of the three fleet polls is run (the tmux probe is)', async ($, on) => {
  const w = world(on, baseFiles())
  w.tmux = { env: true, answer: { exitCode: 0, stdout: '0 1\n' } }
  await begin($)
  await runTicks($, w, null)
  const p = polls(w)
  expect(w.tmuxRuns.length, 'control: the probe ran ' + j(w.tmuxRuns)).toBeGreaterThan(0)
  expect([p.tasks.length, p.pm.length, p.console.length], 'fleet tasks / pm status / console runs ' + j(w.runs)).toEqual([0, 0, 0])
})

test('attach gate: window not shown (attached session, window_active 0) -> the three polls are not run', async ($, on) => {
  const w = world(on, baseFiles())
  w.tmux = { env: true, answer: { exitCode: 0, stdout: '1 0\n' } }
  await begin($)
  await runTicks($, w, null)
  const p = polls(w)
  expect([p.tasks.length, p.pm.length, p.console.length]).toEqual([0, 0, 0])
})

test('attach gate: a client is attached -> the three polls run, each behind nice -n 10; the probe is asked at most once per cache window', async ($, on) => {
  const w = world(on, baseFiles())
  w.tmux = { env: true, answer: { exitCode: 0, stdout: '1 1\n' } }
  await begin($)
  await runTicks($, w, null)
  const p = polls(w)
  expect(p.tasks.length, 'fleet tasks ' + j(w.runs)).toBeGreaterThan(0)
  expect(p.pm.length, 'fleet pm status ' + j(w.runs)).toBeGreaterThan(0)
  expect(p.console.length, 'fleet console ' + j(w.runs)).toBeGreaterThan(0)
  for (const a of [...p.tasks, ...p.pm, ...p.console]) expect(a.slice(0, 3), 'nice prefix on ' + j(a)).toEqual(['nice', '-n', '10'])
  expect(w.tmuxRuns[0], 'the probe asks this pane').toEqual(['tmux', 'display-message', '-p', '-t', '%1', '#{session_attached} #{window_active}'])
  expect(w.tmuxRuns.length, 'TICKS ticks of 5 s: one probe per 5 s window, shared by the polls ' + j(w.tmuxRuns)).toBeLessThanOrEqual(TICKS)
})

test('attach gate: the tmux probe fails -> the polls run as before', async ($, on) => {
  const w = world(on, baseFiles())
  w.tmux = { env: true, answer: { exitCode: 1, stdout: '' } }
  await begin($)
  await runTicks($, w, null)
  const p = polls(w)
  expect(p.tasks.length > 0 && p.pm.length > 0 && p.console.length > 0, 'all three poll ' + j(w.runs)).toBe(true)
})

test('attach gate: tmux not in use (no TMUX) -> no probe, the polls run as before', async ($, on) => {
  const w = world(on, baseFiles())
  await begin($)
  await runTicks($, w, null)
  const p = polls(w)
  expect(w.tmuxRuns, 'no probe').toEqual([])
  expect(p.tasks.length > 0 && p.pm.length > 0 && p.console.length > 0, 'all three poll ' + j(w.runs)).toBe(true)
})

// ---- first fill (fleet 01M8WJ52DX7EGWJ3M989F1KZ2F) ----
const PM_OK = j({ schema: 'fleet.pm.status', schema_version: 1, generated_at_ms: 1, selector: null, projects: [] })
const TASKS_OK = '[]'
const CONSOLE_OK = j({ schema: 'fleet.console/1', generated_at_ms: 1, sources: {}, counts: { decisions: 0, exceptions: 0, quota_risk: 0, tabs: {}, summary: { lines: {}, hosts: {}, hints: 0, quota_worst: null } }, items: [], cards: [], lines: [] })
function fleetOk(argv: readonly string[]): string | null {
  const a = [...argv]
  if (isPmRun(a)) return PM_OK
  if (isTasksRun(a)) return TASKS_OK
  if (isConsoleRun(a)) return CONSOLE_OK
  return null
}
const counts = (w: World): number[] => { const p = polls(w); return [p.pm.length, p.tasks.length, p.console.length] }
const UNSEEN = { exitCode: 0, stdout: '0 1\n' }
const SEEN = { exitCode: 0, stdout: '1 1\n' }
async function ticks($: any, w: World, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await w.clock.advance(TICK_MS)
}

// The feeds are module state: the cases below run in this order (closed leaves them empty).
test('first fill: pane closed + unseen + empty -> pm / tasks / console are not run', async ($, on) => {
  const w = world(on, baseFiles(), fleetOk)
  w.tmux = { env: true, answer: UNSEEN }
  await begin($)
  await ticks($, w, 16) // 80 s, past the 30 s / 60 s feed TTLs
  expect(counts(w), j(w.runs)).toEqual([0, 0, 0])
  await $.session.end({ reason: 'exit' })
})

test('first fill: pane open + unseen + empty -> each fetched once; with data, nothing more past 60 s', async ($, on) => {
  const w = world(on, baseFiles(), fleetOk)
  w.tmux = { env: true, answer: UNSEEN }
  await begin($)
  await $.command.run({ command: 'live-pane' })
  await ticks($, w, 3)
  expect(counts(w), 'first fill ' + j(w.runs)).toEqual([1, 1, 1])
  await ticks($, w, 16)
  expect(counts(w), 'has data: the gate holds ' + j(w.runs)).toEqual([1, 1, 1])
  await $.session.end({ reason: 'exit' })
})

// ---- the 8 待辦 store read (lane todopage2-1224): the ctx wiring and the direct (never cached) runner ----
const STORE_JSON = JSON.stringify({ schema: 'autopilot.decision/2', decisions: [{ id: 'd-poll00001', title: '等你動手的卡', question: '到 live pane 打 yes', status: 'awaiting_operator_action', operator_steps: ['打 yes'] }] })
const isStoreRun = (a: string[]): boolean => unnice(a)[0] === 'node' && unnice(a)[1].endsWith('open-decision.js') && unnice(a).includes('show')

test('v74 ctx: the awaiting feed’s fetchedMs/error reach v74CtxOf as awaitingFetchedMs / ages.todo / errors.todo (negative: drop the wiring line and this goes red)', async ($, on) => {
  // a duck-typed engine on THIS file's register instance: liveTick -> kickV74Seen fills the module feeds
  // this v74CtxOf reads (a session-driven tick would run the hooks module's own instance, another module state)
  let now = NOW_FRESH
  const runs: string[][] = []
  const run = async (argv: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
    runs.push([...argv])
    const a = unnice([...argv])
    if (a[0] === 'tmux') return SEEN // attached and the window is shown: the poll gate opens
    if (a[0] === 'node' && a[1].endsWith('open-decision.js') && a.includes('show')) return { exitCode: 0, stdout: STORE_JSON, stderr: '' }
    return { exitCode: 1, stdout: '', stderr: 'fake fleet: no bus' }
  }
  const engine = {
    clock: { now: async () => now },
    env: { get: async () => undefined },
    process: { run },
    fs: { read: async () => { throw new Error('ENOENT') }, write: async () => ({ value: undefined }), stat: async () => { throw new Error('ENOENT') }, exists: async () => ({ value: false }), list: async () => { throw new Error('ENOENT') } },
    state: { get: async () => ({ value: undefined }), set: async () => ({ value: undefined }) },
    ui: { invalidate: async () => ({ value: undefined }), toast: async () => ({ value: undefined }) },
    plugin: { root: '/fake/live' },
  } as never
  await liveTick(engine)
  now += TICK_MS
  await new Promise(r => setTimeout(r, 20)) // settles the fire-and-forget feed chains
  const ctx = await v74CtxOf(engine)
  expect(typeof ctx.awaitingFetchedMs, 'the store was read: awaitingFetchedMs is set ' + j(runs)).toBe('number')
  expect(ctx.ages.todo, 'ages.todo carries the same value for the 8 待辦 frame age').toBe(ctx.awaitingFetchedMs)
  expect(ctx.errors.todo, 'a clean read carries no error').toBe(null)
  expect((ctx.awaiting ?? []).some(c => c.title === '等你動手的卡'), 'the card reaches the page ctx').toBe(true)
})

test('the awaiting store read runs direct, never through the per-host cache (the cache key is the argv alone; two seats in different repos would read each other’s cards)', async ($, on) => {
  const XDG = '/fake/xdg-runtime'
  const files = baseFiles({ [XDG + '/autopilot-band-fleet/.keep']: 'x' }) // fleetcache.ts DIR_NAME = autopilot-band-fleet
  const w = world(on, files, argv => (argv[0] === 'mkdir' ? '' : isStoreRun(argv) ? STORE_JSON : fleetOk(argv)), { XDG_RUNTIME_DIR: XDG })
  w.tmux = { env: true, answer: SEEN }
  await begin($)
  await ticks($, w, 30)
  const direct = w.runs.filter(isStoreRun)
  expect(direct.length, 'the store read ran ' + j(w.runs)).toBeGreaterThan(0)
  expect(direct.every(a => a[0] === 'node'), 'every store read is a direct exec, not flock/cache-wrapped ' + j(w.runs)).toBe(true)
  await $.session.end({ reason: 'exit' })
})
