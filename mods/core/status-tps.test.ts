// mods/core/status-tps.test.ts — worker seat StatusLine speed through the composed entry (mods/register.ts).
// Run: bash mods/core/run-tests.sh
import type { On } from 'claude-code'
import { test, expect } from 'claude-code/testing'
import type { Step } from './speed'

const HOME = '/work/t'
const AHOME = HOME + '/.autopilot'
const LIVE = '/dev/shm/live-1'
const CWD = '/work/repo/sub'
const j = (v: unknown) => JSON.stringify(v)
const original = 'model · pool · ctx'

const tpsStep = (over: Partial<Step> = {}): Step => ({
  at: 1_700_000_000_000, model: 'claude-opus-5-5', isSubagent: false, ttftMs: 100, decodeMs: 1000, outTokens: 100, tps: 83, ...over,
})
const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* busy */ } }

function world(on: On, steps: Step[]) {
  const files: Record<string, string> = {
    [AHOME + '/live-pointer.json']: j({ schema: 'autopilot.live-pointer/1', live_base: LIVE, autopilot_home: AHOME, written_at: '2026-10-04T10:00:00.000Z' }),
  }
  let seen: string | null | undefined
  on('env.get', (_$, e) => ({ value: ({ HOME, FLEET_SEAT: 'worker--claude' } as Record<string, string>)[e.name] }))
  on('fs.read', (_$, e) => {
    if (!(e.path in files)) throw new Error('ENOENT ' + e.path)
    return { value: files[e.path] }
  })
  on('fs.exists', (_$, e) => ({ value: e.path in files }))
  on('fs.write', (_$, e) => { files[e.path] = (e as { text: string }).text; return { value: undefined } })
  on('fs.stat', (_$, e) => {
    if (e.path in files) return { value: { kind: 'file' as const, isLink: false, size: files[e.path].length, mtimeMs: 0 } }
    return { value: { kind: 'dir' as const, isLink: false, size: 0, mtimeMs: 0 } }
  })
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'sid-aaaa' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.start', () => ({ cwd: CWD }))
  on('session.end', () => ({ sessionId: 'sid-aaaa' }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('state.set', (_$, e, next) => {
    if (e.key === 'steps' && e.value && typeof e.value === 'object') return next({ ...e, value: { shape: 'steps-2', value: steps } })
    return next(e)
  })
  on('turn.step', async function* (_$, e) {
    spin(20)
    yield { kind: 'text', index: 0, text: 'a' } as const
    spin(20)
    yield { kind: 'text', index: 0, text: 'b' } as const
    return { turnId: e.turnId, index: e.index, answer: 'ab', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 6000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as const
  })
  on('ui.render', { component: 'StatusLine' }, (_$, e) => {
    seen = (e.props as { text: string | null }).text
    return { type: 'engine' as const, ref: 0 }
  })
  return { seen: () => seen }
}

async function mountStatusLine($: any, text: string | null) {
  const mounted = await $.ui.mount({
    plugin: 'autopilot', surface: 'terminal', component: 'StatusLine',
    props: { text, isManaged: false, isWorking: false },
    viewport: { columns: 120, rows: 40, isFullscreen: true },
  })
  await mounted.drawn()
  await mounted.unmount()
}

async function runTurn($: any) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
  for await (const _ of stream) { /* drain */ }
  await stream.result
}

async function renderWith($: any, on: On, steps: Step[], text: string | null) {
  const w = world(on, steps)
  await runTurn($)
  await $.session.start({ surface: 'terminal', cwd: CWD })
  await mountStatusLine($, text)
  return w.seen()
}

test('status line speed: appends · 83 tok/s to the first line end and keeps the original text', async ($, on) => {
  const out = await renderWith($, on, [tpsStep()], original)
  expect(out).toBe(original + '\u001b[0m · 83 tok/s')
  expect(out?.startsWith(original)).toBe(true)
  expect(out?.endsWith(' · 83 tok/s')).toBe(true)
})

test('status line speed: a floor sample shows ≥', async ($, on) => {
  const out = await renderWith($, on, [tpsStep({ tps: 83, floor: true })], original)
  expect(out).toBe(original + '\u001b[0m · ≥83 tok/s')
})

test('status line speed: no sample leaves the status line exactly as it was', async ($, on) => {
  const out = await renderWith($, on, [], original)
  expect(out).toBe(original)
})

test('status line speed: null text holds only the speed, no separator', async ($, on) => {
  const out = await renderWith($, on, [tpsStep()], null)
  expect(out).toBe('83 tok/s')
  expect(out).not.toContain(' · ')
})

test('status line speed: multi-line text changes only the first line', async ($, on) => {
  const input = 'model · pool\nsecond line\nthird line'
  const out = await renderWith($, on, [tpsStep()], input)
  expect(out).toBe('model · pool\u001b[0m · 83 tok/s\nsecond line\nthird line')
  expect(out?.split('\n')[1]).toBe('second line')
  expect(out?.split('\n')[2]).toBe('third line')
})

test('status line speed: subagent-only samples show nothing', async ($, on) => {
  const out = await renderWith($, on, [tpsStep({ isSubagent: true, agentId: 'a1' })], original)
  expect(out).toBe(original)
})
