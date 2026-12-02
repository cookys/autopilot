import type { AskRow } from './v74/feeds'
import type { Seg } from './model'
import { bandWords, displayWidth, truncateToWidth } from './model'
import type { Row } from './pages/rows'
import { PALETTE } from '../tux/palette.ts'
import { GLYPHS } from '../tux/glyphs'
import { T_EN as t } from './i18n'
import type { T } from './i18n'

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000
const WIDE_COLS = 100
const MAX_WIDE_ITEMS = 4
const MAX_NARROW_ITEMS = 3
// PM 01M8KBE3 (2026-11-29): 我問 lists only what the operator asked and the PM has not answered — at most 4, nothing older
// than a day. A row with no linked reply reads 未答 even months later on a host without linked replies (scripts/pm-ask.js
// statusOf, replyCutoff null), so the age cut lives here too, not only in the CLI.
export const MAX_OPEN_ITEMS = 4
const OPEN_ASK_MAX_AGE_MS = 24 * 60 * 60 * 1000
export function openAskRows(rows: AskRow[], nowMs: number): AskRow[] {
  return rows.filter(r => r.status === '未答' && Date.parse(r.at) >= nowMs - OPEN_ASK_MAX_AGE_MS)
}

const pad2 = (n: number): string => (n < 10 ? '0' + String(n) : String(n))

export function formatTaipeiTime(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return '-- --:--'
  const d = new Date(ms + TAIPEI_OFFSET_MS)
  const mm = pad2(d.getUTCMonth() + 1)
  const dd = pad2(d.getUTCDate())
  const hh = pad2(d.getUTCHours())
  const min = pad2(d.getUTCMinutes())
  return `${mm}-${dd} ${hh}:${min}`
}

function firstLine(s: string | null): string {
  if (s === null) return ''
  const line = s.split(/\r?\n/).map(l => l.trim()).find(l => l !== '')
  return line ?? ''
}

export function summarizeAsk(s: string): string {
  return s.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
}

function summarize(s: string): string {
  return summarizeAsk(s)
}

function clipRow(row: Row, cols: number): Row {
  if (cols <= 0) return [{ text: '' }]
  const out: Row = []
  let used = 0
  for (const s of row) {
    const w = displayWidth(s.text)
    if (used + w <= cols) {
      out.push(s)
      used += w
      continue
    }
    const room = cols - used
    if (room > 0) {
      out.push({ ...s, text: truncateToWidth(s.text, room) })
    }
    break
  }
  return out.length === 0 ? [{ text: '' }] : out
}

function formatSecondRowItem(r: AskRow, loc: T): string {
  const time = formatTaipeiTime(r.at)
  const ask = summarize(r.ask)
  const ans = firstLine(r.answer)
  const ansText = ans !== '' ? ans : loc('ask.no_answer')
  return `${time} ${r.status} ${ask} ＞ ${ansText}`
}

function formatWideItem(r: AskRow, budget: number, loc: T): string {
  const time = formatTaipeiTime(r.at).slice(6)
  const status = r.status
  const ans = firstLine(r.answer)
  const ansText = ans !== '' ? ans : loc('ask.no_answer_short')
  const room = Math.max(0, budget - displayWidth(time) - 1 - displayWidth(status) - 1 - 2)
  const askRoom = Math.ceil(room / 2)
  return `${time} ${status} ${truncateToWidth(summarize(r.ask), askRoom)}＞${truncateToWidth(ansText, room - askRoom)}`
}

export function formatAskItemRow(r: AskRow, cols: number, includeAnswer = true): string {
  const hhmm = formatTaipeiTime(r.at).slice(6)
  const ask = summarizeAsk(r.ask)
  if (!includeAnswer) {
    return truncateToWidth(`  ${hhmm} ${r.status} ${ask}`, cols)
  }
  const ans = firstLine(r.answer)
  const ansText = ans !== '' ? ans : t('ask.no_answer')
  return truncateToWidth(`  ${hhmm} ${r.status} ${ask} ＞ ${ansText}`, cols)
}

// One open ask drawn whole: first line starts after the time+status head, continuations hang at 4 cells. PM 01M8KBE3:
// the operator's own question is read in full in the list, not cut at one line (Enter still expands the selected one).
function wrapAskItem(r: AskRow, cols: number): string[] {
  const hhmm = formatTaipeiTime(r.at).slice(6)
  const head = '  ' + hhmm + ' ' + r.status + ' '
  const lines: string[] = []
  let cur = head
  for (const ch of summarizeAsk(r.ask)) {
    if (displayWidth(cur) + displayWidth(ch) > cols) {
      lines.push(cur)
      cur = '    '
    }
    cur += ch
  }
  lines.push(cur)
  return lines
}

export function askBlockRows(
  rows: AskRow[],
  cols: number,
  hasAwaiting: boolean,
  askCursor = 0,
  askExpanded = false,
  opts: { loc?: T; nowMs?: number; maxRows?: number } = {},
): string[] {
  const loc = opts.loc ?? t
  const open = openAskRows(rows, opts.nowMs ?? Date.now())
  if (open.length === 0) return []
  const shown = open.slice(0, MAX_OPEN_ITEMS)
  const prefix = GLYPHS.structure.rule.repeat(2) + ' ' + loc('ask.section_head', { n: shown.length })
  const fill = Math.max(0, cols - displayWidth(prefix))
  const out: string[] = [prefix + GLYPHS.structure.rule.repeat(fill)]
  // the cursor indexes the DRAWN list (open, capped), never the raw feed: a row that filtered out (answered,
  // stale) or sits past the cap must not expand under a cursor that points at it (review F1, PM 01M8KBE3).
  if (askExpanded && shown.length > 0) {
    const sel = shown[Math.max(0, Math.min(askCursor, shown.length - 1))]
    let cur = '  '
    for (const ch of summarizeAsk(sel.ask)) {
      if (displayWidth(cur) + displayWidth(ch) > cols) {
        out.push(cur)
        cur = '  '
      }
      cur += ch
    }
    if (cur.trim() !== '') out.push(cur)
    return out
  }
  const maxItems = hasAwaiting ? 2 : MAX_OPEN_ITEMS
  for (const r of shown.slice(0, maxItems)) {
    const item = wrapAskItem(r, cols)
    // an item that cannot fit whole is dropped, never cut mid-question
    if (opts.maxRows !== undefined && out.length + item.length > opts.maxRows) break
    out.push(...item)
  }
  // no whole item fits the budget: draw nothing, not a bare heading the operator cannot read (review F2)
  if (out.length === 1) return []
  return out
}

export function askBandRows(rows: AskRow[], cols: number, nowMs: number, opts: { loc?: T } = {}): Row[] {
  const loc = opts.loc ?? t
  if (rows.length === 0) return []

  const open = openAskRows(rows, nowMs)
  const unanswered = open.length
  const latest = open.length > 0 ? open[0] : rows[0]
  const latestTime = formatTaipeiTime(latest.at)
  const latestAsk = summarize(latest.ask)

  const row1: Row = [
    { text: loc('ask.band_label') },
    ...(unanswered > 0 ? [{ text: '\u2023 ', color: PALETTE.attention }] : []),
    unanswered > 0 ? bandWords(`${unanswered} 未答`) : { text: `${unanswered} 未答` },
    { text: ` ｜ ${latestTime} ${latest.status} ${latestAsk}` },
  ]

  const result: Row[] = [clipRow(row1, cols)]

  if (rows.length >= 2) {
    const isWide = cols >= WIDE_COLS
    const maxItems = isWide ? MAX_WIDE_ITEMS : MAX_NARROW_ITEMS
    const candidates = isWide ? [] : rows.slice(1, 1 + maxItems).map(r => formatSecondRowItem(r, loc))

    if (isWide) {
      // four items must all fit the row: each gets an equal share of the width, split between the ask and the answer
      const picked = rows.slice(1, 1 + maxItems)
      const gap = 2
      const budget = Math.floor((cols - gap * (picked.length - 1)) / picked.length)
      const items = picked.map(r => formatWideItem(r, budget, loc))
      result.push(clipRow([{ text: items.join('　') }], cols))
    } else {
      let line = ''
      for (const item of candidates) {
        const next = line === '' ? item : `${line}　${item}`
        if (line !== '' && displayWidth(next) > cols) break
        line = next
      }
      result.push(clipRow([{ text: line }], cols))
    }
  }

  return result
}
