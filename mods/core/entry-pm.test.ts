// mods/core/entry-pm.test.ts — PM composed entry (mods/register-pm.ts) through the engine.
// Live loads; the band (AbovePrompt) is registered.
import type { On } from 'claude-code'
import { test, expect, mock } from 'claude-code/testing'
import { LOADED_UI_MODULES } from '../register-pm'

const HOME = '/work/t'
const CWD = '/work/repo/sub'
const NOW = Date.parse('2026-10-04T10:00:30.000Z')

function world(on: On) {
  const w = {
    env: { HOME, AUTOPILOT_LOCALE: 'zh-TW' } as Record<string, string>,
    clock: mock.clock(on, { now: NOW }),
    commands: [] as string[],
    renders: [] as string[],
  }
  on('env.get', ($, e) => ({ value: w.env[e.name] }))
  on('fs.read', ($, e) => { throw new Error('ENOENT ' + e.path) })
  on('fs.exists', () => ({ value: false }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.stat', () => ({ value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }))
  on('fs.list', () => ({ value: [] }))
  on('session.id', () => ({ value: 'sid-pm' }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.start', () => ({ cwd: CWD }))
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true as const } }))
  on('tool.register', ($, e) => ({ value: { tool: 'mcp__autopilot__' + e.name } }))
  on('command.register', ($, e) => { w.commands.push(e.name); return { value: { command: e.name } } })
  on('config.list', () => ({ value: [] }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '[]', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'engine' as const, ref: 0 }))
  return w
}

const BAND_PROPS = { title: 'x', isFocused: false, bodyColumns: 120, placement: 'dock' as const, scroll: { offset: 0, bodyRows: 8 }, view: { agentId: undefined } }

test('PM entry: live loads and the band is registered', async ($, on) => {
  expect(LOADED_UI_MODULES.includes('live')).toBe(true)
  const w = world(on)
  await $.session.start({ surface: 'terminal', cwd: CWD })
  expect(w.commands.includes('live-pane'), 'live registers /live-pane').toBe(true)
  const band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', props: BAND_PROPS, viewport: { columns: 120, rows: 40, isFullscreen: true } })
  const tree = await band.drawn()
  expect(tree).toBeDefined()
  await band.unmount()
})

test('PM entry: StatusLine text is not changed', async ($, on) => {
  world(on)
  const spin = (ms: number) => { const t = performance.now(); while (performance.now() - t < ms) { /* busy */ } }
  on('state.set', (_$, e, next) => {
    if (e.key === 'steps' && e.value && typeof e.value === 'object') {
      return next({ ...e, value: { shape: 'steps-2', value: [{ at: 1_700_000_000_000, model: 'claude-opus-5-5', isSubagent: false, ttftMs: 100, decodeMs: 1000, outTokens: 100, tps: 83 }] } })
    }
    return next(e)
  })
  on('turn.step', async function* (_$, e) {
    spin(20)
    yield { kind: 'text', index: 0, text: 'a' } as const
    spin(20)
    yield { kind: 'text', index: 0, text: 'b' } as const
    return { turnId: e.turnId, index: e.index, answer: 'ab', toolUses: [], stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 6000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as const
  })
  let seen: string | null | undefined
  on('ui.render', { component: 'StatusLine' }, (_$, e) => {
    seen = (e.props as { text: string | null }).text
    return { type: 'engine' as const, ref: 0 }
  })
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'opus', messageCount: 1 })
  for await (const _ of stream) { /* drain */ }
  await stream.result
  await $.session.start({ surface: 'terminal', cwd: CWD })
  const status = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'StatusLine', props: { text: 'model · pool · ctx', isManaged: false, isWorking: false }, viewport: { columns: 120, rows: 40, isFullscreen: true } })
  await status.drawn()
  await status.unmount()
  expect(seen).toBe('model · pool · ctx')
})
