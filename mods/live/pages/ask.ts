// mods/live/pages/ask.ts — 我問 as its own bottom tab (PM 01MABY9RJK). Draws the former ask-band / 我問 list; not a hanging strip.
import { askBandRows, askBlockRows, openAskRows } from '../askband'
import type { AskRow } from '../v74/feeds'
import type { Page, PageCtx } from './frame'
import type { Row } from './rows'

const asksOf = (ctx: PageCtx): AskRow[] => {
  const fromV74 = ctx.v74?.asks
  if (fromV74 !== undefined && fromV74 !== null) return fromV74
  return ctx.decide?.asks ?? []
}

function render(ctx: PageCtx): { body: Row[]; actions: Row[] } {
  const rows = asksOf(ctx)
  const nav = ctx.decide
  const cols = ctx.size.cols
  const block = askBlockRows(rows, cols, false, nav?.askCursor ?? 0, nav?.askExpanded ?? false, { loc: ctx.t, nowMs: ctx.nowMs })
  if (block.length > 0) return { body: block.map((r): Row => [{ text: r }]), actions: [] }
  const band = askBandRows(rows, cols, ctx.nowMs, { loc: ctx.t })
  if (band.length > 0) return { body: band, actions: [] }
  const open = openAskRows(rows, ctx.nowMs)
  const empty = open.length === 0 ? ctx.t('v74.d.ask_empty') : ctx.t('ask.band_label')
  return { body: [[{ text: empty, dim: true }]], actions: [] }
}

export const askPage: Page = { id: 'ask', key: 't', title: '我問', framed: true, render }
