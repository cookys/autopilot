// mods/core/status-tps.ts — the worker seat's output speed on the StatusLine render hook.
// Reads the shared step samples written by registerCore; draws nothing on the PM seat.

import type { Register } from 'claude-code'
import { atom, read } from 'claude-code'

import { latestMainTps, STEPS_SHAPE, validSteps } from './speed'
import type { Step } from './speed'

const RESET = '\u001b[0m'
// Same state reference (plugin/key/shape) as core/register.ts STEPS; the loader only reads a source declared here.
const STEPS = atom({ plugin: 'autopilot', key: 'steps' } as const, [] as Step[], { shape: STEPS_SHAPE })

export function registerStatusTps(on: Parameters<Register>[0]): void {
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    let ev = e
    try {
      const latest = latestMainTps(validSteps(await read($, STEPS)))
      if (latest !== null) {
        const speed = (latest.floor ? '\u2265' : '') + latest.tps + ' tok/s'
        const text = e.props.text
        if (typeof text !== 'string' || text === '') {
          ev = { ...e, props: { ...e.props, text: speed } }
        } else {
          const nl = text.indexOf('\n')
          const first = nl === -1 ? text : text.slice(0, nl)
          const rest = nl === -1 ? '' : text.slice(nl)
          ev = { ...e, props: { ...e.props, text: first + RESET + ' · ' + speed + rest } }
        }
      }
    } catch (_e) {
      ev = e
    }
    return next(ev)
  })
}
