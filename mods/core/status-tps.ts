// mods/core/status-tps.ts — the worker seat's output speed on the StatusLine render hook.
// Reads the shared step samples written by registerCore; draws nothing on the PM seat.

import type { Register } from 'claude-code'
import { atom, read } from 'claude-code'

import { latestMainTps, STEPS_SHAPE, validSteps } from './speed'
import type { Step } from './speed'
import { displayWidth } from '../tux/width.ts'

const RESET = '\u001b[0m'
// The ui.render event carries the host viewport as `viewport.columns` (same
// field mods/live/pane-probe.ts and mods/live/register.ts read on ui.render);
// the claude-code event type does not declare it, so read it through this cast.
// A non-numeric value means "column count unknown".
const viewportColumns = (e: unknown): number | null => {
  const cols = (e as { viewport?: { columns?: unknown } } | null)?.viewport?.columns
  return typeof cols === 'number' && Number.isFinite(cols) ? cols : null
}

// ANSI escape sequences share the shape of mods/tux/width.ts ANSI_RE (minus
// the global flag): skipping them here keeps a code inside a space run from
// being mistaken for the run's end.
const ANSI_AT = /^(?:\u001b\[[0-?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_])/

// Place `speed` into the longest run of half-width spaces on the first line,
// when that run is at least the speed string's display width + 4: two leading
// spaces stay, the speed follows a reset (so the left segment's colour does
// not bleed into it), and the run gives back exactly the speed's width, so the
// line's total display width and every right-hand column stay put. The right
// segment's own escape codes are untouched. Returns null when no run is long
// enough. ANSI codes are skipped: they never count as part of a space run.
function placeInGap(first: string, speed: string): string | null {
  const need = displayWidth(speed) + 4
  let bestStart = -1
  let bestLen = 0
  let runStart = -1
  let i = 0
  while (i < first.length) {
    if (first[i] === '\u001b') {
      const m = ANSI_AT.exec(first.slice(i))
      if (m !== null) {
        // An escape ends any open space run before it: the run's length is
        // measured in characters, so it must close here, not after the code.
        if (runStart !== -1 && i - runStart > bestLen) { bestStart = runStart; bestLen = i - runStart }
        runStart = -1
        i += m[0].length
        continue
      }
      i++
      continue
    }
    if (first[i] === ' ') {
      if (runStart === -1) runStart = i
    } else {
      if (runStart !== -1 && i - runStart > bestLen) { bestStart = runStart; bestLen = i - runStart }
      runStart = -1
    }
    i++
  }
  if (runStart !== -1 && first.length - runStart > bestLen) { bestStart = runStart; bestLen = first.length - runStart }
  if (bestStart === -1 || bestLen < need) return null
  return first.slice(0, bestStart) + '  ' + RESET + speed + ' '.repeat(bestLen - 2 - displayWidth(speed)) + first.slice(bestStart + bestLen)
}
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
          const placed = placeInGap(first, speed)
          if (placed !== null) {
            ev = { ...e, props: { ...e.props, text: placed + rest } }
          } else {
            const cols = viewportColumns(e)
            // No usable gap: append at the end only when the terminal width
            // is known and the whole appended string (' · ' + speed) still
            // fits; otherwise put the speed first so it is at least visible.
            // Without a width the tail append would be truncated away, so
            // the speed leads there too.
            const fits = cols !== null && displayWidth(first) + displayWidth(' · ' + speed) <= cols
            ev = { ...e, props: { ...e.props, text: (fits ? first + RESET + ' · ' + speed : speed + ' · ' + first) + rest } }
          }
        }
      }
    } catch (_e) {
      ev = e
    }
    return next(ev)
  })
}
