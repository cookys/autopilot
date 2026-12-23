// mods/live/pages/todo.ts — v7.4 S9 待辦 (page id 'todo', key 8). Cards come from ctx.v74.todo (the source is not live yet: null at runtime -> the broken row, unless the awaiting store was read and is merely empty — awaitingFetchedMs — which draws the no-todo page; tests build it from fixtures/v74/todo.json).
// Every card top to bottom with its due date; the a/b/c options belong to the card at the cursor and sit in the action rows under it. Pure: rows in, rows out.
// Glyph usage: ▸ (GLYPHS.structure.folded) is reserved for folded sections/disclosures; selected card cursor uses ‣ (U+2023, EAW=N, width=1).
import { GLYPHS } from '../../tux/glyphs.ts'
import { PALETTE } from '../../tux/palette.ts'
import { displayWidth, truncateToWidth } from '../model'
import type { Seg } from '../model'
import { PICK_KEYS, pickKeys } from '../v74/contract'
import { awaitingSteps } from '../v74/awaiting-steps.ts'
import type { TodoCard } from '../v74/contract'
import type { DurableAwaiting } from '../model'
import type { Page, PageCtx } from './frame'
import { STRIP_SPLIT_COLS } from './layout'
import { brokenRow, cleanCardLines, wrapRow } from './rows'
import { awaitingTitleLine } from './rows'
import { damagedRows } from './decide'
import type { Row } from './rows'

const seg = (text: string, o: Partial<Seg> = {}): Seg => ({ text, ...o })
const dimSeg = (text: string): Seg => ({ text, dim: true })
const CARD_MARK = GLYPHS.structure.bullet
const CURSOR_MARK = '\u2023' // ‣ (U+2023, EAW=N, width=1): selected card cursor, distinct from fold glyph ▸
const widthOf = (r: Row): number => r.reduce((w, s) => w + displayWidth(s.text), 0)
function fit(row: Row, cols: number): Row {
  if (widthOf(row) <= cols) return row
  const out: Row = []
  let used = 0
  for (const s of row) {
    const w = displayWidth(s.text)
    if (used + w <= cols) { out.push(s); used += w; continue }
    if (cols - used > 0) out.push({ ...s, text: truncateToWidth(s.text, cols - used) })
    break
  }
  return out
}
// MM-DD of the due time (UTC, so the draw never depends on the host's zone)
export const dueText = (dueMs: number | null): string | null => (dueMs === null ? null : new Date(dueMs).toISOString().slice(5, 10))

function todoCard(c: TodoCard, i: number, n: number, selected: boolean, notes: Record<string, string>, ctx: PageCtx): Row[] {
  const { t } = ctx
  const due = dueText(c.dueMs)
  const label = t('v74.d.todo_head', { k: i + 1, n }) + ' ' + (due === null ? t('v74.d.todo_no_due') : t('v74.d.todo_due', { date: due }))
  const head: Row = [dimSeg(GLYPHS.structure.open + ' ' + label + ' ' + GLYPHS.structure.rule.repeat(Math.max(0, ctx.size.cols - displayWidth(label) - 4)))]
  const title: Row = [seg((selected ? CURSOR_MARK : ' ') + CARD_MARK + ' '), seg(c.title, selected ? { here: true } : {})]
  const back: Row = [seg('  '), dimSeg(t('v74.d.todo_back')), seg(' ' + (due === null ? t('v74.d.todo_no_due_note') : due))]
  const note = notes[c.id] ?? ''
  return [head, title, back, [seg('  '), dimSeg(t('v74.d.note')), seg(note === '' ? t('v74.d.note_empty') : note)]].map(r => fit(r, ctx.size.cols))
}

// The 等你動手 block, drawn exactly like the decide page's (decide.ts awaitingCardRows): the body wraps at
// min(80, cols) — the frame wraps a read page's body at the same width and adds none — so a long title or step
// lands on continuation rows instead of being cut with `…` (every step prints in full), and continuation rows
// keep the 2-cell hang, never a flush-left row.
function awaitingRows(awaiting: DurableAwaiting[], ctx: PageCtx): Row[] {
  const cols = Math.max(8, Math.min(80, ctx.size.cols))
  const out: Row[] = [[dimSeg(ctx.t('v74.d.await_head', { n: awaiting.length }))]]
  for (const c of awaiting) {
    // awaitingSteps (feeds.ts, the one rule every reader of the store shares): a card with no operator_steps
    // still shows its awaiting_operator note split on newlines, else its question — it never vanishes.
    const steps = awaitingSteps(c)
    out.push(...wrapRow([seg('  ' + awaitingTitleLine(c.title, c.question))], cols, 2))
    steps.forEach((s, i) => {
      const prefix = '  ' + String(i + 1) + '. '
      const lines = cleanCardLines(s)
      lines.forEach((l, j) => {
        out.push(...wrapRow([seg(j === 0 ? prefix + l : '  ' + l)], cols, displayWidth(j === 0 ? prefix : '  ')))
      })
    })
    out.push([seg('')])
  }
  return out
}

function render(ctx: PageCtx): { body: Row[]; actions: Row[] } {
  const { t } = ctx
  const v = ctx.v74
  const cols = ctx.size.cols
  // No filter on operator_steps here: a card whose steps are empty falls back through awaitingSteps in the
  // draw (awaiting_operator note, then the question), so every card the store holds stays on the page.
  const awaiting = v?.awaiting ?? []
  const awaitBlk = awaiting.length > 0 ? awaitingRows(awaiting, ctx) : []
  // The store's damage report (rc 19): the damaged row replaces the empty page, and sits above the cards when good ones exist
  const dmg = damagedRows(v?.damaged ?? [], cols)
  // r8 #10: the empty page says what is wrong and how to get out: the cards come from `fleet todo`; a card set aside from 待決 lands here
  if (v === undefined || v.todo === null) {
    if (awaitBlk.length > 0 || dmg.length > 0) return { body: [...dmg, ...awaitBlk], actions: [] }
    // The awaiting store has been read and simply has no card (awaitingFetchedMs set): that is the
    // normal empty page, not a missing source. Never read (no flag) still draws the broken row.
    if (v !== undefined && v.awaitingFetchedMs !== undefined && v.awaitingFetchedMs !== null) {
      return { body: [[seg(GLYPHS.state.pending + ' '), dimSeg(t('v74.d.todo_none'))]], actions: [] }
    }
    return { body: [brokenRow(GLYPHS.state.failed + ' ' + t('v74.d.todo_no_source') + ' · ' + t('v74.d.todo_recover'))], actions: [] }
  }
  const cards = v.todo
  if (cards.length === 0) {
    if (awaitBlk.length > 0 || dmg.length > 0) return { body: [...dmg, ...awaitBlk], actions: [] }
    return { body: [[seg(GLYPHS.state.pending + ' '), dimSeg(t('v74.d.todo_none'))]], actions: [] }
  }
  const cursor = Math.max(0, Math.min(cards.length - 1, v.nav.cursor))
  const cur = cards[cursor]
  const picked = v.nav.picks[cur.id]
  const opts: Row = [seg('')]
  const keys = pickKeys(cur.options) // R6: the drawn `[x]` and the press are the same key that picks
  cur.options.slice(0, PICK_KEYS.length).forEach((o, k) => {
    if (k > 0) opts.push(seg('   '))
    opts.push(seg('[' + keys[k] + '] ' + truncateToWidth(o.label, Math.max(4, Math.floor(cols / 3) - 6)), { press: 'key:' + keys[k], ...(picked === k ? { here: true } : {}) }))
  })
  const actions: Row[] = [[seg(' ' + t('v74.d.todo_for', { k: cursor + 1 }))], opts, [dimSeg(' ' + t('v74.d.todo_move'))]]
  const room = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - actions.length - awaitBlk.length - dmg.length)
  const blocks = cards.map((c, i) => [...todoCard(c, i, cards.length, i === cursor, v.nav.notes, ctx), [seg('')]])
  let first = 0
  while (blocks.slice(first).reduce((n, b) => n + b.length, 0) > room && first < cursor) first++
  return { body: [...dmg, ...awaitBlk, ...blocks.slice(first).flat()], actions }
}

export const todoPage: Page = { id: 'todo', key: '8', title: '待辦', framed: true, render }
