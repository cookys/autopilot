// mods/register.ts — the plugin's one hooks module. Claude Code takes exactly one `modules` entry per plugin (hooks.json; a second entry is refused) and refuses a second
// matcher-less `session.start` hook, so this file composes the mods: each keeps its own folder, tests and hooks (registerLive, registerViewer: all but session.start), and
// the one session.start hook here starts live, roundtable, and viewer. A roundtable or viewer start failure is logged and does not stop the others. The live mod's pressable file paths import showPath directly (the spike showed a plugin's own `$.tool.call` of its own tool is not served).

import type { Register } from 'claude-code'

import { registerCore, resetCoreStart, startCore } from './core/register'
import { registerLive, resetLiveStart, sessionStart } from './live/register'
import { registerRoundtable, startRoundtable } from './roundtable/register'
import { registerViewer, startViewer } from './viewer/register'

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
