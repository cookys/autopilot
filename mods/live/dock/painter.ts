// mods/live/dock/painter.ts - 01MB34RQ: which drawing the docked panel uses. null = the built-in one (pages/frame.ts + pane.tsx).
// A new design adds its painter file and one line here; AUTOPILOT_LIVE_PAINTER picks it (unset = built-in).
import { probePainter } from './probe-painter'
import type { DockPainter } from './types'

const PAINTERS: Readonly<Record<string, DockPainter>> = {
  probe: probePainter, // test only: proves a drawing swaps without touching the base
}

export const painterNamed = (name: string | undefined): DockPainter | null => (name !== undefined && Object.hasOwn(PAINTERS, name) ? PAINTERS[name] : null)
