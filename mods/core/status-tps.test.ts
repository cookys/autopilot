// mods/core/status-tps.test.ts — worker seat StatusLine speed through the composed entry (mods/register.ts).
// Run: bash mods/core/run-tests.sh
import type { On } from 'claude-code'
import { test, expect } from 'claude-code/testing'
import type { Step } from './speed'

import { displayWidth } from '../tux/width.ts'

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

async function mountStatusLine($: any, text: string | null, columns: number | null = 120) {
  // null columns: mount with no viewport at all, so the host reports no
  // terminal width (the unknown-width case).
  const arg: any = {
    plugin: 'autopilot', surface: 'terminal', component: 'StatusLine',
    props: { text, isManaged: false, isWorking: false },
  }
  if (columns !== null) arg.viewport = { columns, rows: 40, isFullscreen: true }
  const mounted = await $.ui.mount(arg)
  await mounted.drawn()
  await mounted.unmount()
}

async function runTurn($: any) {
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
  for await (const _ of stream) { /* drain */ }
  await stream.result
}

async function renderWith($: any, on: On, steps: Step[], text: string | null, columns: number | null = 120) {
  const w = world(on, steps)
  await runTurn($)
  await $.session.start({ surface: 'terminal', cwd: CWD })
  await mountStatusLine($, text, columns)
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

// (a) Real-shaped first line: left segment, an 80-space padding gap, right
// segment, both ANSI-coloured. The speed must land inside the gap: the
// stripped display width is unchanged, the right segment keeps its position
// and colour, and the line still ends with the version.
test('status line speed: fills the padding gap and keeps the line width and right segment', async ($, on) => {
  const left = '\u001b[36mOpus 5.6 ── ~/projects/autopilot ─\u001b[0m'
  const right = '\u001b[33mctx ▐▐▐░░░ 53%   v2.1.340\u001b[0m'
  const input = left + ' '.repeat(80) + right
  const out = await renderWith($, on, [tpsStep()], input)
  expect(out).toContain('83 tok/s')
  expect(displayWidth(out!)).toBe(displayWidth(input))
  expect(out?.endsWith('v2.1.340\u001b[0m')).toBe(true)
  // the speed sits in the gap, after the left segment and before the right one
  expect(out!.indexOf('83 tok/s')).toBeGreaterThan(out!.indexOf('autopilot'))
  expect(out!.indexOf('83 tok/s')).toBeLessThan(out!.indexOf('ctx'))
  // two spaces, then a reset, then the speed: the left colour must not bleed in
  expect(out).toContain('  \u001b[0m83 tok/s')
  expect(out).toContain(right)
})

// (c) Negative control for (a): the old append-at-the-end shape fails the
// width assertion — it adds displayWidth(' · 83 tok/s') = 11 cells on top of
// the already full-width line, so the host truncates the version with '…'.
// The assertion above (displayWidth(out) === displayWidth(input)) is red
// against `input + '\u001b[0m · 83 tok/s'`; only the gap placement keeps it green.
test('status line speed: append-at-the-end would overflow the padded line (negative control)', () => {
  const left = '\u001b[36mOpus 5.6 ── ~/projects/autopilot ─\u001b[0m'
  const right = '\u001b[33mctx ▐▐▐░░░ 53%   v2.1.340\u001b[0m'
  const input = left + ' '.repeat(80) + right
  expect(displayWidth(input + '\u001b[0m · 83 tok/s')).not.toBe(displayWidth(input))
  expect(displayWidth(input + '\u001b[0m · 83 tok/s')).toBe(displayWidth(input) + 11)
})

// (b) Gap just too short ('83 tok/s' is 8 display cells, so the gap needs
// 8 + 4 = 12 spaces; only 11 are given). With the terminal width known:
// appended text fits -> tail append.
test('status line speed: gap too short but tail append fits the viewport', async ($, on) => {
  const input = 'Opus 5.6' + ' '.repeat(11) + 'v2.1.340'
  const out = await renderWith($, on, [tpsStep()], input, 120)
  expect(out).toBe(input + '\u001b[0m · 83 tok/s')
})

// (b) Gap too short and the tail append would overflow the viewport: the
// speed goes to the very front, followed by ' · ', so it stays visible.
test('status line speed: gap too short and tail append overflows, speed goes first', async ($, on) => {
  const input = 'Opus 5.6' + ' '.repeat(11) + 'v2.1.340'
  const out = await renderWith($, on, [tpsStep()], input, 25)
  expect(out).toBe('83 tok/s · ' + input)
})

// (1) The tail-append fit check must measure the whole appended string
// (' · 83 tok/s' is 11 display cells, not 10): when the viewport width is
// exactly the appended total, the tail append fits.
test('status line speed: exact-fit viewport appends at the end', async ($, on) => {
  const input = 'Opus 5.6' + ' '.repeat(11) + 'v2.1.340'
  const exact = displayWidth(input) + displayWidth(' · 83 tok/s')
  expect(await renderWith($, on, [tpsStep()], input, exact)).toBe(input + '\u001b[0m · 83 tok/s')
})

// (1) One cell short of the appended total and the speed leads the line
// instead of being truncated off the end.
test('status line speed: one cell short of the appended total leads', async ($, on) => {
  const input = 'Opus 5.6' + ' '.repeat(11) + 'v2.1.340'
  const exact = displayWidth(input) + displayWidth(' · 83 tok/s')
  expect(await renderWith($, on, [tpsStep()], input, exact - 1)).toBe('83 tok/s · ' + input)
})

// (2) No usable gap and no terminal width: the speed leads the line, the
// same shape as the known-width overflow case, instead of being appended
// where the host would truncate it away.
test('status line speed: unknown width and no usable gap puts the speed first', async ($, on) => {
  const input = 'Opus 5.6' + ' '.repeat(11) + 'v2.1.340'
  const out = await renderWith($, on, [tpsStep()], input, null)
  expect(out).toBe('83 tok/s · ' + input)
  expect(out?.startsWith('83 tok/s')).toBe(true)
})

// Real-shaped full-width line from the live seat: a 145-space run between
// the left segment and the right segment (池名…). With the speed inside the
// run, the speed stays visible, the line's display width is unchanged, and
// everything after 池名 keeps its text and starting column.
test('status line speed: 145-space run hides nothing and keeps the right segment put', async ($, on) => {
  const left = '  Opus 5.6 ── ~/projects/autopilot —'
  const right = '池名待確認 7d ▰▰▰▱▱▱ 59% 1d12h   ctx ▰▰▰▱▱▱ 53%   v2.1.340…'
  const input = left + ' '.repeat(145) + right
  const out = await renderWith($, on, [tpsStep({ tps: 134 })], input)
  expect(out).toContain('134 tok/s')
  expect(displayWidth(out!)).toBe(displayWidth(input))
  const inCol = displayWidth(input.slice(0, input.indexOf('池名待確認')))
  const outCol = displayWidth(out!.slice(0, out!.indexOf('池名待確認')))
  expect(outCol).toBe(inCol)
  expect(out?.slice(out!.indexOf('池名待確認'))).toBe(right)
})

// Same 145-space sample with a colour code after the path and one before
// 池名: the speed still lands in the gap and the right segment stays put.
test('status line speed: 145-space run with colour codes around the gap behaves the same', async ($, on) => {
  const left = '  Opus 5.6 ── ~/projects/autopilot —\u001b[0m'
  const right = '\u001b[33m池名待確認 7d ▰▰▰▱▱▱ 59% 1d12h   ctx ▰▰▰▱▱▱ 53%   v2.1.340…'
  const input = left + ' '.repeat(145) + right
  const out = await renderWith($, on, [tpsStep({ tps: 134 })], input)
  expect(out).toContain('134 tok/s')
  expect(displayWidth(out!)).toBe(displayWidth(input))
  const inCol = displayWidth(input.slice(0, input.indexOf('池名待確認')))
  const outCol = displayWidth(out!.slice(0, out!.indexOf('池名待確認')))
  expect(outCol).toBe(inCol)
  expect(out?.slice(out!.indexOf('池名待確認'))).toBe(right.slice(5))
})
