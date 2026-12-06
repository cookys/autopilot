// mods/live/speedview.ts — what the speed measurement (speed.ts) looks like (BL-0359): the label on the band's left and the speed view under the tabs.
// Pure: it returns segments and lines, band.tsx draws them. Colours are PALETTE roles only (plan section 12): the rate is `running` (how fast the running work goes: `ϟ` and the
// trend, the same reading as the label of section 12.11), a value is default text, a unit or a key is dim, a bullet or separator is `structure`, a rate nobody measured is `idle`.
// No bold (it is not on the whitelist), no background, no inverse. Glyphs come from GLYPHS.

import { makeT } from './i18n'
import type { T } from './i18n'
import type { Seg } from './model'
import { agentRows, fmtCount, fmtMs, fmtTps, mainSteps, recentTimed, shortModel, summarize } from './speed'
import type { Step } from './speed'
import { GLYPHS } from '../tux/glyphs.ts'
import { PALETTE } from '../tux/palette.ts'
import { displayWidth } from '../tux/width.ts'
import type { ForgeSegment } from './ui'

const DASH = GLYPHS.structure.empty
const seg = (text: string, o: Partial<Seg> = {}): Seg => ({ text, role: 'prose', ...o })
const padRight = (text: string, w: number): string => text + ' '.repeat(Math.max(0, w - displayWidth(text)))
/** `text` cut to at most `w` display cells (whole characters). */
function cutCells(text: string, w: number): string {
  let out = ''
  for (const ch of text) { if (displayWidth(out + ch) > w) break; out += ch }
  return out
}
const padLeft = (text: string, w: number): string => ' '.repeat(Math.max(0, w - displayWidth(text))) + text

/** One spark cell per value, scaled to the largest; a missing value draws as the lowest step. */
export function sparkline(values: readonly (number | null)[]): string {
  const top = GLYPHS.spark.length - 1
  const max = Math.max(0, ...values.map(v => v ?? 0))
  return values.map(v => (v === null || max <= 0 ? GLYPHS.spark[0] : GLYPHS.spark[Math.min(top, Math.floor((v / max) * top + 0.5))])).join('')
}

// ---- the label on the band's left: `ϟ 83 tok/s ▁▂▃▅▇` and, when asked, ` · Ferris Lv.1` ----

/** The label's parts, widest form first (ui.ts forgeFit narrows them); null while nothing was measured, so a session that has made no request draws no label. */
export function speedLabelParts(steps: readonly Step[], pet: string | null = null, totalTps: number | null = null, t: T = makeT('en')): ForgeSegment[] | null {
  if (steps.length === 0) return null
  const latest = summarize(mainSteps(steps)).latestTps
  const spark = recentTimed(steps, 5)
  const out: ForgeSegment[] = [{ role: 'bolt', text: GLYPHS.structure.speed + ' ' }]
  const total = totalTps === null ? null : fmtTps(totalTps, DASH)
  if (total !== null) out.push({ role: 'total', text: t('speed.label_main') + ' ' })
  out.push({ role: 'value', text: fmtTps(latest, DASH) })
  if (total !== null) out.push({ role: 'total', text: ' / ' + t('speed.label_total') + ' ' }, { role: 'total', text: total })
  out.push({ role: 'unit', text: ' tok/s' })
  if (spark.length >= 2) out.push({ role: 'gap', text: ' ' }, { role: 'trend', text: sparkline(spark.map(s => s.tps)) })
  if (pet !== null) out.push({ role: 'sep', text: ' · ' }, { role: 'pet', text: pet })
  return out
}

// ---- the speed view: a speed column and the recent-requests table ----

export type SpeedColumn = { lines: Seg[][]; width: number }
const KEY_W = 12
export const SPEED_COL_W = 34
export const RECENT_COL_W = 46
export const COL_GAP = 2
/** The recent table's number columns, in cells. fmtTps, fmtMs and fmtCount are each never wider than their column (speed.ts), so padLeft only ever pads. */
export const RECENT_W = { tps: 6, ttft: 7, out: 7 }
/** Narrower than this the speed view is not drawn (the key column and the longest value would not fit); from here up the speed column takes `min(34, columns)`. */
export const SPEED_MIN_COLS = 26
/** The rows the speed column takes (title + average, best, latest, total, first token, trend, requests); the table is cut to the rows left. */
export const SPEED_ROWS = 8

const kv = (key: string, ...value: Seg[]): Seg[] => [seg(padRight(key, KEY_W), { dim: true }), ...value]

export function speedColumn(steps: readonly Step[], t: T, width: number = SPEED_COL_W, totalTps: number | null = null): SpeedColumn {
  const title = [seg(GLYPHS.structure.speed + ' ', { color: PALETTE.running, role: 'glyph' }), seg(t('speed.title')), seg('  tok/s', { dim: true })]
  const main = mainSteps(steps)
  if (main.length === 0) return { lines: [title, [seg(DASH + ' ' + t('speed.none'), { dim: true })]], width }
  const s = summarize(main)
  const unit = seg(' tok/s', { dim: true })
  const rate = (v: number | null): Seg[] => (v === null ? [seg(DASH, { color: PALETTE.idle })] : [seg(fmtTps(v, DASH)), unit])
  const lines: Seg[][] = [
    title,
    kv(t('speed.avg'), ...rate(s.avgTps)),
    kv(t('speed.best'), ...rate(s.bestTps)),
    kv(t('speed.latest'), ...rate(s.latestTps)),
    kv(t('speed.total'), ...rate(totalTps)),
    kv(t('speed.first'), seg(fmtMs(s.medianTtft, DASH)), seg(' ' + t('speed.median'), { dim: true })),
  ]
  const timed = recentTimed(steps, width - KEY_W)
  lines.push(kv(t('speed.trend'), timed.length >= 2 ? seg(sparkline(timed.map(x => x.tps)), { color: PALETTE.running, role: 'glyph' }) : seg(DASH, { color: PALETTE.idle })))
  lines.push(kv(t('speed.requests'), seg(t('speed.count', { n: s.requests }))))
  return { lines, width }
}

/** The recent requests, newest first: tok/s, first-token delay, tokens out and the model; a subagent's request is dim and says so. */
export function recentColumn(steps: readonly Step[], rows: number, width: number, t: T): SpeedColumn {
  const title = [seg(t('reqs.title'))]
  if (steps.length === 0) return { lines: [title, [seg(DASH + ' ' + t('speed.none'), { dim: true })]], width }
  const W = RECENT_W
  const header = [seg('  ' + padLeft(t('reqs.tps'), W.tps) + ' ' + padLeft(t('reqs.ttft'), W.ttft) + ' ' + padLeft(t('reqs.out'), W.out) + '  ' + t('reqs.model'), { dim: true })]
  const shown = steps.slice(-Math.max(1, rows - 2)).reverse()
  const body = shown.map((s): Seg[] => {
    const bullet = seg(GLYPHS.structure.bullet + ' ', { color: PALETTE.structure, role: 'rule' })
    const sub = s.isSubagent ? ' · ' + t('reqs.sub') : ''
    const numbers = padLeft(fmtTps(s.tps, DASH), W.tps) + ' ' + padLeft(fmtMs(s.ttftMs, DASH), W.ttft) + ' ' + padLeft(fmtCount(s.outTokens), W.out) + '  '
    const room = Math.max(0, width - displayWidth(GLYPHS.structure.bullet + ' ') - displayWidth(numbers) - displayWidth(sub))
    const cells = numbers + cutCells(shortModel(s.model), room)
    return s.isSubagent ? [bullet, seg(cells, { dim: true }), seg(sub, { dim: true })] : [bullet, seg(cells)]
  })
  return { lines: [title, header, ...body], width }
}

/**
 * The columns the speed view draws in `columns` cells: the speed column, and the recent-requests table only when its full 46 cells are left beside it (it is never squeezed: a model name that does not fit is cut, the numbers never are). `used` is the width they take
 * with the gaps, so the caller knows what is left for the mod below.
 */
export function speedView(steps: readonly Step[], rows: number, columns: number, t: T, totalTps: number | null = null): { columns: SpeedColumn[]; used: number } {
  if (columns < SPEED_MIN_COLS) return { columns: [], used: 0 }
  const speed = speedColumn(steps, t, Math.min(SPEED_COL_W, columns), totalTps)
  const left = columns - speed.width - COL_GAP
  if (left < RECENT_COL_W) return { columns: [speed], used: speed.width }
  const recent = recentColumn(steps, rows, RECENT_COL_W, t)
  return { columns: [speed, recent], used: speed.width + COL_GAP + recent.width }
}

/**
 * One line per agent: the main conversation, then each subagent still making requests (an idle one folds away). Every agent is timed from its own requests.
 * Columns: tok/s, first-token delay (the prompt processing, apart from the writing rate), tokens out so far, model, name. A rate whose window held prompt
 * processing is a lower bound: the foot line says so, dim, when any row is one.
 */
export function agentsColumn(steps: readonly Step[], now: number, t: T, width: number): SpeedColumn {
  const title = [seg(t('agents.title'))]
  const rows = agentRows(steps, now)
  if (rows.length === 0) return { lines: [title, [seg(DASH + ' ' + t('speed.none'), { dim: true })]], width }
  const W = RECENT_W
  const header = [seg('  ' + padLeft(t('reqs.tps'), W.tps) + ' ' + padLeft(t('reqs.ttft'), W.ttft) + ' ' + padLeft(t('agents.total'), W.out) + '  ' + t('reqs.model'), { dim: true })]
  const body = rows.map((r): Seg[] => {
    const bullet = seg(GLYPHS.structure.bullet + ' ', { color: PALETTE.structure, role: 'rule' })
    const numbers = padLeft(fmtTps(r.latestTps, DASH), W.tps) + ' ' + padLeft(fmtMs(r.ttftMs, DASH), W.ttft) + ' ' + padLeft(fmtCount(r.outTokens), W.out) + '  '
    const name = r.id === null ? t('agents.main') : r.label ?? t('reqs.sub')
    const room = Math.max(0, width - displayWidth(GLYPHS.structure.bullet + ' ') - displayWidth(numbers))
    const cells = cutCells(shortModel(r.model) + ' ' + name, room)
    return r.id === null ? [bullet, seg(numbers + cells)] : [bullet, seg(numbers, { dim: true }), seg(cells, { dim: true })]
  })
  const lines = [title, header, ...body]
  if (rows.some(r => r.floor)) lines.push([seg(cutCells(t('agents.floor'), width), { dim: true })])
  return { lines, width }
}

// ---- the speed tab's column planner: speed column (with the total row), agents, recent requests in 1, 2 or 3 columns so that nothing needs scrolling ----

/** The agents table and the recent table are each drawn in 46 cells when the width allows; down to 36 only the model name is cut (the numbers take 26 cells and are never cut). */
export const AGENTS_COL_W = 46
export const BLOCK_MIN_W = 36
/** The most request rows the recent table shows when the room allows (its title and header are extra). */
export const RECENT_MAX_BODY = 10
type Block = 'speed' | 'agents' | 'recent'
// every way to put the three blocks (in this order) into 3, 2 or 1 columns; the planner takes the most columns that fit, then the shortest tallest column
const PARTITIONS: Block[][][] = [
  [['speed'], ['agents'], ['recent']],
  [['speed'], ['agents', 'recent']], [['speed', 'agents'], ['recent']], [['speed', 'recent'], ['agents']],
  [['speed', 'agents', 'recent']],
]
const BLOCK_SEP: Seg[] = [seg(' ')]

/**
 * The speed tab's blocks laid out in the most columns `columns` cells hold (3, then 2, then 1) with the tallest column within `rows`. Each block has a minimum width (speed 34, the tables 36;
 * they widen to 46 when cells are left); the recent table is cut to the rows its column has left (at most RECENT_MAX_BODY request rows, at least one), the speed column and the agents table are
 * never cut while any layout holds them whole. When none does (a very short host) one column is drawn and the agents table gives rows up before the recent table is dropped; the speed column stays.
 */
export function speedLayout(steps: readonly Step[], now: number, rows: number, columns: number, t: T, totalTps: number | null = null): { columns: SpeedColumn[]; used: number } {
  if (columns < SPEED_MIN_COLS) return { columns: [], used: 0 }
  const speedW = Math.min(SPEED_COL_W, columns)
  const minW = (b: Block): number => (b === 'speed' ? speedW : BLOCK_MIN_W)
  const prefW = (b: Block): number => (b === 'speed' ? speedW : AGENTS_COL_W)
  const build = (b: Block, w: number, recentRows: number): SpeedColumn => (b === 'speed' ? speedColumn(steps, t, w, totalTps) : b === 'agents' ? agentsColumn(steps, now, t, w) : recentColumn(steps, recentRows, w, t))
  const recentFull = (): number => Math.min(RECENT_MAX_BODY, Math.max(1, steps.length)) + 2
  const heightAt = (group: Block[], recentRows: number): number => group.reduce((n, b, i) => n + build(b, prefW(b), recentRows).lines.length + (i > 0 ? 1 : 0), 0)
  const need = (p: Block[][]): number => p.reduce((n, g) => n + Math.max(...g.map(minW)), 0) + COL_GAP * (p.length - 1)
  const fits = PARTITIONS.filter(p => need(p) <= columns).map(p => ({ p, tall: Math.max(...p.map(g => heightAt(g, 3))) }))
  const pick = (n: number) => fits.filter(f => f.p.length === n && f.tall <= rows).sort((a, b) => a.tall - b.tall)[0]
  const best = pick(3) ?? pick(2) ?? pick(1)
  const plan = best?.p ?? [['speed', 'agents', 'recent'] as Block[]]
  // widths: each column its minimum, then the spare cells widen the columns left to right up to their preferred width
  let spare = columns - need(plan)
  const widths = plan.map(g => {
    const min = Math.max(...g.map(minW))
    const add = Math.min(spare, Math.max(...g.map(prefW)) - min)
    spare -= add
    return min + add
  })
  const out = plan.map((group, ci): SpeedColumn => {
    const w = widths[ci]
    const lines: Seg[][] = []
    group.forEach((b, i) => {
      if (i > 0) lines.push(BLOCK_SEP)
      if (b === 'recent') {
        const others = group.filter(x => x !== 'recent').reduce((n, x) => n + build(x, w, 0).lines.length + 1, 0)
        const room = Math.min(recentFull(), rows - others)
        if (best === undefined && room < 3) { lines.pop(); return } // no layout holds it whole and no room is left: the recent table is dropped
        lines.push(...build(b, w, Math.max(3, room)).lines)
      } else lines.push(...build(b, w, 0).lines)
    })
    return { lines: best === undefined ? lines.slice(0, Math.max(rows, 0)) : lines, width: w }
  })
  return { columns: out, used: out.reduce((n, c) => n + c.width, 0) + COL_GAP * (out.length - 1) }
}

/** The planned columns as one row list (for a framed page): each row is its cells side by side, padded to the column width, the gap between; the last column is not padded. */
export function joinColumns(cols: readonly SpeedColumn[]): Seg[][] {
  const height = Math.max(0, ...cols.map(c => c.lines.length))
  return Array.from({ length: height }, (_, y): Seg[] => cols.flatMap((c, i): Seg[] => {
    const line = c.lines[y] ?? []
    const used = line.reduce((n, s) => n + displayWidth(s.text), 0)
    const pad = i < cols.length - 1 ? [seg(' '.repeat(Math.max(0, c.width - used) + COL_GAP))] : []
    return [...line, ...pad]
  }))
}

// ---- a block planner for any page: the same column idea as speedLayout (the most columns that fit, then the shortest tallest column), for blocks the page builds itself ----

/** One block of a page: it never gets narrower than `minW`, widens to `prefW` when cells are left, and `build` returns its rows already wrapped to the width it is given. */
export type PlanBlock = { id: string; minW: number; prefW: number; build: (width: number) => Seg[][] }

/** Every way to cut `n` blocks (kept in order) into `k` columns: the sizes of the groups, each at least 1. */
function groupSizes(n: number, k: number): number[][] {
  if (k === 1) return [[n]]
  const out: number[][] = []
  for (let first = 1; first <= n - (k - 1); first++) for (const rest of groupSizes(n - first, k - 1)) out.push([first, ...rest])
  return out
}

const permutations = <T,>(xs: readonly T[]): T[][] => (xs.length <= 1 ? [[...xs]] : xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map(rest => [x, ...rest])))

/**
 * The blocks in order laid out in 3, 2 or 1 columns of `columns` cells with every column at most `rows` tall; the most columns win, then the shortest tallest column.
 * Each column is as wide as its widest minimum, the spare cells widen the columns left to right up to their preferred width. `sep: false` leaves out the blank row between two blocks of one column (blocks that open with their own rule).
 * `reorder: true` tries another order of the blocks only when no layout holds them in order. null when no layout holds everything (the caller then scrolls as before).
 */
export function planBlocks(blocks: readonly PlanBlock[], rows: number, columns: number, opts: { sep?: boolean; reorder?: boolean } = {}): { columns: SpeedColumn[]; used: number } | null {
  const plan = (order: readonly PlanBlock[]): { cols: SpeedColumn[]; tall: number } | null => {
    let best: { cols: SpeedColumn[]; tall: number } | null = null
    for (let k = Math.min(3, order.length); k >= 1 && best === null; k--) {
      for (const sizes of groupSizes(order.length, k)) {
        let at = 0
        const groups = sizes.map(n => order.slice(at, (at += n)))
        const need = groups.reduce((n, g) => n + Math.max(...g.map(b => b.minW)), 0) + COL_GAP * (k - 1)
        if (need > columns) continue
        let spare = columns - need
        const cols = groups.map((g): SpeedColumn => {
          const min = Math.max(...g.map(b => b.minW))
          const add = Math.min(spare, Math.max(...g.map(b => b.prefW)) - min)
          spare -= add
          const width = min + add
          return { lines: g.flatMap((b, i) => [...(i > 0 && opts.sep !== false ? [BLOCK_SEP] : []), ...b.build(width)]), width }
        })
        const tall = Math.max(...cols.map(c => c.lines.length))
        if (tall <= rows && (best === null || tall < best.tall)) best = { cols, tall }
      }
    }
    return best
  }
  // a lower bound first: the blocks at their widest are already more than three full columns, so no order of them can fit
  if (blocks.reduce((n, b) => n + b.build(b.prefW).length, 0) > rows * Math.min(3, blocks.length)) return null
  let found = plan(blocks)
  if (found === null && opts.reorder === true) {
    for (const order of permutations(blocks)) {
      const p = plan(order)
      if (p !== null && (found === null || p.tall < found.tall)) found = p
    }
  }
  return found === null ? null : { columns: found.cols, used: found.cols.reduce((n, c) => n + c.width, 0) + COL_GAP * (found.cols.length - 1) }
}
