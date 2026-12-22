// mods/register.ts — the default (worker) hooks module. Claude Code takes exactly one `modules` entry per plugin (hooks.json; a second entry is refused) and refuses a second
// matcher-less `session.start` hook, so this file composes the every-seat mods: core and viewer. Live UI (pane, band) and roundtable load only from mods/register-pm.ts.
// The load list LOADED_UI_MODULES is what the P3 tests assert: worker seats must stay at 0.

import type { Register } from 'claude-code'

import { registerCore, resetCoreStart, startCore } from './core/register'
import { registerStatusTps } from './core/status-tps'
import { registerViewer, startViewer } from './viewer/register'

export const LOADED_MODULES = ['core', 'viewer'] as const
export const LOADED_UI_MODULES: readonly string[] = []

export const register: Register = on => {
  registerCore(on)
  registerViewer(on)
  registerStatusTps(on)
  // Fleet 01M8W0SR37: a plugin reload re-runs `register` but not `session.start`; re-arming the lazy
  // start lets the core mod's first fired hook rebuild its session state.
  resetCoreStart()
  on('session.start', async ($, e, next) => {
    try {
      await startCore($)
    } catch (err) {
      $.ui.log('autopilot core: start failed: ' + String(err))
    }
    try {
      await startViewer($)
    } catch (err) {
      $.ui.log('autopilot viewer: start failed: ' + String(err))
    }
    return next(e)
  })
}
