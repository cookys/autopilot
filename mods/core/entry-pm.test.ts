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
