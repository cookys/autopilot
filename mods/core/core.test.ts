// mods/core/core.test.ts — every-seat core through the engine.
// Run: bash mods/core/run-tests.sh
import type { On } from 'claude-code'
import { test, expect, mock } from 'claude-code/testing'
import { resetCoreStart, stopCoreTimer } from './register'
import type { Step } from './speed'

const HOME = '/work/t'
const AHOME = HOME + '/.autopilot'
const LIVE = '/dev/shm/live-1'
const SID_A = 'sid-aaaa'
const SID_B = 'sid-bbbb'
const CWD = '/work/repo/sub'
const NOW = Date.parse('2026-10-04T10:00:30.000Z')
const SEAT_TPS_FILE = LIVE + '/seat-tps/' + SID_A + '.json'
const isSeatTpsArgv = (line: string) => /^fleet metrics put seat\.tps main=[^ ]* sub=[^ ]* dispatch=[^ ]* dispatch_uncounted=\d+ total=[^ ]* partial=[01] --window-s 60$/.test(line)
const j = (v: unknown) => JSON.stringify(v)

type Tree = Record<string, string>
type World = {
  files: Tree
  writes: string[]
  bodies: Record<string, string>
  reads: string[]
  toasts: string[]
  env: Record<string, string>
  clock: ReturnType<typeof mock.clock>
  stats: Record<string, { size: number; mtimeMs: number }>
}

type Plan = { before: number; after: number; tokens: number; model?: string; thinking?: boolean }
const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* busy */ } }
let TURN_PLAN: Plan[] = []
let TURN_AT = 0

function world(on: On, files: Tree, nowMs = NOW): World {
  const w: World = {
    files, writes: [], bodies: {}, reads: [], toasts: [], stats: {},
    env: { HOME, FLEET_SEAT: 'pm--claude' },
    clock: undefined as never,
  }
  w.clock = mock.clock(on, { now: nowMs })
  on('env.get', ($, e) => ({ value: w.env[e.name] }))
  on('fs.read', ($, e) => {
    w.reads.push(e.path)
    const t = w.files[e.path]
    if (t === undefined) throw new Error('ENOENT ' + e.path)
    return { value: t }
  })
  on('fs.exists', ($, e) => ({ value: w.files[e.path] !== undefined }))
  on('fs.write', ($, e) => { w.writes.push(e.path); w.bodies[e.path] = (e as { text: string }).text; w.files[e.path] = (e as { text: string }).text; return { value: undefined } })
  on('fs.stat', ($, e) => {
    if (w.stats[e.path] !== undefined) return { value: { kind: 'file' as const, isLink: false, ...w.stats[e.path] } }
    if (w.files[e.path] !== undefined) return { value: { kind: 'file' as const, isLink: false, size: w.files[e.path].length, mtimeMs: 0 } }
    return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }
  })
  on('session.id', () => ({ value: SID_A }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.start', () => ({ cwd: CWD }))
  on('session.end', () => ({ sessionId: SID_A }))
  on('turn.step', async function* ($, e) {
    const f = TURN_PLAN[TURN_AT++] as Plan
    spin(f.before)
    yield (f.thinking === true ? { kind: 'thinking', index: 0, text: 'hm' } : { kind: 'text', index: 0, text: 'a' }) as { kind: 'thinking' | 'text'; index: number; text: string }
    spin(f.after)
    yield { kind: 'text', index: 0, text: 'b' } as const
    return { turnId: e.turnId, index: e.index, answer: 'ab', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: f.tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: f.model ?? 'claude-opus-5-5' } } as const
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', ($, e) => { w.toasts.push(e.text); return { value: undefined } })
  return w
}

function base(): Tree {
  const t: Tree = {}
  t[AHOME + '/live-pointer.json'] = j({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AHOME, written_at: '2026-10-04T10:00:00.000Z' })
  return t
}

async function start($: any) {
  await $.session.start({ surface: 'terminal', cwd: CWD })
}

const seatTpsLedgerRow = (over: Record<string, unknown> = {}) => j({
  schema: 'dispatch_usage/1', run_id: 'r-seat-tps', requester: { member: 'pm--claude', session_id: SID_A },
  started_at: Math.floor(Date.now() / 1000) - 10, ended_at: Math.floor(Date.now() / 1000) - 5, wall_secs: 5,
  usage: { output_tokens: 500 }, status: 'ok', ...over,
})
const SEAT_TPS_LEDGER_DIR = HOME + '/.local/state/autopilot'
const SEAT_TPS_LEDGER = SEAT_TPS_LEDGER_DIR + '/dispatch-usage-' + new Date().toISOString().slice(0, 7).replace('-', '') + '.jsonl'
const seedSeatTpsLedger = (w: World, row: string) => { w.files[SEAT_TPS_LEDGER] = row + '\n'; w.stats[SEAT_TPS_LEDGER] = { size: (row + '\n').length, mtimeMs: 0 } }

async function runTurn($: any, tokens: number) {
  TURN_PLAN = [{ before: 20, after: 20, tokens }]
  TURN_AT = 0
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
  for await (const _ of stream) { /* drained */ }
  await stream.result
}

test('seat.tps: a fixed turn.step input publishes matching main tok/s', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push((e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base())
  await runTurn($, 6000) // 6000 output tokens in the 60 s window -> main=100
  await start($)
  await w.clock.advance(10_000)
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBeGreaterThanOrEqual(1)
  expect(kicks[0]).toContain('main=100')
  const file = w.writes.find(p => p === SEAT_TPS_FILE)
  expect(file).toBeDefined()
  const doc = JSON.parse(w.bodies[file as string]) as { main: number; sub: number }
  expect(doc.main).toBe(100)
  expect(doc.sub).toBe(0)
})

const tpsStep = (at: number, over: Partial<Step> = {}): Step => ({
  at, model: 'claude-opus-5-5', isSubagent: false, ttftMs: 100, decodeMs: 1000, outTokens: 100, tps: 100, ...over,
})
async function seatTpsDoc($: any, on: On, list: Step[]) {
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } }))
  on('state.set', (_$, e, next) => {
    if (e.key === 'steps' && e.value && typeof e.value === 'object') return next({ ...e, value: { shape: 'steps-2', value: list } })
    return next(e)
  })
  const w = world(on, base())
  await runTurn($, 6000)
  await start($)
  await w.clock.advance(10_000)
  const file = w.writes.find(p => p === SEAT_TPS_FILE)
  expect(file).toBeDefined()
  return JSON.parse(w.bodies[file as string]) as { at_ms: number; main: number; sub: number; latest: { tps: number; floor: boolean; at_ms: number } | null }
}
const LATEST_AT = 1_700_000_000_000

test('seat.tps latest: the file carries the most recent timed main sample', async ($, on) => {
  const doc = await seatTpsDoc($, on, [
    tpsStep(LATEST_AT - 2000, { tps: 100.4 }),
    tpsStep(LATEST_AT, { tps: 83.6 }),
    tpsStep(LATEST_AT + 1000, { tps: null }),
  ])
  expect(doc.latest).toEqual({ tps: 84, floor: false, at_ms: LATEST_AT })
})

test('seat.tps latest: a later subagent sample does not replace the main sample', async ($, on) => {
  const doc = await seatTpsDoc($, on, [
    tpsStep(LATEST_AT, { tps: 77.2 }),
    tpsStep(LATEST_AT + 1000, { tps: 5, isSubagent: true, agentId: 'a1' }),
  ])
  expect(doc.latest).toEqual({ tps: 77, floor: false, at_ms: LATEST_AT })
})

test('seat.tps latest: no timed main sample leaves latest null, never 0', async ($, on) => {
  const doc = await seatTpsDoc($, on, [
    tpsStep(LATEST_AT, { tps: null }),
    tpsStep(LATEST_AT + 1000, { tps: 50, isSubagent: true, agentId: 'a1' }),
  ])
  expect(doc.latest).toBeNull()
})

test('seat.tps latest: a floor sample reports floor true', async ($, on) => {
  const doc = await seatTpsDoc($, on, [tpsStep(LATEST_AT, { tps: 42.6, floor: true })])
  expect(doc.latest).toEqual({ tps: 43, floor: true, at_ms: LATEST_AT })
})

test('seat.tps: the tick computes every 15 s and spawns `fleet metrics put` at most once per 60 s', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push((e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const files = base()
  const w = world(on, files)
  seedSeatTpsLedger(w, seatTpsLedgerRow())
  await start($)
  await w.clock.advance(30_000)
  expect(w.writes.filter(p => p === SEAT_TPS_FILE).length).toBeGreaterThanOrEqual(2)
  expect(ran.filter(isSeatTpsArgv).length).toBe(1)
})

test('advisory bridge: each new row of this session is one toast with the unchanged text, never repeated', async ($, on) => {
  const files = base()
  files[LIVE + '/advisories/' + SID_A + '.jsonl'] = j({ id: 'a1', kind: 'cost-tracker', severity: 'warn', text: 'cost-tracker: session s has read 1,100 cache tokens — unchanged text', at: '2026-10-04T10:00:10.000Z' }) + '\n'
  const w = world(on, files)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } }))
  await start($)
  expect(w.toasts).toEqual(['cost-tracker: session s has read 1,100 cache tokens — unchanged text'])
  await w.clock.advance(5000)
  expect(w.toasts.length).toBe(1)
})

test('advisory bridge: another session\'s file is never read', async ($, on) => {
  const files = base()
  files[LIVE + '/advisories/' + SID_B + '.jsonl'] = j({ id: 'b1', kind: 'cost-tracker', severity: 'warn', text: 'OTHER SESSION', at: '2026-10-04T10:00:10.000Z' }) + '\n'
  files[LIVE + '/advisories/' + SID_A + '.jsonl'] = j({ id: 'new1', kind: 'cost-tracker', severity: 'warn', text: 'FRESH', at: '2026-10-04T10:00:10.000Z' }) + '\n'
  const w = world(on, files)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '' } }))
  await start($)
  expect(w.toasts).toEqual(['FRESH'])
  expect(w.reads.filter(p => p === LIVE + '/advisories/' + SID_B + '.jsonl')).toEqual([])
})

test('reload: resetCoreStart then the next turn.step re-arms seat.tps', async ($, on) => {
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push((e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base())
  await runTurn($, 6000)
  await start($)
  await w.clock.advance(10_000)
  const beforeReload = ran.filter(isSeatTpsArgv).length
  expect(beforeReload).toBeGreaterThanOrEqual(1)
  stopCoreTimer(undefined) // The host tears down the old registration's timer on reload.
  resetCoreStart()
  await runTurn($, 6000)
  // Advance past the 60-second throttle in register.ts seatTpsTick.
  await w.clock.advance(70_000)
  expect(ran.filter(isSeatTpsArgv).length).toBeGreaterThan(beforeReload)
})

test('seat.worktrees: missing, foreign and malformed snapshots are ignored; null survives and polling is throttled', async ($, on) => {
  const ran: string[] = []
  on('process.run', (_$, e) => { ran.push((e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '', stderr: '' } } })
  const w = world(on, base())
  const file = SEAT_TPS_LEDGER_DIR + '/worktree-count.json'
  await start($)
  await w.clock.advance(5000)
  expect(ran.filter(s => s.includes('seat.worktrees')).length).toBe(0)
  w.files[file] = j({ at_ms: Date.now(), publisher: 'other', values: { worktrees: 12 } })
  await w.clock.advance(600_000)
  expect(ran.filter(s => s.includes('seat.worktrees')).length).toBe(0)
  w.files[file] = '{bad'
  await w.clock.advance(600_000)
  expect(ran.filter(s => s.includes('seat.worktrees')).length).toBe(0)
  w.files[file] = j({ at_ms: Date.now(), publisher: 'pm--claude', values: { worktrees: 12, total_gb: null } })
  await w.clock.advance(600_000)
  const puts = ran.filter(s => s.includes('seat.worktrees'))
  expect(puts.length).toBe(1)
  expect(puts[0]).toContain('worktrees=12 total_gb=null counted_age_s=')
  expect(puts[0]).toContain('--window-s 600')
  await w.clock.advance(595_000)
  expect(ran.filter(s => s.includes('seat.worktrees')).length).toBe(1)
  await w.clock.advance(5000)
  expect(ran.filter(s => s.includes('seat.worktrees')).length).toBe(2)
})
