// mods/live/tabs.ts — the tab builders of the live pane (project/plans/2026-10-13-live-pane-design-system.md §6.1): 現況, 派工, 審查, 用量, 殘留 and ?.
// Every line is built by a ui.ts component; this file writes no theme key, no glyph literal and no hand-made line (ui-lint.test.js L1, L2, L4-L7).

import { decisionCount, consoleFleetCounts, lineState, pendingSourceMissing, stuckLinesOf } from './pages/rows'
import { PAGE_KEYS } from './pages/layout'
import { ROLE_WARNING, isUnknownPool, normalizedPools, rankPools } from './pages/quota-pick'
import type { ConsoleSnapshot } from './console'
import { T_EN } from './i18n'
import { ratioLevel } from './band-contract.ts'
import type { T } from './i18n'
import * as ui from './ui'
import * as U from './ui'
import { cellWidth, displayWidth } from '../tux/width.ts'
import { isStale, stateOf } from './ui'
import { measuredAt, residueTally } from './model'
import type { NeedsHumanEntry } from './model'
import type { FleetLane, FleetTask, FleetView, OthersView } from './fleet'
import { actionable, cardKey } from './decidebatch'
import { consoleBarStrip, consoleStrip } from './consoletabs'
import type { ConsoleNav, ConsoleTab } from './consoletabs'
import { cardTitleOf } from './cardtitle'
import { cleanTargets, NO_DECIDE, bandAsks, bandIsDecide, bandIsQuiet, bandIsStalled, bandIsWaiting, DEFAULT_PANE_COLS, NOT_WIRED_ID, PANE_TABS, QUOTA_KEYS, RECENT_EXPANDED_LINES, SECTION, TODO_TOOLS_ID, agoText, attentionReason, bgLabel, collapsedPrompt, commonDirOf, DECIDE_UNDO_MS, decideDialog, decideFixing, decideHeld, decideJobLocks, decideLine, decideOpen, decidePick, decideResendable, isStepCard, recommendedIndex, elapsedFrom, exitCodeOf, hygieneChip, oneLine, runAgedOut, runEndedMs, runSubject, slotUnit, staleSuffix, tabLabel, truncateToWidth, verdictOf, vetoStep, walkSegs, wrapLines } from './model'
import { phaseOf } from './decidephase'
import { pickKeys } from './v74/contract'
import type { AccountSnap, BandView, CodeReviewView, DecideJob, LiveDecision, LivePaneRow, LiveSnapshot, PaneCtx, PaneLine, PaneTab, PlanReviewView, QuotaWindow, RecentGroup, ReviewSeat, Seg, SpendView, VerdictKind } from './model'
import type { Ctx as UiCtx, Column as UiColumn, FactId, FmtKind, Frag, LineKind, RunSubject, SegRole, Stated, TableListRow as UiTableListRow } from './ui'

// ================= Now =================
const KEY_IDS = { stage: 'label.stage', unit: 'label.unit', progress: 'label.progress', phase: 'label.phase' } as const

// P4: the 現況 tab and the global header, built from ui.ts components only (design plan §2.1-§2.3, §5.1). The section order, ids and defaults come from SECTION_ORDER /
// SECTION_DEFAULTS. A summary row is a projection of another tab's fact (a `kv` with `goto`); the tab's own facts are 要你處理, 位置, 背景工作, 任務 and 最近對話.
const nowId = (key: string): string => 'sec:now.' + key
const uiCtxOf = (ctx: PaneCtx): UiCtx => ({ t: ctx.t, cols: ctx.cols, ...(ctx.expanded === undefined ? {} : { expanded: ctx.expanded }) })
const nowMsOf = (snap: LiveSnapshot): number => (typeof snap.detail.now_ms === 'number' && Number.isFinite(snap.detail.now_ms) ? snap.detail.now_ms : 0)
const dotFrag = (): Frag => ui.val(' · ', { tone: 'dim' })
const isFolded = (ctx: PaneCtx, id: string): boolean => ctx.folded?.has(id) === true

// a foldable section: the header (its chip needs a fact), then the body while it is open
function nowSection(u: UiCtx, ctx: PaneCtx, key: string, title: string, body: readonly PaneLine[], o: { right?: Frag; fact?: FactId; defaultFolded?: boolean } = {}): PaneLine[] {
  const id = nowId(key)
  const open = U.sectionOpen(ctx.folded, id, o.defaultFolded === true)
  const head = ui.header(u, title, { id, open }, o.right === undefined ? {} : { right: o.right, fact: o.fact })
  return open ? [head, ...body] : [head]
}

// ---- the global header (§2.2): drawn by pane.tsx above every tab, never by a tab builder ----
export function headerLines(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const b = snap.band
  if (b === null) return [ui.stateText(snap.header, 'header.verdict'), ui.blank()] // a non-ok snapshot: the state text, nothing invented around it
  const t = ctx.t
  const u = uiCtxOf(ctx)
  const sp = snap.detail.spend
  const ctxFigure = snap.metrics === undefined ? '—' : snap.metrics.ctx
  const metrics: Frag[] = [
    ui.headerProjection('spend.session', sp === null ? '$—' : sp.session, t('header.session')),
    ui.headerProjection('spend.local_today', sp === null ? '$—' : sp.host_all, t('header.host')),
    ui.val(t('header.ctx') + ' ' + ctxFigure, { fmt: 'pct', fact: 'header.verdict' }),
  ]
  const verdict = ui.stateOf('verdict', b.kind.toUpperCase())
  const lines = ui.verdictHeader(u, { state: verdict, word: b.verdict, project: snap.detail.project ?? b.project, elapsed: b.elapsed === '—' ? '' : t('now.since', { e: b.elapsed }), metrics })
  return wrapLines([...lines, ...(!snap.watcher_note ? [] : [ui.stateText(snap.watcher_note, 'header.verdict')]), ui.blank()], ctx.cols)
}

// ---- the overflow hint (live-pane height, coordinator ruling 2026-10-14): pane.tsx's own scroll state, not a fact of the session. While the window sits at the top
// (`scroll.offset === 0`) over a tree taller than `scroll.bodyRows`, the header's last metrics line ends with `↓ N more rows below`; once the person scrolls the header
// has left the window and the hint is gone. N = tree rows - bodyRows, the tree being the tab strip (its wrapped rows + the rule), the header, the body and a Link row: every
// PaneLine is one drawn row (wrapLine already broke what was wider than the pane). A strip that wraps is the one height this file cannot be sure of, so then the hint says
// "more" without a number. A header line too narrow for the hint drops it: the spend segments are never squeezed or cut.
export type ScrollView = { offset: number; bodyRows: number }
// ---- tab attention: which tab holds something for the owner, visible without opening it. The tab NAME is drawn warning bold (no symbol): 待決 while a question is open, 殘留 while
// residue needs a person or the plugin load source is wrong (the 外掛來源 row shows ⏶), 審查 while QC is owed. Dispatch is not marked: a running dispatch needs nobody. No number in this variant. ----
export type TabNeed = Record<string, never>
// what the owner has to judge (residueTally): the one number behind the tab name, the 現況 row, its summary and the band's ⚑N; the cleanable entries are not counted
const judgeCountOf = (snap: LiveSnapshot): number => (snap.detail.residue === null ? 0 : residueTally(snap.detail.residue).judgeCount)
export function tabNeeds(snap: LiveSnapshot): Partial<Record<PaneTab, TabNeed>> {
  const out: Partial<Record<PaneTab, TabNeed>> = {}
  if (snap.detail.qc !== null && ui.isNeedYou(ui.stateOf('qc', snap.detail.qc.state))) out.review = {}
  if (judgeCountOf(snap) > 0 || (snap.detail.load_source !== null && ui.isNeedYou(sourceStateOf(snap.detail.load_source)))) out.hygiene = {}
  if (snap.pending.length > 0) out.decide = {}
  return out
}
// con: the operator-console mode (consoletabs.ts): the five console tabs and their badges replace the pane tabs; null (every session without .claude/console.json) draws the tabs below, unchanged
export function stripOf(snap: LiveSnapshot | null, ctx: PaneCtx, tab: PaneTab, hasButton: boolean, con: ConsoleNav | null = null): ui.Strip<PaneTab | ConsoleTab> {
  if (con !== null) return consoleStrip(uiCtxOf(ctx), con, hasButton)
  const needs = snap === null ? {} : tabNeeds(snap)
  return ui.strip(uiCtxOf(ctx), tab, PANE_TABS.map(id => { const n = needs[id]; return { id, label: tabLabel(id, ctx.t), ...(n === undefined ? {} : { need: true }) } }), hasButton)
}
// ---- the band's own tab row (layout E1): the first four pane tabs, the band's own 用量 tab and, when a mod below draws one, a forge tab, right-aligned on the band's row. The labels and their weights are
// ui.strip()'s (` name ` per tab, one space after each); the rule under an open tab is built from the SAME widths (ui.tabRule), so the `━` stands exactly under the label by construction. ----
export type BarTabId = 'now' | 'decide' | 'dispatch' | 'review' | 'usage' | 'forge'
export const BAND_PAGE_TABS = ['now', 'decide', 'fleet', 'quota', 'dispatch', 'review', 'spend', 'hygiene'] as const
export type BandPageId = (typeof BAND_PAGE_TABS)[number]
// 'usage' is the band's own tab (the token table of forge-stats, drawn in the O4 shell); it is no pane tab: where the shell is not drawn its open button opens the pane's 花費 tab
export const BAR_PANE_TABS = ['now', 'decide', 'dispatch', 'review', 'usage'] as const
export type BarTab = { id: BarTabId | ConsoleTab | BandPageId; label: Seg; width: number; start: number } // start counts from the row's first tab
export type BarStrip = { tabs: BarTab[]; width: number } // width counts the space after each tab
// forge: the forge tab's text (one string the mod below drew), or null for no forge tab
// usage: false leaves the 用量 tab out (the band has no room for it; a dim `›` ends the row instead, see usageTabFits; forgeTab is the forge tab's text, the caller's glyph)
// con: the operator-console mode (consoletabs.ts), with the band's width: the console tabs take the room the indicator leaves (BAND_MIN_COLS); null = the tabs below, unchanged
export function barStrip(snap: LiveSnapshot | null, t: T, active: BarTabId | ConsoleTab | null, forge: string | null, usage = true, con: (ConsoleNav & { cols: number }) | null = null): BarStrip {
  if (con !== null) return consoleBarStrip(con, t, con.cols, con.cols - BAND_MIN_COLS - 1, forge)
  const needs = snap === null ? {} : tabNeeds(snap)
  const list = BAR_PANE_TABS.filter(id => usage || id !== 'usage').map(id => ({ id: id as BarTabId, label: t('tab.' + id), ...((needs as Record<string, TabNeed | undefined>)[id] === undefined ? {} : { need: true }) }))
  const built = ui.strip<BarTabId>({ t, cols: 100000 }, active as BarTabId | null, forge === null ? list : [...list, { id: 'forge' as const, label: forge }], false)
  const tabs: BarTab[] = []
  let x = 0
  for (const b of built.tabs) {
    const width = displayWidth(b.label.text)
    tabs.push({ id: b.id, label: b.label, width, start: x })
    x += width + 1
  }
  return { tabs, width: x }
}
// Console band row 2 when the pane is closed: the new page names 1-8 (same names as the pane strip, without digits), shortening to first character only when narrow.
export function pageBarStrip(snap: LiveSnapshot | null, t: T, columns: number, active: BarTabId | ConsoleTab | BandPageId | null, forge: string | null, con: ConsoleSnapshot | null = null, numbered = true): BarStrip {
  const needs = snap === null ? {} : tabNeeds(snap)
  const noPendingSrc = pendingSourceMissing({ live: snap, console: con })
  const pending = decisionCount({ live: snap, console: con })
  // M6: the fleet count marks only failed / stuck lines with ✗; idle lines are counted apart with ⊘ (an idle line is not an error)
  const fleetCounts = con === null ? { failed: 0, stuck: 0, running: 0, waiting: 0, normal: 0 } : consoleFleetCounts(con, t)
  // M6: 額度 carries the same pool counts the quota page draws: red ✗, unknown ?, yellow ⏶ (a closed band must not read as all-clear)
  const pools = normalizedPools(con)
  const verdicts = pools === null ? [] : rankPools(pools, con?.generated_at_ms ?? 0, t)
  const qRed = verdicts.filter(v => v.role === 'broken' && !isUnknownPool(v)).length
  const qUnk = verdicts.filter(v => isUnknownPool(v)).length
  const qWarn = verdicts.filter(v => v.role === ROLE_WARNING && !isUnknownPool(v)).length
  const G = {
    failed: ui.glyphOf(ui.stateOf('console', 'FAILED')), stalled: ui.glyphOf(ui.stateOf('console', 'STALLED')),
    running: ui.glyphOf(ui.stateOf('console', 'RUNNING')), waiting: ui.glyphOf(ui.stateOf('console', 'WAITING')), normal: ui.glyphOf(ui.stateOf('console', 'PENDING')),
    unknown: ui.glyphOf(ui.stateOf('qc', 'UNKNOWN')), need_you: ui.glyphOf(ui.stateOf('console', 'NEED_YOU')),
  }
  const marks = (name: string, parts: [string, number][]): string => {
    const p = parts.filter(([, n]) => n > 0)
    return p.length === 0 ? name : name + '(' + p.map(([g, n]) => g + n).join(' ') + ')'
  }
  const first = (s: string): string => [...s][0] ?? s
  const build = (short: boolean): BarStrip => {
    const list = BAND_PAGE_TABS.map(id => {
      const full = t('tab.' + id)
      const name = short ? first(full) : full
      const label = id === 'fleet' ? marks(name, [[G.failed, fleetCounts.failed], [G.stalled, fleetCounts.stuck], [G.running, fleetCounts.running], [G.waiting, fleetCounts.waiting], [G.normal, fleetCounts.normal]])
        : id === 'quota' ? marks(name, [[G.failed, qRed], [G.unknown, qUnk], [G.need_you, qWarn]])
          : ui.tabCountLabel(name, id === 'decide' ? (noPendingSrc ? null : pending) : 0, false)
      return { id: id as BandPageId | 'forge', label, ...((needs as Record<string, TabNeed | undefined>)[id] === undefined ? {} : { need: true }) }
    })
    // M6: the closed band lists every pane page the pane strip has: 9 寵物 and 0 鍛 too (the forge label is the mod's own when one is drawn)
    const pet = { id: 'pet' as BandPageId | 'forge', label: short ? first(t('tab.pet')) : t('tab.pet') }
    const act = active === 'forge' ? ('forge' as const) : null
    const built = ui.strip<BandPageId | 'forge'>({ t, cols: 100000 }, act, [...list, pet, { id: 'forge' as const, label: forge ?? t('tab.forge_band') }], false)
    const tabs: BarTab[] = []
    let x = 0
    for (const b of built.tabs) {
      const label = short ? { ...b.label, text: b.label.text.trim() } : b.label
      const pageLabel = numbered && columns >= 80 ? { ...label, text: PAGE_KEYS[b.id] + ' ' + label.text.trim() } : label
      const numberedWidth = displayWidth(pageLabel.text)
      tabs.push({ id: b.id, label: pageLabel, width: numberedWidth, start: x })
      x += numberedWidth + 1
    }
    return { tabs, width: x }
  }
  const full = build(false)
  return full.width <= columns ? full : build(true)
}
// The forge tab's label room: the narrowest worth asking for, and the cells the indicator keeps at least (register.ts reads both).
export const FORGE_LABEL_MIN = 5
export const BAND_MIN_COLS = 30
// The 用量 tab is the band's fifth tab and takes its cells off the forge label's room, so it is drawn only where the strip WITH it still leaves the speed label its smallest form (`ϟ 999 tok/s`, 11 cells;
// the indicator at its narrowest, the `│ ` and the gap: the 1 + 2 of register.ts). Narrower, the strip is the four tabs (and forge) it was before the 用量 tab, so the speed label, the speed view and the
// recent table appear at the same widths as then, and the 用量 tab never makes the forge tab vanish by appearing.
export const USAGE_LABEL_ROOM = 11
export const usageTabFits = (columns: number, t: T, forgeTab: string): boolean => columns - BAND_MIN_COLS - barStrip(null, t, null, forgeTab).width - 3 >= USAGE_LABEL_ROOM
// Pure fit check. petLabelWidth is displayWidth(label) + 1 for the pet tab (the golden passes the cat emoji label). Not called by barStrip; BAR_PANE_TABS has no pet. L7: this file does not name the glyph table.
export function petTabFits(columns: number, t: T, forgeTab: string, petLabelWidth: number): boolean {
  return columns - BAND_MIN_COLS - barStrip(null, t, null, forgeTab).width - petLabelWidth - 3 >= USAGE_LABEL_ROOM
}
export const barRule = (strip: BarStrip, columns: number, tabsAt: number, active: BarTabId | ConsoleTab | null): Seg[] => ui.tabRule(strip.tabs, columns, tabsAt, active)
export const stripRows = (snap: LiveSnapshot, ctx: PaneCtx, tab: PaneTab, hasButton: boolean): { rows: number; exact: boolean } => { const s = stripOf(snap, ctx, tab, hasButton); return { rows: s.rows, exact: s.exact } }
// every line is one drawn row: pane.tsx draws a blank line as a one-cell Text (an empty Text would take no row)
export const treeRowCount = (strip: number, head: readonly PaneLine[], body: readonly PaneLine[], extra: number): number => strip + head.length + body.length + extra
export function withOverflowHint(head: PaneLine[], ctx: PaneCtx, scroll: ScrollView | null | undefined, treeRows: number, exact: boolean): PaneLine[] {
  if (scroll === null || scroll === undefined || scroll.offset !== 0 || treeRows <= scroll.bodyRows) return head
  let at = -1
  head.forEach((l, i) => { if (l.text !== '') at = i })
  if (at < 0) return head
  const line = ui.overflowHint(uiCtxOf(ctx), head[at], exact ? ctx.t('pane.overflow', { n: treeRows - scroll.bodyRows }) : ctx.t('pane.overflow_more')) // null = no room: the hint goes first, the spend figures are neither squeezed nor cut
  if (line === null) return head
  const out = head.slice()
  out[at] = line
  return out
}

// ---- 要你處理: the verdict's reason first when it asks something of the owner, then the open decision, the attention ask and the residue the owner has to act on ----
function attentionPart(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const b = snap.band as BandView
  const nowMs = nowMsOf(snap)
  const pending = snap.pending
  const d = pending.length > 0 ? pending[0] : null // every open question is drawn in full on the 待決 tab; this section keeps one row that points there
  const a = snap.sections.attention
  const needYou = ui.stateOf('verdict', 'DECIDE')
  const entries: { s: Stated, make: (bare: boolean) => PaneLine, children: readonly PaneLine[] }[] = []
  const put = (s: Stated, make: (bare: boolean) => PaneLine, children: readonly PaneLine[] = []): void => { entries.push({ s, make, children }) } // bare = the item's state is the chip's: the chip already says the word, so the row keeps only the glyph
  const asks = bandAsks(b)
  if (asks && !(bandIsDecide(b) && (d !== null || a !== null))) { // a decision question or an attention ask IS the reason of a 要你決定 verdict; do not say it twice
    const s = bandIsStalled(b) ? ui.stateOf('verdict', 'STALLED') : bandIsWaiting(b) ? ui.stateOf('attention', { source: null }) : needYou
    put(s, bare => ui.item(u, s, b.why, undefined, { fact: 'now.attention', word: !bare }))
  }
  if (d !== null) { // one row that points at 待決, where every question is drawn whole with its options; the number of questions is the row's text, the tab's name its press target
    put(needYou, bare => ui.item(u, needYou, t('now.pending_sum', { n: pending.length }), undefined, { fact: 'decide.cards', word: !bare, goto: 'decide' }))
  }
  const aw = snap.awaiting ?? []
  if (aw.length > 0) { // answered, but one step is left for the owner himself: a different row from 待決 (no press target; the step, not a question)
    const step = (aw[0].awaiting_operator ?? aw[0].question) + (aw.length > 1 ? ' (+' + (aw.length - 1) + ')' : '')
    // the row names the first card's step only; every card is listed under it with its id, whole (wrapped, never cut), so none hides behind "(+N)"
    const each = aw.flatMap(x => ui.detail(u, (x.id ?? '?') + '  ' + x.question + (x.awaiting_operator == null ? '' : ' -> ' + x.awaiting_operator), { attached: true, fact: 'now.attention' }))
    put(needYou, bare => ui.item(u, needYou, t('now.awaiting_op', { n: aw.length, step }), undefined, { fact: 'now.attention', word: !bare }), each)
  }
  const pd = snap.dispatching ?? []
  if (pd.length > 0) { // answered, but the caller has not confirmed the dispatch yet: its own row (not a question, no press target)
    const ids = pd.slice(0, 2).map(x => x.id ?? '?').join(', ') + (pd.length > 2 ? ' (+' + (pd.length - 2) + ')' : '')
    put(needYou, bare => ui.item(u, needYou, t('now.pending_dispatch', { n: pd.length, ids }), undefined, { fact: 'now.attention', word: !bare }))
  }
  if (a !== null) put(needYou, bare => ui.item(u, needYou, attentionReason(a, nowMs, t), undefined, { fact: 'now.attention', word: !bare }))
  const wt = judgeCountOf(snap)
  if (wt > 0) put(needYou, bare => ui.item(u, needYou, t('now.residue', { n: wt }), undefined, { fact: 'now.attention', word: !bare, goto: 'hygiene' })) // an attention row of this tab that points at 殘留; the one residue.groups line is the summary kv
  if (entries.length === 0) return nowSection(u, ctx, 'attention', t('now.needs_you'), [ui.empty(t('now.nothing_waits'), 'now.attention')])
  const chip = ui.worst(entries.map(e => e.s))
  const lines = entries.flatMap(e => [e.make(e.s.id === chip.id), ...e.children])
  return nowSection(u, ctx, 'attention', t('now.needs_you'), lines, { right: ui.countChip(u, chip, entries.length, 'now.attention'), fact: 'now.attention' })
}

// ---- 位置: the walk, stage, unit, progress and phase; the reason is the first row when the verdict asks nothing of the owner ----
function positionPart(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const b = snap.band as BandView
  const d = snap.detail
  const m = d.marker
  const F = 'now.position' as const
  const body: PaneLine[] = []
  if (bandIsQuiet(b)) body.push(ui.kv(u, t('label.reason'), [ui.val(b.why, { role: 'prose' })], { fact: F }))
  if (snap.sections.attentionNotWired) body.push(ui.kv(u, t('label.waiting'), [ui.absent(t(NOT_WIRED_ID))], { fact: F }))
  const head = m === null ? '' : [m.size === null ? null : m.size + (m.urgent ? '!' : ''), m.level].filter((x): x is string => x !== null).join('·')
  const noStage = m === null || m.stage === null
  const noUnit = m === null || m.unit === null || slotUnit(m, t) === null
  if (m !== null && m.stage !== null && d.stage !== null && walkSegs(d.stage, m.stage) !== null) {
    const labels = d.stage.walk.map(id => { const key = 'stage.' + id; const text = t(key); return text === key ? id : text })
    const at = d.stage.walk.indexOf(m.stage)
    body.push(...ui.walkChart(u, head, labels, at, F))
  }
  if (noStage && noUnit) body.push(ui.empty(t('nodata.stage_unit'), F))
  else {
    if (m === null || m.stage === null) body.push(ui.kv(u, t(KEY_IDS.stage), [ui.absent(t('nodata.stage'))], { fact: F }))
    else {
      const age = m.stage_set_at_ms === null ? '—' : elapsedFrom(m.stage_set_at_ms, d.now_ms ?? 0)
      body.push(ui.kv(u, t(KEY_IDS.stage), [ui.val(m.stage, { here: true }), ...(age === '—' ? [] : [ui.val(' · ' + t('now.in_stage', { e: age }), { tone: 'dim', fmt: 'dur' })]), ...(head === '' ? [] : [ui.val(' · ' + head, { tone: 'dim', fmt: 'id' })])], { fact: F }))
    }
    if (m === null || m.unit === null || slotUnit(m, t) === null) body.push(ui.kv(u, t(KEY_IDS.unit), [ui.absent(t('nodata.unit'))], { fact: F }))
    else {
      const { index, total } = m.unit
      const k = Math.min(Math.max(index, 1), total)
      const cells = Math.min(total, 10)
      const on = total > 10 ? Math.max(1, Math.min(10, Math.ceil((k * 10) / total))) : k
      const extra = (m.unit.label === '' ? '' : ' ' + m.unit.label) + ' (' + m.unit.kind + ')' + (m.review_families.length > 0 ? ' · ' + t('now.families', { n: m.review_families.length }) : '')
      body.push(ui.kv(u, t(KEY_IDS.unit), [ui.stepBar(cells, on, { here: true }), ui.fmtd('count', ' ' + index + '/' + total), ui.val(extra, { role: 'prose', tone: 'dim' })], { fact: F }))
    }
  }
  body.push(ui.kv(u, t(KEY_IDS.progress), [ui.val(b.progress, { role: 'prose' }), ...(b.progressDim ? [dotFrag(), ui.val(t('progress.no_total'), { role: 'prose', tone: 'dim' })] : [])], { fact: F }))
  if (!ui.hasStageArrow(b.phase)) body.push(ui.kv(u, t(KEY_IDS.phase), [ui.val(b.phase, { role: 'prose' })], { fact: F }))
  return nowSection(u, ctx, 'where', t('now.where'), body.map(l => (l.fact === undefined ? l : ui.ownerRow('now', l.fact, l))))
}

// ---- 各分頁: one projection row per other tab (§2.3), each a `kv` with `goto` and its own fact ----
// the code-review round as the review tab and this tab's one review row both read it (§3.3), so the two cannot disagree
function codeRound(c: CodeReviewView, snap: LiveSnapshot): { age: number | null; stale: boolean; states: Stated[]; round: Stated; findings: number; unknown: number } {
  const age = ageMsOf(snap.detail.now_ms, c.at)
  const stale = !c.converged && age !== null && U.isStale('codeReview', age) // F4
  const states = c.seats.map(s => U.stateOf('seat', seatSubject('code', s)))
  const round = U.stateOf('round', { stale, converged: c.converged, seats: states })
  return { age, stale, states, round, findings: states.filter(ui.isFindings).length, unknown: states.filter(ui.isUnknown).length }
}

// 審查 ›, the one pointer row 現況 and 派工 both draw: the code-review round only (§2.6), its state, the round id and how many seats have findings
function reviewPointer(u: UiCtx, snap: LiveSnapshot): PaneLine {
  const t = u.t
  const c = snap.review?.code ?? null // a dispatch-only snapshot may carry no review at all
  if (c === null) return ui.kv(u, t('tab.review'), [ui.absent(t('nodata.review'))], { fact: 'review.round', goto: 'review' })
  const r = codeRound(c, snap)
  const parts: Frag[] = [ui.stateLead(u, r.round), ui.val('  '), ui.val(t('review.code'), { role: 'prose' }), ui.val(' '), ui.fmtd('id', c.generation === null ? 'R—' : 'R' + c.generation)]
  if (r.findings > 0) parts.push(dotFrag(), ui.fmtd('count', t('now.sum_review_fix', { n: r.findings })))
  return ui.kv(u, t('tab.review'), parts, { fact: 'review.round', goto: 'review' })
}

function limitWins(t: T, s: SpendView | null, quota: readonly QuotaWindow[], nowMs: number | null): LimitWin[] {
  const wins: LimitWin[] = []
  if (s !== null && s.brain !== null && s.cap !== null) {
    wins.push({ key: t('label.brain_today'), value: s.brain, cap: s.cap, fact: 'usage.brain', amount: ui.cat(ui.fmtd('money', ui.money(s.brain)), ui.val(' / ', { role: 'prose', tone: 'dim' }), ui.fmtd('money', ui.money(s.cap))) })
  }
  for (const w of quota) {
    const k = QUOTA_KEYS[w.kind]
    const fact: FactId = w.kind === 'five_hour' ? 'usage.window5h' : w.kind === 'seven_day' ? 'usage.window7d' : 'usage.window_other'
    wins.push({ key: k === undefined ? bgLabel(w.kind.replace(/_/g, ' ')) : t(k), value: w.pct, cap: 100, fact, ...(w.resetsAtMs === null || nowMs === null || w.resetsAtMs <= nowMs ? {} : { resetMs: w.resetsAtMs - nowMs }) })
  }
  return wins
}

function tabsPart(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const d = snap.detail
  const nowMs = nowMsOf(snap)
  const body: PaneLine[] = []
  // 派工 ›
  {
    const rows = snap.rows
    if (rows === null) body.push(ui.kv(u, t('tab.dispatch'), [ui.absent(t('nodata.prefix', { what: t('nodata.runs') }))], { fact: 'dispatch.counts', goto: 'dispatch' }))
    else if (rows.length === 0) body.push(ui.kv(u, t('tab.dispatch'), [ui.absent(t('dispatch.no_runs'))], { fact: 'dispatch.counts', goto: 'dispatch' }))
    else {
      const st = ui.worst(rows.map(r => ui.stateOf('run', runSubject(r))))
      const live = d.counts === null ? rows.filter(r => !r.ended && r.fresh).length : d.counts.confirmed_live
      const parts: Frag[] = [ui.stateLead(u, st), ui.val('  '), ui.fmtd('count', t('now.sum_runs', { n: rows.length })), dotFrag(), ui.fmtd('count', live > 0 ? t('now.running', { n: live }) : t('now.sum_idle'))]
      if (d.stalled > 0) parts.push(dotFrag(), ui.fmtd('count', t('now.stalled', { n: d.stalled })))
      const ended = rows.map(runEndedMs).filter((x): x is number => x !== null)
      if (ctx.cols >= 100 && ended.length > 0 && nowMs > 0) parts.push(dotFrag(), ui.fmtd('ago', t('now.sum_last_end', { age: ui.dur(Math.max(0, nowMs - Math.max(...ended))) })))
      body.push(ui.kv(u, t('tab.dispatch'), parts, { fact: 'dispatch.counts', goto: 'dispatch' }))
    }
  }
  body.push(reviewPointer(u, snap)) // 審查 ›
  // 用量 ›: the most-used of the brain cap, 5 h and 7 d (one fact, `usage.limit_max`)
  {
    const wins = limitWins(t, d.spend, snap.account === undefined ? [] : snap.account.quota, d.now_ms)
    if (wins.length === 0) body.push(ui.kv(u, t('tab.spend'), [ui.absent(t('nodata.prefix', { what: t(d.spend === null ? 'nodata.spend' : 'nodata.brain') }))], { fact: 'usage.limit_max', goto: 'spend' }))
    else {
      const top = wins.reduce((a, w) => ((w.cap > 0 ? w.value / w.cap : 0) > (a.cap > 0 ? a.value / a.cap : 0) ? w : a))
      body.push(ui.meter(u, t('tab.spend'), top.value, top.cap, { cells: 10, amount: top.amount ?? ui.val(top.key, { role: 'prose', tone: 'dim' }), fact: 'usage.limit_max', goto: 'spend' }))
    }
  }
  // 殘留 ›
  {
    const rs = d.residue
    if (rs === null) body.push(ui.kv(u, t('tab.hygiene'), [ui.absent(t('nodata.prefix', { what: t('nodata.residue') }))], { fact: 'residue.groups', goto: 'hygiene' }))
    else {
      const tl = residueTally(rs)
      if (tl.judgeCount === 0 && tl.cleanCount === 0) body.push(ui.kv(u, t('tab.hygiene'), [ui.stateLead(u, ui.worst([])), ui.val('  '), ui.val(t('now.sum_no_residue'), { role: 'prose' })], { fact: 'residue.groups', goto: 'hygiene' }))
      else {
        const bits: Frag[] = []
        if (tl.judgeCount > 0) bits.push(ui.fmtd('count', t('now.sum_residue_judge', { n: tl.judgeCount })))
        if (tl.cleanCount > 0) bits.push(ui.fmtd('count', t('now.sum_residue_clean', { n: tl.cleanCount })))
        const parts: Frag[] = [ui.stateLead(u, tl.judgeCount > 0 ? ui.stateOf('residueGroup', 'dirty') : ui.worst([])), ui.val('  ')]
        bits.forEach((x, i) => parts.push(...(i > 0 ? [dotFrag()] : []), x))
        if (rs.needs_human_bytes !== null) parts.push(dotFrag(), ui.fmtd('size', ui.size(rs.needs_human_bytes)))
        if (tl.cleanCount > 0) {
          const used = ui.KEY_W + displayWidth(parts.flatMap(f => f.segs.map(s => s.text)).join(''))
          const when = measuredAt(t, rs.at, ctx.cols - 1 - used - 3)
          if (when !== '') parts.push(dotFrag(), ui.val(when, { role: 'prose', tone: 'dim' }))
        }
        body.push(ui.kv(u, t('tab.hygiene'), parts, { fact: 'residue.groups', goto: 'hygiene' }))
      }
    }
  }
  return nowSection(u, ctx, 'tabs', t('now.tabs'), body.map(l => ui.projection('now', l.fact as FactId, l)))
}

// ---- 背景工作: live rows first; the ended and the quiet ones sit behind one `▸ N 項已結束` toggle (F1, X0, X1) ----
const ACTIVITY_KEYS = { shell: 'label.bg_shell', monitor: 'label.bg_monitor', agent: 'label.bg_agent' } as const

function backgroundPart(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const nowMs = nowMsOf(snap)
  const live: U.RowSpec[] = []
  const gone: U.RowSpec[] = []
  ;(snap.activity ?? []).forEach((it, i) => {
    const state = ui.stateOf('background', { exit: exitCodeOf(it.tail), quietMs: it.quietMs ?? 0 }) // an item with no output file has no clock: it counts as live
    const key = 'bg:' + i + ':' + it.label.slice(0, 24)
    const showQuiet = (ui.isRunning(state) || ui.isStopped(state)) && it.quietMs !== null
    const meta: ui.MetaPart[] = [t(ACTIVITY_KEYS[it.kind]), ...(it.detail === null ? [] : [it.detail]), ...(showQuiet ? [{ text: t('bg.quiet', { age: ui.dur(it.quietMs as number) }), fmt: 'ago' as const }] : [])]
    const spec: U.RowSpec = {
      group: key, ts: nowMs - (it.quietMs ?? 0) + i / 1000, state, fact: 'now.background', body: it.label, meta,
      ...(it.tail === null ? {} : { toggle: key, children: ui.detail(u, it.tail, { attached: true, ...(it.output == null ? {} : { press: ui.showPress(it.output, 'end') }) }) }),
    }
    ;(ui.isRunning(state) ? live : gone).push(spec)
  })
  const body: PaneLine[] = live.length === 0 ? [ui.empty(t('bg.none'), 'now.background')] : ui.list(u, 'now.background', t('bg.noun_live'), live)
  if (gone.length > 0) {
    const open = u.expanded?.has('more:now.background.ended') === true
    body.push(ui.more(u, gone.length, t('bg.noun_ended'), 'more:now.background.ended', open, true))
    if (open) body.push(...ui.list(u, 'now.background.gone', t('bg.noun_live'), gone))
  }
  return nowSection(u, ctx, 'background', t('now.background'), body)
}

// ---- 任務: the unfinished ones; the finished ones sit behind one `▸ N 項已完成` toggle ----
function tasksPart(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const tk = snap.sections.tasks
  if (tk === null) {
    const note = snap.sections.tasksNote
    if (note === null) return []
    return nowSection(u, ctx, 'tasks', t('now.tasks'), [ui.empty(note === 'todo_hint' ? t(TODO_TOOLS_ID) : t('tasks.not_wired', { nw: t(NOT_WIRED_ID) }), 'now.tasks')])
  }
  const chip = ui.fmtd('count', tk.completed + '/' + tk.total, 'now.tasks')
  if (tk.total === 0) return nowSection(u, ctx, 'tasks', t('now.tasks'), [ui.empty(t('tasks.none'), 'now.tasks')], { right: chip, fact: 'now.tasks' })
  const spec = (r: { subject: string; status: string }, i: number): U.RowSpec => ({ group: 'task:' + i, ts: i, state: ui.stateOf('task', r.status), fact: 'now.tasks', body: r.subject })
  const rows = tk.rows.map((r, i) => ({ r, i }))
  const open = rows.filter(x => x.r.status !== 'completed').sort((a, b) => Number(b.r.status === 'in_progress') - Number(a.r.status === 'in_progress') || a.i - b.i).map(x => spec(x.r, x.i))
  const done = rows.filter(x => x.r.status === 'completed').map(x => spec(x.r, x.i))
  const body: PaneLine[] = open.length === 0 ? [ui.empty(t('tasks.all_done'), 'now.tasks')] : ui.list(u, 'now.tasks', t('tasks.noun_open'), open, { keepOrder: true })
  if (tk.completed > 0) {
    const shown = u.expanded?.has('more:now.tasks.done') === true
    body.push(ui.more(u, tk.completed, t('tasks.noun_done'), 'more:now.tasks.done', shown, true))
    if (shown) body.push(...ui.list(u, 'now.tasks.shown', t('tasks.noun_done'), done, { keepOrder: true }))
  }
  return nowSection(u, ctx, 'tasks', t('now.tasks'), body, { right: chip, fact: 'now.tasks' })
}

function nowLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  if (snap.band === null) return [] // a non-ok snapshot: the header line is the state text, there is no body
  const u = uiCtxOf(ctx)
  return U.sections('now', {
    attention: attentionPart(u, ctx, snap),
    where: positionPart(u, ctx, snap),
    tabs: tabsPart(u, ctx, snap),
    background: backgroundPart(u, ctx, snap),
    tasks: tasksPart(u, ctx, snap),
    recent: snap.recent === undefined ? [] : recentLines(snap.recent, ctx),
  })
}
// The notice of a frozen send another seat's answer beat: the card, that answer, and the owner's own answer that did not go out (undokey1224 必修1).
export const takenText = (j: DecideJob, t: T): string => {
  if (j.winner === undefined || j.winner === '') return t('decide.job.taken_unknown', { title: j.title })
  const title = t('decide.answered_title', { title: j.title })
  const own = 'option' in j.answer ? j.card.options.findIndex(o => o.label === j.answer.option) : -1
  return own >= 0 ? t('decide.answered_first', { answer: j.winner, pick: pickKeys(j.card.options)[own] || String(own + 1), title }) : t('decide.answered_first_note', { answer: j.winner, title })
}
// ================= Decide (待決) =================
// The owner's open questions under one section header (`▾ 待你回答  3 ───`), one card each. A card is the question (bold, wraps, never repeated), then rows in the pane's key/value
// grammar (key at column 2, value at column 12): 背景 (why it is asked) → 卡住 (what stalls) → 選項 (Buttons; the recommended one starred, the picked one bold) → 建議
// (the recommendation and its reason, no star) → 補充 (the note field). A row with nothing to say is not drawn. A blank line separates cards. Under the cards one Button sends every
// answered question as a single prompt (register.ts) and says where the answers go. A phone has no text field, so a question without options says to answer in the conversation.
function decideCards(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const F = 'decide.cards' as const
  const id0 = 'sec:decide.cards'
  const dv = ctx.decide ?? { ...NO_DECIDE, inputs: false }
  const decisionPending = snap.pending.filter(d => !isStepCard(d))
  const list = dv.batch === undefined ? decisionPending : actionable(decisionPending, dv.batch, dv)
  const open0 = U.sectionOpen(ctx.folded, id0)
  const needYou = ui.stateOf('verdict', 'DECIDE')
  // the frozen sends that did not get out (undomin1-1224), drawn from their jobs: visible on this section even when no card is left here
  const notices = (dv.pending ?? []).filter(j => j.stage === 'unsent').sort((a, b) => a.seq - b.seq).map(j => ui.jobNotice(
    j.taken === true
      ? takenText(j, t)
      : t('decide.job.unsent', { title: j.title }),
    F))
  // the resends the send press takes (undomin3-1224): the send button stays live for them even when no card is left in the list
  const again = decideResendable(dv)
  const sendBar = (): PaneLine[] => ui.asBar(ui.actionRow(u, t('decide.submit', { n: again.length, total: again.length }), { fact: F, note: t('decide.submit_note'), press: 'submit' }))
  if (list.length === 0) return [ui.header(u, t('decide.title'), { id: id0, open: open0 }), ...(open0 ? [...notices, ...(again.length > 0 ? sendBar() : []), ui.empty(t('decide.none'), F)] : [])]
  const head = ui.header(u, t('decide.title'), { id: id0, open: open0 }, { right: ui.countChip(u, needYou, list.length, F), fact: F })
  if (!open0) return [head]
  const sentState = ui.stateOf('task', 'PENDING') // a question already sent: not yet closed by the session
  const out: PaneLine[] = [head, ...notices]
  const batch = dv.batch
  const shown: { d: LiveDecision | null; key: string }[] = batch === undefined ? list.map(d => ({ d, key: cardKey(d) })) : batch.order.map(key => ({ d: list.find(x => cardKey(x) === key) ?? null, key }))
  shown.forEach(({ d, key }, i) => {
    const num = batch === undefined ? i + 1 : batch.num[key]
    if (batch !== undefined && batch.ans[key] !== undefined) { // answered: stays in place, greyed (dim theme text only), shows the chosen answer, no Button and no field so it takes no focus
      out.push(...ui.cardTitle(u, ui.stateOf('task', 'PENDING'), num + '. ' + batch.q[key], undefined, { fact: F, sent: true, grey: true }))
      out.push(...ui.cardRow(u, t('decide.k_answer'), batch.ans[key], { fact: F, subtle: true }))
      const was = d ?? batch.card[key]
      if (was !== undefined && was.id !== null && !decideDialog(was) && dv.sent[was.id] !== undefined) out.push(ui.buttonRow(u, t('decide.fix'), { press: 'fix:' + was.id, fact: F })) // sent from here: it can still be corrected
      out.push(ui.blank())
      return
    }
    if (d === null) return
    const id = d.id
    // rule 7: the phase is decidephase's to judge — every state word here (and the locked buttons) reads phaseOf / canSend, never the raw fields
    const phase = id !== null ? phaseOf(id, dv) : 'idle'
    const held = decideHeld(d, dv)
    const fixing = decideFixing(d, dv)
    const sent = id !== null && dv.sent[id] !== undefined && !fixing
    const locked = sent || held || decideJobLocks(dv, id) // no option Button and no field: waiting out its undo window, running, or already registered (the answer cannot change)
    const left = held && id !== null ? Math.max(0, Math.ceil(((dv.hold?.[id] ?? 0) - (dv.now ?? (dv.hold?.[id] ?? 0) - DECIDE_UNDO_MS)) / 1000)) : 0 // the seconds left, the same now clock the undo row and v74.d.held draw
    const meta = held ? t('decide.held', { n: left }) : phase === 'claiming' ? t('v74.d.sending') : sent ? t('decide.sent') : fixing ? t('decide.fixing') : undefined
    out.push(...ui.cardTitle(u, locked ? sentState : needYou, num + '. ' + cardTitleOf(d) + staleSuffix(d, t), meta, { fact: F, sent: locked }))
    if (cardTitleOf(d) !== d.question) out.push(...ui.cardParaRows(u, t('decide.k_question'), ui.cardParas(d.question), { fact: F })) // the heading is the short title: the full question stays on the card
    if (d.background !== null) out.push(...ui.cardParaRows(u, t('decide.k_background'), ui.cardParas(d.background), { fact: F, subtle: true }))
    if (d.blocks !== null) out.push(...ui.cardRow(u, t('decide.k_blocks'), d.blocks, { fact: F }))
    if ((d.attachments?.length ?? 0) > 0) out.push(...ui.cardAttachRows(u, t('decide.k_attach'), d.attachments as string[], { fact: F }))
    const pick = decidePick(d, dv)
    const rec = recommendedIndex(d)
    const dialog = decideDialog(d)
    if (d.options.length > 0) {
      out.push(...ui.choiceRows(u, t('decide.k_options'), d.options.map((o, k) => ({ label: o.label, picked: pick === k, recommended: rec === k, ...(locked || id === null || dialog ? {} : { press: 'pick:' + id + ':' + k }) })), { fact: F, descriptions: d.options.map(o => o.description) })) // every description stays visible
    }
    if (d.recommendation !== null) { // the recommended option's own label when it matches one, else the recommendation as written; the reason goes on the row below it
      const what = rec === null ? d.recommendation : d.options[rec].label
      out.push(...ui.cardRow(u, t('decide.k_advice'), what, { fact: F })) // the option name on the first row, the reason on its own rows below
      if (d.why !== null) out.push(...ui.cardRow(u, '', d.why, { fact: F }))
    }
    if (held && id !== null) {
      out.push(ui.buttonRow(u, t('decide.undo', { n: left }), { press: 'undo:' + id, fact: F }))
    }
    if (sent && id !== null && !dialog) out.push(ui.buttonRow(u, t('decide.fix'), { press: 'fix:' + id, fact: F })) // sent from here, no batch (the band): it can still be corrected
    if (!locked) {
      if (id !== null && dv.inputs && !dialog) out.push(ui.fieldRow(u, t(d.options.length > 0 ? 'decide.note' : 'decide.reply'), { key: 'note:' + id, placeholder: t(d.options.length > 0 ? 'decide.note_ph' : 'decide.reply_ph'), value: dv.notes[id] ?? '', fact: F }))
      else if (dialog) out.push(...ui.detail(u, t('decide.in_dialog'), { fact: F }))
      else if (d.options.length === 0 || id === null) out.push(...ui.detail(u, t('decide.in_chat'), { fact: F }))
    }
    out.push(ui.blank()) // the one body blank (design plan 4, the 待決 exception): cards are told apart by a drawn empty row
  })
  const mine = list.filter(d => d.id !== null && !decideDialog(d)) // a question with no id, or one the asker's dialog answers, cannot be answered from here: it only says so
  const open = mine.filter(d => decideOpen(d, dv))
  // undomin3-1224: the resends the cards above do not cover (a locked card, a card gone from the list) keep the send press alive too
  const answeredIds = open.filter(d => !decideHeld(d, dv) && decideLine(d, dv) !== null).map(d => d.id as string)
  const covered = new Set(answeredIds)
  const resent = again.filter(j => !covered.has(j.id))
  const answered = answeredIds.length + resent.length
  if (mine.length === 0 && resent.length === 0) return out.slice(0, -1) // no send row: drop the blank that closed the last card
  // the send row(s) are tagged `bar`: pane.tsx draws them in the fixed action strip under the scrolling cards (§12.10), not among the cards
  if (open.length === 0 && resent.length === 0) out.push(...ui.asBar(ui.actionRow(u, t('decide.sent_all'), { fact: F })))
  else out.push(...ui.asBar(ui.actionRow(u, t('decide.submit', { n: answered, total: open.length + resent.length }), { fact: F, note: t('decide.submit_note'), ...(answered > 0 ? { press: 'submit' } : {}) })))
  return out
}
// Step cards (`--kind step`) and persistent `給你看` rows (`--kind look`): listed under `要你做或看` until dismissed.
function decideSteps(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const F = 'decide.steps' as const
  const id1 = 'sec:decide.steps'
  const steps = snap.pending.filter(isStepCard)
  if (steps.length === 0) return []
  const open1 = U.sectionOpen(ctx.folded, id1)
  const needYou = ui.stateOf('verdict', 'DECIDE')
  const head = ui.header(u, t('decide.steps_title'), { id: id1, open: open1 }, { right: ui.countChip(u, needYou, steps.length, F), fact: F })
  if (!open1) return [head]
  const out: PaneLine[] = [head]
  let stepIndex = 0
  for (const d of steps) {
    if (d.kind === 'look') {
      if (d.id !== null && ctx.decide?.dismissConfirmId === d.id) {
        out.push(...ui.cardTitle(u, needYou, d.question + staleSuffix(d, t), undefined, { fact: F }))
        out.push(...ui.detail(u, '做完了嗎？', { fact: F }))
        out.push(ui.buttonRow(u, '做完了', { press: ui.DISMISS_PRESS + 'done:' + d.id, fact: F }))
        out.push(ui.buttonRow(u, '還沒', { press: ui.DISMISS_PRESS + 'cancel:' + d.id, fact: F }))
      } else out.push(...ui.lookItemRows(u, needYou, d.question + staleSuffix(d, t), {
        reopenPress: d.id !== null ? ui.LOOK_PRESS + d.id : undefined,
        dismissLabel: t('decide.dismiss'), dismissPress: d.id !== null ? ui.DISMISS_PRESS + d.id : undefined, fact: F,
      }))
      out.push(ui.blank())
      continue
    }
    stepIndex += 1
    out.push(...ui.cardTitle(u, needYou, stepIndex + '. ' + cardTitleOf(d) + staleSuffix(d, t), undefined, { fact: F, sent: false }))
    if (cardTitleOf(d) !== d.question) out.push(...ui.cardParaRows(u, t('decide.k_question'), ui.cardParas(d.question), { fact: F }))
    if (d.background !== null) out.push(...ui.cardParaRows(u, t('decide.k_background'), ui.cardParas(d.background), { fact: F, subtle: true }))
    if (d.blocks !== null) out.push(...ui.cardRow(u, t('decide.k_blocks'), d.blocks, { fact: F }))
    if ((d.attachments?.length ?? 0) > 0) out.push(...ui.cardAttachRows(u, t('decide.k_attach'), d.attachments as string[], { fact: F }))
    if (d.id !== null && ctx.decide?.dismissConfirmId === d.id) {
      out.push(...ui.detail(u, '做完了嗎？', { fact: F }))
      out.push(ui.buttonRow(u, '做完了', { press: ui.DISMISS_PRESS + 'done:' + d.id, fact: F }))
      out.push(ui.buttonRow(u, '還沒', { press: ui.DISMISS_PRESS + 'cancel:' + d.id, fact: F }))
    } else if (d.id !== null) out.push(ui.buttonRow(u, t('decide.dismiss'), { press: ui.DISMISS_PRESS + d.id, fact: F }))
    out.push(ui.blank())
  }
  if (out[out.length - 1]?.kind === 'blank') out.pop()
  return out
}
// the 指揮 page's queue (commandtab.ts): the same cards as the 待決 tab, built from the live snapshot, header line first
export const consoleDecideCards = (snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] => wrapLines(decideCards(uiCtxOf(ctx), ctx, snap), ctx.cols)
function decideLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  if (snap.band === null) return [] // a non-ok snapshot: the header line is the state text, there is no body
  const u = uiCtxOf(ctx)
  const rawCards = decideCards(u, ctx, snap)
  const rawSteps = decideSteps(u, ctx, snap)
  if (rawSteps.length === 0) return U.sections('decide', { cards: rawCards, steps: rawSteps })
  const cardBody = rawCards.filter(l => l.bar !== true)
  const bars = rawCards.filter(l => l.bar === true)
  const withGap = cardBody[cardBody.length - 1]?.kind === 'blank' ? rawSteps : [ui.blank(), ...rawSteps]
  return [...U.sections('decide', { cards: cardBody, steps: withGap }), ...bars]
}
export const decideTabLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(decideLinesRaw(snap, ctx), ctx.cols)
// The 待決 band's compact form (band.tsx draws it): the first open question's title rows and option rows (the pane's own lines, wrapped at `ctx.cols`, never cut), a pointer row,
// then the send row(s). The background and the option descriptions stay in the pane: when the first card has any, the pointer row `decide.band_bg` says so instead of showing half a
// sentence. `maxRows` is the room the band has under its bar and rule (register.ts passes rows - 3): when title + options + pointer + send row do not fit, the rows from the top stay
// up to the room and the pointer becomes `decide.band_more` (the pane has the rest); the send row always stays. No `maxRows` = no limit.
export function decideBandPlan(snap: LiveSnapshot, ctx: PaneCtx, maxRows?: number): { rows: PaneLine[]; pointer: 'decide.band_bg' | 'decide.band_more' | null; bars: PaneLine[]; empty: boolean } {
  const lines = decideTabLines(snap, ctx)
  const rows: PaneLine[] = []
  for (const l of lines) {
    if (l.bar === true) continue
    if (l.kind === 'item' || l.kind === 'choice') rows.push(l)
    else if (rows.length > 0 && l.kind === 'blank') break
  }
  const bars = lines.filter(l => l.bar === true)
  if (rows.length === 0) return { rows, pointer: null, bars, empty: true } // no card at all: the only case the band says there is nothing to answer
  const first = snap.pending[0]
  const hasMore = first !== undefined && (first.background !== null || first.options.some(o => o.description !== '') || (first.attachments?.length ?? 0) > 0)
  const room = maxRows === undefined ? Infinity : Math.max(0, maxRows - bars.length)
  if (rows.length + (hasMore ? 1 : 0) <= room) return { rows, pointer: hasMore ? 'decide.band_bg' : null, bars, empty: false }
  return { rows: rows.slice(0, Math.max(0, room - 1)), pointer: room > 0 ? 'decide.band_more' : null, bars, empty: false } // a card exists but the room is small: the pointer row (and the send row) stay, never the `none` line
}

export function recentLines(recent: RecentGroup[] | null | undefined, ctx: PaneCtx): PaneLine[] {
  const t = ctx.t
  const u = uiCtxOf(ctx)
  const open = U.sectionOpen(ctx.folded, SECTION.recent, U.SECTION_DEFAULTS['now.recent'].folded) // the history starts folded (SECTION_DEFAULTS)
  const head = ui.header(u, t('recent.title'), { id: SECTION.recent, open })
  if (!open) return [head]
  if (recent === null || recent === undefined || recent.length === 0) return [head, ui.empty(t('recent.empty'), 'now.recent')]
  const you = t('recent.you')
  const F = 'now.recent' as const
  const noState = ui.stateOf('task', 'PENDING') // a bullet row has no state of its own; list() still wants one to order by
  const specs: U.RowSpec[] = recent.map((g, i) => {
    const isOpen = u.expanded?.has(g.id) === true
    let children: PaneLine[] = []
    if (isOpen) {
      const body: PaneLine[] = []
      for (const l of g.prompt.split('\n')) body.push(...ui.detail(u, l, { fact: F }))
      body.push(...ui.detail(u, t('recent.ai') + ':', { fact: F }))
      for (const l of g.reply === '' ? [] : g.reply.split('\n')) body.push(...ui.detail(u, l, { fact: F }))
      const room = RECENT_EXPANDED_LINES - 1 // the row itself takes one
      children = body.length <= room ? body : [...body.slice(0, room - 1), ...ui.detail(u, '…', { fact: F })]
    }
    return { group: g.id, ts: i, state: noState, fact: F, shape: 'bullet', toggle: g.id, body: you + ': ' + collapsedPrompt(g.prompt), bodyOpen: you + ':', children }
  })
  return [head, ...ui.list(u, 'now.recent', t('recent.noun'), specs, { keepOrder: true })]
}

const cell = (v: string | number | null | undefined): string => (v === null || v === undefined || v === '' ? '—' : String(v))
const DISPATCH_SEC = { running: 'dispatch.running', finished: 'dispatch.finished', other: 'dispatch.other' } as const

// the foreman sidecar (a job's agents and stage) as rows of 執行中: one `item` per agent, notes for the binding, the stage and the empty case (P4: was hand-built text in buildSections)
function foremanLines(u: UiCtx, snap: LiveSnapshot, nowMs: number | null): PaneLine[] {
  const t = u.t
  const f = snap.sections.foreman
  const fact = 'dispatch.runs' as const
  if (f === null) return [] // the watcher deletes the sidecar while no agent and no stage are live: idle, said once by 執行中's empty line
  const out: PaneLine[] = ui.detail(u, f.binding === 'session' ? t('foreman.head_session') : t('foreman.head_bound', { b: f.binding }), { fact })
  const age = (at: number | null, published: number | null): string => ui.ago(at !== null && nowMs !== null ? Math.max(0, nowMs - at) : published === null ? NaN : published * 1000, t)
  const rows: U.RowSpec[] = f.agents.map((g, i) => ({
    group: 'fm:' + i, ts: g.at_ms ?? 0, fact, body: g.description || g.id,
    state: ui.stateOf('run', { rc: g.ended ? 0 : null, final_status: null, stall: false, fresh: !g.stale }),
    meta: [{ text: g.label || '—', fmt: 'id' as const }, { text: age(g.at_ms, g.age_s), fmt: 'ago' as const }, ...(g.stale ? [t('foreman.quiet')] : [])],
  }))
  if (rows.length > 0) out.push(...ui.list(u, 'dispatch.foreman', t('foreman.noun'), rows))
  if (f.stage !== null) out.push(...ui.detail(u, f.stage_source === null ? t('foreman.stage', { stage: f.stage, age: age(f.stage_at_ms, f.stage_age_s) }) : t('foreman.stage_src', { stage: f.stage, age: age(f.stage_at_ms, f.stage_age_s), src: f.stage_source }), { fact }))
  if (f.agents.length === 0 && f.stage === null) out.push(...ui.detail(u, t('foreman.empty'), { fact }))
  return out
}

function dispatchLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const t = ctx.t
  const u: UiCtx = { t, cols: ctx.cols, ...(ctx.expanded === undefined ? {} : { expanded: ctx.expanded }) }
  const rows = snap.rows
  const nowRaw = snap.detail.now_ms
  const nowMs = typeof nowRaw === 'number' && Number.isFinite(nowRaw) ? nowRaw : null
  const sec = (id: string, title: string, right: Frag | undefined, body: PaneLine[]): PaneLine[] => {
    const open = !isFolded(ctx, id)
    return [ui.header(u, title, { id, open }, right === undefined ? {} : { right, fact: 'dispatch.counts' }), ...(open ? body : [])]
  }
  const own = (line: PaneLine): PaneLine => (line.fact === undefined ? line : ui.ownerRow('dispatch', line.fact, line)) // a toggle row (more, header) carries no fact of its own
  const col = (head: string, min: number, priority: number, cut: 'left' | 'right', flex = false): UiColumn => ({ head, min, priority, cut, ...(flex ? { flex: true } : {}) })
  const columns = (last: string): UiColumn[] => [
    col(t('dispatch.col_run'), 14, 1, 'left', true), col(t('dispatch.col_role'), 8, 5, 'right'), col(t('dispatch.col_engine'), 10, 4, 'right'),
    col(t('dispatch.col_elapsed'), 3, 2, 'right'), col(last, 4, 3, 'right'),
  ]
  const baseCells = (r: LivePaneRow): ui.Cell[] => [{ text: r.run_id, fmt: 'id' }, cell(r.role), { text: cell(r.runner) + ' / ' + cell(r.model), fmt: 'id' }, r.elapsed_s === null ? '—' : { text: ui.dur(r.elapsed_s * 1000), fmt: 'dur' }]
  const out: PaneLine[] = []
  const running: UiTableListRow[] = []
  const finished: UiTableListRow[] = []
  let finishedAll: Stated[] = []
  if (rows !== null) {
    for (const r of rows) {
      const state = ui.stateOf('run', runSubject(r))
      if (!r.ended) {
        const startMs = r.started_at === null ? NaN : Date.parse(r.started_at)
        running.push({ state, group: r.run_id, ts: Number.isFinite(startMs) ? startMs : 0, cells: [...baseCells(r), r.probe_age_s === null ? '—' : { text: ui.ago(r.probe_age_s * 1000, t), fmt: 'ago' }] })
        continue
      }
      finishedAll.push(state)
      if (runAgedOut(r, nowMs)) continue
      const end = runEndedMs(r)
      finished.push({ state, group: r.run_id, ts: end ?? 0, cells: [...baseCells(r), end === null || nowMs === null ? '—' : { text: ui.ago(Math.max(0, nowMs - end), t), fmt: 'ago' }] })
    }
  }
  // 執行中: running, stalled and a run nobody has confirmed alive (◌ 已停)
  const runBody: PaneLine[] = []
  if (rows === null) runBody.push(ui.empty(t('nodata.prefix', { what: t('nodata.runs') }), 'dispatch.runs'))
  else if (running.length === 0) runBody.push(ui.empty(t(rows.length === 0 ? 'dispatch.no_runs' : 'dispatch.no_running'), 'dispatch.runs'))
  else runBody.push(...ui.tableList(u, DISPATCH_SEC.running, t('dispatch.more_running'), columns(t('dispatch.col_seen')), running, { fact: 'dispatch.runs' }))
  runBody.push(...foremanLines(u, snap, nowMs))
  const runChip = running.length === 0 ? undefined : ui.countChip(u, ui.worst(running.map(r => r.state)), running.length, 'dispatch.counts')
  out.push(...sec(DISPATCH_SEC.running, t('dispatch.running'), runChip, runBody.map(l => (l.kind === undefined ? l : own(l)))))
  // 已完成: ended runs, the latest 5 and a toggle for the rest; a run ended more than 6 h ago (FRESH_MS.dispatch) is counted in the chip only
  if (rows !== null) {
    const finBody = finished.length === 0
      ? [ui.empty(t('dispatch.no_finished'), 'dispatch.runs')]
      : ui.tableList(u, DISPATCH_SEC.finished, t('dispatch.more_noun'), columns(t('dispatch.col_ended')), finished, { fact: 'dispatch.runs' })
    const finChip = finishedAll.length === 0 ? undefined : ui.countChip(u, ui.worst(finishedAll), finishedAll.length, 'dispatch.counts')
    out.push(...sec(DISPATCH_SEC.finished, t('dispatch.done'), finChip, finBody.map(own)))
  }
  // 其他分頁: the same 審查 pointer row 現況 draws (a projection, §2.6; one source, so the two tabs cannot disagree) and the snapshot note. No seat verdict, no spend stamps.
  const parts = [t('dispatch.note')]
  const pubMs = snap.published_at === null ? NaN : Date.parse(snap.published_at)
  if (Number.isFinite(pubMs)) parts.push(t('dispatch.snapshot', { at: ui.clock(pubMs, nowMs ?? pubMs) })) // the producer publishes an ISO string; HH:MM per §3.5
  out.push(...sec(DISPATCH_SEC.other, t('dispatch.others'), undefined, [
    ui.projection('dispatch', 'review.round', reviewPointer(u, snap)),
    ...ui.detail(u, parts.join(' · '), { fact: 'dispatch.counts' }).map(own),
  ]))
  return out
}

// ================= Review (absorbs the decisions) =================
// P1: built from ui.ts components only (§4); the section order, ids and defaults come from SECTION_ORDER / SECTION_DEFAULTS (§2.1).
type SeatKind = 'code' | 'plan'
const secId = (key: string): string => 'sec:review.' + key

// a code seat reports a `verdict` and a `status`; a plan seat's `status` field holds its verdict (READY, STOP, ...) except while it is `running` / `reviewed`
function seatSubject(kind: SeatKind, s: ReviewSeat): U.SeatSubject {
  if (kind === 'code') return { kind, verdict: s.verdict ?? null, status: s.status }
  const raw = s.status ?? null
  const isStatus = raw !== null && /^\s*(running|reviewed)\s*$/i.test(raw)
  return { kind, verdict: isStatus ? null : raw, status: isStatus ? raw : null }
}
// whole ms since an ISO timestamp, or null when there is no clock or the timestamp does not parse (then nothing is judged stale)
function ageMsOf(nowMs: number | null, at: string | null): number | null {
  if (nowMs === null || at === null) return null
  const then = Date.parse(at)
  return Number.isFinite(then) ? Math.max(0, nowMs - then) : null
}

// seats: a valueless `席位` key, then one `item` per seat at column 12 in seat order, each with its own toggle; the raw verdict / status is the attached detail
function seatLines(u: U.Ctx, kind: SeatKind, seats: readonly ReviewSeat[], states: readonly U.Stated[]): PaneLine[] {
  const t = u.t
  if (seats.length === 0) return [U.kv(u, t('label.seats'), [U.absent(t('review.no_seats'))], { fact: 'review.seats' })]
  const rows: U.RowSpec[] = seats.map((s, i) => {
    const raw = (kind === 'code' ? [s.verdict, s.status] : [s.status]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').join(' · ')
    return {
      group: String(i), ts: i, state: states[i], fact: 'review.seats', body: s.id, ...(s.family ? { meta: s.family } : {}),
      toggle: 'seat:' + kind + ':' + s.id, at: 12, ...(raw === '' ? {} : { children: U.detail(u, raw, { attached: true, at: 12 }) }),
    }
  })
  return [U.kv(u, t('label.seats'), [], { fact: 'review.seats' }), ...U.list(u, 'review.seats.' + kind, t('review.noun_seats'), rows, { keepOrder: true })]
}

function codeSection(u: U.Ctx, c: CodeReviewView | null, snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const t = u.t
  const id = secId('code')
  if (c === null) return snap.review === null ? [U.header(u, t('review.code'), { id, open: U.sectionOpen(ctx.folded, id) }), ...(U.sectionOpen(ctx.folded, id) ? [U.empty(t('nodata.review'), 'review.round')] : [])] : []
  const { age, stale, states, round, findings, unknown } = codeRound(c, snap)
  const meta = stale && age !== null ? U.ago(age, t) : ui.isRunning(round) && findings > 0 ? t('review.findings_running', { n: findings }) : ui.isUnknown(round) && unknown > 0 ? t('review.unknown_seats', { n: unknown }) : undefined
  const metaFmt: U.FmtKind = stale ? 'ago' : 'count'
  const open = U.sectionOpen(ctx.folded, id, stale)
  const head = U.header(u, t('review.code'), { id, open }, { right: U.chip(u, round, meta, metaFmt), fact: 'review.round' })
  if (!open) return [head]
  const range = c.base === null && c.head === null ? null : U.sha((c.base ?? '—') + '..' + (c.head ?? '—'))
  const sep = (): U.Frag => U.val(' · ', { tone: 'dim' })
  const value: U.Frag[] = [U.fmtd('id', c.generation === null ? 'R—' : 'R' + c.generation)]
  if (range !== null) value.push(sep(), U.fmtd('sha', range))
  if (c.phase !== null) value.push(sep(), U.val(c.phase, { role: 'prose' }))
  if (ctx.cols >= 100 && c.seats.length > 0) value.push(sep(), U.fmtd('count', t('review.seat_count', { n: c.seats.length })))
  return [head, U.kv(u, t('label.round'), value, { fact: 'review.round' }), ...seatLines(u, 'code', c.seats, states)]
}

function qcSection(u: U.Ctx, snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const t = u.t
  const id = secId('qc')
  const open = U.sectionOpen(ctx.folded, id)
  const q = snap.detail.qc
  if (q === null) return [U.header(u, t('review.qc'), { id, open }), ...(open ? [U.empty(t('nodata.qc'), 'review.qc')] : [])]
  const head = U.header(u, t('review.qc'), { id, open }, { right: U.chip(u, U.stateOf('qc', q.state)), fact: 'review.qc' })
  if (!open) return [head]
  const value: U.Frag[] = []
  if (q.range !== null) value.push(U.fmtd('sha', U.sha(q.range)), U.val(' · ', { tone: 'dim' }))
  value.push(q.protected_files_count === 0 ? U.val(t('review.no_protected'), { role: 'prose' }) : U.fmtd('count', t('review.protected', { n: q.protected_files_count })))
  return [head, U.kv(u, t('label.scope'), value, { fact: 'review.qc' })]
}

function decisionsSection(u: U.Ctx, snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const t = u.t
  const id = secId('decisions')
  const open = U.sectionOpen(ctx.folded, id)
  const dv = snap.detail.decisions
  const chip = dv !== null && dv.count > 0 ? U.fmtd('count', t('review.chip_decisions', { n: dv.count, irr: dv.irreversible }), 'review.decisions') : undefined
  const head = U.header(u, t('review.decided'), { id, open }, chip === undefined ? {} : { right: chip, fact: 'review.decisions' })
  if (!open) return [head]
  if (dv === null) {
    return [head, U.empty(snap.sections.decisionsNotWired ? t('decisions.not_wired', { nw: t(NOT_WIRED_ID) }) : t('nodata.decisions'), 'review.decisions')]
  }
  const out: PaneLine[] = [head]
  if (dv.count === 0) out.push(U.empty(t('review.none_decided'), 'review.decisions'))
  const common = commonDirOf(dv.identity)
  // newest first (§2.4), keyed like src/status/decisions-sidecar.js: time in ms * 1000 + min(position, 999); a row with no time sinks to the oldest, the position breaks ties (later first)
  const rows: U.RowSpec[] = dv.rows.map((r, i) => {
    const rid = r.decision_id ?? '—'
    const step = vetoStep(r, common, dv.root, t)
    const children = [...U.detail(u, r.decision, { attached: true }), ...('cmd' in step ? U.command(u, step.cmd) : U.detail(u, step.note, { attached: true }))]
    return {
      group: String(i), ts: (Date.parse(r.at ?? '') || 0) * 1000 + Math.min(i, 999), state: U.worst([]), fact: 'review.decisions', shape: 'bullet', body: rid + '  ' + r.decision,
      bodyOpen: rid + '  ' + t(r.irreversible ? 'decision.irreversible' : 'decision.reversible') + (r.writer === null ? '' : ' · ' + r.writer),
      toggle: 'dec:' + (r.decision_id ?? '#' + i), children,
    }
  })
  out.push(...U.list(u, 'review.decisions', t('review.noun_decisions'), rows, {})) // §2.4: newest first (the ledger is oldest first, so a row's index is its time); past the cap the oldest go behind more
  if (dv.undocumented > 0) out.push(U.kv(u, t('label.undocumented'), [U.val(t('review.undocumented', { n: dv.undocumented }), { fmt: 'count', tone: 'dim' })], { fact: 'review.undocumented' })) // a note, not a fault: dim
  if (dv.ladder !== null) { // no rung climbed: no row (nothing to say)
    const rung = dv.ladder.rung
    const n = Math.max(0, Math.min(5, Number(rung.slice(1)) || 0))
    const age = ageMsOf(snap.detail.now_ms, dv.ladder.at)
    const value: U.Frag[] = [U.stepBar(6, n + 1), U.val('  '), U.fmtd('id', rung), U.val('  ' + U.ladderSpan(), { fmt: 'id', tone: 'dim' })]
    if (age !== null) value.push(U.val(' · ' + U.ago(age, t), { fmt: 'ago', tone: 'dim' }))
    out.push(U.kv(u, t('label.ladder'), value, { fact: 'review.ladder' }))
  }
  return out
}

function planSection(u: U.Ctx, p: PlanReviewView | null, snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const t = u.t
  if (p === null) return []
  const id = secId('plan')
  const age = ageMsOf(snap.detail.now_ms, p.updated_at)
  if (p.terminal && age !== null && U.isStale('terminalPlan', age)) { // F3: a finished plan review fades to one history line
    return U.detail(u, t('review.plan_history', { id: p.logical_plan_id ?? '—', ago: U.ago(age, t) }), { fact: 'review.plan' })
  }
  if (!p.terminal && age !== null && U.isStale('abandonedPlan', age)) { // F6: one that stopped and was never closed fades the same way, worded as stopped (it did not end)
    return U.detail(u, t('review.plan_abandoned', { id: p.logical_plan_id ?? '—', ago: U.ago(age, t) }), { fact: 'review.plan' })
  }
  const stale = !p.terminal && age !== null && U.isStale('planReview', age) // F2
  const states = p.seats.map(s => U.stateOf('seat', seatSubject('plan', s)))
  const round = U.stateOf('round', { stale, converged: p.terminal, seats: states })
  const open = U.sectionOpen(ctx.folded, id, stale)
  const head = U.header(u, t('review.plan'), { id, open }, { right: U.chip(u, round, stale && age !== null ? U.ago(age, t) : undefined, 'ago'), fact: 'review.plan' })
  if (!open) return [head]
  const plan: U.Frag[] = [U.val(p.logical_plan_id || '—', { fmt: 'id' })]
  if (p.verdict !== null && p.verdict.trim() !== '') plan.push(U.val(' · ', { tone: 'dim' }), U.stateLead(u, U.stateOf('seat', { kind: 'plan', verdict: p.verdict, status: null })))
  const max = p.max_generations
  const roundText = t(max === null ? 'review.round' : 'review.round_of', { g: p.generation, max: max ?? 0 })
  const rounds: U.Frag[] = max !== null && max >= 1 && max <= 12 ? [U.stepBar(max, Math.min(Math.max(p.generation, 1), max), { here: true }), U.val('  '), U.fmtd('id', roundText)] : [U.fmtd('id', roundText)]
  return [head, U.kv(u, t('label.plan'), plan, { fact: 'review.plan' }), U.kv(u, t('label.round'), rounds, { fact: 'review.plan' }), ...seatLines(u, 'plan', p.seats, states)]
}

function reviewTabLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const u: U.Ctx = { t: ctx.t, cols: ctx.cols, ...(ctx.expanded === undefined ? {} : { expanded: ctx.expanded }) }
  const r = snap.review
  return [
    ...U.sections('review', {
      code: codeSection(u, r === null ? null : r.code, snap, ctx),
      qc: qcSection(u, snap, ctx),
      decisions: decisionsSection(u, snap, ctx),
      plan: planSection(u, r === null ? null : r.plan, snap, ctx),
    }),
  ]
}

// ================= Spend (用量): limits, today, last 24 h, account — drawn through the design system's components (ui.ts), project/plans/2026-10-13-live-pane-design-system.md §5.4 =================
const METER_CELLS = (cols: number): number => (cols >= 100 ? 40 : 20) // meter and share bars: 20 cells below 100 columns, 40 at or above
const MARK = '\u0001'
// a string-table sentence with one money amount in it: the words stay prose, the amount is the formatter's (fmt-tagged) fragment
function withMoney(template: string, amount: ui.Frag): ui.Frag {
  const [head, tail = ''] = template.split(MARK)
  return ui.cat(ui.val(head, { role: 'prose', tone: 'dim' }), amount, ui.val(tail, { role: 'prose', tone: 'dim' }))
}

type LimitWin = { key: string; value: number; cap: number; amount?: ui.Frag; resetMs?: number; fact: FactId }
function limitsSection(u: ui.Ctx, ctx: PaneCtx, s: SpendView | null, quota: readonly QuotaWindow[], nowMs: number | null): PaneLine[] {
  const t = ctx.t
  const wins = limitWins(t, s, quota, nowMs)
  const open = !isFolded(ctx, SECTION.limits)
  if (wins.length === 0) {
    const what = s === null ? 'nodata.spend' : 'nodata.brain'
    return [ui.header(u, t('usage.limits'), { id: SECTION.limits, open }), ...(open ? [ui.empty(t('nodata.prefix', { what: t(what) }), 'usage.brain')] : [])]
  }
  const worst = Math.max(...wins.map(w => (w.cap > 0 ? w.value / w.cap : 0)))
  const level = ratioLevel(worst)
  const chip = ui.levelChip(worst, t(level === 'over' ? 'spend.over' : level === 'warn' ? 'spend.warn' : 'spend.ok'), 'usage.limit_max')
  const head = ui.header(u, t('usage.limits'), { id: SECTION.limits, open }, { right: chip, fact: 'usage.limit_max' })
  if (!open) return [head]
  // every bar is as long as the longest tail allows, so the rows compare by length; a narrow pane shortens the bars, never wraps the row
  const tail = Math.max(...wins.map(w => (w.amount === undefined ? 0 : 2 + displayWidth(w.amount.text)) + (w.resetMs === undefined ? 0 : 2 + displayWidth(t('ui.reset', { age: ui.dur(w.resetMs) })))))
  const cells = Math.max(4, Math.min(METER_CELLS(ctx.cols), ctx.cols - 1 - ui.KEY_W - 7 - tail))
  const body = wins.map(w => ui.ownerRow('spend', w.fact, ui.meter(u, w.key, w.value, w.cap, { cells, fact: w.fact, ...(w.amount === undefined ? {} : { amount: w.amount }), ...(w.resetMs === undefined ? {} : { resetMs: w.resetMs }) })))
  if (s !== null && s.brain !== null && s.cap !== null) body.push(...ui.detail(u, t('spend.note', { mode: t('spend.mode_' + s.mode) }), { fact: 'usage.brain' }))
  return [head, ...body]
}

function todaySection(u: ui.Ctx, ctx: PaneCtx, s: SpendView | null): PaneLine[] {
  const t = ctx.t
  const open = !isFolded(ctx, SECTION.today)
  const head = ui.header(u, t('now.cost'), { id: SECTION.today, open })
  if (!open) return [head]
  if (s === null) return [head, ui.empty(t('nodata.prefix', { what: t('nodata.spend') }), 'usage.today')]
  const hostN = s.host_all_n
  const rows: PaneLine[] = [ui.kv(u, t('label.host'), [ui.fmtd('money', hostN === null ? s.host_all : ui.money(hostN), 'spend.local_today'), ui.val('  ' + t('spend.all_tiers'), { role: 'prose', tone: 'dim' })], { fact: 'spend.local_today' })]
  if (hostN !== null && s.brain !== null && hostN >= s.brain && hostN > 0) {
    // the two share bars use one scale, so brain and the other tiers compare by length
    const brainTxt = ui.money(s.brain)
    const otherTxt = ui.money(hostN - s.brain)
    const w = Math.max(displayWidth(brainTxt), displayWidth(otherTxt)) + 2
    const total = Math.max(2, Math.min(METER_CELLS(ctx.cols), ctx.cols - 1 - ui.KEY_W - w))
    let brainCells = Math.round((s.brain / hostN) * total)
    if (hostN - s.brain >= 0.005 && brainCells >= total) brainCells = total - 1 // a non-zero remainder keeps at least one cell
    const pad = (txt: string) => ui.val(' '.repeat(w - displayWidth(txt)), { role: 'prose' })
    rows.push(
      ui.kv(u, t('label.brain'), [ui.fmtd('money', brainTxt), pad(brainTxt), ui.barValue(brainCells)], { fact: 'usage.today' }),
      ui.kv(u, t('label.other_tiers'), [ui.fmtd('money', otherTxt), pad(otherTxt), ui.barValue(total - brainCells)], { fact: 'usage.today' }),
    )
  }
  rows.push(ui.kv(u, t('label.session'), [ui.fmtd('money', s.session)], { fact: 'spend.session' }))
  return [head, ...rows]
}

function last24Section(u: ui.Ctx, ctx: PaneCtx, s: SpendView | null): PaneLine[] {
  const t = ctx.t
  const open = !isFolded(ctx, SECTION.last24)
  const hourly = s === null ? null : s.hourly ?? null
  if (hourly === null) return [ui.header(u, t('usage.last24'), { id: SECTION.last24, open }), ...(open ? [ui.empty(t('spend.no_history'), 'usage.history')] : [])]
  const total = hourly.reduce((a, b) => a + b, 0)
  const head = ui.header(u, t('usage.last24'), { id: SECTION.last24, open }, { right: ui.fmtd('money', ui.money(total), 'usage.history'), fact: 'usage.history' })
  if (!open) return [head]
  const peak = withMoney(t('spend.peak', { v: MARK }), ui.fmtd('money', ui.money(Math.max(...hourly))))
  const hint = t('spend.hint')
  const spark = ui.sparkValue(hourly)
  // one line when the sparkline, the peak and the hint all fit beside the key; otherwise the hint drops under the sparkline (both from column 12)
  const oneLine = ui.KEY_W + hourly.length + 2 + displayWidth(peak.text) + 3 + displayWidth(hint) <= ctx.cols - 1
  const gap = ui.val('  ', { role: 'prose' })
  const lines = oneLine
    ? ui.chart(u, t('label.brain'), ui.cat(spark, gap, peak, ui.val(' · ' + hint, { role: 'prose', tone: 'dim' })), undefined, 'usage.history')
    : ui.chart(u, t('label.brain'), ui.cat(spark, gap, peak), hint, 'usage.history')
  return [head, ...lines]
}

// account: email (name), organization · role, plan · extra use. Where all of it fits on one row it is one row (§5.4 at 120 columns), else one row each.
function accountSection(u: ui.Ctx, ctx: PaneCtx, a: AccountSnap | undefined): PaneLine[] {
  const t = ctx.t
  const open = !isFolded(ctx, SECTION.account)
  const head = ui.header(u, t('now.account'), { id: SECTION.account, open })
  if (!open) return [head]
  const acc = a === undefined ? undefined : a.account
  if (acc === undefined) return [head, ui.empty(t('nodata.account'), 'usage.account')]
  if (acc === null) return [head, ui.kv(u, t('label.account'), [ui.absent(t('account.none'))], { fact: 'usage.account' })]
  const prose = (s: string, dim = false) => ui.val(s, { role: 'prose', ...(dim ? { tone: 'dim' } : {}) })
  const parts: { label: string; frags: ui.Frag[] }[] = []
  if (acc.email !== null) parts.push({ label: t('label.account'), frags: [prose(acc.email), ...(acc.name === null ? [] : [prose(' (' + acc.name + ')', true)])] })
  if (acc.org !== null) parts.push({ label: t('label.org'), frags: [prose(acc.org), ...(acc.role === null ? [] : [prose(' · ' + acc.role, true)])] })
  if (acc.plan !== null || acc.extraUsage) parts.push({ label: t('label.tier'), frags: [prose(acc.plan ?? '—'), ...(acc.extraUsage ? [prose(' · ' + t('account.extra_on'), true)] : [])] })
  if (parts.length === 0) return [head, ui.kv(u, t('label.account'), [ui.absent(t('account.partial'))], { fact: 'usage.account' })]
  const merged = parts.flatMap((p, i) => (i === 0 ? p.frags : [prose(' · ' + p.label + ' ', true), ...p.frags]))
  if (parts.length > 1 && ui.KEY_W + displayWidth(merged.map(f => f.text).join('')) <= ctx.cols - 1) return [head, ui.kv(u, parts[0].label, merged, { fact: 'usage.account' })]
  return [head, ...parts.map(p => ui.kv(u, p.label, p.frags, { fact: 'usage.account' }))]
}

function spendTabLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const u: ui.Ctx = { t: ctx.t, cols: ctx.cols, ...(ctx.expanded === undefined ? {} : { expanded: ctx.expanded }) }
  const s = snap.detail.spend
  return [
    ...ui.sections('spend', {
      limits: limitsSection(u, ctx, s, snap.account === undefined ? [] : snap.account.quota, snap.detail.now_ms),
      today: todaySection(u, ctx, s),
      last24: last24Section(u, ctx, s),
      account: accountSection(u, ctx, snap.account),
    }),
  ]
}

// ================= Hygiene (殘留, §12.7): what needs you -> what can simply be cleared -> automatic cleanup -> plugin load source =================
// Every entry is read where it stands: its name, why, and the command, with no fold to open. What is "yours to judge" and what is "safe to clear" is ui.RESIDUE_KINDS.
const HYG = (key: string): string => 'sec:hygiene.' + key
function hygSection(u: UiCtx, ctx: PaneCtx, key: string, title: string, body: readonly PaneLine[], o: { right?: Frag; fact?: FactId } = {}): PaneLine[] {
  const id = HYG(key)
  const open = U.sectionOpen(ctx.folded, id, U.SECTION_DEFAULTS['hygiene.' + key]?.folded === true)
  return [ui.header(u, title, { id, open }, o.right === undefined ? {} : { right: o.right, fact: o.fact }), ...(open ? body : [])]
}
const residueEntries = (es: readonly NeedsHumanEntry[]): U.ResidueEntry[] => es.map(e => ({ kind: e.kind, target: e.target, cls: e.class, ageMs: e.age_days === null ? null : e.age_days * 86_400_000, bytes: e.bytes, reason: e.reason, command: e.command }))
const sizeTail = (bytes: number | null): Frag[] => (bytes === null || bytes === 0 ? [] : [ui.val(' · ', { tone: 'dim' }), ui.fmtd('size', ui.size(bytes))])
function residueAttention(u: UiCtx, ctx: PaneCtx, residue: LiveSnapshot['detail']['residue']): PaneLine[] {
  const t = ctx.t
  const title = t('hygiene.need_you')
  if (residue === null) return hygSection(u, ctx, 'attention', title, [ui.empty(t('nodata.prefix', { what: t('nodata.residue') }), 'residue.groups')])
  const tl = residueTally(residue)
  if (tl.judgeCount === 0) return hygSection(u, ctx, 'attention', title, [ui.empty(t('hygiene.none'), 'residue.groups')])
  const body = U.residueRows(u, 'residue.attention', residueEntries(tl.judge), { judge: true })
  if (tl.unlisted > 0) body.push(...ui.detail(u, t('hygiene.more', { n: tl.unlisted }), { fact: 'residue.groups' }))
  return hygSection(u, ctx, 'attention', title, body, { right: ui.cat(ui.plainCount(tl.judgeCount, 'residue.groups'), ...sizeTail(tl.judgeBytes)), fact: 'residue.groups' })
}
function residueCleanable(u: UiCtx, ctx: PaneCtx, residue: LiveSnapshot['detail']['residue']): PaneLine[] {
  const t = ctx.t
  if (residue === null) return []
  const tl = residueTally(residue)
  if (tl.cleanCount === 0) return [] // nothing to clear: the section is not drawn at all
  const results = ctx.decide === undefined ? undefined : ctx.decide.clean ?? {}
  const entries = residueEntries(tl.clean)
  const body = U.residueRows(u, 'residue.cleanable', entries, { judge: false, ...(results === undefined ? {} : { buttons: results }) })
  const title = ctx.t('hygiene.cleanable')
  const chip = [ui.plainCount(tl.cleanCount, 'residue.groups'), ...sizeTail(tl.cleanBytes)]
  // the header row also holds the fold mark, two gaps and a rule of at least 3 cells; the time goes before the title or a number would be cut
  const when = measuredAt(t, residue.at, ctx.cols - 1 - 3 - 5 - displayWidth(title + chip.flatMap(f => f.segs.map(s => s.text)).join('')) - 3)
  return hygSection(u, ctx, 'cleanable', title, body, { right: ui.cat(...chip, ...(when === '' ? [] : [dotFrag(), ui.val(when, { role: 'prose', tone: 'dim' })])), fact: 'residue.groups' })
}
function residueAuto(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const residue = snap.detail.residue
  const title = t('hygiene.auto_title')
  const key = t('label.auto_last')
  if (residue === null) return hygSection(u, ctx, 'auto', title, [ui.empty(t('nodata.prefix', { what: t('nodata.auto') }), 'residue.cleanup')])
  if (residue.auto_ran_at === null) return hygSection(u, ctx, 'auto', title, [ui.kv(u, key, [ui.val(t('hygiene.no_auto'), { role: 'prose' })], { fact: 'residue.cleanup' })])
  const ms = Date.parse(residue.auto_ran_at)
  const nowMs = snap.detail.now_ms
  const removed = residue.auto_removed_count ?? 0
  const archived = residue.auto_archived_count ?? 0
  const what = removed + archived === 0 ? ui.val(t('hygiene.auto_none'), { role: 'prose' }) : ui.fmtd('count', t('hygiene.auto_done', { wt: removed, br: archived }))
  const when: Frag[] = nowMs !== null && Number.isFinite(ms) ? [ui.fmtd('ago', ui.ago(nowMs - ms, t)), dotFrag()] : []
  return hygSection(u, ctx, 'auto', title, [ui.kv(u, key, [...when, what], { fact: 'residue.cleanup' })])
}
// the load-source facts that really put the owner on the wrong copy; a flag outside this list (stale_cache_dirs: old copies nobody runs) is information, not a request
const BAD_SOURCE_FLAGS = ['marketplace_not_directory', 'marketplace_not_this_repo', 'dev_link_missing_or_stale']
// the one state of the plugin load source: the 外掛來源 row and the 殘留 tab name both read it, so the tab turns yellow exactly when the row shows ⏶
function sourceStateOf(ls: NonNullable<LiveSnapshot['detail']['load_source']>): Stated {
  return ui.stateOf('loadSource', { source: ls.source, behind: ls.behind_upstream ?? 0, flags: ls.flags.filter(f => BAD_SOURCE_FLAGS.includes(f)).length + (ls.marketplace === 'missing' ? 1 : 0) })
}
const shq = (x: string): string => (/^[\w@%+=:,./-]+$/.test(x) ? x : "'" + x.replace(/'/g, "'\\''") + "'")
function residueSource(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  const t = ctx.t
  const ls = snap.detail.load_source
  const title = t('hygiene.load')
  const F = 'residue.source' as const
  if (ls === null) return hygSection(u, ctx, 'source', title, [ui.empty(t('nodata.prefix', { what: t('nodata.load_source') }), F)])
  const behind = ls.behind_upstream ?? 0
  const s = sourceStateOf(ls)
  const src = ls.source.toLowerCase()
  const isDev = src === 'dev' || src === 'directory'
  const cacheV = src.startsWith('cache:') ? ls.source.slice('cache:'.length) : null
  const body = isDev ? t('src.dev') : cacheV !== null ? t('src.cache', { v: cacheV }) : t('src.unknown')
  const mpath = ls.marketplace_path ?? null // a hand-built view (a fixture) may predate the field
  const ver: ui.MetaPart[] = ls.plugin_version === null ? [] : [{ text: 'v' + ls.plugin_version, fmt: 'id' }]
  const meta: ui.MetaPart[] = isDev ? [...(mpath === null ? [] : [{ text: mpath, fmt: 'id' as const }]), ...ver] : cacheV !== null ? [] : ver
  const lines: PaneLine[] = [ui.item(u, s, body, meta, { fact: F, word: false })]
  const setup = mpath !== null && mpath.startsWith('/') ? 'bash ' + shq(mpath + '/scripts/dev-setup.sh') : null
  let setupShown = false
  const fixIt = (): PaneLine[] => { if (setup === null || setupShown) return []; setupShown = true; return ui.command(u, setup) }
  for (const dir of ls.stale_cache_dirs) {
    const v = dir.dir.split('/').filter(x => x !== '').pop() ?? dir.dir
    if (dir.alive.length === 0) {
      lines.push(...ui.detail(u, t('src.stale_free', { v }), { fact: F }))
      const rs = ctx.decide === undefined ? undefined : (ctx.decide.clean ?? {})[dir.dir]
      const cmd = ui.command(u, 'rm -rf ' + shq(dir.dir + '/'))
      if (ctx.decide === undefined) lines.push(...cmd)
      else if (rs === undefined) lines.push(ui.buttonRow(u, t('hygiene.clear'), { press: 'clean:' + dir.dir, fact: F }))
      else if (rs.ok) lines.push(...ui.resultRow(u, t('hygiene.cleared'), F))
      else lines.push(...ui.resultRow(u, t('hygiene.clear_failed', { why: rs.note }), F), ...cmd, ui.buttonRow(u, t('hygiene.clear'), { press: 'clean:' + dir.dir, fact: F }))
    }
    else lines.push(...ui.detail(u, t('src.stale_busy', { v, pids: dir.alive.join(', ') }), { fact: F }))
  }
  let marketShown = false
  const market = (): void => { if (marketShown) return; marketShown = true; lines.push(...ui.detail(u, t('src.marketplace'), { fact: F }), ...fixIt()) }
  for (const f of ls.flags) {
    if (f === 'stale_cache_dirs') continue // said above, per directory
    if (f === 'marketplace_not_directory' || f === 'marketplace_not_this_repo') market()
    else if (f === 'dev_link_missing_or_stale') lines.push(...ui.detail(u, t('src.devlink'), { fact: F }), ...fixIt())
    else lines.push(...ui.detail(u, t('src.flag', { flag: f }), { fact: F }))
  }
  if (ls.marketplace === 'missing') market()
  if (behind > 0) lines.push(...ui.detail(u, t('src.behind', { n: behind }), { fact: F }))
  return hygSection(u, ctx, 'source', title, lines, {})
}
// The one batch button, the tab's first row (before 要你處理): it names what it will really clear, the clearable worktrees plus the unused cache copies, and their size only when
// every one of them has one (a cache copy's size is not published, so with one the label is the count alone). Drawn only when two or more can go.
function cleanAllRow(u: UiCtx, ctx: PaneCtx, snap: LiveSnapshot): PaneLine[] {
  if (ctx.decide === undefined) return []
  const { worktrees: wts, caches } = cleanTargets(snap.detail, ctx.decide.clean ?? {})
  const n = wts.length + caches.length
  if (n < 2) return []
  const sized = caches.length === 0 && wts.every(e => e.bytes !== null)
  const size = sized && wts.length > 0 ? ' · ' + U.size(wts.reduce((a, e) => a + (e.bytes ?? 0), 0)) : ''
  return [U.buttonRow(u, ctx.t('hygiene.clear_all', { n, size }), { press: 'clean:all', fact: 'residue.groups' })]
}
function hygieneTabLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const u = uiCtxOf(ctx)
  return [...cleanAllRow(u, ctx, snap), ...U.sections('hygiene', { attention: residueAttention(u, ctx, snap.detail.residue), cleanable: residueCleanable(u, ctx, snap.detail.residue), auto: residueAuto(u, ctx, snap), source: residueSource(u, ctx, snap) })]
}

// ================= ? (the legend: generated from STATES, the structure glyphs and the meter levels, §5.6) =================
export function legendLines(ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] {
  return wrapLines(U.sections('legend', U.legendParts(uiCtxOf(ctx), ctx.folded)), ctx.cols)
}

export const nowLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(nowLinesRaw(snap, ctx), ctx.cols)

export const dispatchLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(dispatchLinesRaw(snap, ctx), ctx.cols)

export const reviewTabLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(reviewTabLinesRaw(snap, ctx), ctx.cols)

export const spendTabLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(spendTabLinesRaw(snap, ctx), ctx.cols)

export const hygieneTabLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(hygieneTabLinesRaw(snap, ctx), ctx.cols)

// ================= Fleet (console C1 v0, PM G23): every lane's work as the fleet hub's task tree reports it (fleet.ts) =================
// 資料 (when the data was fetched, and the last fetch's error) · the open owner cards (a projection of 待決) · one foldable section per lane: its in-flight rows (a stuck one on
// top), then its open rows, the upcoming work. A row opens to its progress line and its id.
const FLEET_CAP = 8
const fleetLaneId = (l: FleetLane): string => 'sec:fleet.lane.' + l.host + '/' + l.lane
function fleetSource(u: UiCtx, f: FleetView | null): PaneLine[] {
  const t = u.t
  const F = 'fleet.source' as const
  if (f === null || (f.fetchedMs === null && f.error === null)) return [ui.kv(u, t('label.fleet_data'), [ui.absent(t('fleet.loading'))], { fact: F })]
  const age = f.fetchedMs === null ? ui.absent(t('fleet.never')) : ui.fmtd('ago', ui.ago(Math.max(0, f.nowMs - f.fetchedMs), t), F)
  const out = [ui.kv(u, t('label.fleet_data'), [age, ui.val(' · ' + t('fleet.source_cmd'), { tone: 'dim' })], { fact: F })]
  if (f.capped > 0) out.push(...ui.detail(u, t('fleet.capped', { n: f.capped }), { fact: F }))
  if (f.error !== null) out.push(ui.item(u, ui.stateOf('fleetTask', { state: 'FAILED', stuck: false }), t('fleet.error', { error: f.error }), undefined, { fact: F, word: false }))
  return out
}
function fleetCards(u: UiCtx, snap: LiveSnapshot): PaneLine[] {
  const t = u.t
  if (snap.pending.length === 0) return [ui.empty(t('fleet.cards_none'), 'fleet.cards')]
  const needYou = ui.stateOf('verdict', 'DECIDE')
  return [ui.projection('fleet', 'decide.cards', ui.item(u, needYou, t('fleet.cards', { n: snap.pending.length }), undefined, { fact: 'decide.cards', goto: 'decide' }))]
}
const STUCK_TEXT = { unaccepted: 'fleet.stuck_unaccepted', quiet: 'fleet.stuck_quiet', hub: 'fleet.stuck_hub' } as const
function fleetRow(u: UiCtx, task: FleetTask): U.RowSpec {
  const t = u.t
  const F = 'fleet.lanes' as const
  // the row: state, title, age; why a stalled row is stuck is in its opened detail (the state word already says it is), so a narrow pane cuts the title less
  const meta: U.MetaPart[] = task.ageMs === null ? [] : [{ text: ui.ago(task.ageMs, t), fmt: 'ago' }]
  if (task.waitsOn !== null) meta.unshift(t(task.waitsOn === 'watch' ? 'fleet.waits_watch' : 'fleet.waits_child')) // 等待中 · watch: what it waits on (PM ruling)
  const toggle = 'fleet:' + task.id
  const children: PaneLine[] = []
  if (u.expanded?.has(toggle) === true) {
    if (task.stuck !== null) children.push(...ui.detail(u, task.stuck === 'quiet' && task.quietMs !== null ? t('fleet.stuck_quiet_for', { ago: ui.ago(task.quietMs, t) }) : t(STUCK_TEXT[task.stuck]), { fact: F }))
    if (task.progress !== '' && task.progress !== task.title) children.push(...ui.detail(u, t('fleet.progress', { p: task.progress }), { fact: F }))
    children.push(...ui.detail(u, t('fleet.task_id', { state: task.state, id: task.id }), { fact: F }))
  }
  return { group: task.id, ts: task.createdMs ?? 0, state: ui.stateOf('fleetTask', { state: task.state, stuck: task.stuck !== null, stale: task.stale }), fact: F, body: task.title, meta, toggle, children, word: true }
}
function fleetLanesLines(u: UiCtx, ctx: PaneCtx, f: FleetView | null): PaneLine[] {
  const t = u.t
  const F = 'fleet.lanes' as const
  if (f === null || f.fetchedMs === null) return []
  if (f.lanes.length === 0) return [ui.empty(t('fleet.none'), F)]
  const out: PaneLine[] = []
  for (const l of f.lanes) {
    const active = [...l.inflight, ...l.upcoming]
    const id = fleetLaneId(l)
    const open = U.sectionOpen(ctx.folded, id, false)
    const chipRows = active.length > 0 ? active : l.stale
    const chip = ui.countChip(u, U.worst(chipRows.map(r => ui.stateOf('fleetTask', { state: r.state, stuck: r.stuck !== null, stale: r.stale }))), chipRows.length, F)
    out.push(ui.header(u, l.lane, { id, open }, { right: chip, fact: F }))
    if (!open) continue
    if (l.inflight.length > 0) out.push(...ui.list(u, 'fleet.inflight.' + l.host + '/' + l.lane, t('fleet.noun_inflight'), l.inflight.map(x => fleetRow(u, x)), { keepOrder: true, cap: FLEET_CAP }))
    if (l.upcoming.length > 0) {
      out.push(...ui.detail(u, t('fleet.upcoming', { n: l.upcoming.length }), { fact: F }))
      out.push(...ui.list(u, 'fleet.upcoming.' + l.host + '/' + l.lane, t('fleet.noun_upcoming'), l.upcoming.map(x => fleetRow(u, x)), { keepOrder: true, cap: FLEET_CAP }))
    }
    if (l.stale.length > 0) out.push(...ui.list(u, 'fleet.stale.' + l.host + '/' + l.lane, t('ui.state.stale'), l.stale.map(x => fleetRow(u, x)), { keepOrder: true, cap: FLEET_CAP }))
  }
  return out
}
// The other hosts' cards (fleetcards phase 1): read-only rows from the PM host's mirror file, each naming the session to answer in, then the PM's to-do list reconciled by
// card id. Nothing here answers or claims a card; the section is not part of the 待決 count.
function fleetOthers(u: UiCtx, o: OthersView | null): PaneLine[] {
  const t = u.t
  const F = 'fleet.others' as const
  const T = 'fleet.todo' as const
  const warn = ui.stateOf('fleetTask', { state: 'open', stuck: true })
  const needYou = ui.stateOf('verdict', 'DECIDE')
  if (o === null || !o.present) return [ui.kv(u, t('label.fleet_others'), [ui.absent(t('fleet.others_nosync'))], { fact: F })]
  if (o.unreadable !== null) return [ui.item(u, warn, t('fleet.others_unreadable', { error: o.unreadable }), undefined, { fact: F, word: false })]
  const age = o.syncedMs === null ? ui.absent(t('fleet.never')) : ui.fmtd('ago', ui.ago(Math.max(0, o.nowMs - o.syncedMs), t), F)
  const out: PaneLine[] = [ui.kv(u, t('label.fleet_others'), [age], { fact: F })]
  if (o.stale) out.push(ui.item(u, warn, t('fleet.others_stale'), undefined, { fact: F, word: false }))
  if (o.lastError !== null) out.push(ui.item(u, warn, t('fleet.others_error', { error: o.lastError }), undefined, { fact: F, word: false }))
  if (o.skipped > 0) out.push(...ui.detail(u, t('fleet.others_skipped', { n: o.skipped }), { fact: F }))
  if (o.cards.length === 0) out.push(ui.empty(t('fleet.others_none'), F))
  for (const c of o.cards) {
    out.push(ui.item(u, needYou, t('fleet.others_card', { id: c.id, q: cardTitleOf(c) }), undefined, { fact: F, word: false }))
    out.push(...ui.detail(u, t('fleet.others_answer', { where: c.where }), { fact: F }))
  }
  if (o.todoError !== null) out.push(ui.item(u, warn, t('fleet.todo_error', { error: o.todoError }), undefined, { fact: T, word: false }))
  if (o.todoSkipped > 0) out.push(...ui.detail(u, t('fleet.todo_skipped', { n: o.todoSkipped }), { fact: T }))
  for (const r of o.todo) {
    out.push(ui.item(u, r.reconciled ? needYou : warn, t('fleet.todo_item', { id: r.id, step: r.step }), undefined, { fact: T, word: false }))
    out.push(...ui.detail(u, t('fleet.todo_owner', { owner: r.owner, ago: ui.ago(Math.max(0, o.nowMs - r.sinceMs), t) }), { fact: T }))
    if (r.dueMs !== null) out.push(...ui.detail(u, r.dueMs >= o.nowMs ? t('fleet.todo_due', { ago: ui.ago(r.dueMs - o.nowMs, t) }) : t('fleet.todo_overdue', { ago: ui.ago(o.nowMs - r.dueMs, t) }), { fact: T }))
    if (!r.reconciled) out.push(...ui.detail(u, t('fleet.todo_unreconciled'), { fact: T }))
  }
  return out
}
function fleetTabLinesRaw(snap: LiveSnapshot, ctx: PaneCtx): PaneLine[] {
  const u = uiCtxOf(ctx)
  const f = ctx.fleet ?? null
  return U.sections('fleet', { source: fleetSource(u, f), cards: fleetCards(u, snap), others: fleetOthers(u, f?.others ?? null), lanes: fleetLanesLines(u, ctx, f) })
}
export const fleetTabLines = (snap: LiveSnapshot, ctx: PaneCtx = { t: T_EN, cols: DEFAULT_PANE_COLS }): PaneLine[] => wrapLines(fleetTabLinesRaw(snap, ctx), ctx.cols)
