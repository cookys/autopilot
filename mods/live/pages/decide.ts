// mods/live/pages/decide.ts — page 2 待決 of the pane (plan r2 §2 row 2, §3.1, §3.2, §5; g2 folds A5). One focused card in full (the seat's own cards carry their options), the other cards as a
// folded list, the other seats' cards read-only (each says which seat answers it), and the step / look items "要你做或看". Pure: rows in, rows out; the keys are a pure reducer (decideReduce).
//
// Data: own cards = ctx.live.pending (decision cards; step / look cards are 要你做或看); console cards = ctx.console.cards that the seat does not hold itself; other seats' cards = the console
// exception items of rule T7 (a card another lane opened, seen through the mirror). A page-local view state may ride on the ctx as `decide` (DecideNav); without it the first card is focused, nothing picked.
//
// Import order: pages/frame.ts imports ./index, which imports this file; a test that imports this file first would hit the cycle, so import ./frame (or ./index) first.
//
// Glyph usage: ▸ (GLYPHS.structure.folded) is reserved for folded sections/disclosures; active card cursor uses ‣ (U+2023, EAW=N, width=1).
import type { ConsoleCard } from '../console'
import { questionAfterTitle } from '../cardtitle'
import { DECIDE_UNDO_MS, NO_DECIDE, TRACE_STALE_MIN, TRACE_STALE_MS, decideDialog, decideFillText, decideJobLocks, decideLine, decidePick, decideResendable, displayWidth, isStepCard, liveAgeMs, recommendedIndex, truncateToWidth } from '../model'
import type { DecideJob, DecideState, DurableAwaiting, LiveDecision, Seg } from '../model'
import { canSend, phaseOf } from '../decidephase'
import { takenText } from '../tabs'
import type { DecidePhase } from '../decidephase'
import { damagedRow } from '../wide/decide'
import { GLYPHS } from '../../tux/glyphs.ts'
import { PALETTE } from '../../tux/palette.ts'
import { clock, pickedTone, wrapPlain } from '../ui'
import type { KeyAction } from './keys'
import type { Page, PageCtx } from './frame'
import { TINY_FRAME_ROWS, actionRows as frameActionRows, decideFullWidth, decideListMode, narrowAmbiguous } from './layout'
import { brokenRow, pendingMissingReason, pendingSourceMissing, wrapRow, wrapTitleText, ellipsisWrappedTitle, awaitingTitleLine, cleanCardLines, WRAP_HANG } from './rows'
import type { Row } from './rows'
import { DECIDE_COL_SEP_W, DECIDE_COMPACT_MAX_ROWS, DECIDE_DUAL_MIN_COLS, DECIDE_HYSTERESIS, DECIDE_MIN_COL_W, DECIDE_SINGLE_MAX_COLS, DECIDE_THREE_MID_MIN, DECIDE_THREE_RIGHT_MAX, DECIDE_TWO_RIGHT_W, STRIP_SPLIT_COLS, decideBackToList, decideColumnWidths, decideLayoutMode, decideThreeColumnWidths, decideTwoColumn, decideTwoColumnWidths } from './layout'
import type { DecideLayoutMode } from './layout'
import { PICK_KEYS, isCardExpired, pickIndex, pickKeys, sortDecideCards } from '../v74/contract'
import type { AskRow } from '../v74/feeds'
import { askBlockRows } from '../askband'
import { fixedWindow, keyed, keyedGrow, thumbOf } from '../scrollmath'
import type { DecideCard } from '../v74/contract'

export { DECIDE_COL_SEP_W, DECIDE_COMPACT_MAX_ROWS, DECIDE_DUAL_MIN_COLS, DECIDE_HYSTERESIS, DECIDE_MIN_COL_W, decideColumnWidths, decideLayoutMode }
export type { DecideLayoutMode }

// the question segment after a drawn title; none when the question is the title (see questionAfterTitle)
const tailSegs = (c: { title: string; question: string }): Seg[] => { const t = questionAfterTitle(c.title, c.question); return t === '' ? [] : [seg(t)] }

// Panel3b: machine lines are for the courier, not the owner. Drop them only from the
// three-column draw. A section runs from `waiting task` / `not-answered-before` through
// the wrapped lines that follow, and stops at the next blank line. The card text stays.
function stripMachineDisplay(text: string): string {
  const out: string[] = []
  let drop = false
  for (const ln of text.split('\n')) {
    const s = ln.trim()
    if (/^waiting task\b/i.test(s) || /^not-answered-before\b/i.test(s)) { drop = true; continue }
    if (drop) {
      if (s === '') drop = false
      continue
    }
    out.push(ln)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '')
}

// A title that is the question, or the question's start, or that start cut short with an ellipsis.
function titleIsQuestionStart(title: string, question: string): boolean {
  const t = title.trim()
  const q = question.trim()
  if (q === '') return false
  if (t === '' || q === t || q.startsWith(t)) return true
  const bare = t.replace(/(?:…|\.{3})$/, '')
  return bare !== '' && bare !== t && q.startsWith(bare)
}

// the colour of the 建議 row (the recommended option's label and its ✧ 建議 mark). PM 01M8N7WWHSZ (B120): the row is the
// mod's own drawing, so no exemption — the attention key quantizes to ~3.25:1 on the light theme's 256-colour cube, and on
// a light background the row takes `action` (remember, >= 4.5:1 on both themes, the metering.ts precedent). Dark keeps attention.
const recColor = (ctx: PageCtx): typeof PALETTE.attention => (ctx.lightBg === true ? PALETTE.action : PALETTE.attention)

// ---- view state and the key reducer ----
// DecideState (model.ts) carries picks, notes, sent and hold (the 10 s undo window, by card id); the rest is this page's own: which card shows in full, whether the others are folded, the note mode and its buffer, the focused option beyond a)–e)
export type DecideNav = DecideState & { cursor: number; folded: boolean; textMode: boolean; textBuf: string; opt: number | null; detailOffset?: number; armed?: boolean; snap?: string; stale?: boolean; style?: 'D' | 'C'; bgOpen?: boolean; layoutMode?: DecideLayoutMode | null; compactExpanded?: boolean; asks?: AskRow[]; askCursor?: number; askExpanded?: boolean; tab?: 'card' | 'ask'; anchorGone?: boolean; anchorSent?: boolean }
export const NO_NAV: DecideNav = { ...NO_DECIDE, cursor: 0, folded: false, textMode: false, textBuf: '', opt: null }

// rule 7: every status word on this page (the countdown, 送出中, 已送出, 還沒送出, the lost banner, the locked buttons) comes from the one phase — decidephase's to judge — never from the raw fields.
const cardPhase = (c: { id: string | null }, nav: DecideState): DecidePhase => (c.id === null ? 'idle' : phaseOf(c.id, nav))
// Returning to the list layer clears the focused card's open-card state everywhere (the reducer and the register callers share it).
export const LIST_LAYER_CLEAR = { compactExpanded: false, bgOpen: false, textMode: false, textBuf: '', armed: false } as const
export type DecideCtx = PageCtx & { decide?: DecideNav }
export type DecideEffect = { kind: 'send'; id: string; line: string } | { kind: 'undo'; id: string } | { kind: 'fill'; text: string } | { kind: 'copy_url'; url: string } | null

const LETTERS = 'abcde'
const MAX_OPTS = 5
const CURSOR_MARK = '\u2023' // ‣ (U+2023, EAW=N, width=1): selected card cursor, distinct from fold glyph ▸
const letterOf = (i: number): string => (i < MAX_OPTS ? LETTERS[i] : 'f' + (i + 1))
// R6: the letter a drawn option shows is the key that picks it — both read one call of contract.pickKeys on the card's options.
// Beyond the pick keys the legacy lettering stays: letterOf in the lists, the old digit on the held/summary lines.
const pickLetter = (c: { options: { label: string }[] }, at: number): string => pickKeys(c.options)[at] || letterOf(at)
const pickDigit = (c: { options: { label: string }[] }, at: number): string => pickKeys(c.options)[at] || String(PICK_KEYS[at] ?? at + 1)

type Item = { kind: 'own'; d: LiveDecision } | { kind: 'con'; c: ConsoleCard }
type Far = { id: string; title: string; seat: string }
type Model = { all: Item[]; steps: LiveDecision[]; far: Far[] }

const idOf = (it: Item): string => (it.kind === 'own' ? it.d.id ?? '' : it.c.id)

// every card of this page: the seat's own decision cards, then the console cards it does not hold
function modelOf(ctx: PageCtx): Model {
  const v74 = v74Cards(ctx)
  if (v74 !== null) return { all: sortDecideCards(v74, ctx.nowMs).map((c): Item => ({ kind: 'own', d: cardToLive(c) })), steps: [], far: [] }
  const pending = ctx.live === null ? [] : ctx.live.pending
  const own = pending.filter(d => !isStepCard(d))
  const held = new Set(own.map(d => d.id))
  const cons = ctx.console === null || ctx.console.cards === null ? [] : ctx.console.cards.filter(c => !held.has(c.id))
  const far: Far[] = []
  if (ctx.console !== null) {
    for (const it of ctx.console.items) {
      if (it.kind !== 'exception' || !it.id.startsWith('exc:T7:')) continue
      const line = ctx.console.lines === null || it.line_id === null ? undefined : ctx.console.lines.find(l => l.line_id === it.line_id)
      far.push({ id: /\bd-[0-9a-z-]+/.exec(it.text)?.[0] ?? it.id, title: it.title, seat: line?.lead_display ?? '' })
    }
  }
  // N1: priority order, then the newest card first: the seat's own cards (answerable here) before the console cards, each group newest first, so the default focus is the newest card
  // that has not expired (the one 現況 names as 最新 when it is a console card); a card with no open time keeps its place after the dated ones of its group
  const byAge = <X>(list: X[], at: (x: X) => number | null): X[] =>
    sortDecideCards(list.map(x => { const ms = at(x); return { x, ...(ms !== null && Number.isFinite(ms) ? { openedAtMs: ms } : {}) } }), ctx.nowMs).map(e => e.x)
  const all: Item[] = [...byAge(own, d => openedMs(d, ctx)).map((d): Item => ({ kind: 'own', d })), ...byAge(cons, c => c.opened_at_ms).map((c): Item => ({ kind: 'con', c }))]
  return { all, steps: pending.filter(isStepCard), far }
}


// ---- v7.4 (S3): the cards come from ctx.v74.decide (fleet decision list); the send / undo path stays decidebatch.ts / decideundo.ts, which read them as LiveDecision ----
export const cardToLive = (c: DecideCard): LiveDecision => ({
  id: c.id, title: c.title, question: c.question, background: c.background, options: c.options.map(o => ({ label: o.label, description: o.detail })),
  recommendation: c.options.find(o => o.recommended)?.label ?? null, why: null, blocks: null, not_authorized: null, source: null, opened_at: null,
  stale: false, age_s: null, origin: null, orphaned: false, kind: 'decide',
})
// null = the v7.4 source is not on the ctx (legacy draw) or broken; [] = a working source with no open card
export const v74Cards = (ctx: PageCtx): DecideCard[] | null => ctx.v74?.decide ?? null
// the send pool: the seat's own pending cards plus the v7.4 list cards it does not already hold (the same card id counts once)
export const v74Pool = (pending: readonly LiveDecision[], feed: readonly DecideCard[] | null): LiveDecision[] => {
  const held = new Set(pending.map(d => d.id))
  return [...pending, ...(feed ?? []).filter(c => !held.has(c.id)).map(cardToLive)]
}

// The preview is bound to the whole send list. One item per card that would go out: its id, its version (a hash of what the owner read: question, background, option labels), the letter and the note.
const djb = (x: string): string => { let h = 5381; for (const ch of x) h = ((h * 33) ^ ch.codePointAt(0)!) >>> 0; return h.toString(36) }
export const cardVersion = (d: LiveDecision): string => djb([d.question, d.background ?? '', ...d.options.map(o => o.label)].join('\u0001'))
export function decideReadySig(nav: DecideNav, ctx: PageCtx): string {
  const m = modelOf(ctx)
  const items = m.all.flatMap(it => (it.kind === 'own' && it.d.id !== null && nav.hold?.[it.d.id] === undefined && !(nav.sent[it.d.id] !== undefined && nav.fixing?.[it.d.id] === undefined) && decideLine(it.d, nav) !== null
    ? [[it.d.id, cardVersion(it.d), decidePick(it.d, nav), nav.notes[it.d.id] ?? ''] as const] : []))
  return JSON.stringify(items)
}
// a preview that is open but whose list no longer matches the frozen one
export const previewStale = (nav: DecideNav, ctx: PageCtx): boolean => nav.armed === true && nav.snap !== undefined && (nav.stale === true || nav.snap !== decideReadySig(nav, ctx))

const clampCursor = (nav: DecideNav, n: number): number => (n === 0 ? 0 : Math.max(0, Math.min(n - 1, nav.cursor)))

// a card whose send is frozen (holding), running (sending), or whose registration already succeeded takes no edit and no second send;
// an unregistered `unsent` job can be changed and sent again (decideundo.ts)
const jobBusy = (nav: DecideNav, id: string | null): boolean => decideJobLocks(nav, id)
// the seconds left in a card's countdown, for the 「N 秒後送出，按 u 收回」 row
const heldLeft = (nav: DecideNav, id: string, nowMs: number): number => { const until = nav.hold?.[id]; return until === undefined ? 0 : Math.max(0, Math.ceil((until - nowMs) / 1000)) }
// a resend counting down that no card on the list carries (undomin3-1224): the u key takes it back where the row says it can
const resentHolding = (nav: DecideNav, nowMs: number): DecideJob | null => (nav.pending ?? []).find(j => j.stage === 'holding' && j.resent === true && nowMs < j.until) ?? null
// undokey1224: which held card does u take back? The band draws 「送出中（k）· u 復原」 on the
// cursor card only (renderBoxD's detail pane; the compact list draws no held row at all), so a
// held cursor card is the one the user sees — take it. Otherwise the most recently sent card
// still inside its 10 s window: with two sends 2 s apart the first u must take the LATER card,
// while the old list-order pick took the earlier one and the later card went out anyway.
// `hold[id]` is the deadline (the job's `until`), not the time of the send.
const heldUndoTarget = (nav: DecideNav, cursorId: string | null, nowMs: number): string | null => {
  const at = cursorId !== null ? nav.hold?.[cursorId] : undefined
  if (at !== undefined && nowMs < at) return cursorId
  let best: string | null = null
  let bestAt = -Infinity
  for (const [id, held] of Object.entries(nav.hold ?? {})) {
    if (nowMs >= held || held <= bestAt) continue
    best = id
    bestAt = held
  }
  return best
}

// one key of routeKey's table applied to the page state. The host calls it with the cards of the current draw (`cards` = the seat's own decision cards and the console cards, in page order), and does the effect.
export function decideReduce(nav: DecideNav, key: KeyAction, ctx: PageCtx, nowMs: number): { nav: DecideNav; effect: DecideEffect } {
  const m = modelOf(ctx)
  const cursor = clampCursor(nav, m.all.length)
  const cur = m.all[cursor]
  const d = cur !== undefined && cur.kind === 'own' && cur.d.id !== null ? cur.d : null
  const same = (patch: Partial<DecideNav>): { nav: DecideNav; effect: DecideEffect } => ({ nav: { ...nav, cursor, ...patch }, effect: null })
  // the cursor card's undo-window and sent marks, the raw fields the job gates read (heldLeft/jobBusy judge the same marks)
  const heldNow = d !== null && d.id !== null && nav.hold?.[d.id] !== undefined
  const sentNow = d !== null && d.id !== null && nav.sent[d.id] !== undefined && nav.fixing?.[d.id] === undefined
  if (key.kind === 'disarm') return same({ armed: false, snap: undefined, stale: false })
  // 007e98187: under the wide draw an armed preview ignores m (note) — it stays armed and the note stays closed
  // (the 9b167efc7a4 rule: the wide m must not clear the preview or open textMode). The narrow draw keeps the old path below.
  if (nav.armed === true && key.kind === 'note' && ctx.wide === true) return same({})
  // B120: s/y no longer open a preview. A leftover armed flag is cleared by the next key, then that key does its own work. submit itself sends.
  if (nav.armed === true && key.kind !== 'submit' && key.kind !== 'confirm') return decideReduce({ ...nav, armed: false, snap: undefined, stale: false }, key, ctx, nowMs)
  if (key.kind === 'style') return same({ style: (nav.style ?? 'D') === 'D' ? 'C' : 'D', bgOpen: false, detailOffset: 0 })
  // Panefix1224: the cursor's original card was withdrawn in the two-column draw (register.ts
  // records it). Until the user walks to another card (↑↓/j/k) or clicks one, a/b/c, m and Enter
  // are dead: the card under the cursor is the neighbour the user never chose to answer.
  if (nav.anchorGone === true && (key.kind === 'pick' || key.kind === 'note' || key.kind === 'submit')) return same({})
  const listMode = decideListMode({ effMaxRows: ctx.maxRows ?? ctx.size.rows, compactExpanded: nav.compactExpanded, cardCount: m.all.length, wide: ctx.wide, cols: ctx.modeCols ?? ctx.size.cols })
  if (key.kind === 'list') return same({ ...LIST_LAYER_CLEAR, detailOffset: 0 })
  if (key.kind === 'expand') {
    if (nav.bgOpen) return same({ bgOpen: false, detailOffset: 0 })
    // Panewidth 1223: in the two-column draw there is no single-card view to open
    // (the right column already shows the whole card), so e is a no-op there. The
    // wide-band path judges with ctx.wide, not width: a wide draw is the band, not
    // the framed two-column box, so its e still opens the background (decide-wide).
    if (ctx.wide !== true && decideTwoColumn({ cols: ctx.modeCols ?? ctx.size.cols, effMaxRows: ctx.maxRows ?? ctx.size.rows }) && nav.style !== 'C') return same({})
    if (listMode) return same({ compactExpanded: true, bgOpen: false, detailOffset: 0 })
    // undokey1224: under the withdrawn-card guard e only lifts the flag (register.ts clears it
    // after this reduce) — the card the user never chose must not also jump to the
    // background-only draw. The list layer above still opens: opening the card IS choosing it.
    if (nav.anchorGone === true) return same({})
    const fromList = ctx.wide !== true && v74Cards(ctx) !== null && m.all.length >= 2 && nav.compactExpanded === true
    const bgMore = (): boolean => {
      if (d === null || !d.background) return false
      const bgLines = d.background.split('\n')
      const bgLabelW = displayWidth('  ' + ctx.t('v74.d.bg') + '  ')
      return bgLines.length > 1 || displayWidth(bgLines[0]) > ctx.size.cols - bgLabelW
    }
    if (fromList) return bgMore() ? same({ bgOpen: true, detailOffset: 0 }) : same({ compactExpanded: false, detailOffset: 0 })
    if (d === null) return same({})
    if (!bgMore()) return same({})
    return same({ bgOpen: true, detailOffset: 0 })
  }
  if (v74Cards(ctx) !== null && key.kind === 'move') return same({ cursor: Math.min(Math.max(0, m.all.length - 1), Math.max(0, cursor + key.by)), opt: null, detailOffset: 0, bgOpen: false })
  if (v74Cards(ctx) !== null && key.kind === 'cursor') return same({ cursor: Math.min(Math.max(0, m.all.length - 1), Math.max(0, key.at)), opt: null, detailOffset: 0, bgOpen: false, ...(listMode ? { compactExpanded: true } : {}) })
  if (ctx.wide !== true && v74Cards(ctx) !== null && (listMode || nav.compactExpanded === true) && key.kind === 'fold') return same({ compactExpanded: nav.compactExpanded !== true, detailOffset: 0, bgOpen: false })
  if (v74Cards(ctx) !== null && listMode && (key.kind === 'pick' || key.kind === 'note')) return same({})
  if (v74Cards(ctx) !== null && listMode && key.kind === 'undo') {
    const id = heldUndoTarget(nav, d !== null ? d.id : null, nowMs) ?? resentHolding(nav, nowMs)?.id ?? null
    if (id === null) return same({})
    const hold = { ...(nav.hold ?? {}) }
    delete hold[id]
    return { nav: { ...nav, cursor, hold }, effect: { kind: 'undo', id } }
  }
  if (v74Cards(ctx) !== null && key.kind === 'confirm') return same({}) // y is not a key anymore (B120); confirm does nothing
  if (v74Cards(ctx) !== null && key.kind === 'submit') { // Enter / the send row: every answered open card enters the undo window in one press
    const ready = m.all.flatMap(it => (it.kind === 'own' && it.d.id !== null && nav.hold?.[it.d.id] === undefined && !jobBusy(nav, it.d.id) && !(nav.sent[it.d.id] !== undefined && nav.fixing?.[it.d.id] === undefined) ? [it.d] : []))
      .flatMap(c => { const line = decideLine(c, nav); return line === null ? [] : [{ id: c.id as string, line }] })
    // undomin3-1224: the unsent jobs the cards above do not cover send with them — a locked card (registered, the prompt refused), a
    // reopened conversation (the picks are gone) and an empty list all send from their jobs (holdSend revives them)
    const covered = new Set(ready.map(r => r.id))
    const again = decideResendable(nav).filter(j => !covered.has(j.id))
    if (ready.length === 0 && again.length === 0) return same({ armed: false, snap: undefined, stale: false })
    // only jobs: the effect names the job; register.ts reads neither field of a send effect (holdDecide / commitV74Send)
    const first = ready[0] ?? { id: again[0].id, line: '' }
    return { nav: { ...nav, cursor, armed: false, snap: undefined, stale: false, hold: { ...(nav.hold ?? {}), ...Object.fromEntries(ready.map(r => [r.id, nowMs + DECIDE_UNDO_MS])) } }, effect: { kind: 'send', id: first.id, line: first.line } }
  }
  if (key.kind === 'copy_url') { // wide band `g`: the first URL in the card's background or question; no URL, no effect
    const url = d === null ? null : /https?:\/\/\S+/.exec(`${d.background ?? ''}\n${d.question}`)?.[0] ?? null
    return url === null ? same({}) : { nav: { ...nav, cursor }, effect: { kind: 'copy_url', url } }
  }
  switch (key.kind) {
    case 'text': {
      if (!nav.textMode) return same({})
      if (key.ch === 'Backspace') return same({ textBuf: [...nav.textBuf].slice(0, -1).join('') })
      return [...key.ch].length === 1 ? same({ textBuf: nav.textBuf + key.ch }) : same({})
    }
    case 'text_save': return d === null || d.id === null ? same({ textMode: false, textBuf: '' }) : same({ textMode: false, textBuf: '', notes: { ...nav.notes, [d.id]: nav.textBuf } })
    case 'text_cancel': return same({ textMode: false, textBuf: '' })
    case 'note': return d === null || d.id === null || heldNow || sentNow || jobBusy(nav, d.id) ? same({}) : same({ textMode: true, textBuf: nav.notes[d.id] ?? '', opt: null })
    case 'pick': {
      // R6: the pressed key names the letter, the letter names the option (contract.pickIndex); a key the handler does not
      // accept (the legacy 4th pick) keeps its position
      if (d === null || d.id === null || heldNow || sentNow || jobBusy(nav, d.id) || decideDialog(d)) return same({})
      const at = pickIndex(d.options, key.index)
      if (at < 0 || at >= Math.min(d.options.length, MAX_OPTS)) return same({})
      return same({ picks: { ...nav.picks, [d.id]: at }, opt: null })
    }
    // B120: j/k always move the card; options past the fifth (a live-card fossil) are read-only — no key selects them (design §1)
    case 'move': return same({ cursor: key.by === 1 ? Math.min(Math.max(0, m.all.length - 1), cursor + 1) : Math.max(0, cursor - 1), opt: null, detailOffset: 0 })
    case 'submit': {
      const line = d !== null && d.id !== null && !heldNow && !sentNow && !jobBusy(nav, d.id) ? decideLine(d, nav) : null
      if (d !== null && d.id !== null && line !== null) return { nav: { ...nav, cursor, hold: { ...(nav.hold ?? {}), [d.id]: nowMs + DECIDE_UNDO_MS } }, effect: { kind: 'send', id: d.id, line } }
      // undomin3-1224: the cursor card cannot take the send (absent, locked, un-answered) — an unsent job still does (holdSend revives it)
      const again = decideResendable(nav)
      if (again.length === 0) return same({})
      return { nav: { ...nav, cursor }, effect: { kind: 'send', id: again[0].id, line: '' } } // the effect's line is unused by register.ts (holdDecide)
    }
    case 'undo': {
      // undokey1224: the cursor may have moved off the held card since the send (j after Enter) —
      // heldUndoTarget judges: the held cursor card the user sees, else the most recent send
      // (the same judgment the list-mode branch uses).
      const target = heldUndoTarget(nav, d !== null ? d.id : null, nowMs)
      if (target !== null) {
        const hold = { ...nav.hold }
        delete hold[target]
        return { nav: { ...nav, cursor, hold }, effect: { kind: 'undo', id: target } }
      }
      // undomin3-1224: no held card — a resent job counting down still takes the u back
      const job = resentHolding(nav, nowMs)
      return job === null ? same({}) : { nav: { ...nav, cursor }, effect: { kind: 'undo', id: job.id } }
    }
    case 'prev': return same({ cursor: Math.max(0, cursor - 1), opt: null, detailOffset: 0 })
    case 'next': return same({ cursor: Math.min(Math.max(0, m.all.length - 1), cursor + 1), opt: null, detailOffset: 0 })
    case 'fold': return same({ folded: !nav.folded })
    case 'fill': {
      const text = d === null ? null : decideFillText(d, nav)
      return text === null ? same({}) : { nav: { ...nav, cursor }, effect: { kind: 'fill', text } }
    }
    // PM 01MABY9RJK: t no longer switches an inner 待決/我問 layer — the `decide_tab` action is gone with it.
    default: return same({})
  }
}

// ---- drawing ----
const seg = (text: string, o: Partial<Seg> = {}): Seg => ({ text, ...o })
const dimSeg = (text: string): Seg => ({ text, dim: true })

// The store's damage report (ctx.v74.damaged, open-decision.js rc 19) as this page's first row: 卡檔損壞，讀不到：<name>，cut to the
// frame width (same wording and truncation the wide band draws). The frame wraps a read page's body at 80 columns, so the
// line is cut to that width and never wraps. [] / null / absent -> [] — the page keeps its plain empty text.
// Shared with the 8 待辦 page (pages/todo.ts), which draws the same row instead of its empty page.
export const damagedRows = (damaged: readonly string[] | null | undefined, cols: number): Row[] => {
  const line = damagedRow(damaged, Math.min(80, cols))
  return line === null ? [] : [[dimSeg(line)]]
}
const widthOf = (segs: Seg[]): number => segs.reduce((w, s) => w + displayWidth(s.text), 0)

// 等你動手: the durable store's answered cards that still wait on the operator's own step (status awaiting_operator_action,
// scripts/open-decision.js operator_steps). A bottom block of the page (drawn as action rows: under the card list and the
// send preview, above the footer, inside the frame's height budget): a heading row, then per card a title row (the title,
// else the question) and every step in full as a numbered list. A long step wraps onto continuation rows under its text by
// display width (CJK = 2), never cut. No buttons, no keys. `cap` = the action rows the frame can still afford; a card shows
// whole or not at all (a hint row names the hidden ones). Zero cards: no rows.
// One awaiting card as drawn: its title, then every step whole (wrapped, never cut). The frame wraps a read page's body at
// min(80, cols), so the rows are wrapped here first and the frame adds none. Title and steps go through the shared card-text
// cleaner first (rows.ts cleanCardText, the same filter the 8 待辦 page and panel-print draw with).
function awaitingCardRows(c: DurableAwaiting, ctx: PageCtx): Row[] {
  const cols = Math.max(8, Math.min(80, ctx.size.cols))
  const rows: Row[] = wrapRow([seg('  ' + awaitingTitleLine(c.title, c.question))], cols, 2)
  c.operator_steps.forEach((s, i) => {
    const prefix = '  ' + String(i + 1) + '. '
    cleanCardLines(s).forEach((l, j) => {
      rows.push(...wrapRow([seg(j === 0 ? prefix + l : '  ' + l)], cols, displayWidth(j === 0 ? prefix : '  ')))
    })
  })
  return rows
}
// The body rows the frame leaves a page (frame.ts frameRows: head, the foot = key-hint border row + strip, the border row
// dropped at <= TINY_FRAME_ROWS, and the action rows). The page cuts its own content to this so the frame never cuts the tail.
// The rows as the frame will draw them: a reading page's body wraps at min(80, cols) with a hanging indent (frame.ts layout), so a
// page that cuts its own content counts the wrapped rows, not the rows it returned.
function frameWrap(rows: Row[], ctx: PageCtx): Row[] {
  const width = decideFullWidth({ boxed: ctx.v74 !== undefined && ctx.box === true, effMaxRows: ctx.maxRows ?? ctx.size.rows, compactExpanded: ctx.decide?.compactExpanded, cardCount: ctx.v74?.decide?.length ?? 0, bodyCols: ctx.bodyColumns ?? ctx.size.cols, layoutMode: ctx.decide?.layoutMode ?? null, styleC: ctx.decide?.style === 'C', wide: ctx.wide, cols: ctx.modeCols ?? ctx.size.cols }) ? ctx.size.cols : Math.min(80, ctx.size.cols)
  return rows.flatMap(x => {
    const lead = /^ */.exec(x.map(sg => sg.text).join(''))?.[0].length ?? 0
    return wrapRow(x, width, Math.max(WRAP_HANG, Math.min(lead, Math.max(0, width - 4))))
  })
}
export function frameBodyRoom(ctx: PageCtx, actions: number): number {
  const H = ctx.size.rows
  const strip = ctx.size.cols < STRIP_SPLIT_COLS ? 2 : 1
  return Math.max(0, H - 1 - (H <= TINY_FRAME_ROWS ? strip : strip + 1) - actions)
}
// A card with no operator step has nothing to do: it is not drawn and not counted.
const withSteps = (a: DurableAwaiting[] | null | undefined): DurableAwaiting[] | null | undefined => a?.filter(c => c.operator_steps.length > 0)
// The tab column is available at wide widths even when both feeds are empty.
export function isMergedLayout(_cols: number, _awaiting: DurableAwaiting[] | null | undefined, _asks: AskRow[], _nowMs: number): boolean {
  return false // PM 01MABY9RJK: 我問 is a bottom tab; the inner merged column is gone
}
export function awaitingBlockRows(awaitingAll: DurableAwaiting[] | null | undefined, ctx: PageCtx, cap: number): Row[] {
  const awaiting = withSteps(awaitingAll)
  if (awaiting === null || awaiting === undefined || awaiting.length === 0 || cap < 1) return []
  const cardRowsOf = (c: DurableAwaiting): Row[] => awaitingCardRows(c, ctx)
  const out: Row[] = [[dimSeg(ctx.t('v74.d.await_head', { n: awaiting.length }))] as Row]
  let at = 0
  while (at < awaiting.length) {
    const cr = cardRowsOf(awaiting[at])
    if (out.length + cr.length > cap) break
    out.push(...cr)
    at++
  }
  const left = awaiting.length - at
  if (left > 0 && out.length + 1 <= cap) out.push([dimSeg(ctx.t('v74.d.pv_more', { n: left }))] as Row)
  return out
}
// The block lives at the bottom of the BODY, directly above the action area (R1: information grows upward from the action
// area; the action area is 4-6 rows and cannot hold full steps). It takes at most a third of the pane, and never so much that
// the page would drop to the compact (< DECIDE_COMPACT_MAX_ROWS) layout or to the 4-row action area (rows < 32).
const AWAIT_KEEP_CARD = 3
export function awaitingBodyCap(ctx: PageCtx, awaitingAll?: DurableAwaiting[] | null, room?: number): number {
  const awaiting = withSteps(awaitingAll)
  const rows = ctx.maxRows ?? ctx.size.rows
  const third = Math.floor(rows / 3)
  const keepCompact = rows >= DECIDE_COMPACT_MAX_ROWS ? rows - DECIDE_COMPACT_MAX_ROWS : third
  const keepActions = ctx.size.rows >= 32 ? ctx.size.rows - 32 : third
  const base = Math.max(0, Math.min(third, keepCompact, keepActions))
  if (awaiting === null || awaiting === undefined || awaiting.length === 0 || room === undefined) return base
  // canary 2 (b67c04a2e, host box 13 / 17 rows): a third of a small box never holds one card's steps. The block grows to the
  // first card whole (heading + its rows) while the card box above keeps AWAIT_KEEP_CARD rows (the selected card's title and an
  // option), and keeps at least its heading row while the room has two rows.
  const need = 1 + awaitingCardRows(awaiting[0], ctx).length
  return Math.min(room, Math.max(base, Math.min(need, room - AWAIT_KEEP_CARD), room >= 2 ? 1 : 0))
}
// The page drawn with `k` fewer rows (the box renderers size their body from ctx.size.rows / maxRows), for the block below it.
const shrunk = <C extends PageCtx>(ctx: C, k: number): C => (k === 0 ? ctx : { ...ctx, size: { ...ctx.size, rows: ctx.size.rows - k }, ...(ctx.maxRows === undefined ? {} : { maxRows: ctx.maxRows - k }) })
// How many options of `c` are on screen in these rows (whitespace and box rules ignored, so a wrapped label still counts).
function optionsShown(rows: Row[], c: DecideCard): number {
  const letters = (x: string): string => x.replace(/[^\p{L}\p{N}]+/gu, '')
  const flat = letters(rows.map(r => r.map(x => x.text).join('')).join(''))
  return c.options.filter(o => flat.includes(letters(o.label))).length
}
const WIDE = 100 // columns from which the cards use the wide form (labelled rows, the executor at the right)

function truncateSegs(row: Row, cols: number): Row {
  if (cols <= 0) return [seg('')]
  if (widthOf(row) <= cols) return row
  const out: Row = []
  let used = 0
  for (const s of row) {
    const w = displayWidth(s.text)
    if (used + w <= cols) { out.push(s); used += w; continue }
    const room = cols - used
    if (room > 0) out.push({ ...s, text: truncateToWidth(s.text, room) })
    break
  }
  return out.length === 0 ? [seg('')] : out
}

// left segments (cut with `…` when too wide), then `right` fixed at the right edge `cols`, never wrapped (R11)
function leftRight(left: Seg[], right: string, cols: number, gap = 2): Row {
  if (right === '') return truncateSegs(left, cols)
  const rw = displayWidth(right)
  if (cols <= rw + gap) return truncateSegs(left, cols)
  const cut = truncateSegs(left, cols - gap - rw)
  const lw = widthOf(cut)
  return [...cut, seg(' '.repeat(Math.max(gap, cols - lw - rw))), dimSeg(right)]
}

const ageOf = (ctx: PageCtx, ms: number | null): string => {
  if (ms === null) return ''
  const min = Math.max(0, Math.floor((ctx.nowMs - ms) / 60000))
  if (min < 60) return ctx.t('page.decide.age_m', { n: min })
  const h = Math.floor(min / 60)
  return h < 24 ? ctx.t('page.decide.age_h', { n: h }) : ctx.t('page.decide.age_d', { n: Math.floor(h / 24) })
}
const openedMs = (d: LiveDecision, ctx: PageCtx): number | null => (d.age_s !== null ? ctx.nowMs - d.age_s * 1000 : d.opened_at === null ? null : Date.parse(d.opened_at) || null)

function header(label: string, wide: boolean): Row {
  const rule = GLYPHS.structure.rule
  return [dimSeg(rule + rule + ' ' + label + (label.endsWith('）') ? '' : ' ') + rule.repeat(wide ? 32 : 2))]
}
// a labelled row of the wide form: two blanks of indent, the label in 4 cells, three blanks, then the text
const labelled = (label: string, text: string, rest: Seg[] = []): Row => [seg('  '), dimSeg(label), seg('   ' + text), ...rest]

function optionSegs(d: LiveDecision, i: number, nav: DecideNav, ctx: PageCtx): Seg[] {
  const rec = recommendedIndex(d) === i
  const picked = decidePick(d, nav) === i
  const label = i < MAX_OPTS ? d.options[i].label : ctx.t('page.decide.opt_n', { n: i + 1, label: d.options[i].label })
  // G11: the option is a Button (press `key:<letter>`, the pane turns it into the key's action) so it works by click where the pane cannot take the keyboard; the old 6th-and-later options (f6..) keep plain text
  const key = pickKeys(d.options)[i] || letterOf(i)
  const press = i < MAX_OPTS ? { press: 'key:' + key } : {}
  // unpressed keys draw the action role explicitly: with no colour the host Button falls back to its own hotkey tone (light #8787ff, 3.03 on white — the cc-remember-light exemption codeforge had to carry)
  const out: Seg[] = [seg('[' + key + '] ' + label, picked ? { ...pickedTone(), ...press } : { ...press, color: PALETTE.action })]
  if (rec) out.push(seg(' ' + GLYPHS.structure.recommend, { color: recColor(ctx), ...press }))
  return out
}
function optionRows(d: LiveDecision, nav: DecideNav, ctx: PageCtx, wide: boolean): Row[] {
  const n = d.options.length
  const segs = d.options.map((_, i) => optionSegs(d, i, nav, ctx))
  const lead = wide ? '  ' : ''
  if (n === 0) return []
  if (n <= 2) {
    const sep = wide ? '    ' : '   '
    return [[seg(lead), ...segs.flatMap((s, i) => (i === 0 ? s : [seg(sep), ...s]))]]
  }
  if (wide) return segs.map(s => [seg(lead), ...s])
  const rows: Row[] = []
  const five = Math.min(n, MAX_OPTS)
  for (let i = 0; i < five; i += 3) rows.push(segs.slice(i, Math.min(i + 3, five)).flatMap((s, k) => (k === 0 ? s : [seg('  '), ...s])))
  for (let i = MAX_OPTS; i < n; i++) rows.push(segs[i]) // an old card's 6th option and beyond: one row each
  return rows
}

function noteRow(d: LiveDecision, nav: DecideNav, ctx: PageCtx, wide: boolean): Row[] {
  const note = d.id === null ? '' : nav.notes[d.id] ?? ''
  const k = ctx.t('page.decide.k_note')
  if (nav.textMode) return [wide ? labelled(k, nav.textBuf + '_') : [dimSeg(k), seg(' ' + nav.textBuf + '_')]]
  if (note !== '') return [wide ? labelled(k, note) : [dimSeg(k), seg(' ' + note)]]
  return wide ? [labelled(k, ctx.t('page.decide.note_ph'))] : []
}

// the card in full: the seat's own card with its options
function ownCard(d: LiveDecision, pos: string, nav: DecideNav, ctx: PageCtx, wide: boolean, readOnly = false, compactOptions = false): Row[] {
  const { t } = ctx
  const cols = ctx.size.cols
  const who = d.source ?? ''
  const age = ageOf(ctx, openedMs(d, ctx))
  const old = d.options.length > MAX_OPTS ? t('page.decide.old', { n: d.options.length }) : ''
  const out: Row[] = []
  const mark = seg(CURSOR_MARK + ' ', { color: PALETTE.here })
  const id0 = d.id === null ? '' : d.id + ' '
  // Z4: reserve the progress/age suffix before shortening the question.
  const progress = '(' + [pos, age].filter(Boolean).join(' · ') + ')'
  if (wide) out.push(leftRight([mark, seg(id0 + ' ' + d.question + old)], (who === '' ? '' : t('page.decide.exec', { who }) + '  ') + progress, cols))
  else out.push(leftRight([mark, seg(d.question)], progress, cols), [dimSeg('  ' + [id0.trim(), who].filter(Boolean).join(' · ') + old)])
  const phase = cardPhase(d, nav)
  const sent = phase === 'sent' || phase === 'claiming' // a registering card reads as sent here: its answer is the one going out (rule 7)
  const held = phase === 'holding'
  const pick = decidePick(d, nav)
  if (sent || held) {
    const what = pick !== null ? t('page.decide.sent_opt', { k: letterOf(pick), label: d.options[pick].label }) : t('page.decide.sent_free', { text: d.id === null ? '' : nav.notes[d.id] ?? '' })
    out.push(wide ? [seg('  '), seg(what)] : [seg(what)])
    return out
  }
  if (d.background !== null) out.push(wide ? labelled(t('page.decide.k_bg'), d.background) : [dimSeg(t('page.decide.k_bg')), seg(' ' + d.background)])
  const blocks = d.blocks ?? '—' // W3: absence is explicit; the answer area's labels stay stable.
  out.push(wide ? labelled(t('page.decide.k_blocks'), blocks) : [dimSeg(t('page.decide.k_blocks')), seg(' ' + blocks)])
  if (decideDialog(d)) out.push([seg(wide ? '  ' : ''), dimSeg(t('page.decide.in_dialog'))])
  else {
    if (readOnly && !compactOptions) d.options.forEach((o, i) => {
      out.push([seg((wide ? '  ' : '') + '[' + letterOf(i) + '] ' + o.label + (recommendedIndex(d) === i ? ' ' + GLYPHS.structure.recommend : ''))])
      if (o.description !== '') out.push([dimSeg((wide ? '      ' : '    ') + o.description)])
    })
    else out.push(...optionRows(d, nav, ctx, wide).map(r => readOnly ? r.map(({ press: _press, ...s }) => s) : r))
  }
  if (d.recommendation !== null) out.push(wide ? labelled(t('page.decide.k_advice'), d.recommendation) : [dimSeg(t('page.decide.k_advice')), seg(' ' + d.recommendation)])
  if (readOnly) out.push(wide ? labelled(t('page.decide.k_note'), '—') : [dimSeg(t('page.decide.k_note')), seg(' —')]) // U2: the destination belongs only in the action row.
  else if (d.options.length <= MAX_OPTS) out.push(...noteRow(d, nav, ctx, wide))
  else if (nav.textMode) out.push(...noteRow(d, nav, ctx, wide))
  return out
}

// Y2: the same answer area in PM order, with inert options and the answering seat.
function conCard(c: ConsoleCard, pos: string, ctx: PageCtx, wide: boolean): Row[] {
  const options = c.options ?? []
  const recommendation = c.recommendation ?? options.find(o => o.recommended === true)?.label ?? null
  return ownCard({ id: c.id, title: null, question: c.question, source: c.executor_display,
    opened_at: null, age_s: Math.max(0, (ctx.nowMs - c.opened_at_ms) / 1000), background: c.background ?? null, blocks: c.blocks ?? null,
    options, recommendation, why: null, not_authorized: null, stale: false, origin: null, orphaned: false }, pos, NO_NAV, ctx, wide, true)
}

// W3: keep the PM-ordered answer summary visible in a short host allocation.
// Full text remains reachable through click targets, in bounded pages; counts
// below describe hidden detail rows only, never bus card/line/pool totals.
function cardWindow(cur: Item, pos: string, nav: DecideNav, ctx: PageCtx, wide: boolean): Row[] {
  const full = (cur.kind === 'own' ? ownCard(cur.d, pos, nav, ctx, wide) : conCard(cur.c, pos, ctx, wide))
    .flatMap(r => wrapRow(r, ctx.size.cols))
  const room = Math.max(1, ctx.size.rows - 2 - (ctx.size.cols < STRIP_SPLIT_COLS ? 2 : 1))
  if (full.length <= room) return full
  const take = Math.max(1, room - 1)
  const offset = Math.max(0, Math.min(nav.detailOffset ?? 0, full.length))
  const more = (at: number): Seg => seg(GLYPHS.structure.behind + ' ' + ctx.t('page.decide.details', { n: full.length - at }), { press: 'decide:detail:' + (at + 1) })
  const back: Seg = seg(GLYPHS.structure.folded + ' ' + ctx.t('page.decide.details_back'), { press: 'decide:detail:0' })
  if (offset > 0) {
    const start = offset - 1
    const end = Math.min(full.length, start + take)
    return [...full.slice(start, end), [back, ...(end < full.length ? [seg('  '), more(end)] : [])]]
  }
  const d = cur.kind === 'own' ? cur.d : { ...cur.c, source: cur.c.executor_display, age_s: Math.max(0, (ctx.nowMs - cur.c.opened_at_ms) / 1000), opened_at: null, id: cur.c.id }
  const compact = { ...d, background: d.background == null ? null : truncateToWidth(d.background, Math.max(4, ctx.size.cols - 7)),
    blocks: d.blocks == null ? null : truncateToWidth(d.blocks, Math.max(4, ctx.size.cols - 7)),
    recommendation: d.recommendation == null ? null : truncateToWidth(d.recommendation, Math.max(4, ctx.size.cols - 7)),
    options: (d.options ?? []).map(o => ({ ...o, description: '', label: truncateToWidth(o.label, Math.max(4, Math.floor(ctx.size.cols / Math.min(3, (d.options ?? []).length)) - 12)) })) } as LiveDecision
  const summary = ownCard(compact, pos, nav, ctx, false, cur.kind === 'con', true)
  summary.splice(1, 1) // the focused title already identifies the card; reclaim the separate id/seat row.
  return [...summary.slice(0, take), [more(0)]]
}

// Keep a visible gutter between each list question and its owner/age column;
// truncate the title before it reaches that column, leaving the age at the edge.
const OTHER_CARD_GUTTER = 4
function otherRow(id: string, title: string, who: string, age: string, ctx: PageCtx, wide: boolean): Row {
  const tail = [who, age].filter(s => s !== '').join(' · ')
  if (wide) return leftRight([seg('  ' + id + '  ' + title)], tail, ctx.size.cols, OTHER_CARD_GUTTER)
  if (age === '') return [seg(truncateToWidth(id + ' ' + title, ctx.size.cols))]
  const right = '· ' + age
  const rw = displayWidth(right)
  if (ctx.size.cols <= rw + 2) return [seg(truncateToWidth(id + ' ' + title, ctx.size.cols))]
  const leftText = truncateToWidth(id + ' ' + title, ctx.size.cols - 1 - rw)
  const gap = Math.max(1, ctx.size.cols - displayWidth(leftText) - rw)
  return [seg(leftText + ' '.repeat(gap)), dimSeg(right)]
}

// A10: a broken-source reason is never cut with `…`: it wraps onto further red rows (the frame's body overflow gives way to other content first, never the reason)
const brokenRows = (text: string, cols: number): Row[] => wrapPlain(text, cols, cols).map(l => brokenRow(l))
const noSource = (ctx: PageCtx, id: string): Row => brokenRow(GLYPHS.state.failed + ' ' + ctx.t(id))

function render(ctx0: PageCtx): { body: Row[]; actions: Row[] } {
  if (ctx0.v74 !== undefined) return renderV74(ctx0)
  // The pane's 待決 page is retired: the O4 band shell is the only pending-decision panel. The tab and its key stay.
  // One action row, so a short frame still shows it (an empty action area would be replaced by the old 「待決 N 張卡等你」 line).
  return { body: [], actions: [[seg(ctx0.t('shell.on_band'))]] }
  const ctx = ctx0 as DecideCtx
  const { t } = ctx
  const nav = ctx.decide ?? NO_NAV
  const wide = ctx.size.cols >= WIDE
  const m = modelOf(ctx)
  const noPendingSrc = pendingSourceMissing(ctx)
  const body: Row[] = []
  let focusEnd = 0
  if (noPendingSrc) body.push(...wrapRow(brokenRow(GLYPHS.state.failed + ' ' + t('page.decide.pending_no_source', { why: pendingMissingReason(ctx, t) })), ctx.size.cols))
  // §5: a source that is stale or missing says so in red, with its reason
  if (ctx.live === null) body.push(noSource(ctx, 'page.decide.nosrc_live'))
  else if (ctx.live.state !== 'ok') body.push(...brokenRows(GLYPHS.state.failed + ' ' + t('page.decide.stale_live', { why: ctx.live.header }), ctx.size.cols))
  if (ctx.console !== null) {
    const src = ctx.console.sources.cards
    if (src !== undefined && src.state !== 'ok') body.push(...brokenRows(GLYPHS.state.failed + ' ' + t('frame.src_' + src.state, { name: t('console.command.src.cards'), min: src.at_ms === null ? '-' : String(Math.max(0, Math.floor((ctx.nowMs - src.at_ms) / 60000))) }), ctx.size.cols))
    else if (ctx.console.cards === null) body.push(noSource(ctx, 'page.decide.nosrc_cards'))
  }

  const cursor = clampCursor(nav, m.all.length)
  const cur = m.all[cursor]
  const actions: Row[] = []
  const roomy = ctx.size.rows >= 32
  const total = m.all.length
  const hasOwn = cur !== undefined && cur.kind === 'own'

  // R4-3: like fleet/quota, the only content slot carries the focused fact, not controls.
  const available = ctx.size.rows - 1 - (ctx.size.cols < STRIP_SPLIT_COLS ? 2 : 1)
  if (available === 1 && cur !== undefined) {
    const title = cur.kind === 'own' ? cur.d.title ?? cur.d.question : cur.c.question
    const age = ageOf(ctx, cur.kind === 'own' ? openedMs(cur.d, ctx) : cur.c.opened_at_ms)
    const position = t('page.decide.position', { n: cursor + 1, total })
    return { body: [], actions: [leftRight([seg(CURSOR_MARK + ' ', { color: PALETTE.here }), seg(title)], position + (age === '' ? '' : ' · ' + age), ctx.size.cols)] }
  }

  if (cur === undefined) {
    if (!noPendingSrc && ctx.live !== null) body.push([seg(GLYPHS.state.pending + ' '), dimSeg(t('page.decide.none_cards'))])
  } else {
    const pos = String(cursor + 1) + '/' + String(total)
    body.push(...cardWindow(cur, pos, nav, ctx, wide))
    focusEnd = body.length
    if (wide) body.push([seg('')])
    const rest = m.all.filter((_, i) => i !== cursor)
    const label = rest.length === 0 ? t('page.decide.sec_others_plain', { n: 0 }) : nav.folded ? t('page.decide.sec_others_folded', { n: rest.length }) : t('page.decide.sec_others_open', { n: rest.length })
    body.push(header(label, wide))
    if (!nav.folded) {
      for (const it of rest) {
        if (it.kind === 'own') body.push(otherRow(it.d.id ?? '', it.d.title ?? it.d.question, it.d.source ?? '', ageOf(ctx, openedMs(it.d, ctx)), ctx, wide))
        else body.push(otherRow(it.c.id, it.c.question, it.c.executor_display ?? '', ageOf(ctx, it.c.opened_at_ms), ctx, wide))
      }
    }
  }

  // the other seats' cards: read-only, each says which seat answers it
  if (ctx.console === null) {
    body.push(header(t('page.decide.sec_far_empty'), wide), noSource(ctx, 'page.decide.nosrc_console'))
  } else if (m.far.length > 0 || cur === undefined) {
    body.push(header(cur === undefined ? (wide ? t('page.decide.sec_far_wide') : t('page.decide.sec_far_empty')) : wide ? t('page.decide.sec_far_wide') : t('page.decide.sec_far'), wide))
    if (m.far.length === 0) body.push([seg(GLYPHS.state.pending + ' '), dimSeg(t('page.decide.far_none'))])
    for (const f of m.far) {
      const to = wide && f.seat !== '' ? t('page.decide.far_to', { seat: f.seat }) : t('page.decide.far_to_c')
      const suffix = ' ' + GLYPHS.structure.answer + ' ' + to
      const prefix = (wide ? '  ' : '') + f.id + (wide ? '  ' : ' ')
      const maxTitle = Math.max(4, ctx.size.cols - displayWidth(prefix) - displayWidth(suffix))
      body.push(truncateSegs([seg(prefix + truncateToWidth(f.title, maxTitle) + suffix)], ctx.size.cols))
    }
  }

  // what the owner has to do or look at
  if (m.steps.length > 0) {
    body.push(header(t('page.decide.sec_steps'), wide))
    for (const s of m.steps) {
      const text = s.title ?? s.question
      body.push(truncateSegs(wide ? [seg('  '), dimSeg(s.kind === 'look' ? t('page.decide.look') : t('page.decide.step')), seg('  ' + text)] : [seg(text)], ctx.size.cols))
    }
  }

  // the action area: the state of the focused card, then the keys that work now
  if (cur !== undefined) actions.push(...actionRows(cur, cursor, nav, ctx, wide, roomy, total))
  // W3: focus content and its detail controls take precedence over the other-card
  // list. h/l still visit every bus card (the title keeps its real position/total).
  const room = Math.max(0, ctx.size.rows - 1 - (ctx.size.cols < STRIP_SPLIT_COLS ? 2 : 1) - actions.length)
  if (body.length > room && focusEnd < room) {
    const hidden = body.length - room + 1
    return { body: [...body.slice(0, Math.max(0, room - 1)), [dimSeg(ctx.t('frame.more', { n: hidden, arrow: GLYPHS.structure.behind }))]], actions }
  }
  return { body: body.slice(0, room), actions }
}

// W3: reserve one action row. Options stay in the body and undo exists only
// during a real hold; verbose explanations belong to the card, not the controls.
function actionRows(cur: Item, _cursor: number, nav: DecideNav, ctx: PageCtx, wide: boolean, _roomy: boolean, total = 1): Row[] {
  const { t } = ctx
  const R = (...parts: string[]): Row[] => [[seg(parts.filter(Boolean).join(' '))]]
  const navKeys = t('page.decide.act_nav_c')
  const fold = nav.folded ? t('page.decide.act_fold_open_c') : t('page.decide.act_fold_close_c')
  if (cur.kind === 'con') return R(t('page.decide.act_readonly', { seat: cur.c.executor_display ?? '-' }), navKeys, total > 1 ? fold : '')
  const d = cur.d
  const phase = cardPhase(d, nav)
  const sent = phase === 'sent'
  const held = phase === 'holding'
  const pick = decidePick(d, nav)
  const k = pick === null ? '' : letterOf(pick)
  if (held) return R(t('page.decide.act_held', { k, n: heldLeft(nav, d.id as string, ctx.nowMs) }), navKeys)
  if (phase === 'claiming') return R(t('v74.d.sending'), navKeys) // rule 7: registering says 送出中, never 已送出
  if (sent) return R(t('page.decide.act_sent', { k }), navKeys)
  if (nav.textMode) return R(t('page.decide.act_text'), t('page.decide.act_text_keys'))
  if (decideDialog(d)) return R(navKeys)
  return R(k === '' ? '' : GLYPHS.structure.answer + ' ' + k, t('page.decide.act_note_c'), t('page.decide.act_send_c'), navKeys,
    total > 1 ? fold : '', t('page.decide.act_fill_c')) // V3: folding never replaces filling.
}

// ---- v7.4 S3: every card top to bottom; only the card at the cursor has Buttons (a/b/c, m); the others are plain text ----
const DOT = '·'
const CARET = '_'
const ruleTo = (text: string, cols: number): Row => [dimSeg(text + ' ' + GLYPHS.structure.rule.repeat(Math.max(0, cols - displayWidth(text) - 1)))]
const THREE = PICK_KEYS.length

// Minimal s2/feed trace extension: read optional error and card open-time metadata without blocking on s2's V74Ctx/DecideCard edit.
type V74DecideTrace = { decideError?: string | null; errors?: { decide?: string | null } }
type DecideCardMeta = DecideCard & { openedAtMs?: number | null; opened_at?: string | null; source?: string | null }

function decideAgeDuration(t: PageCtx['t'], ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return t('page.now.age_s', { n: s })
  const m = Math.floor(s / 60)
  if (m < 60) return t('page.now.age_m', { n: m })
  const h = Math.floor(m / 60)
  return h < 24 ? t('page.now.age_h', { n: h }) : t('page.now.age_d', { n: Math.floor(h / 24) })
}

function v74CardAgeText(c: DecideCard, ctx: PageCtx): string {
  const mc = c as DecideCardMeta
  let atMs: number | null = typeof mc.openedAtMs === 'number' && Number.isFinite(mc.openedAtMs) ? mc.openedAtMs : null
  if (atMs === null && typeof mc.opened_at === 'string') {
    const parsed = Date.parse(mc.opened_at)
    if (Number.isFinite(parsed)) atMs = parsed
  }
  if (atMs === null && ctx.live !== null) {
    const match = ctx.live.pending.find(d => d.id === c.id)
    if (match !== undefined) atMs = openedMs(match, ctx)
  }
  if (atMs === null) return ''
  const age = ageOf(ctx, atMs)
  return age === '' ? '' : ctx.t('trace.card_age', { age })
}

const v74ExpiredText = (c: DecideCard, ctx: PageCtx): string => (isCardExpired(c, ctx.nowMs) ? ' ' + DOT + ' ' + ctx.t('v74.d.expired') : '')
const v74ListBackSegs = (ctx: PageCtx): Seg[] => [seg('  '), seg('[l] ' + ctx.t('v74.d.back_list'), { press: 'decide:list', color: PALETTE.action })]

function v74StaleBanners(ctx: PageCtx): Row[] {
  const { t, nowMs, size, live } = ctx
  const cols = Math.max(8, size.cols)
  const out: Row[] = []
  const decideFetched = ctx.v74?.ages?.decide ?? null
  if (decideFetched !== null) {
    const ageMs = Math.max(0, nowMs - decideFetched)
    if (ageMs > TRACE_STALE_MS) {
      out.push(...brokenRows(GLYPHS.state.failed + ' ' + t('trace.decide_feed_stale', { age: decideAgeDuration(t, ageMs), limit: TRACE_STALE_MIN }), cols))
    }
  }
  if (live !== null && live.state === 'stale') {
    const why = live.header.trim() !== '' ? live.header : live.state
    out.push(...brokenRows(GLYPHS.state.failed + ' ' + t('trace.decide_live_stale', { why, limit: TRACE_STALE_MIN }), cols))
  } else if (decideFetched === null && live !== null && live.state === 'ok') {
    const liveAge = liveAgeMs(live, nowMs)
    if (liveAge !== null && liveAge > TRACE_STALE_MS) {
      out.push(...brokenRows(GLYPHS.state.failed + ' ' + t('trace.decide_live_age', { age: decideAgeDuration(t, liveAge), limit: TRACE_STALE_MIN }), cols))
    }
  }
  return out
}

function v74Card(c: DecideCard, i: number, selected: boolean, nav: DecideNav, ctx: PageCtx, picks: Record<string, number>, notes: Record<string, string>): Row[] {
  const { t } = ctx
  const cols = ctx.size.cols
  const out: Row[] = []
  const keys = pickKeys(c.options)
  const mark = selected ? CURSOR_MARK : ' '
  const title = seg(c.title, selected ? { here: true } : {})
  const box = ctx.box === true
  const cardAge = v74CardAgeText(c, ctx)
  const ageTail: Seg[] = [...(cardAge === '' ? [] : [dimSeg(' ' + DOT + ' ' + cardAge)]), ...(isCardExpired(c, ctx.nowMs) ? [dimSeg(' ' + DOT + ' ' + t('v74.d.expired'))] : [])]
  // The band frame has no host Pane. Each card head is a Button keyed card:N so the host's spatial up/down
  // (a focused Button consumes arrows; they never become ui.scroll while the frame is shorter than the viewport)
  // lands on the next card and ui.focus reports that key. Only the selected ▸ takes autoFocus.
  // The selected head is not a Button. A focused Button consumes Down/Up and re-fires onPress
  // with its own card:N, so the cursor event writes the index the ▸ already has.
  const head = selected
    ? [seg(mark, { color: PALETTE.here }), seg('  ' + String(i + 1) + '. '), title, ...tailSegs(c), ...ageTail]
    : [seg(mark + '  ' + String(i + 1) + '. ', box ? { press: 'card:' + i } : {}), title, ...tailSegs(c), ...ageTail]
  out.push(box ? head : truncateSegs(head, cols))
  const bg = c.background
  // J1: the real Pane draws cards through this path (not boxOpen): the open card's background is shown in full (one row per line, wrapped on the label's hanging indent, never cut), the frame scrolls it; the other cards keep one cut row
  if (!bg) { /* no background: no row (operator ruling 01M8879S) */ }
  else if (selected) out.push(...labelledBox(t('v74.d.bg'), bg, cols))
  else { const first = bg.split('\n')[0]; out.push(box ? [seg('    '), dimSeg(t('v74.d.bg')), seg('   ' + first)] : truncateSegs([seg('    '), dimSeg(t('v74.d.bg')), seg('   ' + first)], cols)) }
  const picked = picks[c.id]
  const phase = cardPhase(c, nav)
  const held = phase === 'holding'
  const sent = phase === 'sent'
  const room = Math.max(4, Math.floor(cols / 2))
  c.options.forEach((o, k) => {
    const rec = o.recommended ? ' ' + GLYPHS.structure.recommend : ''
    const markPick = picked === k ? ' ' + GLYPHS.structure.answer : ''
    const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
    if (box && k > 0) out.push([seg('')])
    if (!selected || k >= THREE || box) {
      const text = selected && k < THREE ? keys[k] + ': ' + o.label + rec + markPick : truncateToWidth(o.label, room) + rec + markPick
      const row = selected && k < THREE
        ? [seg('      '), seg(text, tone)]
        : [seg('      ' + DOT + ' '), seg(text, tone)]
      out.push(box ? row : truncateSegs(row, cols))
      return
    }
    const press = 'key:' + keys[k]
    const label = keys[k] + ': ' + truncateToWidth(o.label, room) + rec + markPick
    const pad = ' '.repeat(Math.max(2, 14 - displayWidth(label)))
    out.push(truncateSegs([seg('      '), seg(label, { press, ...tone }), ...(o.detail === '' ? [] : [seg(pad), dimSeg(o.detail)])], cols))
  })
  // undokey1224 必修3/4: the countdown (N follows the clock), then 送出中 while the courier claim is in flight,
  // 已送出 only once it settled, and a card whose send did not go out says 這張還沒送出.
  const unsent = phase === 'unsent'
  const claiming = phase === 'claiming'
  if (held) out.push([seg('      '), dimSeg(t('v74.d.held', { k: picked === undefined ? '-' : pickDigit(c, picked), n: heldLeft(nav, c.id, ctx.nowMs) }))])
  else if (claiming) out.push([seg('      '), dimSeg(t('v74.d.sending'))])
  else if (sent) out.push([seg('      '), dimSeg(t('v74.d.sent'))])
  else if (unsent) out.push([seg('      '), dimSeg(t('decide.unsent'))])
  const note = notes[c.id] ?? ''
  const noteText = selected && nav.textMode ? nav.textBuf + CARET : note === '' ? t('v74.d.note_empty') : note
  const noteRow = selected
    ? [seg('      '), seg('m ' + t('v74.d.note'), box ? {} : { press: 'key:m' }), seg(noteText)]
    : [seg('      ' + t('v74.d.note')), seg(noteText)]
  out.push(box ? noteRow : truncateSegs(noteRow, cols))
  return out
}

// ---- r8: the band frame's 待決 (design S3). The cards other than the one at the cursor are one summary row each (the answer picked, else the one suggested); the card at the cursor is open
// in full: background on a hanging indent, then each option with its description, then the note. Spare rows keep the design's blank lines; a short frame drops them (then the descriptions) before it cuts.
const BOX_LABEL_HANG = 11 // `    背景   `: 4 blanks + the label (2 wide chars = 4 cells) + 3 blanks. The text of the first row starts here and every continuation row starts on the same cell (r8-3 #3)
// I2: the Pane is the full view: a background with line breaks is one row per line (80 lines are 80 rows), the frame scrolls what does not fit (PgUp / PgDn, 還有 N 列); the band keeps its truncation
const labelledBox = (label: string, text: string, width: number): Row[] => text.split('\n').flatMap((ln, k) => k === 0
  ? wrapRow([seg('    '), dimSeg(label), seg('   ' + ln)], width, BOX_LABEL_HANG)
  : wrapRow([seg(' '.repeat(BOX_LABEL_HANG) + ln)], width, BOX_LABEL_HANG))
function boxSummary(c: DecideCard, i: number, nav: DecideNav, ctx: PageCtx): Row {
  const { t } = ctx
  const picked = nav.picks[c.id]
  const status = listRowStatus(nav, c.id, ctx)
  const recIx = c.options.findIndex(o => o.recommended)
  const answer = picked !== undefined && c.options[picked] !== undefined
    ? t('v74.d.sum_pick', { k: pickDigit(c, picked), label: c.options[picked].label })
    : recIx >= 0 ? t('v74.d.sum_rec', { label: c.options[recIx].label }) : ''
  // an unsent answer can still be changed: its row keeps the pick next to the mark
  const tail = status === '' ? answer : phaseOf(c.id, nav) === 'unsent' && picked !== undefined ? status + ' ' + DOT + ' ' + answer : status
  const lead = '   ' + String(i + 1) + '. '
  const q = c.title + questionAfterTitle(c.title, c.question)
  const tailText = tail === '' ? '' : '  ' + DOT + ' ' + tail
  const room = ctx.size.cols - displayWidth(lead) - displayWidth(tailText)
  return [seg(lead, { press: 'card:' + i }), seg(displayWidth(q) <= room ? q : truncateToWidth(q, Math.max(4, room))), ...(tailText === '' ? [] : [dimSeg(tailText)])]
}
// The open card in the order the design draws it. `Fit` says what the frame can still afford; renderBoxV74 takes things away in this order when the frame is short:
// the loose blank lines (after the head, after the background, before the note), then the other cards' summaries collapse to one row per side, then the blank lines between
// options, and the option descriptions go last (r8 gate: `a:` and `b:` keep the blank row between them as long as anything does).
type Fit = { loose: boolean; collapse: boolean; between: boolean; desc: boolean }
const FIT_STEPS: Fit[] = [
  { loose: true, collapse: false, between: true, desc: true },
  { loose: false, collapse: false, between: true, desc: true },
  { loose: false, collapse: true, between: true, desc: true },
  { loose: false, collapse: true, between: false, desc: true },
  { loose: false, collapse: true, between: false, desc: false },
]
function boxOpen(c: DecideCard, i: number, nav: DecideNav, ctx: PageCtx, fit: Fit): Row[] {
  const { t } = ctx
  const width = Math.min(DECIDE_SINGLE_MAX_COLS, Math.min(80, ctx.size.cols))
  const gap = fit.loose ? [[seg('')]] : []
  const keys = pickKeys(c.options)
  const picked = nav.picks[c.id]
  const phase = cardPhase(c, nav)
  const held = phase === 'holding'
  const sent = phase === 'sent'
  const heading = wrapRow([seg(CURSOR_MARK, { color: PALETTE.here }), seg('  ' + String(i + 1) + '. '), seg(c.title, { here: true }), ...tailSegs(c)], ctx.pendingScroll === undefined ? ctx.size.cols : width, 5)
  const out: Row[] = [...(ctx.pendingScroll === undefined ? heading.slice(0, 1) : heading), ...gap]
  if (c.background) out.push(...labelledBox(t('v74.d.bg'), c.background, width), ...gap)
  c.options.forEach((o, k) => {
    if (k > 0 && fit.between) out.push([seg('')])
    const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
    const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
    const label = (k < THREE ? keys[k] + ': ' : DOT + ' ') + o.label
    const rec = o.recommended ? [seg('  ' + GLYPHS.structure.recommend + ' ' + t('v74.d.rec'), { color: recColor(ctx) })] : []
    out.push([seg('    '), seg(label + mark, { ...tone, ...(ctx.pendingScroll !== undefined && canSend(c.id, nav) && k < THREE ? { press: 'key:' + keys[k] } : {}) }), ...rec])
    if (o.detail !== '' && fit.desc) out.push(...wrapRow([seg('       '), dimSeg(o.detail)], width, 7))
  })
  const unsent = phase === 'unsent'
  const claiming = phase === 'claiming'
  if (held) out.push([seg('    '), dimSeg(t('v74.d.held', { k: picked === undefined ? '-' : pickDigit(c, picked), n: heldLeft(nav, c.id, ctx.nowMs) }))])
  else if (claiming) out.push([seg('    '), dimSeg(t('v74.d.sending'))])
  else if (sent) out.push([seg('    '), dimSeg(t('v74.d.sent'))])
  else if (unsent) out.push([seg('    '), dimSeg(t('decide.unsent'))])
  const note = nav.notes[c.id] ?? ''
  const noteText = nav.textMode ? nav.textBuf + CARET : note === '' ? t('v74.d.note_empty') : note
  out.push(...gap, [seg('    m ' + t('v74.d.note')), seg(noteText)])
  return out
}

// The host Pane keeps a card's complete text in its own vertical window. Actions
// remain outside this body and frameRows always places them above the footer.
// panrows1-1227: the split follows the card, not a fixed window. The open card first keeps the rows it
// fully needs (title, background, options, note, wrapped at the current width); the list takes the rest
// of the room, floored at what it got before (the old expression, fixed 8 included). Only when the card
// is too long for its remainder does the room split half-and-half and the card scrolls in its own window
// — a long list never squeezes the card's full content, and the send row stays outside this body.
function pendingBody(ctx: PageCtx, cards: DecideCard[], nav: DecideNav, cursor: number, room: number): Row[] {
  const state = ctx.pendingScroll!
  const width = Math.min(DECIDE_SINGLE_MAX_COLS, Math.min(80, ctx.size.cols)) - 1
  const model = state.detail
  keyed(model, cards[cursor].id)
  const full = boxOpen(cards[cursor], cursor, nav, { ...ctx, size: { ...ctx.size, cols: width } }, { loose: false, collapse: false, between: true, desc: true }).flatMap(row => wrapRow(row, width, 5))
  // The range row always draws and an overflowing list adds one hint row, so the card's block is what
  // the list's budget leaves. The floor is the old window size: the list never gets fewer rows than before.
  const listFloor = Math.min(cards.length, 8, Math.max(1, Math.floor(room / 2) - 1))
  const listFor = (cardBlock: number): number => {
    const all = room - 1 - cardBlock
    if (all >= cards.length) return cards.length // every card fits, no overflow hint
    return Math.max(1, all - 1)
  }
  let cardBlock = Math.max(1, Math.min(full.length, room - 2))
  let listRows = listFor(cardBlock)
  if (listRows < listFloor) { // the card is too long for the rest of the room: half-and-half, the card scrolls in its window
    cardBlock = Math.max(1, Math.floor(room / 2))
    listRows = listFor(cardBlock)
  }
  if (listRows < cards.length && 1 + listRows + 1 + cardBlock > room) cardBlock = Math.max(1, room - 2 - listRows) // the overflow hint owns its row: the card yields to it
  state.list.key = cards.map(c => c.id).join('\u0001')
  const changed = state.cursor !== cards[cursor].id
  if (changed) {
    state.cursor = cards[cursor].id
    state.wheeled = false
  }
  const panelShrank = state.panelRows !== undefined && ctx.size.rows < state.panelRows
  const listShrank = listRows < state.list.room
  const outside = cursor < state.list.offset || cursor >= state.list.offset + listRows
  if (outside && (changed || panelShrank || (!state.wheeled && listShrank))) {
    state.list.offset = Math.floor(cursor / listRows) * listRows
  }
  state.panelRows = ctx.size.rows
  const list = fixedWindow(cards.length, listRows, state.list)
  const queue: Row[] = [[dimSeg(ctx.t('page.decide.range', { a: list.offset + 1, b: list.offset + list.rows, n: cards.length }) + (ctx.box === true ? ' · ' + ctx.t('v74.d.head', { n: cards.length, k: cursor + 1 }) : ''))],
    ...cards.slice(list.offset, list.offset + list.rows).map((c, k) => {
      const at = list.offset + k
      const row = truncateSegs(boxSummary(c, at, nav, { ...ctx, size: { ...ctx.size, cols: width } }).map(s => ({ ...s, text: s.text.replace(/\s/g, ' ') })), width)
      if (at !== cursor) return row
      const head = row[0]!
      return [{ ...head, text: CURSOR_MARK, color: PALETTE.here }, { ...head, text: head.text.slice(1) }, ...row.slice(1)]
    }),
  ]
  if (list.hint) queue.push([dimSeg([
    list.above > 0 ? ctx.t('page.decide.more_up', { n: list.above, arrow: GLYPHS.structure.up }) + ctx.t('shell.scroll_key_up') : '',
    list.below > 0 ? ctx.t('page.decide.more_down', { n: list.below, arrow: GLYPHS.structure.behind }) + ctx.t('shell.scroll_key_down') : '',
  ].filter(Boolean).join('  '))])
  // 01MB34RQ: a long background must not push the options out of the window - an option that is not drawn has no hotkey, and
  // the letter typed for it lands in the prompt box. As in the band box, the options (and what follows them) stay pinned under
  // the scrolling text; a window too short to hold them all scrolls the whole card as before.
  const optionsAt = full.length > cardBlock ? full.findIndex(row => row.some(s => s.press === 'key:a')) : -1
  const pinned = optionsAt > 0 && full.length - optionsAt <= cardBlock - 3 ? full.slice(optionsAt) : []
  const body = pinned.length > 0 ? full.slice(0, optionsAt) : full
  const block = cardBlock - pinned.length
  const win = fixedWindow(body.length, Math.max(1, block - (body.length > block ? 1 : 0)), model)
  const thumb = thumbOf(body.length, win.rows, win.offset)
  const shown = body.slice(win.offset, win.offset + win.rows).map((row, i) => {
    if (thumb === null) return row
    const on = i >= thumb.top && i < thumb.top + thumb.len
    return [...row, seg(' '.repeat(Math.max(0, width - row.reduce((n, s) => n + displayWidth(s.text), 0)))), seg(on ? GLYPHS.scrollbar.thumb : GLYPHS.scrollbar.track, { color: on ? PALETTE.here : PALETTE.structure })]
  })
  if (win.hint) shown.push([dimSeg([
    win.above > 0 ? GLYPHS.structure.up + ' ' + ctx.t('shell.more_up', { n: win.above }) : '',
    win.below > 0 ? GLYPHS.structure.behind + ' ' + ctx.t('shell.more_down', { n: win.below }) : '',
  ].filter(Boolean).join('  '))])
  return [...queue, ...shown, ...pinned]
}
// The card at the cursor is the open one, at its own place in the list; every other card keeps its order as one summary row. `collapse` folds the cards before it and the cards after it into
// one row each (`另有 N 張 · ↑↓ 換張`).
function boxBody(ctx: PageCtx, cards: DecideCard[], nav: DecideNav, cursor: number, fit: Fit, head: Row): Row[] {
  // r10b #3: a collapsed row keeps the answers already picked in it, so a pick never disappears from the screen
  const more = (hidden: DecideCard[], from: number): Row[] => {
    if (hidden.length === 0) return []
    const p = hidden.filter(c => nav.picks[c.id] !== undefined).length
    const ud = GLYPHS.structure.up + GLYPHS.structure.behind
    const base = '   ' + (p === 0 ? ctx.t('v74.d.more', { n: hidden.length, ud }) : ctx.t('v74.d.more_picked', { n: hidden.length, p, ud }))
    // r11 #10: name the hidden cards by the number they are drawn with (ids share long prefixes), `→letter` for a picked one, cut to what the row still has
    let list = ''
    const room = ctx.size.cols - 4 - displayWidth(base) - 3
    for (const [k, c] of hidden.entries()) {
      const at = nav.picks[c.id]
      const one = String(from + k + 1) + (at === undefined ? '' : GLYPHS.structure.answer + pickLetter(c, at))
      const next = list === '' ? one : list + ' ' + one
      if (displayWidth(next) > room) { list += '…'; break }
      list = next
    }
    return [[seg(base), ...(list === '' || room <= 0 ? [] : [dimSeg(' ' + DOT + ' ' + list)])]]
  }
  if (fit.collapse) return [head, ...more(cards.slice(0, cursor), 0), ...boxOpen(cards[cursor], cursor, nav, ctx, fit), ...more(cards.slice(cursor + 1), cursor + 1)]
  return [head, ...cards.flatMap((c, i) => (i === cursor ? boxOpen(c, i, nav, ctx, fit) : [boxSummary(c, i, nav, ctx)]))]
}
function renderBoxC(ctx: PageCtx, cards: DecideCard[], nav: DecideNav, cursor: number, actions: Row[], topBanners: Row[] = []): { body: Row[]; actions: Row[] } {
  const { t } = ctx
  // Panewidth 1223: single-column frame is capped at DECIDE_SINGLE_MAX_COLS, left-aligned.
  const cols = Math.min(DECIDE_SINGLE_MAX_COLS, ctx.size.cols)
  const c = cards[cursor]
  const cardAge = v74CardAgeText(c, ctx)
  const ageSuffix = (cardAge === '' ? '' : ' ' + DOT + ' ' + cardAge) + v74ExpiredText(c, ctx)
  const innerRows = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - 1)
  const effActions = innerRows <= 2 ? [] : actions
  const room = Math.max(1, innerRows - effActions.length - topBanners.length)
  if (nav.bgOpen === true) {
    const width = Math.max(20, Math.min(DECIDE_SINGLE_MAX_COLS, Math.min(80, cols)) - 1)
    const countRow: Row = [dimSeg(t('v74.d.c_count', { k: cursor + 1, n: cards.length }) + ageSuffix)]
    const full = labelledBox(t('v74.d.bg'), c.background ?? '', width).flatMap(r => wrapRow(r, width, BOX_LABEL_HANG))
    const bgRoom = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - 1 - 1 - topBanners.length)
    if (ctx.pendingScroll !== undefined) {
      const model = ctx.pendingScroll.detail
      keyed(model, c.id + ':bg')
      const win = fixedWindow(full.length, Math.max(1, bgRoom - (full.length > bgRoom ? 1 : 0)), model)
      const thumb = thumbOf(full.length, win.rows, win.offset)
      const shown = full.slice(win.offset, win.offset + win.rows).map((row, i) => {
        if (thumb === null) return row
        const on = i >= thumb.top && i < thumb.top + thumb.len
        return [...row, seg(' '.repeat(Math.max(0, width - row.reduce((n, s) => n + displayWidth(s.text), 0)))), seg(on ? GLYPHS.scrollbar.thumb : GLYPHS.scrollbar.track, { color: on ? PALETTE.here : PALETTE.structure })]
      })
      if (win.hint) shown.push([dimSeg([
        win.above > 0 ? GLYPHS.structure.up + ' ' + t('shell.more_up', { n: win.above }) : '',
        win.below > 0 ? GLYPHS.structure.behind + ' ' + t('shell.more_down', { n: win.below }) : '',
      ].filter(Boolean).join('  '))])
      return { body: [...topBanners, countRow, ...shown], actions: [] }
    }
    return { body: [...topBanners, countRow, ...full.slice(0, bgRoom)], actions: [] }
  }
  const build = (between: boolean, desc: boolean, omitted: boolean, showBg = true): { rows: Row[]; headEnd: number } => {
    const keys = pickKeys(c.options)
    const countText = t('v74.d.c_count', { k: cursor + 1, n: cards.length }) + ageSuffix + (omitted ? ' ' + DOT + ' ' + t('v74.d.c_desc_omitted') : '')
    const out: Row[] = [[dimSeg(countText)]]
    out.push(...wrapRow([seg(CURSOR_MARK + '  '), seg(c.title, { here: true }), ...tailSegs(c)], cols, 3))
    if (showBg && c.background) {
      const bgRaw = c.background
      const bgLines = bgRaw.split('\n')
      const bgFirst = bgLines[0]
      const expandHint = '  ' + DOT + ' ' + t('v74.d.c_expand')
      const bgLabel = '  ' + t('v74.d.bg') + '  '
      const bgLabelW = displayWidth(bgLabel)
      const hasMoreBg = bgLines.length > 1 || displayWidth(bgFirst) > cols - bgLabelW
      if (hasMoreBg) {
        const bgAvail = Math.max(4, cols - bgLabelW - displayWidth(expandHint))
        const bgLine = displayWidth(bgFirst) <= bgAvail ? bgFirst : truncateToWidth(bgFirst, bgAvail)
        out.push([dimSeg(bgLabel), seg(bgLine), dimSeg(expandHint)])
      } else {
        out.push([dimSeg(bgLabel), seg(bgFirst)])
      }
    }
    const headEnd = out.length
    const picked = nav.picks[c.id]
    const phase = cardPhase(c, nav)
    const held = phase === 'holding'
    const sent = phase === 'sent'
    c.options.forEach((o, k) => {
      if (k > 0 && between) out.push([seg('')])
      const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
      const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
      const label = (k < THREE ? keys[k] + ': ' : DOT + ' ') + o.label
      const rec = o.recommended ? [seg('  ' + GLYPHS.structure.recommend + ' ' + t('v74.d.rec'), { color: recColor(ctx) })] : []
      out.push([seg('  '), seg(label + mark, { ...tone, ...(ctx.pendingScroll !== undefined && canSend(c.id, nav) && k < THREE ? { press: 'key:' + keys[k] } : {}) }), ...rec])
      if (o.detail !== '' && desc) out.push(...wrapRow([seg('     '), dimSeg(o.detail)], cols, 5))
    })
    const unsent = phase === 'unsent'
    const claiming = phase === 'claiming'
    if (held) out.push([seg('  '), dimSeg(t('v74.d.held', { k: picked === undefined ? '-' : pickDigit(c, picked), n: heldLeft(nav, c.id, ctx.nowMs) }))])
    else if (claiming) out.push([seg('  '), dimSeg(t('v74.d.sending'))])
    else if (sent) out.push([seg('  '), dimSeg(t('v74.d.sent'))])
    else if (unsent) out.push([seg('  '), dimSeg(t('decide.unsent'))])
    const note = nav.notes[c.id] ?? ''
    const noteText = nav.textMode ? nav.textBuf + CARET : note === '' ? t('v74.d.note_empty') : note
    if (showBg || out.length + 1 <= room) out.push([seg('  m ' + t('v74.d.note')), seg(noteText)])
    return { rows: out, headEnd }
  }
  let body = build(true, true, false, true)
  if (body.rows.length > room) body = build(false, true, false, true)
  if (body.rows.length > room) body = build(false, false, true, true)
  if (body.rows.length > room) body = build(false, false, true, false)
  if (body.rows.length > room) {
    const picked = nav.picks[c.id]
    const qRow = truncateSegs([
      seg(CURSOR_MARK + ' '),
      dimSeg(`(${cursor + 1}/${cards.length}) `),
      seg(c.title, { here: true }),
      ...tailSegs(c),
    ], cols)
    const optKeys = pickKeys(c.options)
    const optSegsOf = (o: DecideCard['options'][number], k: number): Seg[] => {
      const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
      const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
      const label = (k < THREE ? optKeys[k] + ': ' : DOT + ' ') + o.label
      const rec = o.recommended ? [seg(' ' + GLYPHS.structure.recommend, { color: recColor(ctx) })] : []
      return [seg(label + mark, { ...tone, ...(ctx.pendingScroll !== undefined && canSend(c.id, nav) && k < THREE ? { press: 'key:' + optKeys[k] } : {}) }), ...rec]
    }
    const stacked: Row[] = [qRow, ...c.options.map((o, k) => truncateSegs([seg('  '), ...optSegsOf(o, k)], cols))]
    if (stacked.length <= room) {
      body = { rows: stacked, headEnd: 1 }
    } else {
      const inlineOptRow = truncateSegs([
        seg('  '),
        ...c.options.flatMap((o, k) => (k === 0 ? optSegsOf(o, k) : [seg('   '), ...optSegsOf(o, k)])),
      ], cols)
      body = { rows: [qRow, inlineOptRow], headEnd: 1 }
    }
  }
  return { body: [...topBanners, ...body.rows], actions: effActions }
}

// undokey1224 複審必修2: the per-card status tail every list row carries — the undo countdown, the in-flight
// registration, sent, or the not-sent mark. One wording for every list (the compact draw and the
// two-column left column), never a second set of strings.
function listRowStatus(nav: DecideNav, id: string, ctx: PageCtx): string {
  const phase = phaseOf(id, nav)
  const isHeld = phase === 'holding'
  const left = isHeld ? Math.max(0, Math.ceil(((nav.hold?.[id] ?? 0) - ctx.nowMs) / 1000)) : 0
  return isHeld ? ctx.t('v74.d.compact_held', { n: left }) : phase === 'claiming' ? ctx.t('v74.d.sending') : phase === 'sent' ? ctx.t('v74.d.sent') : phase === 'unsent' ? ctx.t('v74.d.compact_unsent') : ''
}
// Compact 1-row-per-card list for the list layer: the newest open card first, one row per card; clicking a row or pressing e opens that card.
function renderBoxCompactList(ctx: PageCtx, cards: DecideCard[], nav: DecideNav, cursor: number, actions: Row[], topBanners: Row[] = []): { body: Row[]; actions: Row[] } {
  const { t } = ctx
  const cols = ctx.size.cols
  const room = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - 1 - actions.length - topBanners.length)
  let hasHead = room >= 2
  // Too short for the hint row, two cards and a "more below" row: drop the hint row, keep at least two cards.
  if (hasHead && room < 4 && cards.length > room - 1) hasHead = false
  const afterHead = hasHead ? room - 1 : room
  const needHint = cards.length > afterHead
  let listCap = needHint ? Math.max(0, afterHead - 1) : afterHead
  let showHint = needHint
  if (!hasHead && needHint && listCap < Math.min(2, cards.length)) {
    listCap = Math.min(afterHead, cards.length)
    showHint = false
  }
  const maxOff = Math.max(0, cards.length - listCap)
  // Follow the cursor: the first draw anchors on the cursor's page, and a move
  // (arrow / PgUp / PgDn / j / k) shifts the window by the smallest step that
  // keeps the cursor visible — a page jump of a full window when the cursor
  // leaves the top or bottom edge. At the ends the window stops, never wraps.
  const prev = ctx.pendingScroll?.list.offset ?? 0
  let offset = listCap <= 0 ? 0 : Math.max(0, Math.min(maxOff, prev))
  if (listCap > 0) {
    if (cursor < offset) offset = Math.max(0, Math.min(maxOff, cursor))
    else if (cursor >= offset + listCap) offset = Math.max(0, Math.min(maxOff, cursor - listCap + 1))
  }
  if (ctx.pendingScroll !== undefined) { ctx.pendingScroll.list.offset = offset; ctx.pendingScroll.list.max = maxOff; ctx.pendingScroll.list.total = cards.length; ctx.pendingScroll.list.room = listCap }
  const shown = listCap <= 0 ? [] : cards.slice(offset, offset + listCap)
  const body: Row[] = [...topBanners]
  if (hasHead) {
    body.push(truncateSegs([dimSeg(t('v74.d.compact_hint', { k: cursor + 1, n: cards.length }))], cols))
  }
  shown.forEach((item, k) => {
    const idx = offset + k
    const isCur = idx === cursor
    const p = nav.picks[item.id]
    const hasRec = item.options.some(o => o.recommended)
    const expired = isCardExpired(item, ctx.nowMs)
    const mark = isCur ? CURSOR_MARK + ' ' : '  '
    const num = String(idx + 1).padStart(2, '0') + ' '
    const time = typeof item.openedAtMs === 'number' && Number.isFinite(item.openedAtMs) ? clock(item.openedAtMs, ctx.nowMs) + ' ' : ''
    const status = listRowStatus(nav, item.id, ctx)
    const suffix = (expired ? ' ' + t('v74.d.expired') : '')
      + (hasRec ? ' ' + GLYPHS.structure.recommend : '')
      + (p !== undefined ? ' ' + GLYPHS.structure.answer + pickLetter(item, p) : ' ' + GLYPHS.state.pending)
      + (status === '' ? '' : ' ' + status)
    const titleRoom = Math.max(4, cols - displayWidth(mark + num + time + suffix))
    const title = truncateToWidth(item.title, titleRoom)
    const pad = ' '.repeat(Math.max(0, cols - displayWidth(mark + num + time + title + suffix)))
    const press = 'card:' + idx
    const row: Row = isCur
      ? [seg(CURSOR_MARK, { color: PALETTE.here, press }), seg(' ' + num + time + title, { here: true, press }), { text: pad + suffix, dim: true, press }]
      : [seg(mark + num + time + title, { press }), { text: pad + suffix, dim: true, press }]
    body.push(padRowTo(row, cols))
  })
  if (showHint) {
    const above = offset
    const below = Math.max(0, cards.length - offset - shown.length)
    const hint = [
      above > 0 ? GLYPHS.structure.up + ' 上面還有 ' + above + ' 張' : '',
      below > 0 ? GLYPHS.structure.behind + ' 下面還有 ' + below + ' 張' : '',
    ].filter(Boolean).join(' ')
    if (hint !== '') body.push(truncateSegs([dimSeg(hint)], cols))
  }
  return { body, actions }
}
function padRowTo(row: Row, width: number): Row {
  const cut = widthOf(row) > width ? truncateSegs(row, width) : row
  const w = widthOf(cut)
  return w >= width ? cut : [...cut, seg(' '.repeat(width - w))]
}

// The merged 待決/我問 column of the two-column 待決 (Fleet 01M9X56WY2): 等你動手 and 我問 were the old right 65-col column;
// they now share the merged column with the focused card detail, one tab at a time. 等你動手 keeps its keep-rule: at least
// half the column, and never less than what the FIRST awaiting card (heading + every step) needs whole. 我問 sits alone on its
// own tab, so it draws its full list (up to MAX_OPEN_ITEMS = 4, never squeezed beside a block that shares the column).
type MergedColumn = { aw: Row[]; ask: Row[] }
// Fleet 01M9X56WY2 (review F2): `awOverride` is the collapse retry's folded 等你動手 block. When the full block would
// push the focused card's options off the merged column, the caller passes the folded block here and the column draws it
// (freeing the detail room) instead of rebuilding the full block from `v.awaiting`. Omitted: the full block is recomputed.
function mergedColumnOf(ctx: DecideCtx, v: NonNullable<PageCtx['v74']>, nav: DecideNav, colW: number, colRows: number, awOverride?: Row[]): MergedColumn {
  const narrow: DecideCtx = { ...ctx, size: { cols: colW, rows: ctx.size.rows }, bodyColumns: colW }
  const asks = nav.asks ?? []
  const ask = asks.length > 0
    ? askBlockRows(asks, colW, false, nav.askCursor ?? 0, nav.askExpanded ?? false, { loc: ctx.t, nowMs: ctx.nowMs }).map((r): Row => [seg(r)])
    : []
  const aw = awOverride !== undefined
    ? awOverride
    : (() => {
        const first = withSteps(v.awaiting)?.[0]
        const firstWhole = first === undefined ? 0 : 1 + awaitingCardRows(first, narrow).length
        return awaitingBlockRows(v.awaiting, narrow, Math.min(colRows, Math.max(Math.floor(colRows / 2), firstWhole)))
      })()
  return { aw, ask }
}

// The widest card row the two-column left list draws: cursor mark + number + title +
// two cells + the marker run (✧ / ○ / →a). Shared by renderBoxD (the left column's
// width) and pane.tsx's decideFrameCols (the frame's width), so the frame never sizes
// the left column differently from the draw inside it.
export function decideListWant(cards: readonly DecideCard[], picks: Record<string, number>, statusOf?: (id: string) => string): number {
  return cards.reduce((m, x) => {
    const hasRec = x.options.some(o => o.recommended)
    const picked = picks[x.id]
    const status = statusOf?.(x.id) ?? ''
    const statusW = status === '' ? 0 : 1 + displayWidth(status)
    const markW = 2 + 3 + displayWidth(x.title) + 2 + (hasRec ? 1 : 0) + (picked !== undefined ? 2 + displayWidth(pickLetter(x, picked)) : 2) + statusW
    return Math.max(m, markW)
  }, 0)
}
function renderBoxD(ctx: PageCtx, cards: DecideCard[], nav: DecideNav, cursor: number, actions: Row[], topBanners: Row[] = [], tailBlk: Row[] = [], merged?: boolean): { body: Row[]; actions: Row[] } {
  const { t } = ctx
  const cols = ctx.size.cols
  const c = cards[cursor]
  const cardAge = v74CardAgeText(c, ctx)
  const ageSuffix = (cardAge === '' ? '' : ' ' + DOT + ' ' + cardAge) + v74ExpiredText(c, ctx)
  const room = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - 1 - actions.length - topBanners.length)
  const picked = nav.picks[c.id]
  const phase = cardPhase(c, nav)
  const held = phase === 'holding'
  const sent = phase === 'sent'
  const recIx = c.options.findIndex(o => o.recommended)
  const claiming = phase === 'claiming'
  // undokey1224 複審必修3: during the undo window nothing is in flight — the title counts down
  // (「N 秒後送出，按 u 收回」); it says 送出中 only while the claim runs, 已送出 once it settled.
  const left = held ? Math.max(0, Math.ceil(((nav.hold?.[c.id] ?? 0) - ctx.nowMs) / 1000)) : 0
  const statusText = claiming ? t('v74.d.sending') : sent ? t('v74.d.sent') : held ? t('v74.d.held', { n: left }) : picked !== undefined ? `${GLYPHS.structure.answer} ${pickLetter(c, picked)}` : GLYPHS.state.pending
  const recText = recIx >= 0 ? ` · ${GLYPHS.structure.recommend} ${pickLetter(c, recIx)}` : ''
  const single = cards.length === 1
  const v = ctx.v74 as NonNullable<PageCtx['v74']>
  // Panewidth 1223: the two-column frame narrows to what the columns actually need:
  // left = the widest card row (34..70), right = at most 90 text columns, the rest of
  // the box stays blank. Single cards keep the full-width draw.
  const frameCols = Math.min(DECIDE_SINGLE_MAX_COLS + DECIDE_COL_SEP_W + 70 + 4, ctx.size.cols)
  // >= DECIDE_THREE_MIN_COLS wide and >= DECIDE_TWO_MIN_ROWS tall: two columns; otherwise
  // the single-column draw capped at DECIDE_SINGLE_MAX_COLS (the 83-159 dual rule is gone).
  const three = decideTwoColumn({ cols: ctx.modeCols ?? ctx.size.cols, effMaxRows: ctx.maxRows ?? ctx.size.rows })

  // Build right-pane detail lines for `c` in operator order (UX gate §14, matching single-card C): title -> background -> options -> note.
  // Option buttons use `a: label` (3-cell prefix) to match the host hotkey draw width so the right-edge scrollbar aligns on every row.
  // `level` compresses for a short single-column box: 0 full, 1 no blank
  // between options, 2 no blanks between options and no option details.
  // The background stays — a long body scrolls instead of folding it.
  const buildDetail = (detailW: number, level = 0): Row[] => {
    const innerW = Math.max(10, detailW - 2)
    const keys = pickKeys(c.options)
    const out: Row[] = []
    out.push(...wrapRow([seg(c.title, { here: true }), ...tailSegs(c)], innerW, 2))
    if (c.background) { out.push(...labelledBox(t('v74.d.bg'), c.background, innerW)); out.push([seg('')]) }
    c.options.forEach((o, k) => {
      if (k > 0 && level === 0) out.push([seg('')])
      const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
      const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
      const keyLabel = (k < PICK_KEYS.length ? keys[k] : letterOf(k))
      const rec = o.recommended ? [seg('  ' + GLYPHS.structure.recommend + ' ' + t('v74.d.rec'), { color: recColor(ctx) })] : []
      out.push(...wrapRow([seg('  '), seg(`${keyLabel}: ${o.label}${mark}`, { ...tone, ...(ctx.pendingScroll !== undefined && canSend(c.id, nav) && k < PICK_KEYS.length ? { press: 'key:' + keys[k] } : {}) }), ...rec], innerW, 6))
      if (o.detail !== '' && level < 2) out.push(...wrapRow([seg('      '), dimSeg(o.detail)], innerW, 6))
    })
    const unsent = phase === 'unsent'
    if (held) out.push([seg('  '), dimSeg(t('v74.d.held', { k: picked === undefined ? '-' : pickDigit(c, picked), n: heldLeft(nav, c.id, ctx.nowMs) }))])
    else if (claiming) out.push([seg('  '), dimSeg(t('v74.d.sending'))])
    else if (sent) out.push([seg('  '), dimSeg(t('v74.d.sent'))])
    else if (unsent) out.push([seg('  '), dimSeg(t('decide.unsent'))])
    // PM 01M8KBE3 (2026-11-29): the card's operator-step lines are shown before the answer, not only after it moves to 等你動手.
    if (c.operator_steps !== undefined && c.operator_steps.length > 0) {
      out.push([seg('')], [dimSeg('  ' + t('v74.d.steps'))])
      c.operator_steps.forEach((s, i) => {
        const prefix = '      ' + String(i + 1) + '. '
        out.push(...wrapRow([seg(prefix + s)], innerW, displayWidth(prefix)))
      })
    }
    const note = nav.notes[c.id] ?? ''
    const noteText = nav.textMode ? nav.textBuf + CARET : note === '' ? t('v74.d.note_empty') : note
    out.push(...wrapRow([seg('  m ' + t('v74.d.note')), seg(noteText)], innerW, 6))
    return out
  }

  // The single-column squeeze ladder (the old renderBoxC build fallbacks): full
  // detail first, then progressively compressed, until the rows fit the room —
  // the question and every option stay on screen instead of scrolling away.
  // Only a body that still does not fit at the tightest level scrolls.
  const fitDetail = (detailW: number, visRows: number): Row[] => {
    // Compress (no blanks between options, then no option details) while the
    // background stays. A body that still does not fit scrolls whole when its
    // background wraps to more than one row; a short card with a one-line
    // background squeezes its options onto one row each instead.
    for (let level = 0; level < 3; level++) {
      const rows = buildDetail(detailW, level)
      if (rows.length <= visRows) return rows
    }
    const full = buildDetail(detailW, 0)
    const bgRows = c.background ? labelledBox(t('v74.d.bg'), c.background, Math.max(10, detailW - 2)).length : 0
    if (bgRows > 1) return full
    const keys = pickKeys(c.options)
    const optSegs = (o: DecideCard['options'][number], k: number): Seg[] => {
      const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
      const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
      const keyLabel = (k < PICK_KEYS.length ? keys[k] : letterOf(k))
      const rec = o.recommended ? [seg('  ' + GLYPHS.structure.recommend + ' ' + t('v74.d.rec'), { color: recColor(ctx) })] : []
      return [seg(`  ${keyLabel}: ${o.label}${mark}`, { ...tone, ...(ctx.pendingScroll !== undefined && !held && !sent && k < PICK_KEYS.length ? { press: 'key:' + keys[k] } : {}) }), ...rec]
    }
    const stacked = [full[0], ...c.options.map((o, k) => truncateSegs(optSegs(o, k), detailW))]
    if (stacked.length <= visRows) return stacked
    const inline = truncateSegs(c.options.flatMap((o, k) => (k === 0 ? optSegs(o, k) : [seg('   '), ...optSegs(o, k)])), detailW)
    if (visRows <= 1) {
      // One detail row only (maxRows 5-6): title and every option on that row,
      // dropping the question tail only when the title + options do not fit.
      const withQ = [...full[0], ...inline]
      return [widthOf(withQ) <= detailW ? withQ : truncateSegs([seg(c.title, { here: true }), ...inline], detailW)]
    }
    return [full[0], inline]
  }

  const scrollDetail = (detailRows: Row[], detailW: number, visRows: number, padToVis = true): Row[] => {
    const textW = Math.max(1, detailW - 1)
    if (ctx.pendingScroll === undefined) {
      const count = padToVis ? visRows : Math.min(visRows, detailRows.length)
      const shown = Array.from({ length: count }, (_, i) => padRowTo(detailRows[i] ?? [seg('')], detailW))
      // Panewidth 1223 (6a): a long body names how many rows stay unseen, right-aligned on
      // the last visible row; at the bottom there is nothing left to name. The no-pendingScroll
      // path has no scroll state, so the window always stands at the top: this is the only
      // case where the count is named here.
      const left = detailRows.length - visRows
      const last = shown[shown.length - 1]
      if (last !== undefined && left > 0) {
        const hint = t('shell.more_down', { n: left })
        const hintW = displayWidth(hint)
        if (detailW > hintW + 1) {
          const usedW = last.reduce((n, s) => n + displayWidth(s.text), 0)
          const keepW = Math.max(0, detailW - hintW - 1)
          const kept: Row = []
          let used = 0
          for (const s of last) {
            if (used + displayWidth(s.text) <= keepW) { kept.push(s); used += displayWidth(s.text) }
            else { const cut = truncateToWidth(s.text, Math.max(0, keepW - used)); kept.push({ ...s, text: cut }); used += displayWidth(cut); break }
          }
          shown[shown.length - 1] = [...kept, seg(' '.repeat(Math.max(1, detailW - used - hintW))), dimSeg(hint)]
        }
      }
      return shown
    }
    const model = ctx.pendingScroll.detail
    keyed(model, c.id)
    // Panewidth 1223 (6a): the top window names its unseen rows right-aligned on the
    // last row (no hint row is reserved); once scrolled, the hint row carries both
    // counts. The judgment reads the offset the previous draw left, so the first
    // draw stands at the top and a PgDn step already reserves the hint row. The
    // hint row is part of the fixed window, so the jump-to-end max it fixes
    // already includes it — offset never lands one row short of the last line.
    const needHint = detailRows.length > visRows && model.offset > 0
    const win = fixedWindow(detailRows.length, Math.max(1, visRows - (needHint ? 1 : 0)), model)
    const thumb = thumbOf(detailRows.length, win.rows, win.offset)
    // Panefix2: at the top the unseen-count hint overlays the LAST content row's right half,
    // and fixedWindow still leaves the full visRows as the page step — the first PgDn moves a
    // whole window and the covered half is never drawn again. Cap the step one row short of
    // the window while it stands at the top, so page 2 re-shows the covered row in full.
    if (win.offset === 0 && detailRows.length > visRows) model.room = Math.max(1, visRows - 1)
    const shown: Row[] = []
    for (let i = 0; i < win.rows; i++) {
      const row = detailRows[win.offset + i] ?? [seg('')]
      if (thumb === null) {
        shown.push(padRowTo(row, detailW))
      } else {
        const on = i >= thumb.top && i < thumb.top + thumb.len
        shown.push([...padRowTo(row, textW), seg(on ? GLYPHS.scrollbar.thumb : GLYPHS.scrollbar.track, { color: on ? PALETTE.here : PALETTE.structure })])
      }
    }
    if (needHint) {
      // offset > 0: one row of the budget is the hint row (fixedWindow was asked
      // for visRows - 1 content rows), carrying both counts.
      const hintText = [
        win.above > 0 ? GLYPHS.structure.up + ' ' + t('shell.more_up', { n: win.above }) : '',
        win.below > 0 ? GLYPHS.structure.behind + ' ' + t('shell.more_down', { n: win.below }) : '',
      ].filter(Boolean).join('  ')
      shown.push(padRowTo([dimSeg(hintText)], detailW))
    } else if (padToVis && win.above === 0 && win.below > 0) {
      // Panewidth 1223 (6a): at the top the unseen rows are named right-aligned on
      // the last row. win.below counts rows past the window, so the count falls as
      // the window scrolls, and at the bottom win.below is 0 and nothing is named.
      const last = shown[shown.length - 1]
      if (last !== undefined) {
        const hint = t('shell.more_down', { n: win.below })
        const hintW = displayWidth(hint)
        if (detailW > hintW + 1) {
          const keepW = Math.max(0, detailW - hintW - 1)
          const kept: Row = []
          let used = 0
          for (const s of last) {
            if (used + displayWidth(s.text) <= keepW) { kept.push(s); used += displayWidth(s.text) }
            else { const cut = truncateToWidth(s.text, Math.max(0, keepW - used)); kept.push({ ...s, text: cut }); used += displayWidth(cut); break }
          }
          shown[shown.length - 1] = [...kept, seg(' '.repeat(Math.max(1, detailW - used - hintW))), dimSeg(hint)]
        }
      }
    }
    if (padToVis) {
      while (shown.length < visRows) shown.push(padRowTo([seg('')], detailW))
    }
    return shown
  }

  // Fleet 01M9X56WY2: the active tab's content rows (below the tab row) at the merged column width. 待決 = the focused card
  // detail (scrollable) with 等你動手 docked at the bottom; 我問 = the ask list alone, or the empty note. `contentRoom` rows, padded.
  const mergedTabContent = (tab: 'card' | 'ask', colW: number, contentRoom: number, aw: Row[], ask: Row[]): Row[] => {
    const blank: Row = padRowTo([seg('')], colW)
    let content: Row[]
    if (tab === 'ask') {
      content = ask.length > 0 ? scrollDetail(ask.map(r => padRowTo(r, colW)), colW, contentRoom) : [padRowTo([dimSeg(ctx.t('v74.d.ask_empty'))], colW)]
    } else {
      const awRows = aw.map(r => padRowTo(r, colW)).slice(0, Math.max(0, contentRoom - 1))
      const detailRoom = Math.max(1, contentRoom - awRows.length)
      content = [...scrollDetail(buildDetail(colW), colW, detailRoom), ...awRows]
    }
    while (content.length < contentRoom) content.push(blank)
    return content.slice(0, contentRoom)
  }

  // Panel3b three columns. Middle is the question (once), the options and their
  // descriptions. Right is context: the label on its own line, the body indented two
  // columns, no machine lines and no key hint (that stays on the frame). Spare rows go
  // to option descriptions before the background. A column scrolls only when it still
  // does not fit, and then names the unseen rows; a column that fits draws no scrollbar.
  function renderThree(widths: { leftW: number; midW: number; rightW: number; gap: number }): { body: Row[]; actions: Row[] } {
    let { leftW: lW, midW, rightW: rW, gap } = widths
    const midRoom = Math.max(1, room - 2)
    const sep: Row = [dimSeg(' ' + GLYPHS.structure.bandSep + ' ')]
    const extra = c as DecideCard & { blocks?: string | null; executor?: string | null; executor_display?: string | null; not_authorized?: string | null; notAuthorized?: string | null; why?: string | null }
    const textOf = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const buildMid = (detailW: number, blanks: boolean, details: boolean): Row[] => {
      const innerW = Math.max(10, detailW - 2)
      const out: Row[] = []
      const q = c.question.trim()
      const title = c.title.trim()
      if (q !== '' && titleIsQuestionStart(title, q)) out.push(...wrapRow([seg(q, { here: true })], innerW, 2))
      else {
        if (title !== '') out.push(...wrapRow([seg(title, { here: true })], innerW, 2))
        if (q !== '') out.push(...wrapRow([seg(q)], innerW, 2))
      }
      const keys = pickKeys(c.options)
      c.options.forEach((o, k) => {
        // A detail line is already the gap between two choices. A second blank
        // puts the labels three rows apart, which the wide frame treats as filler.
        if (k > 0 && blanks && c.options[k - 1].detail === '') out.push([seg('')])
        const mark = picked === k ? ' ' + GLYPHS.structure.answer : ''
        const tone = picked === k ? pickedTone() : o.recommended ? { color: recColor(ctx) } : {}
        const keyLabel = (k < PICK_KEYS.length ? keys[k] : letterOf(k))
        const rec = o.recommended ? [seg('  ' + GLYPHS.structure.recommend + ' ' + t('v74.d.rec'), { color: recColor(ctx) })] : []
        out.push(...wrapRow([seg('  '), seg(`${keyLabel}: ${o.label}${mark}`, { ...tone, ...(ctx.pendingScroll !== undefined && canSend(c.id, nav) && k < PICK_KEYS.length ? { press: 'key:' + keys[k] } : {}) }), ...rec], innerW, 6))
        if (details && o.detail !== '') out.push(...wrapRow([seg('      '), dimSeg(o.detail)], innerW, 6))
      })
      if (recIx >= 0) {
        const why = textOf(extra.why)
        const line = t('v74.d.rec') + ' ' + c.options[recIx].label + (why === '' ? '' : ' ' + why)
        out.push(...wrapRow([seg('  ' + GLYPHS.structure.recommend + ' ' + line, { color: recColor(ctx) })], innerW, 2))
      }
      const unsent = phase === 'unsent'
      if (held) out.push([seg('  '), dimSeg(t('v74.d.held', { k: picked === undefined ? '-' : pickDigit(c, picked), n: heldLeft(nav, c.id, ctx.nowMs) }))])
      else if (claiming) out.push([seg('  '), dimSeg(t('v74.d.sending'))])
      else if (sent) out.push([seg('  '), dimSeg(t('v74.d.sent'))])
      else if (unsent) out.push([seg('  '), dimSeg(t('decide.unsent'))])
      return out
    }
    const rowCount = (w: number): number => {
      const loose = buildMid(w, true, true)
      return loose.length <= midRoom ? loose.length : buildMid(w, false, true).length
    }
    // Give spare width to the right column only while the middle stays on the
    // same number of rows. A narrower middle that wraps adds rows the card did
    // not need.
    if (rW < DECIDE_THREE_RIGHT_MAX && midW > DECIDE_THREE_MID_MIN && rowCount(midW) <= midRoom) {
      const baseN = rowCount(midW)
      let lo = DECIDE_THREE_MID_MIN
      let hi = midW - 1
      let best = midW
      while (lo <= hi) {
        const w = (lo + hi) >> 1
        if (rowCount(w) <= baseN) { best = w; hi = w - 1 } else lo = w + 1
      }
      const give = Math.min(midW - best, DECIDE_THREE_RIGHT_MAX - rW)
      midW -= give
      rW += give
    }
    const buildRight = (detailW: number): Row[] => {
      const out: Row[] = []
      const pushField = (label: string, value: string): void => {
        const body = label === t('v74.d.bg') ? stripMachineDisplay(value) : value
        if (body.trim() === '') return
        out.push([dimSeg(label)])
        for (const ln of body.split('\n')) out.push(...wrapRow([seg('  ' + ln)], detailW, 2))
      }
      pushField(t('v74.d.bg'), c.background ?? '')
      pushField(t('page.decide.k_blocks'), textOf(extra.blocks))
      const who = textOf(extra.executor) || textOf(extra.executor_display)
      if (who !== '') out.push(...wrapRow([dimSeg(t('page.decide.exec', { who }))], detailW, 2))
      pushField(t('decide.k_not_authorized'), textOf(extra.not_authorized) || textOf(extra.notAuthorized))
      if (c.operator_steps !== undefined && c.operator_steps.length > 0) {
        out.push([dimSeg(t('v74.d.steps'))])
        c.operator_steps.forEach((s, i) => {
          const prefix = '  ' + String(i + 1) + '. '
          out.push(...wrapRow([seg(prefix + s)], detailW, displayWidth(prefix)))
        })
      }
      const note = nav.notes[c.id] ?? ''
      const noteText = nav.textMode ? nav.textBuf + CARET : note === '' ? t('v74.d.note_empty') : note
      out.push(...wrapRow([seg('  m ' + t('v74.d.note')), seg(noteText)], detailW, 6))
      return out
    }
    const looseMid = buildMid(midW, true, true)
    const detailedMid = looseMid.length <= midRoom ? looseMid : buildMid(midW, false, true)
    const midRows = detailedMid
    const rightRows = buildRight(rW)
    const midOverflow = midRows.length > midRoom
    const rightOverflow = rightRows.length > midRoom
    const pinOffset = (rows: Row[], vis: number, modelOffset: number): number => {
      if (!nav.textMode) return modelOffset
      const at = rows.findIndex(row => row.some(s => s.text.includes(CARET)))
      if (at < 0) return modelOffset
      if (at < modelOffset || at >= modelOffset + vis) return Math.max(0, Math.min(at - vis + 1, Math.max(0, rows.length - vis)))
      return modelOffset
    }
    const hintRow = (detailW: number, hintText: string): Row => padRowTo([dimSeg(hintText)], detailW)
    const hintFor = (above: number, below: number): string => [
      above > 0 ? GLYPHS.structure.up + ' ' + t('shell.more_up', { n: above }) : '',
      below > 0 ? GLYPHS.structure.behind + ' ' + t('shell.more_down', { n: below }) : '',
    ].filter(Boolean).join('  ')
    // A column that does not fit gives one row to the hint. The caret and the
    // page step both count that shorter window, never the full body height.
    const visOf = (overflow: boolean): number => overflow ? Math.max(1, midRoom - 1) : midRoom
    const colMax = (rows: Row[], overflow: boolean): number => overflow ? Math.max(0, rows.length - visOf(true)) : 0
    // One offset walks every column that does not fit. Each column stops at its
    // own last row, so the longer one can still move after the shorter one has
    // landed. fixedWindow would clamp the shared model to whichever column it
    // saw last; the shorter column must not steal the longer one's remaining rows.
    let shared = 0
    if ((midOverflow || rightOverflow) && ctx.pendingScroll !== undefined) {
      const model = ctx.pendingScroll.detail
      keyed(model, c.id)
      let offset = model.offset
      if (midOverflow) offset = pinOffset(midRows, visOf(true), offset)
      if (rightOverflow) offset = pinOffset(rightRows, visOf(true), offset)
      const sharedMax = Math.max(colMax(midRows, midOverflow), colMax(rightRows, rightOverflow))
      model.max = sharedMax
      model.room = visOf(true)
      model.framed = sharedMax > 0
      model.total = Math.max(midOverflow ? midRows.length : 0, rightOverflow ? rightRows.length : 0)
      model.offset = Math.max(0, Math.min(offset, sharedMax))
      shared = model.offset
    } else if (ctx.pendingScroll === undefined && (midOverflow || rightOverflow)) {
      shared = 0
    }
    const paintCol = (rows: Row[], detailW: number, overflow: boolean): Row[] => {
      const vis = visOf(overflow)
      const offset = overflow
        ? Math.min(shared, colMax(rows, true))
        : pinOffset(rows, midRoom, 0)
      const count = overflow ? vis : midRoom
      const shown: Row[] = []
      for (let i = 0; i < count; i++) shown.push(padRowTo(rows[offset + i] ?? [seg('')], detailW))
      if (overflow) {
        const above = offset
        const below = Math.max(0, rows.length - offset - count)
        const hintText = ctx.pendingScroll === undefined
          ? (below > 0 ? t('shell.more_down', { n: below }) : '')
          : hintFor(above, below)
        shown.push(hintRow(detailW, hintText))
      }
      while (shown.length < midRoom) shown.push(padRowTo([seg('')], detailW))
      return shown.slice(0, midRoom)
    }
    const midShown = paintCol(midRows, midW, midOverflow)
    const rightShown = paintCol(rightRows, rW, rightOverflow)
    const leftRowsOf = (item: DecideCard, idx: number, full: boolean): Row[] => {
      const isCur = idx === cursor
      const p = nav.picks[item.id]
      const hasRec = item.options.some(o => o.recommended)
      const num = String(idx + 1).padStart(2, '0') + ' '
      const status = listRowStatus(nav, item.id, ctx)
      const suffix = (hasRec ? GLYPHS.structure.recommend : '') + (p !== undefined ? (hasRec ? ' ' : '') + GLYPHS.structure.answer + pickLetter(item, p) : (hasRec ? ' ' : '') + GLYPHS.state.pending) + (status === '' ? '' : ' ' + status)
      const prefix = isCur ? CURSOR_MARK + ' ' + num : '  ' + num
      const prefixW = displayWidth(prefix)
      const titleRoom = Math.max(4, lW - prefixW - 2 - displayWidth(suffix))
      // Every left-column title, whether it is the question or written on its own,
      // wraps to three lines at most. Only the third line takes an ellipsis,
      // and that ellipsis stays on the already-wrapped third line.
      const qLine = (cleanCardLines(item.question)[0] ?? '').trim()
      const fromQuestion = qLine !== '' && titleIsQuestionStart(item.title, item.question)
      const label = fromQuestion ? qLine : item.title
      const wrapped = wrapTitleText(label, titleRoom)
      const chunks = !full
        ? [displayWidth(label) <= titleRoom ? label : truncateToWidth(label, titleRoom)]
        : wrapped.length <= 3
          ? wrapped
          : [...wrapped.slice(0, 2), ellipsisWrappedTitle(wrapped[2], titleRoom)]
      return chunks.map((chunk, line) => {
        const row: Row = line === 0
          ? (isCur
            ? [seg(CURSOR_MARK, { color: PALETTE.here }), seg(' ' + num + chunk, { here: true }), seg('  '), dimSeg(suffix)]
            : [seg('  ' + num + chunk, { press: 'card:' + idx }), seg('  '), dimSeg(suffix)])
          : [seg(' '.repeat(prefixW) + chunk, isCur ? {} : { press: 'card:' + idx })]
        return padRowTo(row, lW)
      })
    }
    const fullPack = cards.map((item, idx) => leftRowsOf(item, idx, true))
    const fullH = fullPack.reduce((n, rows) => n + rows.length, 0)
    const useFull = fullH <= midRoom
    const leftShown: Row[] = []
    if (useFull) {
      for (const rows of fullPack) leftShown.push(...rows)
    } else {
      const heights = cards.map((item, idx) => leftRowsOf(item, idx, idx === cursor).length)
      const sumH = (a: number, b: number): number => heights.slice(a, b).reduce((n, h) => n + h, 0)
      const totalH = sumH(0, cards.length)
      const needListHint = totalH > midRoom && midRoom >= 2
      const listCap = needListHint ? midRoom - 1 : midRoom
      let listOffset = 0
      if (ctx.pendingScroll !== undefined) {
        const listState = ctx.pendingScroll.list
        keyedGrow(listState, cards.map(x => x.id))
        if (ctx.pendingScroll.cursor !== c.id) ctx.pendingScroll.cursor = c.id
      }
      while (listOffset < cursor && sumH(listOffset, cursor + 1) > listCap) listOffset++
      while (listOffset > 0 && sumH(listOffset - 1, cursor + 1) <= listCap) listOffset--
      let used = 0
      let listEnd = listOffset
      while (listEnd < cards.length && used + heights[listEnd] <= listCap) { used += heights[listEnd]; listEnd++ }
      if (listEnd <= cursor) listEnd = Math.min(cards.length, cursor + 1)
      for (let idx = listOffset; idx < listEnd; idx++) leftShown.push(...leftRowsOf(cards[idx], idx, idx === cursor))
      const listAbove = listOffset
      const listBelow = Math.max(0, cards.length - listEnd)
      if (needListHint && (listAbove > 0 || listBelow > 0)) {
        const hiddenPicked = cards.filter((x, idx) => (idx < listOffset || idx >= listEnd) && nav.picks[x.id] !== undefined).length
        const pickedTail = hiddenPicked > 0 ? '（已選 ' + hiddenPicked + '）' : ''
        const hintStr = listAbove > 0 && listBelow > 0
          ? GLYPHS.structure.up + ' ' + listAbove + ' 張 ' + GLYPHS.structure.behind + ' ' + listBelow + ' 張' + pickedTail
          : [
              listAbove > 0 ? GLYPHS.structure.up + ' 上面還有 ' + listAbove + ' 張' : '',
              listBelow > 0 ? GLYPHS.structure.behind + ' 下面還有 ' + listBelow + ' 張' : '',
            ].filter(Boolean).join(' ') + pickedTail
        leftShown.push(padRowTo([dimSeg(hintStr)], lW))
      }
    }
    // A blank list cell is only spaces. The wide-frame row walker trims the
    // drawn line, which would also eat the leading space of ` │ ` and glue the
    // middle column onto the separator. U+200B is zero cells and is not
    // trimmed, so an empty list row still splits as its own column.
    while (leftShown.length < midRoom) leftShown.push(padRowTo([seg('\u200B')], lW))
    const frameW = lW + DECIDE_COL_SEP_W + midW + DECIDE_COL_SEP_W + rW
    const padGap = (r: Row): Row => (gap > 0 ? [...r, seg(' '.repeat(gap))] : r)
    const longList = ctx.t('v74.d.list_long', { n: cards.length })
    const listLabel = displayWidth(longList) <= lW ? longList : ctx.t('v74.d.list_short', { n: cards.length })
    const leftHead = padRowTo([dimSeg(listLabel)], lW)
    const cardHead = cards.length === 1
      ? ctx.t('v74.d.card_single')
      : ctx.t('v74.d.card_of', { k: String(cursor + 1).padStart(2, '0'), n: cards.length })
    const midHead = padRowTo([dimSeg(`${cardHead} · ${statusText}${recText}${ageSuffix}`)], midW)
    const rightHead = padRowTo([seg('')], rW)
    const headRow: Row = padGap([...leftHead, ...sep, ...midHead, ...sep, ...rightHead])
    const sepRow: Row = padGap([dimSeg(GLYPHS.structure.rule.repeat(lW + 1) + GLYPHS.structure.bandSep + GLYPHS.structure.rule.repeat(midW + 2) + GLYPHS.structure.bandSep + GLYPHS.structure.rule.repeat(rW + 1))])
    const body: Row[] = [...topBanners, headRow, sepRow]
    for (let i = 0; i < midRoom; i++) body.push(padGap([...leftShown[i], ...sep, ...midShown[i], ...sep, ...rightShown[i]]))
    if (ctx.size.cols > frameW + gap) {
      const extraPad = ctx.size.cols - frameW - gap
      for (let i = topBanners.length; i < body.length; i++) body[i] = [...body[i], seg(' '.repeat(extraPad))]
    }
    return { body, actions }
  }

  const listWant = decideListWant(cards, nav.picks, id => listRowStatus(nav, id, ctx))
  const threeWidths = three ? decideThreeColumnWidths(cols, listWant) : null
  const { leftW, rightW } = three && threeWidths === null
    ? decideTwoColumnWidths(frameCols, listWant)
    : { leftW: 0, rightW: Math.min(DECIDE_SINGLE_MAX_COLS, ctx.size.cols) }
  if (three && threeWidths !== null) return renderThree(threeWidths)
  if (!three) {
    // Single-column draw (below DECIDE_THREE_MIN_COLS or too short for the pair): the
    // scrollable detail at most DECIDE_SINGLE_MAX_COLS wide, under the count head and
    // its rule, so the card's place reads the same as the two-column head. The
    // squeeze ladder keeps the question and every option on screen first. At the
    // tiniest heights the rule gives its row to the detail.
    const headRow: Row = truncateSegs([dimSeg(t('v74.d.c_count', { k: cursor + 1, n: cards.length }) + ageSuffix)], rightW)
    const sepRow: Row = [dimSeg(GLYPHS.structure.rule.repeat(rightW))]
    // At the tiniest heights the rule gives its row to the detail, so the
    // detail gets room - 1, not room - 2; at a single row the count head
    // gives its row too — the card itself outranks the chrome.
    const midRoom = Math.max(1, room - (room >= 3 ? 2 : room >= 2 ? 1 : 0))
    const detailRows = fitDetail(rightW, midRoom)
    const rightShown = scrollDetail(detailRows, rightW, midRoom)
    return { body: [...topBanners, ...(room >= 2 ? [headRow] : []), ...(room >= 3 ? [sepRow] : []), ...rightShown], actions }
  }

  if (single) {
    const singleW = Math.min(DECIDE_TWO_RIGHT_W, frameCols)
    const headRow: Row = truncateSegs([dimSeg(`${ctx.t('v74.d.card_single')} · ${statusText}${recText}${ageSuffix}`)], singleW)
    const sepRow: Row = [dimSeg(GLYPHS.structure.rule.repeat(singleW))]
    const midRoom = Math.max(1, room - 2)
    const detailRows = fitDetail(singleW, midRoom)
    const rightShown = scrollDetail(detailRows, singleW, midRoom, false)
    return { body: [...topBanners, headRow, sepRow, ...rightShown], actions }
  }

  const midRoom = Math.max(1, room - 2)

  // Left + Right header. Panewidth 1223: the head and rule stop at the columns they
  // actually drew, the remaining box width stays blank (the midRoom rows pad the same).
  const frameW = leftW + DECIDE_COL_SEP_W + rightW
  const padToBox = (r: Row): Row => (ctx.size.cols > frameW ? [...r, seg(' '.repeat(ctx.size.cols - frameW))] : r)
  const leftHead = padRowTo([dimSeg(leftW >= 34 ? ctx.t('v74.d.list_long', { n: cards.length }) : ctx.t('v74.d.list_short', { n: cards.length }))], leftW)
  const rightHead = padRowTo([dimSeg(`${ctx.t('v74.d.card_of', { k: String(cursor + 1).padStart(2, '0'), n: cards.length })} · ${statusText}${recText}${ageSuffix}`)], rightW)
  const headRow: Row = padToBox([...leftHead, dimSeg(' ' + GLYPHS.structure.bandSep + ' '), ...rightHead])
  const sepRow: Row = padToBox([dimSeg(GLYPHS.structure.rule.repeat(leftW + 1) + GLYPHS.structure.bandSep + GLYPHS.structure.rule.repeat(rightW + 1))])

  // Left pane with independent scroll + scrollMargin = 2.
  // Selected card is plain text (not a Button) so host Down/Up is not eaten as cursor-at-self (r7); non-selected cards carry card:N.
  // Panewidth 1223: the marker (✧ / ○ / →a) sits two cells after the title, never padded to
  // the column edge; only titles wider than the 34..70 column are cut, with an ellipsis.
  const renderLeftRow = (item: DecideCard, idx: number): Row => {
    const isCur = idx === cursor
    const p = nav.picks[item.id]
    const hasRec = item.options.some(o => o.recommended)
    const num = String(idx + 1).padStart(2, '0') + ' '
    // undokey1224 複審必修2: the left column carries the same status tail as the compact list (countdown / sending / sent / not sent)
    const status = listRowStatus(nav, item.id, ctx)
    const suffix = (hasRec ? GLYPHS.structure.recommend : '') + (p !== undefined ? (hasRec ? ' ' : '') + GLYPHS.structure.answer + pickLetter(item, p) : (hasRec ? ' ' : '') + GLYPHS.state.pending) + (status === '' ? '' : ' ' + status)
    const prefixW = 2 + displayWidth(num) // cursor mark (1) + one blank, or two blanks
    // exactly two cells between the title and the first marker: the two cells are
    // the separator seg, the title room leaves room for them plus the marker run
    const titleRoom = Math.max(4, leftW - prefixW - 2 - displayWidth(suffix))
    const title = truncateToWidth(item.title, titleRoom)
    const row: Row = isCur
      ? [seg(CURSOR_MARK, { color: PALETTE.here }), seg(' ' + num + title, { here: true }), seg('  '), dimSeg(suffix)]
      : [seg('  ' + num + title, { press: 'card:' + idx }), seg('  '), dimSeg(suffix)]
    return padRowTo(row, leftW)
  }

  const leftShown: Row[] = []
  const needListHint = cards.length > midRoom && midRoom >= 2
  const listCap = needListHint ? midRoom - 1 : midRoom
  let listOffset = 0
  let listCount = Math.min(cards.length, listCap)
  let listAbove = 0
  let listBelow = 0
  if (ctx.pendingScroll !== undefined) {
    const listState = ctx.pendingScroll.list
    keyedGrow(listState, cards.map(x => x.id))
    const margin = Math.min(2, Math.floor(listCap / 3))
    if (ctx.pendingScroll.cursor !== c.id) {
      if (cursor < listState.offset + margin) listState.offset = Math.max(0, cursor - margin)
      else if (cursor >= listState.offset + listCap - margin) listState.offset = Math.max(0, cursor - listCap + margin + 1)
      ctx.pendingScroll.cursor = c.id
    }
    const listWin = fixedWindow(cards.length, listCap, listState)
    listOffset = listWin.offset
    listCount = listWin.rows
    listAbove = listWin.above
    listBelow = listWin.below
  } else {
    const maxOff = Math.max(0, cards.length - listCap)
    listOffset = Math.max(0, Math.min(maxOff, cursor < listCap ? 0 : cursor - listCap + 1))
    listCount = Math.min(cards.length - listOffset, listCap)
    listAbove = listOffset
    listBelow = Math.max(0, cards.length - listOffset - listCount)
  }
  for (let k = 0; k < listCount; k++) {
    leftShown.push(renderLeftRow(cards[listOffset + k], listOffset + k))
  }
  if (needListHint && (listAbove > 0 || listBelow > 0)) {
    const hiddenPicked = cards.filter((x, idx) => (idx < listOffset || idx >= listOffset + listCount) && nav.picks[x.id] !== undefined).length
    const pickedTail = hiddenPicked > 0 ? '（已選 ' + hiddenPicked + '）' : ''
    const hintStr = listAbove > 0 && listBelow > 0
      ? GLYPHS.structure.up + ' ' + listAbove + ' 張 ' + GLYPHS.structure.behind + ' ' + listBelow + ' 張' + pickedTail
      : [
          listAbove > 0 ? GLYPHS.structure.up + ' 上面還有 ' + listAbove + ' 張' : '',
          listBelow > 0 ? GLYPHS.structure.behind + ' 下面還有 ' + listBelow + ' 張' : '',
        ].filter(Boolean).join(' ') + pickedTail
    leftShown.push(padRowTo([dimSeg(hintStr)], leftW))
  }
  while (leftShown.length < midRoom) leftShown.push(padRowTo([seg('')], leftW))

  const detailRows = buildDetail(rightW)
  const rightShown = scrollDetail(detailRows, rightW, midRoom)
  const body: Row[] = [...topBanners, headRow, sepRow]
  for (let i = 0; i < midRoom; i++) {
    body.push([...leftShown[i], dimSeg(' ' + GLYPHS.structure.bandSep + ' '), ...rightShown[i], ...(ctx.size.cols > frameW ? [seg(' '.repeat(ctx.size.cols - frameW))] : [])])
  }
  return { body, actions }
}

function renderBoxV74(ctx: DecideCtx, cards: DecideCard[], nav: DecideNav, cursor: number, actions: Row[], topBanners: Row[] = [], tailBlk: Row[] = [], merged?: boolean): { body: Row[]; actions: Row[] } {
  const effMaxRows = ctx.maxRows ?? ctx.size.rows
  const modeCols = ctx.modeCols ?? ctx.size.cols
  if (decideListMode({ effMaxRows, compactExpanded: nav.compactExpanded, cardCount: cards.length, wide: ctx.wide, cols: modeCols })) {
    return renderBoxCompactList(ctx, cards, nav, cursor, actions, topBanners)
  }
  // Panewidth 1223: only the compact C view (short height, style C, background open)
  // keeps renderBoxC's truncated single-card draw. Everything else below
  // DECIDE_THREE_MIN_COLS draws the scrollable single-column renderBoxD — arrows,
  // wheel and PgUp/PgDn scroll its body and the unseen-row count is named.
  if (effMaxRows < DECIDE_COMPACT_MAX_ROWS && nav.style === 'C' && nav.bgOpen === true) {
    return renderBoxC(ctx, cards, nav, cursor, actions, topBanners)
  }
  return renderBoxD(ctx, cards, nav, cursor, actions, topBanners, tailBlk, merged)
}

// The card fields the owner reads, with Ambiguous-width characters swapped for ASCII (render time only; the cards themselves stay as sent).
const narrowCards = (ctx: DecideCtx): DecideCtx => {
  const v = ctx.v74
  if (v === undefined) return ctx
  const n = (s: string): string => narrowAmbiguous(s)
  const nn = (s: string | null): string | null => (s === null ? null : n(s))
  return { ...ctx, v74: { ...v,
    decide: v.decide === null ? null : v.decide.map(c => ({ ...c, title: n(c.title), question: n(c.question), background: nn(c.background), options: c.options.map(o => ({ ...o, label: n(o.label), detail: n(o.detail) })), ...(c.operator_steps !== undefined ? { operator_steps: c.operator_steps.map(n) } : {}) })),
    awaiting: v.awaiting === undefined || v.awaiting === null ? v.awaiting : v.awaiting.map(a => ({ ...a, title: nn(a.title), question: n(a.question), operator_steps: a.operator_steps.map(n) })),
  } }
}

// The frozen sends that did not get out, drawn from their jobs (undomin1-1224): 這張還沒送出 for a failed registration or a refused
// prompt (the answer is kept, sending again starts from the job), and the 已有人先答了 line when another seat's registration won. A resent
// job counting down draws its 「N 秒後送出，按 u 收回」 row when no card on the list carries its undo row (undomin3-1224). The
// elsewhere notices clear when the owner moves on or sends the next card (register.ts / decideundo.ts clearTaken); the unsent ones stay.
// The card list names an unsent card on its own row (undokey1224 必修3), so there the notice draws only when that row can be off screen or the card left the list.
const jobNoticeRows = (nav: DecideNav, ctx: PageCtx, rawCards: readonly DecideCard[] | null): Row[] => (nav.pending ?? []).filter(j => j.stage === 'unsent' || (j.stage === 'holding' && j.resent === true)).sort((a, b) => a.seq - b.seq).flatMap(j => {
  if (j.stage === 'holding') {
    if (rawCards !== null && rawCards.some(c => c.id === j.id)) return [] // the card is on the list: its own 撤回 row draws (the current rendering)
    const left = Math.max(0, Math.ceil((j.until - ctx.nowMs) / 1000))
    return [[seg(ctx.t('decide.job.holding', { title: j.title, n: left }), { color: PALETTE.attention })]] as Row[]
  }
  const listRows = ctx.box === true && rawCards !== null && decideListMode({ effMaxRows: ctx.maxRows ?? ctx.size.rows, compactExpanded: nav.compactExpanded, cardCount: rawCards.length, wide: ctx.wide, cols: ctx.modeCols ?? ctx.size.cols })
  if (j.taken !== true && listRows && rawCards.some(c => c.id === j.id) && rawCards.length + (nav.pending ?? []).length <= ctx.size.rows - 9) return [] // 9: the frame, the bar, the hint and the send rows
  const text = j.taken === true
    ? takenText(j, ctx.t)
    : ctx.t('decide.job.unsent', { title: j.title })
  return [[seg(text, { color: PALETTE.attention })]] as Row[]
})

function renderV74(ctx0: DecideCtx): { body: Row[]; actions: Row[] } {
  const ctx = narrowCards(ctx0)
  const { t } = ctx
  const cols = ctx.size.cols
  const v = ctx.v74 as NonNullable<PageCtx['v74']>
  const rawCards = v.decide
  const dn = ctx.decide
  const nav: DecideNav = { ...NO_NAV, ...(dn ?? {}), cursor: dn?.cursor ?? v.nav.cursor, picks: dn?.picks ?? v.nav.picks, notes: dn?.notes ?? v.nav.notes, textMode: dn?.textMode ?? v.nav.noteMode }
  // Panefix1224: the cursor's card was withdrawn in the two-column draw — say so at the top of
  // the page until the user picks a card (register.ts clears the flag on the first move/cursor).
  // Panefix2: a card the user sent themselves only says so (keys stay live, no guard).
  // Panefix3: with one card left there is no list left to pick from — the banner names the `e`
  // lift instead of asking for a pick that cannot happen.
  const staleBanners = [...v74StaleBanners(ctx), ...jobNoticeRows(nav, ctx, rawCards),
    ...(nav.anchorGone === true ? [[seg(t(rawCards !== null && rawCards.length === 1 ? 'v74.d.anchor_gone_lone' : 'v74.d.anchor_gone'), { color: PALETTE.attention })] as Row] : []),
    ...(nav.anchorSent === true ? [[dimSeg(t('v74.d.anchor_sent'))] as Row] : [])]
  // the resends the send key takes (undomin3-1224): with no card on the list they are the only thing a send press has, so the send row stays
  const again = decideResendable(nav)
  const sendRowOnly: Row = [seg(t('v74.d.send_all', { n: again.length }), { press: 'submit', color: PALETTE.action })]
  if (rawCards === null) {
    const decideErr = (v as V74DecideTrace).decideError?.trim() || (v as V74DecideTrace).errors?.decide?.trim() || ''
    const noSrcBody = decideErr !== ''
      ? brokenRows(GLYPHS.state.failed + ' ' + decideErr + '（fleet decision list）', Math.max(8, cols))
      : [brokenRow(GLYPHS.state.failed + ' ' + t('v74.d.no_source'))]
    // In v7.4 band box mode the obsolete `shell.on_band` pointer is dropped; non-box callers keep it for backward compatibility.
    const noSrcActions: Row[] = [...(again.length > 0 ? [sendRowOnly] : []), ...(ctx.box === true ? [] : [[seg(t('shell.on_band'))]])]
    return { body: [...staleBanners, ...noSrcBody], actions: noSrcActions }
  }
  if (rawCards.length === 0) {
    // Damaged card files are not "no cards": the damage line replaces 目前沒有待決卡 (the wide band leads with the same row).
    const dmg = damagedRows(v.damaged, cols)
    const emptyRow: Row = [seg(GLYPHS.state.pending + ' '), dimSeg(t('v74.d.empty'))]
    // a resend waiting for its send press keeps the send row up even with no card on the list (undomin3-1224)
    const actions: Row[] = again.length === 0 ? [] : [sendRowOnly]
    if (dmg.length > 0) return { body: [...staleBanners, ...dmg], actions }
    return { body: [...staleBanners, emptyRow], actions }
  }
  const cards = sortDecideCards(rawCards, ctx.nowMs)
  const cursor = Math.max(0, Math.min(cards.length - 1, nav.cursor))
  // Panefix1224 #5: the send row's 「l 回清單」 button is the same judgment as the border hint
  // (decideBackToList) — in the two-column draw there is no list layer to go back to.
  const showBack = decideBackToList({ wide: ctx.wide, cardCount: cards.length, compactExpanded: nav.compactExpanded, textMode: nav.textMode, cols: ctx.modeCols ?? ctx.size.cols, effMaxRows: ctx.maxRows ?? ctx.size.rows })
  const readyCards = cards.filter(c => decideLine(cardToLive(c), nav) !== null && nav.hold?.[c.id] === undefined && !jobBusy(nav, c.id))
  const covered = new Set(readyCards.map(c => c.id))
  // undomin3-1224: the resends the cards above do not cover (a locked card, a card gone from the list) count into the sendable rows too
  const ready = readyCards.length + again.filter(j => !covered.has(j.id)).length
  const left = cards.length - readyCards.length
  // `s` sends the picked cards only: say how many go and how many stay (nothing after the `·` when none stay)
  const sendText = t('v74.d.send_all', { n: ready }) + (left > 0 ? ' ' + DOT + ' ' + t('v74.d.unpicked', { n: left }) : '')
  const sendRow: Row = [seg(sendText, { press: 'submit', color: PALETTE.action }), ...(showBack ? v74ListBackSegs(ctx) : [])]
  const actions: Row[] = [sendRow]
  if (ctx.box === true) {
    const m = ctx.v74?.sendResult
    const resultRow: Row[] = m === undefined || m === null ? [] : [[dimSeg(GLYPHS.state.done + ' ' + t('v74.d.result', { n: m.n, left: m.left }))] as Row]
    // B120: one press sends (hold + u). The s/y preview list is gone.
    const sendRows: Row[] = [sendRow]
    // cardfix7 01MAH9TT6YZH3T5C2D919CZVPZ：Enter 靠送出列的按鈕接手，這一列不能拿掉——矮框擠不出橫幅自己的列時，卡檔損壞提示併進送出列（bgOpen 維持主線畫法）。
    const dmg = damagedRows(v.damaged, cols)
    if (dmg.length > 0 && ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - 1 - dmg.length - staleBanners.length <= 2) {
      const hint = truncateToWidth(dmg[0].map(x => x.text).join(''), Math.max(9, cols - widthOf(sendRow) - 3))
      return renderBoxV74(ctx, cards, nav, cursor, [truncateSegs([dimSeg(hint + ' ' + DOT + ' '), ...sendRow], cols), ...resultRow], staleBanners)
    }
    // PM 01MAH9TT6YZH3T5C2D919CZVPZ: the box paths always win in the live band, so the damage line rides in with the top banners — every box renderer already subtracts topBanners.length from its room.
    return renderBoxV74(ctx, cards, nav, cursor, [...sendRows, ...resultRow], [...dmg, ...staleBanners])
  }
  const head = ruleTo(GLYPHS.structure.open + ' ' + t('v74.d.head', { n: cards.length, k: cursor + 1 }), cols)
  if (ctx.pendingScroll !== undefined) {
    const dmg = damagedRows(v.damaged, cols)
    const room = Math.max(1, ctx.size.rows - 1 - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - actions.length - staleBanners.length - dmg.length)
    return { body: [...dmg, ...staleBanners, ...pendingBody(ctx, cards, nav, cursor, room)], actions }
  }
  const blocks = cards.map((c, i) => [...v74Card(c, i, i === cursor, nav, ctx, nav.picks, nav.notes), [seg('')]])
  // a short allocation: leading cards go first so the selected one stays on screen (the frame cuts the tail)
  const room = Math.max(1, ctx.size.rows - 1 - (cols < STRIP_SPLIT_COLS ? 2 : 1) - actions.length)
  let first = 0
  const total = (): number => 1 + staleBanners.length + blocks.slice(first).reduce((n, b) => n + b.length, 0)
  while (total() > room && first < cursor) first++
  // cards + damaged files: the damage line leads the page, ahead of the 待決 N/M rule (the wide band draws it first too)
  return { body: [...damagedRows(v.damaged, cols), head, ...staleBanners, ...blocks.slice(first).flat()], actions }
}

export const decidePage: Page = { id: 'decide', key: '2', title: '待決', framed: true, render }
