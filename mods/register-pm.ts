// mods/register-pm.ts — the PM-seat hooks module. Same plugin name as the worker entry; hangar installs this source only on the PM config dir.
// Composes core, viewer, live (pane/band), and roundtable (roundtable imports live, so it cannot ride the worker entry). Live UI loads only from this file.

import type { Register } from 'claude-code'

import { registerCore, resetCoreStart, startCore } from './core/register'
import { registerLive, resetLiveStart, sessionStart } from './live/register'
import { registerRoundtable, startRoundtable } from './roundtable/register'
import { registerViewer, startViewer } from './viewer/register'

export const LOADED_MODULES = ['core', 'viewer', 'live', 'roundtable'] as const
export const LOADED_UI_MODULES: readonly string[] = ['live', 'roundtable']

export const register: Register = on => {
  registerCore(on)
  registerLive(on)
  registerRoundtable(on)
  registerViewer(on)
  // Fleet 01M8W0SR37: a plugin reload re-runs `register` but not `session.start`; re-arming the lazy
  // start lets the live mod's first fired hook (band render, /live-pane) rebuild its session state.
  resetCoreStart()
  resetLiveStart()
  on('session.start', async ($, e, next) => {
    try {
      await startCore($)
    } catch (err) {
      $.ui.log('autopilot core: start failed: ' + String(err))
    }
    await sessionStart($)
    // a roundtable or viewer registration failing must not stop the others or the chain
    try {
      await startRoundtable($)
    } catch (err) {
      $.ui.log('autopilot roundtable: start failed: ' + String(err))
    }
    try {
      await startViewer($)
    } catch (err) {
      $.ui.log('autopilot viewer: start failed: ' + String(err))
    }
    return next(e)
  })
}
