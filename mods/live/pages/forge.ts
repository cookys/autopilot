// K1: forge uses the same fixed frame and navigation as every other page.
import type { Page } from './frame'
import { STRIP_SPLIT_COLS } from './layout'
import { joinColumns, speedColumn, speedLayout } from '../speedview'

export const forgePage: Page = {
  id: 'forge', key: '', title: '鍛', framed: true,
  render(ctx) {
    const steps = ctx.steps ?? []
    const body = speedColumn(steps, ctx.t, ctx.size.cols, null).lines // total comes from the seat metrics ticket (01M959FKQ3); null until it lands
    if (steps.length === 0) return { body, actions: [] }
    // the body room: the frame keeps the head, the key-hint border, the strip (1 row from 66 columns) and the action row; the planner puts speed, agents and recent in 1-3 columns so nothing scrolls
    const room = Math.max(1, ctx.size.rows - 4 - (ctx.size.cols < STRIP_SPLIT_COLS ? 2 : 1))
    return { body: joinColumns(speedLayout(steps, ctx.nowMs, room, ctx.size.cols, ctx.t, null).columns), actions: [] }
  },
}
