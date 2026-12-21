// mods/core/entry-worker.test.ts — worker composed entry (mods/register.ts) through the engine.
// Fixed turn.step input: UI module load count 0, seat.tps still published.
import type { On } from 'claude-code'
import { test, expect, mock } from 'claude-code/testing'
import { LOADED_UI_MODULES } from '../register'

const HOME = '/work/t'
const AHOME = HOME + '/.autopilot'
const LIVE = '/dev/shm/live-1'
const SID_A = 'sid-aaaa'
const CWD = '/work/repo/sub'
const NOW = Date.parse('2026-10-04T10:00:30.000Z')
const SEAT_TPS_FILE = LIVE + '/seat-tps/' + SID_A + '.json'
const isSeatTpsArgv = (line: string) => /^fleet metrics put seat\.tps main=[^ ]* sub=[^ ]* dispatch=[^ ]* dispatch_uncounted=\d+ total=[^ ]* partial=[01] --window-s 60$/.test(line)
const j = (v: unknown) => JSON.stringify(v)

type Tree = Record<string, string>
type Plan = { before: number; after: number; tokens: number }
const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* busy */ } }
let TURN_PLAN: Plan[] = []
let TURN_AT = 0

function world(on: On, files: Tree, nowMs = NOW) {
  const w = {
    files, writes: [] as string[], bodies: {} as Record<string, string>,
    env: { HOME, FLEET_SEAT: 'worker--claude' } as Record<string, string>,
    clock: undefined as never as ReturnType<typeof mock.clock>,
    commands: [] as string[],
  }
  w.clock = mock.clock(on, { now: nowMs })
  on('env.get', ($, e) => ({ value: w.env[e.name] }))
  on('fs.read', ($, e) => {
    const t = w.files[e.path]
    if (t === undefined) throw new Error('ENOENT ' + e.path)
    return { value: t }
  })
  on('fs.exists', ($, e) => ({ value: w.files[e.path] !== undefined }))
  on('fs.write', ($, e) => { w.writes.push(e.path); w.bodies[e.path] = (e as { text: string }).text; w.files[e.path] = (e as { text: string }).text; return { value: undefined } })
  on('fs.stat', ($, e) => {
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
    yield { kind: 'text', index: 0, text: 'a' } as const
    spin(f.after)
    yield { kind: 'text', index: 0, text: 'b' } as const
    return { turnId: e.turnId, index: e.index, answer: 'ab', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: f.tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as const
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('tool.register', ($, e) => ({ value: { tool: 'mcp__autopilot__' + e.name } }))
  on('command.register', ($, e) => { w.commands.push(e.name); return { value: { command: e.name } } })
  on('config.list', () => ({ value: [] }))
  return w
}

function base(): Tree {
  const t: Tree = {}
  t[AHOME + '/live-pointer.json'] = j({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AHOME, written_at: '2026-10-04T10:00:00.000Z' })
  return t
}

async function runTurn($: any, tokens: number) {
  TURN_PLAN = [{ before: 20, after: 20, tokens }]
  TURN_AT = 0
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
  for await (const _ of stream) { /* drained */ }
  await stream.result
}

test('worker entry: UI module load count is 0 and a fixed turn.step still publishes seat.tps', async ($, on) => {
  expect(LOADED_UI_MODULES.length).toBe(0)
  expect([...LOADED_UI_MODULES]).toEqual([])
  const ran: string[] = []
  on('process.run', ($$: any, e: any) => { ran.push((e.argv as string[]).join(' ')); return { value: { exitCode: 0, stdout: '[]', stderr: '' } } })
  const w = world(on, base())
  await runTurn($, 6000)
  await $.session.start({ surface: 'terminal', cwd: CWD })
  await w.clock.advance(10_000)
  expect(w.commands.includes('live-pane'), 'worker entry must not register the live pane command').toBe(false)
  expect(w.commands.includes('rt-room'), 'worker entry must not register roundtable').toBe(false)
  expect(w.commands.includes('show'), 'viewer stays on the worker entry').toBe(true)
  const kicks = ran.filter(isSeatTpsArgv)
  expect(kicks.length).toBeGreaterThanOrEqual(1)
  expect(kicks[0]).toContain('main=100')
  const file = w.writes.find(p => p === SEAT_TPS_FILE)
  expect(file).toBeDefined()
  const doc = JSON.parse(w.bodies[file as string]) as { main: number; sub: number }
  expect(doc.main).toBe(100)
  expect(doc.sub).toBe(0)
})
