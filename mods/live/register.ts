// mods/live/register.ts — the `live` mod (mods plan P1c; Claude Code only).
//
// Reads files the project watcher publishes and draws a band above the prompt, a pane in a wide fullscreen
// terminal and a toast on an axis change. It starts no program. The one file it writes is
// `<live_base>/autopilot/band-facts/<sanitised sid>.json` (numbers and the shared contract, for the statusline; mods/band-statusline-map.md).
// The one thing it sends to the model is the owner's
// answer from the 待決 tab: the send Button submits one prompt (`$.prompt.submit`, not as the user).
//
//   pointer  $HOME/.autopilot/live-pointer.json
//   project  session marker <autopilot_home>/session-mode/<sid>.json  ->  <live_base>/runs/paths/*.json longest prefix
//   roots    the marker's root_run_id + its `campaign_roots` (the Mission roots of the campaigns the session launched; P1W SCOPE):
//            every root of the set is read like the marker root, one band is merged from them
//   snapshot <live_base>/runs/<project_key>[--<root>].json, else the SSD copy <autopilot_home>/review/<key>/live/runs.<scope>.json
//   context  <live_base>/context/<sanitised sid>.json      (this sid only)
//   account  $CLAUDE_CONFIG_DIR or $HOME /.claude.json `oauthAccount` (Claude Code's own file: email, org, plan; re-read only when its
//            size or mtime changed, at most every 30 s)
//   quota    $.session.usage().rateLimits                  (polled each tick; the `session.measure` event is not used, the tick already redraws)
//   job page <autopilot_home>/review/<key>/<date>/<job>/current/model.json   (acceptance axis + gate rows, optional)
//   W3a      <live_base>/tasks/<sid>.json, attention/<sid>.json              (this sid only)
//            <live_base>/runs/<scope>.decisions.json, <scope>.foreman.json, sources/<scope>.json   (scope-checked sidecars)
//            <git-common-dir>/autopilot/work-orders/<root>/*.json   (campaign start = earliest bound progress receipt;
//            the common dir comes from the envelope's scope.repo_identity, a published path, never a computed live base)
//
//   spend    <live_base>/runs/spend-history.json (host-wide, schema autopilot.spend-history/1): the Spend tab's hourly sparkline; absent / < 2 samples -> a note
//   P7       <live_base>/runs/<project_key>.qc.json, .residue.json, .review.json; <live_base>/stage/<sid>.json; load-source.json; the marker's
//            §2.9 fields (size, urgent, level, stage, stage_set_at, unit, review_families); the envelope's host_today_brain_usd / brain_cap_usd;
//            the decisions sidecar's `ladder`. Each is optional: absent -> its slot is left out and its tab says "no data".
//            The band is ONE line (band.tsx, layout in model.ts layoutBand); the i opens the pane on the Now tab (7 tabs: Now Decide Dispatch Review Spend Hygiene ?).
//
//   i18n     every word comes from mods/live/locales/{en,zh-TW}.json (compiled to locales.ts) through `t`; the locale is resolved on every tick:
//            ~/.autopilot/config.json ui.locale > AUTOPILOT_LOCALE > Claude Code's language setting ($.config.list() row `language`, else the
//            user settings.json) > LC_ALL / LANG > en
//
// $.session.id() is read on EVERY tick: /clear gives the session a new id while the timer keeps running (S7).
// Every clock comparison uses $.clock.now(), so a test with a mocked clock decides fresh / stale.

import { probePane } from './pane-probe'
import { appendSendLog } from './sendlog'
import { makeFleetCache } from './fleetcache'
import type { FleetCache, FleetCacheDeps } from './fleetcache'
import type { EngineInterface, Register } from 'claude-code'

import { makeT, resolveLocale, T_EN } from './i18n'
import type { T } from './i18n'
import { atom, read, update } from 'claude-code'
import { readSteps, getLiveBaseSeen, setLiveBaseSeen, registerCore, startCore, resetCoreStart, ensureCoreStart, stopCoreTimer } from '../core/register'
import { GLYPHS } from '../tux/glyphs.ts'
import { DISMISS_PRESS, drawSeg, forgeBar, firstLocalAttachTarget, isTruecolorValue, setTruecolor, forgeFit, LOOK_PRESS, SHOW_PRESS, showTarget, stateOf, clock as uiClock } from './ui'
import type { ForgeSegment } from './ui'
import { cardSentenceOf } from './cardtitle'
import { NO_BATCH, actionable, answerPlan, answerOf, batchSync, cardKey, draftOf, focusRepair, inputsFor, noteKey, optKey, submitSuccessor } from './decidebatch'
import type { DecideBatch } from './decidebatch'
import { applyPick, clearTaken, flushRollbacks, holdSend, jobState, parkUnsent, reopen, reloadedJobs, sendNow, takeParked, tickHold, undoHold, unsentJobs, writeV74Answers } from './decideundo'
import type { ClaimCard, ClaimResult, CloseRun, UndoDeps } from './decideundo'
import { answerTextOf, canSend, phaseOf } from './decidephase'
import { BAND_MIN_COLS, BAND_PAGE_TABS, FORGE_LABEL_MIN, barStrip, decideTabLines, takenText, usageTabFits } from './tabs'
import { findConsoleConfig, parseConsole } from './console'
import { CONSOLE_FILE, CONSOLE_TIMEOUT_MS, consoleFeedEnabled, makeConsoleFeed } from './consolefeed'
import { SEEN_TIMEOUT_MS, makeSeenGate, niceArgv, seenArgv } from './pollgate'
import type { ConsoleSnapshot } from './console'
import { consoleSlotTab, nextConsoleTab } from './consoletabs'
import type { ConsoleNav, ConsoleTab } from './consoletabs'

import { BandBar, bandQuotaSeg, BarRule, OneRowBand, Shell, barContent, barParts, cardMain, cardQuick, ShellBare, decideContent, progressRow, cardSplit, shellMenuRow, shellNote, speedContent, stackBand, stackRows, usageDraw } from './band'
import type { SpeedPlacement } from './band'
import { bandExpandOnPageChange, bandExpandOnRefresh, bandExpandOnResize, bandSlotPage, dataStateOf, initialBandExpand, layoutOneRowBand, toggleBandExpand } from './band-onerow'
import type { BandExpandState, BandSegmentId, OneRowInput } from './band-onerow'
import { normalizedPools } from './pages/quota-pick'
import { consoleFleetCounts } from './pages/rows'
import { petTag, validSteps } from './speed'
import type { Step } from './speed'
import { COL_GAP, SPEED_ROWS, speedLabelParts, speedLayout } from './speedview'
import { addrSuggestions, makeAddrFeed } from './addrcomplete'
import { FLEET_SUMMARY_SCHEMA, FLEET_SUMMARY_V, FLEET_TTL_MS, fleetArgv, fleetSummary, fleetSummaryDocument, fleetSummaryFromDocument, fleetSummaryPath, fleetView, makeFleetFeed, othersView, readFleetSummaryFile, utf8Bytes } from './fleet'
import type { FleetSummary, FleetTask, FleetView } from './fleet'
import type { BandPageId, BarTabId, ScrollView } from './tabs'
import { BODY_ROWS, MAIN_CONTENT_ROWS, SHELL_MENUS, SHELL_MIN_ROWS, SHELL_ROWS, type ShellMenuId, type ShellPlan, cardRows, freshCount, isCompact, leftItems, leftTitle, legacyUsageRows, newestSeq, nextShellMenu, parseRoom, progressSegs, roomLines, shellContentRows, shellGeometry, shellPlan } from './shell'
import { collapsedRowMark, initialBandCollapsed, toggleBand, toggleFold, type BandTarget } from './bandfold'
import type { Card } from './shell'
import type { LeftItem } from './shell'
import type { FleetLaneSum, RoomRow } from './shell'
import { followCard, parseSavedNav, scrollFields, type SavedNav } from './navstate'
import { drawDock } from './dock/draw'
import { painterNamed } from './dock/painter'
import type { DockFrame, DockPainter, DockView } from './dock/types'
import { buildDockView } from './dock/view'
import { paneRank, focusAnchorKey, Pane, noteInputKey, resetNoteInputs, SCROLL_PAGES } from './pane'
import { routeKey } from './pages/keys'
import { PANE_COLS, WIDE_MIN_COLS, WIDE_MIN_ROWS, decideDockFor, wideNext } from './wide/geometry'
import { WIDE_BAND_TABS, WIDE_TABS, listRowText, wideBand, wideStatusText } from './wide/band'
import { wideAsk } from './wide/ask'
import type { WideListRow } from './wide/band'
import { wideCrossNote, wideDecide } from './wide/decide'
import type { WideCard, WideDecideInput, WideDecideOverflow } from './wide/decide'
import { WideBandTree } from './wide/tree'
import type { PaneModel } from './wide/pane'
import { wideNow } from './wide/now'
import { wideDispatch } from './wide/dispatch'
import { wideReview } from './wide/review'
import { METER_MAX_BYTES, METER_PACK_SUBDIR, meteringPaneBlock, meteringWideRows, parseMeterPack } from './pages/metering'
import type { MeterPack } from './pages/metering'
import { wideSpend } from './wide/spend'
import { wideHygiene } from './wide/hygiene'
import { wideFleet } from './wide/fleet'
import { wideTodo } from './wide/todo'
import { ctxPctOf, untilText } from './wide/data'
import { wideHelp } from './wide/help'
import type { KeyAction } from './pages/keys'
import { decideReduce, LIST_LAYER_CLEAR, NO_NAV, v74Pool, isMergedLayout } from './pages/decide'
import type { DecideNav } from './pages/decide'
import { STRIP_SPLIT_COLS, decideLayoutMode, decideListMode, decideTwoColumnNav } from './pages/layout'
import type { DecideLayoutMode } from './pages/layout'
import { SEATS_TIMEOUT_MS, seatQuota, v74PmCounts } from './pages/now'
import { PAGES, EXTRA_PAGES } from './pages/index'
import { ASKS_LIST_TAIL, awaitingArgv, cutTitle, makeAsksFeed, makeAwaitingFeed, makeDecideFeed, makeKReviewFeed, makePmFeed, KR_LIST_TAIL, mergeDecideCards } from './v74/feeds'
import { askBandRows, openAskRows, MAX_OPEN_ITEMS } from './askband'
import { isCardExpired, offerTodo, pickIndex, pickKeys, PICK_KEYS, sortDecideCards, V74_KEY, V74_PAGES } from './v74/contract'
import type { CardNav, DecideCard, PmStatus, TodoCard, V74Ctx } from './v74/contract'
import { v74Keylog } from './v74/keylog'
import { boxFrameRows, dockFrameRows, paneFrameHeight, wheelPendingList } from './pages/frame'
import type { PageId } from './pages/frame'
import { FOLD_AT, rowsOf as fleetRowsOf } from './pages/fleet'
import { DEFAULT_REVIEW_VIEW } from './pages/review'
import { spendFocusRows } from './pages/spend'
import { FILL_PRESS } from './commandtab'
import { type ScrollModel, applyScroll, fixedWindow, keyed, newScroll, scrollHook } from './scroll'
import type { ShowRequest } from '../viewer/model'
import { reopenLook, showPath } from '../viewer/show'
import { recordShowLook as recordShowLookCore } from '../core/show-look'
import {
  DECIDE_REPLY_HEAD,
  acceptanceToast, autoResidueCount, bandCardNote, decideDialog, decideFillText, decideFixing, decideHeld, decideJobLocks, decideLine, decideOpen, decidePick, cleanTargets, normalizeAbs, decideReply, NO_DECIDE, makeRecentTracker, bandFactsDocument, bandLine1, bandView, buildSections, checkEnvelope, sourceMoved, sourcesOf, commonDirOf, commonDirOfGitdir, gitdirOfGitFile, countsOf, ctxShown, ctxText, earliestReceiptMs, executionToast,
  isStepCard, BAND_NARROW_STEPS, displayWidth, fittedBandWidth, layoutBand, layoutBandLine, v74FitBand, slotFleet, headerText, hhmm, projectName as projectNameOf, isKey, isSectionId, isObject, isPlainRoot, jobOf, longestPrefixKey, markerRepoRootOf, mergeDecisions, mergeDurableDecisions, DECISION_STORE_SCHEMA, mergeEnvelopes, mergeJobModels, NO_SECTIONS, PANE_TABS, paneRows, parseJson, portOf, readAttention, readTurn, readDecisions, readDurableDecisionFiles,
  readForeman, readLoadSource, readSpendHistory, hourlySpend, readJobModel, readManifest, readMarker, readQc, readQcAt, readResidue, readReview, readStageWalk, readTasks, reviewLink, sanitizeSid, scopeKeyOf, sessionUsd,
  paneWidth, DEFAULT_PANE_COLS, slotTab, slotUnfolds, sparkText, truncateToWidth, spendOf, startMsOf, stateText, stalledCount, POINTER_SCHEMA, NO_DETAIL, usd, scanBackground, lastOutputLine, bgLabel, readQuota, readAccount,
} from './model'
import type { AccountView, ActivityItem, Counts, DecideJob, DecideState, DecisionsView, RecentGroup, EnvelopeCheck, JobModel, Json, LiveDecision, LiveSnapshot, Manifest, DurableAwaiting, PaneLine, PaneTab, Seg, Slot, SlotId, QuotaWindow, Sources, SourceGroup } from './model'

const TICK_MS = 5000
const FACTS_PRUNE_MS = 60_000
const FACTS_TMP_STALE_MS = 5 * 60 * 1000
const PANE_ID = 'autopilot-live'
const V74_FRAME_MIN = 4
// V74_FRAME_MAX is gone (operator 2026-11-29 via PM 01M8KBE3: 展開就用到 host 上限). The host's own maxRows is the only cap.
const MAX_PATH_FILES = 256
const MAX_RECEIPT_FILES = 64
const MAX_CAMPAIGN_ROOTS = 8 // session-mode.js CAMPAIGN_ROOTS_MAX

// Module state. A hot reload drops it and session.start rebuilds it (the first tick refills the snapshot at once).
// What the owner picked and typed on the 待決 tab is NOT here: a drawing's inputs belong in $.state (below), so a hot reload keeps them.
let snapshot: LiveSnapshot | null = null
// the 待決 tab's picks, notes and what was already sent, by decision id (the contract is types/index.d.ts, named by plugin.json)
const DECIDE = atom({ plugin: 'autopilot', key: 'decide' } as const, NO_DECIDE)
const DECIDE_KEEP_MS = 24 * 3600 * 1000 // a sent question the session never closed is forgotten after a day
// The frozen sends (DecideJob, undomin1-1224) mirror whole into $.store's decide.pending on every change: queued writes, never a read-modify-write.
// Read once per conversation start (revivePending); a failed read counts as none and the mirror stays silent until a new job is frozen this session.
export const PENDING_KEY = 'decide.pending'
let pendingWrite: Promise<unknown> = Promise.resolve()
let pendingStoreReady = false
let pendingNewJobs = false
let pendingStoreForeign = false // the store holds something that is not a job list: it is never overwritten (undokey1224 rule 3)

function parsePendingJobs(raw: string): DecideJob[] {
  const v: unknown = JSON.parse(raw)
  if (!Array.isArray(v)) throw new Error('not a job list')
  // the card and answer fields the notice and the send read (jobState, decideLine, the registration): one of them missing is unreadable
  const isCard = (c: unknown, id: unknown): boolean => isObject(c) && c.id === id && typeof c.question === 'string' && Array.isArray(c.options) && c.options.every(o => isObject(o) && typeof o.label === 'string')
  const isAnswer = (a: unknown): boolean => isObject(a) && ('option' in a || 'freeText' in a) && (!('option' in a) || typeof a.option === 'string') && (!('freeText' in a) || typeof a.freeText === 'string')
  const isJob = (j: unknown): j is DecideJob => isObject(j) && typeof j.id === 'string' && typeof j.seq === 'number' && typeof j.until === 'number' && isCard(j.card, j.id) && isAnswer(j.answer)
  // one entry this version cannot read: dropping it would erase it with the next write, so the whole list counts as unreadable
  if (!v.every(isJob)) throw new Error('an entry is not a job')
  return v
}

// the write-through mirror of every job change (queued, never read-modify-write): the store keeps every job that can still go out so a conversation
// restart can revive them; a taken one has nothing left to send
export function mirrorPending($: EngineInterface, before: readonly DecideJob[], after: readonly DecideJob[]): void {
  if (pendingStoreForeign) return
  if (after.length > before.length) pendingNewJobs = true
  if (!pendingStoreReady && !pendingNewJobs) return
  pendingWrite = pendingWrite.then(() => $.store.set(PENDING_KEY, JSON.stringify(after.filter(j => j.taken !== true)))).catch(() => undefined)
}

// the DECIDE update every job function goes through: it mirrors a changed job list to the store on the way out
function jobUpdate($: EngineInterface, fn: (s: DecideState) => DecideState): Promise<void> {
  return update($, DECIDE, s => {
    const next = fn(s)
    if (next.pending !== s.pending) mirrorPending($, s.pending ?? [], next.pending ?? [])
    return next
  })
}

// A conversation start reads the mirror once: a countdown from the previous conversation never sends into this one, so every job read
// (from the store, and any the atom still held) arrives `unsent` — the card draws 這張還沒送出 and sending again does the rest.
// A plugin reload does NOT pass here: its countdown keeps running (startLive restarts the ticker).
// conversation start: the jobs read back from the store are all `unsent` (a gone process never sends by itself); a read failure counts as none
export async function revivePending($: EngineInterface): Promise<void> {
  await pendingWrite // the writes the mirror queued land before the read (undomin4-1224): a job frozen just before the start is in the read
  const raw = await $.store.get(PENDING_KEY).catch(() => undefined)
  let fromStore: DecideJob[] | null = null
  if (typeof raw === 'string') { try { fromStore = unsentJobs(parsePendingJobs(raw)) } catch (_e) { fromStore = null } }
  pendingStoreReady = fromStore !== null
  pendingStoreForeign = fromStore === null && raw !== undefined && raw !== null
  await update($, DECIDE, s => {
    const cur = (s.pending ?? []).filter(j => isObject(j) && typeof j.id === 'string')
    if (cur.length === 0 && (fromStore === null || fromStore.length === 0)) return s
    const byId = new Map<string, DecideJob>((fromStore ?? []).map(j => [j.id, j]))
    for (const j of cur) byId.set(j.id, j) // the atom's copy is the later write
    const jobs = unsentJobs([...byId.values()]) // nothing is in flight across a conversation boundary
    // undokey1224 必修1: a fresh process has no picks — the card shows the answer its job carries, so the owner sees what a resend sends
    const picks = { ...s.picks }
    const notes = { ...s.notes }
    for (const j of jobs) {
      const own = jobState(j)
      if (picks[j.id] === undefined && own.picks[j.id] !== undefined) picks[j.id] = own.picks[j.id]
      if ((notes[j.id] ?? '') === '' && own.notes[j.id] !== '') notes[j.id] = own.notes[j.id]
    }
    return { ...s, picks, notes, hold: {}, pending: jobs }
  })
}
// The test kit evaluates this file twice (the plugin module and the test's import). A real /reload-plugins
// re-runs register in the plugin module; the kit cannot, so the reload flags and the clock handles live on
// globalThis and both evaluations share them. One module in production: this is that module's own state.
type ClockHandle = { cancel: () => void }
type LiveProc = { started: boolean; rearmed: boolean; tidy: boolean; timer?: ClockHandle; hold?: ClockHandle }
function liveProc(): LiveProc {
  const g = globalThis as { __apLiveProc?: LiveProc }
  if (g.__apLiveProc === undefined) g.__apLiveProc = { started: false, rearmed: false, tidy: false }
  return g.__apLiveProc
}
// /reload-plugins drops the plugin's clock subscriptions. The kit does not, so tests call this same cancel
// (session.end exit uses it too).
export function dropLiveTimers(): void {
  const p = liveProc()
  if (p.timer !== undefined) { p.timer.cancel(); p.timer = undefined }
  if (p.hold !== undefined) { p.hold.cancel(); p.hold = undefined }
}
let factsPrunedAt = -Infinity // band-facts cleanup runs at most once a minute; session.start resets it
let petText: string | null = null // `Name Lv.N` from codeforge's pet.json, read every refresh; null draws no pet
let paneTab: PaneTab = 'now'
let panePage: PageId = 'now'
let cursorCardId: string | null = null // the card the cursor stands on; inserts ahead of it move the index, not the card
// Panefix1224: the id of the card the cursor stood on when it was withdrawn under the two-column
// draw. Until the user walks to another card (↑↓/j/k) or clicks one, a/b/c, m and Enter do
// nothing (decideReduce blocks them on nav.anchorGone) and the page names it — the card under
// the cursor is the neighbour the user never chose to answer. Single column keeps the
// list-fallback protection. Cleared only by that user action, or when the withdrawn card itself
// comes back into the list (a poll re-render never lifts the guard on its own).
let anchorGoneId: string | null = null
// Panefix2: the id of the card that left the two-column draw because the user answered it
// themselves (it is in decideState.sent). Not a guard — the keys stay live — the page only
// says 上一張已送出 until the user walks to another card. Cleared by the same user action,
// or when the sent card itself comes back (undo window).
let anchorSentId: string | null = null
let navRestored = false // saveNav is a no-op until startLive has finished restoring
let navWritten = '' // last string handed to the store; a same snapshot does not write again
// the Fleet tab's feed (fleet.ts): `fleet tasks --tree --json`, kicked on every tick and when the Fleet tab is drawn. The TTL inside the feed keeps the runs 30 s apart.
// Never awaited by a render.
const fleetFeed = makeFleetFeed()
const addrFeed = makeAddrFeed() // B73: the prompt box's @@ / p# completion rows, answered from this cache
const pmFeed = makePmFeed()
const decideFeed = makeDecideFeed()
const kreviewFeed = makeKReviewFeed()
const asksFeed = makeAsksFeed()
const awaitingFeed = makeAwaitingFeed()
let durableOpenCards: DecideCard[] = [] // open-decision.js store, refreshed with the snapshot; merged with the fleet list by card id
let durableAwaiting: DurableAwaiting[] = [] // the store's answered cards still waiting on the operator's own step (awaiting_operator_action); the decide page's 等你動手 block
let durableStoreKnown = false
let anchorSeenInFleet: string | null = null
const durableClosedIds = new Set<string>() // ids s wrote to the card store; the fleet list can still name them until the next fetch
export function v74ArrowFromScroll(page: string, by: number): { kind: 'move'; by: 1 | -1 } | null {
  if ((page !== 'decide' && page !== 'todo') || by === 0) return null
  return { kind: 'move', by: by > 0 ? 1 : -1 }
}
// Host ui.scroll (scrollmath.ts: the event is { component, by, offset, bodyRows, contentRows }).
// AbovePrompt is the band site. A one-row by on any other component except Pane is the same arrow:
// spatial focus does not emit ui.scroll, and a Down that still arrives as scroll must move the cursor.
export function v74HostScroll(e: { by?: number; component?: string }, page: string, open: boolean, legacy: boolean | null, textMode: boolean): { kind: 'move'; by: 1 | -1 } | null {
  if (!open || legacy === true || textMode) return null
  if (e.component === 'Pane') return null
  if (typeof e.by !== 'number' || e.by === 0) return null
  if (e.component !== 'AbovePrompt' && e.component !== undefined && Math.abs(e.by) !== 1) return null
  return v74ArrowFromScroll(page, e.by)
}
export function v74FocusAt(e: { element?: unknown; key?: unknown }): number | null {
  return v74CursorFromFocus(e.element) ?? v74CursorFromFocus(e.key)
}
// P0 01M8KK4X (fleet 01M8KK4XR2EF9H5H5RCRQGMW1T): a repaint (the 5s liveTick, a feed resolve) re-lands the host
// ring and fires a ui.focus that names no element. It used to cancel note mode and wipe the operator's unsent
// draft. The decision: an unnamed focus while the note Input is armed either releases it (cancel, empty buffer —
// unchanged) or keeps the draft alive (rearm). A NAMED focus is a real leave: null, the handlers below run.
export function v74NoteFocusAction(textMode: boolean, noteArmed: boolean, named: string | undefined, textBufLen: number): 'cancel' | 'rearm' | null {
  if (!textMode || !noteArmed) return null
  if (named !== undefined && named !== '') return null
  return textBufLen === 0 ? 'cancel' : 'rearm'
}
// Speed text for the v7.4 band, including when nothing was timed (the bare row and the snapshot row).
export function v74SpeedText(steps: readonly Step[], pet: string | null = null): string {
  const parts = speedLabelParts(steps, pet) ?? [
    { role: 'bolt' as const, text: GLYPHS.structure.speed + ' ' },
    { role: 'value' as const, text: GLYPHS.structure.empty },
    { role: 'unit' as const, text: ' tok/s' },
  ]
  return parts.map(s => s.text).join('')
}
// tok/s and the fleet word stay on the v7.4 row. Dropping the word left `│  │` where 艦隊 had been.
const V74_NARROW = BAND_NARROW_STEPS.map(step => step.filter(id => id !== 'speed' && id !== 'fleetWord')).filter(step => step.length > 0)
function v74SpeedParts(steps: readonly Step[], pet: string | null) {
  return speedLabelParts(steps, pet) ?? [
    { role: 'bolt' as const, text: GLYPHS.structure.speed + ' ' },
    { role: 'value' as const, text: GLYPHS.structure.empty },
    { role: 'unit' as const, text: ' tok/s' },
  ]
}
export function v74CursorFromFocus(element: unknown): number | null {
  if (typeof element !== 'string') return null
  const m = /^card:(\d+)$/.exec(element)
  return m === null ? null : Number(m[1])
}
// A focus event whose element is already the cursor's card must not write that index again.
// The host sends focus card:N and then the cursor event; applying the focus index last puts the ▸ back.
export function v74FocusCursor(cursor: number, element: unknown): { kind: 'cursor'; at: number } | null {
  const at = v74CursorFromFocus(element)
  if (at === null || at === cursor) return null
  return { kind: 'cursor', at }
}
// r7-1 keylog: with the selected head no longer a Button, the band's focus ring sits on the current
// tab (tab:decide) and the arrows walk it along the strip (tab:dispatch, tab:review, ...) without a
// ui.scroll. On the 待決/待辦 pages a person's move to another tab is the arrow: the ring stays and the
// cursor moves. Tab order is the strip's (V74_PAGE_ORDER); a jump of more than one is the wrap.
const V74_PAGE_ORDER = ['now', 'decide', 'dispatch', 'review', 'spend', 'hygiene', 'fleet', 'todo', 'help']
export function v74TabStep(page: string, element: unknown, origin: unknown, anyPage = false): { kind: 'move'; by: 1 | -1 } | null {
  if ((!anyPage && page !== 'decide' && page !== 'todo') || typeof element !== 'string') return null
  if ((origin as { kind?: unknown } | undefined)?.kind !== 'person') return null
  const m = /^tab:(\w+)(?::\d+)?$/.exec(element)
  if (m === null || m[1] === page) return null
  const from = V74_PAGE_ORDER.indexOf(page)
  const to = V74_PAGE_ORDER.indexOf(m[1])
  if (from < 0 || to < 0) return null
  const d = to - from
  const by = Math.abs(d) === 1 ? d : -Math.sign(d)
  return { kind: 'move', by: by > 0 ? 1 : -1 }
}
// the 現況 page's 產線 counts (✗ fail, ⊘ parked, ⋯ unknown, ◉ running) as the band's chips: failed, stuck(⊘), waiting(⋯), running
export function v74LineCounts(pm: PmStatus): { failed: number; stuck: number; running: number; waiting: number; normal: number } {
  const c = v74PmCounts(pm)
  return { failed: c.fail, stuck: c.idle, running: c.ok, waiting: c.unknown, normal: 0 }
}
export function v74BareBandSlots(own: string, fleet: { stuck: number; running: number; waiting: number } | null, decideN: number, t: T): Slot[] {
  const fleetSlot = slotFleet(fleet ?? { stuck: 0, running: 0, waiting: 0 }, t, true)
  return [
    { id: 'verdict', segs: [{ text: own.split(' · ')[0], bold: true }] },
    ...(fleetSlot === null ? [] : [fleetSlot]),
    { id: 'hygiene', segs: [{ text: t('v74.b.source_word'), dim: true, tag: 'chip' }, { text: ' ', tag: 'chip' }, { text: t('band.src_unknown'), dim: true, tag: 'chip' }] },
    { id: 'decide', segs: [{ text: t('v74.b.decide_word'), dim: true, tag: 'chip' }, { text: ' ', tag: 'chip' }, { text: String(decideN), tag: 'chip' }] },
  ]
}
export function v74CurCard(page: string, showBox: boolean, wide: boolean, listMode: boolean, cursorCard: DecideCard | null, firstOpenCard: DecideCard | null): DecideCard | null {
  return page === 'decide' && showBox && (wide || !listMode) ? cursorCard : firstOpenCard
}
function mergedDecide(nowMs: number): DecideCard[] | null {
  const merged = mergeDecideCards(decideFeed.cards(), durableOpenCards)
  if (merged === null) return null
  const open = durableClosedIds.size === 0 ? merged : merged.filter(c => !durableClosedIds.has(c.id))
  return sortDecideCards(open, nowMs)
}
function liveToDecideCard(d: LiveDecision): DecideCard | null {
  if (d.id === null || d.id === '') return null
  const opened = d.opened_at === null ? NaN : Date.parse(d.opened_at)
  return {
    id: d.id, title: d.title ?? (d.question !== '' ? cutTitle(d.question) : d.id.slice(0, 8)), question: d.question, background: d.background,
    options: d.options.map(o => ({ label: o.label, detail: o.description, recommended: d.recommendation === o.label })),
    ...(d.operator_steps !== undefined && d.operator_steps.length > 0 ? { operator_steps: d.operator_steps } : {}),
    ...(Number.isFinite(opened) ? { openedAtMs: opened } : {}),
  }
}
const NO_V74_NAV: CardNav = { cursor: 0, picks: {}, notes: {}, noteMode: false }
const V74_NAV = atom({ plugin: 'autopilot', key: 'v74_nav' } as const, NO_V74_NAV)
// Nobody watching (no tmux client attached to this pane's session, or its window is not the shown one) = no fleet CLI poll; the feeds keep their last data. tmux not in use
// (no TMUX in the env), or a probe that fails, polls as before. One probe per SEEN_TTL_MS (pollgate.ts), shared by the three polls.
// First fill: while the pane is open (v74Open), a feed that has never had data fetches even unseen (the feed's TTL spaces retries); with data the gate applies as above.
let seenGate = makeSeenGate() // per session: startLive makes a new one, like consoleFeed
async function pollSeen($: EngineInterface, nowMs: number): Promise<boolean> {
  return seenGate.check(async () => {
    const tmux = await $.env.get('TMUX').catch(() => undefined)
    if (typeof tmux !== 'string' || tmux.trim() === '') return null
    const pane = await $.env.get('TMUX_PANE').catch(() => undefined)
    return $.process.run(seenArgv(typeof pane === 'string' ? pane.trim() : undefined), { timeoutMs: SEEN_TIMEOUT_MS })
  }, nowMs)
}
function kickV74($: EngineInterface, nowMs: number): void {
  void pollSeen($, nowMs).then(seen => { if (seen || v74Open) kickV74Seen($, nowMs, seen) }, () => {}).catch(() => {})
}
function kickV74Seen($: EngineInterface, nowMs: number, seen = true): void {
  // nice -n 10 comes from the cache layer (fleetcache.ts prefixes every real fleet start)
  const run = (argv: readonly string[]) => bandCache($).run(argv, 8_000)
  const cold = (ms: number | null) => seen || ms === null
  if (cold(pmFeed.fetchedMs())) void pmFeed.refresh(run, nowMs).then(r => { if (r) void $.ui.invalidate('ui.render') }).catch(() => {})
  if (cold(decideFeed.fetchedMs())) void decideFeed.refresh(run, nowMs).then(r => {
    if (!r) return
    const feed = decideFeed.cards()
    if (feed === null) { void $.ui.invalidate('ui.render'); return }
    void syncHeldElsewhere($, feed).then(() => $.ui.invalidate('ui.render')).catch(() => { void $.ui.invalidate('ui.render') })
  }).catch(() => {})
  // pm-ask.js shares one grouping algorithm with the CLI; AUTOPILOT_PM_ASK_BIN overrides the script path (tests, a pinned copy)
  if (cold(asksFeed.fetchedMs())) void $.env.get('AUTOPILOT_PM_ASK_BIN').then(bin => {
    const script = typeof bin === 'string' && bin.trim() !== '' ? bin.trim() : $.plugin.root + '/scripts/pm-ask.js'
    return asksFeed.refresh(run, ['node', script, ...ASKS_LIST_TAIL], nowMs)
  }).then(r => { if (r) void $.ui.invalidate('ui.render') }).catch(() => {})
  // knowledge-review candidates (審查 候選教訓, fleet 01M8ARXSD4): the plugin tree's knowledge-review.js; AUTOPILOT_KREVIEW_BIN overrides it (tests, a pinned copy)
  if (cold(kreviewFeed.fetchedMs())) void krListArgv($).then(argv => kreviewFeed.refresh(run, argv, nowMs)).then(r => { if (r) void $.ui.invalidate('ui.render') }).catch(() => {})
  // 等你動手 follows the store's status at every poll (PM 01M8N4VP): open-decision.js show --json; AUTOPILOT_DECIDE_STORE_BIN overrides it (tests, a pinned copy).
  // The read runs direct (bandRawRunner), never through the per-host cache: the cache key is the argv alone (fleetcache.ts keyOf) and every seat runs the same
  // `node …/open-decision.js show --json`, so two seats in different repos would read each other's cards — or a seat would read the other's empty store as its own.
  if (cold(awaitingFeed.fetchedMs())) void awaitingListArgv($).then(argv => awaitingFeed.refresh(bandRawRunner($), argv, nowMs)).then(r => { if (r) void $.ui.invalidate('ui.render') }).catch(() => {})
}
// the awaiting feed reads the decision store itself (not the fleet list): the script sits in the plugin tree; the bin is resolved once per session (tests pin it through AUTOPILOT_DECIDE_STORE_BIN)
let awaitingBin: string | null = null
async function awaitingListArgv($: EngineInterface): Promise<readonly string[]> {
  if (awaitingBin === null) {
    const bin = await $.env.get('AUTOPILOT_DECIDE_STORE_BIN')
    awaitingBin = awaitingArgv(typeof bin === 'string' ? bin : undefined, $.plugin.root)[1]
  }
  return awaitingArgv(awaitingBin, $.plugin.root)
}
// knowledge-review candidates: the script sits in the plugin tree; the bin is resolved once per session (tests pin it through AUTOPILOT_KREVIEW_BIN)
let krBin: string | null = null
async function krListArgv($: EngineInterface): Promise<readonly string[]> {
  if (krBin === null) {
    const bin = await $.env.get('AUTOPILOT_KREVIEW_BIN')
    krBin = typeof bin === 'string' && bin.trim() !== '' ? bin.trim() : $.plugin.root + '/scripts/knowledge-review.js'
  }
  return ['node', krBin, ...KR_LIST_TAIL]
}
async function krDecideArgv($: EngineInterface, cmd: 'approve' | 'reject', key: string): Promise<readonly string[]> {
  await krListArgv($)
  return ['node', krBin!, cmd, key]
}
const V74_TODO: TodoCard[] | null = null // the todo source (fleet todo --json) is not wired: decision cards do not offer `待辦` (offerTodo) until it is
// exported for the ctx-wiring tests (pane-poll.test.ts): they pin that the awaiting feed's fetchedMs/error reach the 8 待辦 page
// through this builder, not only through a page render.
export async function v74CtxOf($: EngineInterface, withStore = false): Promise<V74Ctx> {
  const nav = await read($, V74_NAV)
  const nowMs = await $.clock.now()
  // The host Pane's 待決 tab stays the retired pointer. Only the band box merges the card store.
  const feed = decideFeed.cards()
  const decide = offerTodo(withStore ? mergedDecide(nowMs) : feed === null ? null : sortDecideCards(feed, nowMs), V74_TODO)
  // An unfetched list must not re-anchor. A card still in the list keeps the cursor on its id; a null anchor or a card that was answered adopts the id at the clamped index and leaves that index.
  if (withStore && decideFeed.cards() !== null) {
    const ids = decide.map(c => c.id)
    const fleetCards = decideFeed.cards()
    if (cursorCardId !== null && ids.indexOf(cursorCardId) >= 0) {
      if (cursorCardId === anchorGoneId) anchorGoneId = null // the withdrawn card itself is back: the guard lifts
      if (cursorCardId === anchorSentId) anchorSentId = null // the sent card came back (undo window): the note is stale
      decideLocal = { ...decideLocal, cursor: followCard(ids, cursorCardId, decideLocal.cursor) }
      if (fleetCards !== null && fleetCards.some(c => c.id === cursorCardId)) anchorSeenInFleet = cursorCardId
    } else if (cursorCardId !== null && !durableStoreKnown && anchorSeenInFleet !== cursorCardId) {
      // store was not read: keep anchor, cursor and draft
    } else {
      if (cursorCardId !== null) {
        // Panefix1224: in the two-column draw the withdrawn card would silently hand the right
        // column to the neighbour — record it and let the keys guard until the user re-picks.
        // Panefix2: the judgment counts the card that just left (ids.length + 1), so a two-card
        // draw that loses one keeps the guard — otherwise a/Enter would answer the remaining
        // card the user never chose. A card the user sent themselves (decideState.sent) left
        // for the best reason: no guard, the keys stay live and the page only says it.
        // Panefix3: a narrow window is never two-column, so the judgment above missed the same
        // withdrawal there (80/120 cols, or 200 cols too short) — one card left outside the
        // wide band guards the same way.
        const wasTwoCol = decideTwoColumnNav({ cols: decideCols, effMaxRows: decideMaxRows, cardCount: ids.length + 1, wide: bandWide || decideDock })
        const loneLeft = !bandWide && ids.length === 1
        // 01MB34RQ: the dock is one column but draws the cursor card under the list, so it hands over to the neighbour just
        // as silently - it guards too (decideDock below).
        // undokey1224: a withdrawal that lands while the user is on another page (the block above
        // runs on every box render, not only 待決) guards a card the user never saw — the first
        // look at 待決 would open dead. Only the decide page on screen sets the guard.
        if (framePageId() !== 'decide') {
          anchorGoneId = null
          anchorSentId = null
        } else if ((wasTwoCol || loneLeft || decideDock) && decideState.sent[cursorCardId] === undefined) {
          anchorGoneId = cursorCardId
          anchorSentId = null
        } else {
          anchorGoneId = null
          anchorSentId = wasTwoCol || decideDock ? cursorCardId : null
        }
        clearCardLayer()
        void saveNav($) // the cleared textBuf must reach the store, or a reload restores the draft onto the neighbour card
        decideLocal = { ...decideLocal, opt: NO_NAV.opt, detailOffset: 0 }
      }
      cursorCardId = ids.length === 0 ? null : ids[Math.max(0, Math.min(decideLocal.cursor, ids.length - 1))]
      if (cursorCardId !== null && fleetCards !== null && fleetCards.some(c => c.id === cursorCardId)) anchorSeenInFleet = cursorCardId
    }
  }
  const pmErr = pmFeed.error()
  const decErr = decideFeed.error()
  const fltErr = fleetFeed.error()
  const fleetSum = await readFleetSummary($)
  return {
    pm: pmFeed.status(),
    pmFetchedMs: pmFeed.fetchedMs(),
    pmError: pmErr,
    decide,
    // the store's own view wins (PM 01M8N4VP); the band snapshot's cache covers only the first paint, before the feed's first refresh lands
    awaiting: awaitingFeed.rows() ?? durableAwaiting,
    // the store has been read at least once (8 待辦: an empty read is the normal empty page, not a missing source)
    awaitingFetchedMs: awaitingFeed.fetchedMs(),
    // the store's own damage report (open-decision.js show --json rc 19): the narrow 待決 page names the broken files too, not just the wide band
    damaged: awaitingFeed.damaged() ?? [],
    decideFetchedMs: decideFeed.fetchedMs(),
    decideError: decErr,
    fleetError: fltErr,
    fleetSummary: fleetSum,
    todo: V74_TODO,
    asks: asksFeed.rows(),
    kreview: kreviewFeed.rows(),
    kreviewFetchedMs: kreviewFeed.fetchedMs(),
    kreviewError: kreviewFeed.error(),
    nav,
    keysHeld: v74KeysHeld,
    sendResult: v74SendResult,
    ages: { now: pmFeed.fetchedMs(), decide: decideFeed.fetchedMs(), fleet: fleetFeed.fetchedMs(), todo: awaitingFeed.fetchedMs() },
    errors: { now: pmErr, decide: decErr, fleet: fltErr, todo: awaitingFeed.error() },
  }
}
// The summary other plugins read (PM G33a; fleet.ts `FleetSummary`, `v: 1`): written by the feed after each run, success or failure, never while drawing. Each row is counted
// by the state the Fleet tab draws for it, so the band reader and the tab never disagree.
// P2 also writes ~/.autopilot/state/fleet.json (schema autopilot.fleet/1). The atom stays until P3 移除 atom.
// The empty summary: what the atom holds before its first write, and what the fleet.json reader falls back to (a missing, unreadable, non-JSON or foreign-version file draws the same thing).
const noFleetSummary = (): FleetSummary => ({ v: FLEET_SUMMARY_V, fetchedMs: null, error: null, capped: 0, totals: { needYou: 0, failed: 0, stuck: 0, running: 0, waiting: 0 }, lanes: [], topStuck: null })
const FLEET = atom({ plugin: 'autopilot', key: 'fleet' } as const, noFleetSummary() as FleetSummary)
// The read side of the pane split (P2): the three forge-stats readers below take the published ~/.autopilot/state/fleet.json (kickFleetSeen → publishFleetSummary writes it; the
// same HOME resolution as the write side). The atom write stays until P3; the band reader and the tab now draw one file, so their counts cannot drift apart.
async function readFleetSummary($: EngineInterface): Promise<FleetSummary> {
  const home = await $.env.get('HOME').catch(() => undefined)
  if (typeof home !== 'string' || home.trim() === '') return noFleetSummary()
  const fromFile = await readFleetSummaryFile({ read: p => readText($, p) }, home.trim())
  if (fromFile !== null) return fromFile
  // The file is written by an external publish script; when that run did not land (script missing, process refused,
  // or the caller intercepts $.process.run) the atom kickFleetSeen wrote just before it still holds the same summary.
  // File first, so a published file always wins over a stale atom.
  const fromAtom = await read($, FLEET).catch(() => null)
  // Freshness first: a previous run's atom is not this run's summary, so a missing / non-number / null /
  // future fetchedMs, or one at or past the TTL against $.clock.now(), never falls back.
  if (fromAtom !== null && typeof fromAtom === 'object' && !Array.isArray(fromAtom)) {
    const fetchedMs = (fromAtom as { fetchedMs?: unknown }).fetchedMs
    const nowMs = await $.clock.now().catch(() => Number.NaN)
    if (typeof fetchedMs === 'number' && fetchedMs <= nowMs && nowMs - fetchedMs < FLEET_TTL_MS) {
      // The atom holds the raw summary (no schema field); wrap it as the file reader's document and run
      // the same full validation, so a malformed lane entry leaks no further than the file path would.
      const validated = fleetSummaryFromDocument({ ...fromAtom, schema: FLEET_SUMMARY_SCHEMA })
      if (validated !== null) return validated
    }
  }
  return noFleetSummary()
}
const fleetState = (task: FleetTask): string => stateOf('fleetTask', { state: task.state, stuck: task.stuck !== null, stale: task.stale }).id
// The band's three fleet feeds (pm/decide, fleet tree, console) share ONE per-host cache (fleetcache.ts): a single fleet start per distinct argv per 30 s across
// every seat of this host, single-flight under flock, every real start under `nice -n 10` (hangar M-task 01M8RDFZQ). seatQuota below stays outside: it reads the
// codeforge CLI, not fleet. The host adaptation lives here; the cache module is pure and never touches $.
function bandCacheDeps($: EngineInterface): FleetCacheDeps {
  const run = (argv: readonly string[], timeoutMs: number) => $.process.run(argv, { timeoutMs })
  return {
    run,
    readText: p => $.fs.read(p).then(v => (typeof v === 'string' ? v : null)).catch(() => null),
    writeText: (p, text) => $.fs.write(p, text).then(() => undefined),
    stat: p => $.fs.stat(p).then(st => ({ kind: st.kind, isLink: st.isLink === true })).catch(() => null),
    // the session's clock, not the wall one: the cache's TTL moves when the session's time moves (tests move it); the catch keeps the never-throw contract
    clock: () => $.clock.now().catch(() => Date.now()),
    envGet: name => (name === 'XDG_RUNTIME_DIR' ? $.env.get('XDG_RUNTIME_DIR') : Promise.resolve(undefined)), // L11: literal env names
    nonce: () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
  }
}
// one cache per session (reset in startLive: a new session's $ rebuilds it; the on-disk cache dir is shared across seats and sessions by design)
let bandCacheInstance: FleetCache | null = null
function bandCache($: EngineInterface): FleetCache {
  if (bandCacheInstance === null) bandCacheInstance = makeFleetCache(bandCacheDeps($))
  return bandCacheInstance
}
// the fleet CLI reads, 5 s each, through the shared per-host cache
function cliRunner($: EngineInterface) {
  return (argv: readonly string[]) => bandCache($).run(argv, 5000)
}
// the raw exec the cache wraps (the adapter's own run): direct callers bypass the cache — the kreview a/x decision write and its
// forced list refresh, and the awaiting store read (the cache key is the argv alone; two seats in different repos run the same
// open-decision.js argv and would read each other's cards)
export function bandRawRunner($: EngineInterface) {
  return (argv: readonly string[]) => bandCacheDeps($).run(argv, 5000)
}
async function publishFleetSummary($: EngineInterface, summary: FleetSummary): Promise<void> {
  const home = await $.env.get('HOME').catch(() => undefined)
  if (typeof home !== 'string' || home.trim() === '') return
  const dest = fleetSummaryPath(home.trim())
  const script = $.plugin.root + '/' + FLEET_PUBLISH_SCRIPTS[0]
  if (!(await $.fs.exists(script).catch(() => false))) return
  let exitCode = -1
  await execScript($, FLEET_PUBLISH_SCRIPTS[0], [dest, JSON.stringify(fleetSummaryDocument(summary))], undefined, 15_000, code => { exitCode = code })
  if (exitCode !== 0) throw new Error('fleet summary publish failed')
}
function kickFleet($: EngineInterface, nowMs: number): void {
  void pollSeen($, nowMs).then(seen => { if (seen || (v74Open && fleetFeed.fetchedMs() === null)) kickFleetSeen($, nowMs) }, () => {}).catch(() => {})
}
function kickFleetSeen($: EngineInterface, nowMs: number): void {
  void fleetFeed.refresh(cliRunner($), fleetArgv($.plugin.root), nowMs).then(async ran => {
    if (!ran) return
    const summary = fleetSummary(fleetView(fleetFeed, nowMs), fleetState)
    await update($, FLEET, () => summary) // P3 移除 atom
    await publishFleetSummary($, summary).catch(() => undefined)
    void $.ui.invalidate('ui.render')
  }, () => {}).catch(() => {})
}
// codeforge's forge-stats band is drawn in this session: its heartbeat `<live_base>/codeforge/mod-alive/<sid>.json` (schema codeforge.mod-alive/1, written every 2 s) is this
// session's, at most FORGE_ALIVE_MS old and says layout `band`. `summaryRow`: it also says `summary_row: true`, the forge-stats that draws the one-line summary on the row
// under the band (PM G33, TUI guideline 1.1 rule 3). An older one answers a one-row ask with its own speed label, so it is never handed that row (BL-0359).
// The file is stat'ed before it is read: only a regular file, not itself a symbolic link, at most FORGE_ALIVE_MAX_BYTES; then the text is held to the same bound in UTF-8
// bytes. A link, a directory, a FIFO or device, a big file or any error is no heartbeat, and the tick goes on. `$.fs` has no lstat and no bounded read, so a file swapped
// between the stat and the read is held only by the size check after. Read by the tick only, never by a render.
const FORGE_ALIVE_MS = 10_000
const FORGE_ALIVE_MAX_BYTES = 4096
export async function forgeAliveAt($: EngineInterface, liveBase: string, nowMs: number): Promise<boolean> {
  try {
    const sid = await $.session.id()
    const path = liveBase + '/codeforge/mod-alive/' + sanitizeSid(sid) + '.json'
    const st = await $.fs.stat(path)
    if (st.kind !== 'file' || st.isLink || !(st.size <= FORGE_ALIVE_MAX_BYTES)) return false
    const text = await $.fs.read(path)
    if (typeof text !== 'string' || text.length > FORGE_ALIVE_MAX_BYTES || utf8Bytes(text) > FORGE_ALIVE_MAX_BYTES) return false
    const parsed = parseJson(text)
    if (!parsed.ok || !isObject(parsed.value)) return false
    const v = parsed.value
    const age = typeof v.written_at_ms === 'number' ? nowMs - v.written_at_ms : NaN
    return v.schema === 'codeforge.mod-alive/1' && v.session_id === sid && v.layout === 'band' && age >= 0 && age < FORGE_ALIVE_MS && v.summary_row === true
  } catch (_e) {
    return false
  }
}
async function forgeBand($: EngineInterface, nowMs: number): Promise<boolean> {
  return getLiveBaseSeen() === null ? false : forgeAliveAt($, getLiveBaseSeen() as string, nowMs)
}
let forgeSummaryRow = false // set by the tick from the heartbeat; the band's draw reads it, never the file
async function fleetFor($: EngineInterface): Promise<FleetView | null> {
  if (paneTab !== 'fleet') return null
  const nowMs = await $.clock.now()
  kickFleet($, nowMs)
  return fleetView(fleetFeed, nowMs, await readOthers($, nowMs))
}
// The other hosts' cards: two files the PM host keeps in its state dir (scripts/fleet-card-mirror.js; AUTOPILOT_CARD_MIRROR_DIR, else XDG_STATE_HOME or HOME/.local/state, then autopilot/).
// Read only, while the Fleet tab is drawn; nothing is run and nothing is written.
async function readOthers($: EngineInterface, nowMs: number): Promise<ReturnType<typeof othersView>> {
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '') // $.env.get takes a literal name at every call site (the mod loader refuses a variable)
  const over = text(await $.env.get('AUTOPILOT_CARD_MIRROR_DIR').catch(() => undefined))
  const xdg = text(await $.env.get('XDG_STATE_HOME').catch(() => undefined))
  const home = text(await $.env.get('HOME').catch(() => undefined))
  const dir = over !== '' ? over : xdg !== '' ? xdg.replace(/\/$/, '') + '/autopilot' : home !== '' ? home.replace(/\/$/, '') + '/.local/state/autopilot' : null
  if (dir === null) return othersView(null, null, nowMs)
  return othersView(await readText($, dir.replace(/\/$/, '') + '/fleet-card-mirror.json'), await readText($, dir.replace(/\/$/, '') + '/fleet-card-todo.json'), nowMs)
}
// the operator's place (tab, card cursor, unsent note, scroll offsets), kept in the plugin store per cwd; startLive restores it (navstate.ts)
function navSnapshot(): SavedNav {
  const decide: SavedNav['decide'] = {
    cursor: decideLocal.cursor,
    folded: decideLocal.folded,
    textMode: decideLocal.textMode,
    textBuf: decideLocal.textBuf,
    opt: decideLocal.opt,
    bgOpen: decideLocal.bgOpen,
    compactExpanded: decideLocal.compactExpanded === true,
    tab: decideLocal.tab, // Fleet 01M9X56WY2: 待決/我問 tab (the 我問 cursor/expand ride along so a reload keeps both)
    askCursor: askPaneCursor,
    askExpanded: askPaneExpanded,
  }
  if (typeof decideLocal.detailOffset === 'number') decide.detailOffset = decideLocal.detailOffset
  return {
    v: 1,
    panePage,
    paneTab,
    cursorCardId,
    decide,
    pageView,
    pageScroll: { ...pageScroll },
    pendingList: scrollFields(pendingScroll.list),
    pendingDetail: scrollFields(pendingScroll.detail),
    pendingCursor: pendingScroll.cursor,
    decideScroll: scrollFields(decideScroll),
  }
}
async function saveNav($: EngineInterface): Promise<void> {
  if (!navRestored) return
  const prev = navWritten
  try {
    const body = JSON.stringify(navSnapshot())
    if (body === navWritten) return
    navWritten = body
    await $.store.set('live.nav:' + (await $.session.cwd()), body)
  } catch (_e) {
    navWritten = prev
  }
}
// one tick of the shared timer: the Fleet fetch rides along (never awaited, its failure dropped) and the tick returns refresh's promise, as before G23, rather than
// dropping it (review g1). Nothing awaits that promise today: the engine's `$.clock.every` ignores what its callback returns and the test kit's `clock.advance`
// resolves once the event loop settles; refresh catches its own failures. ui-lint TICK_SHAPE holds the shape.
export function liveTick($: EngineInterface): Promise<void> {
  void syncRollbacks($).then(restored => { if (restored) void $.ui.invalidate('ui.render') }).catch(() => {})
  void fleetTick($).catch(() => {})
  return refresh($)
}
async function fleetTick($: EngineInterface): Promise<void> {
  void liveTidy($).catch(() => {}) // the reload tidy (undomin8-1224): a refused write leaves liveTidyPending set and the next tick retries
  void saveNav($) // catch-all: offsets moved by a click or ui.scroll reach the store within a tick
  const paneOpenNow = bandExpand.expanded ? 1 : 0
  if (paneOpenWritten !== paneOpenNow) {
    paneOpenWritten = paneOpenNow
    void update($, PANE_OPEN, () => paneOpenNow).catch(() => undefined)
  }
  const nowMs = await $.clock.now()
  await consoleTick($).catch(() => undefined) // the console mode and its snapshot (below); the tick is the only place either is read
  await readMeterPack($).catch(() => { meterPack = null })
  // NOT gated by the console mode: the framed pages (現況 · 待決 · 艦隊 · 額度 · 花費 ...) are drawn in every session and read the seat quota row and the console snapshot,
  // so the polls run whether the pane is open or not and whatever .claude/console.json says (pane-poll.test.ts holds this)
  void seatQuota.refresh(argv => $.process.run([...argv], { timeoutMs: SEATS_TIMEOUT_MS }), nowMs).then(ran => { if (ran) void $.ui.invalidate('ui.render') }, () => undefined) // the 現況 page's seat quota row: 60 s cache inside the feed, never awaited by a render
  forgeSummaryRow = await forgeBand($, nowMs)
  kickFleet($, nowMs) // the band's own fleet segment reads the summary this publishes; the feed's TTL spaces the runs
  kickV74($, nowMs)
  await shellTick($, nowMs).catch(() => undefined)
}
// ---- the O4 shell (shell.ts): the render never reads a file; the tick keeps what it draws from while the shell is on screen ----
const SHELL_SEEN_MS = 15_000 // the shell counts as open while it was drawn this recently
const PANEL_OPEN_EVERY_MS = 15_000 // forge-stats reads `autopilot.panel_open_at_ms` and refreshes the quota mirror only while it is within a minute
let shellDrawnMs = -Infinity
let shellRoom: { rows: RoomRow[]; raw: string } = { rows: [], raw: '' }
let shellBaseline: number | undefined // the newest roundtable seq when the shell opened (✦ counts what came after); undefined = taken at the next read
let panelOpenWrittenMs = -Infinity
const PANEL_OPEN = atom({ plugin: 'autopilot', key: 'panel_open_at_ms' } as const, 0)
// Fleet 01M8W0SR37: the person's last pane choice (1 open, 0 closed), written on change from liveTick and
// read by startLive. The pane is still never opened on its own — this only restores what a person last
// left open across a session restart or a plugin reload; the band's i and /live-pane stay the ways to open it.
export const PANE_OPEN = atom({ plugin: 'autopilot', key: 'live_pane_open' } as const, 0)
export const PROMPT_DRAFT_STASH = atom({ plugin: 'autopilot', key: 'live_prompt_draft_stash' } as const, null)
let paneOpenWritten = -1
const ROOM_RE = /^[a-z0-9-]+$/
const MAX_ROOM_BYTES = 2_000_000 // a longer log keeps the last read (the roundtable pane reads it whole; the band does not)
// the newest room's log text, '' when there is none. The rooms directory is the roundtable mod's: AUTOPILOT_ROOMS_DIR, else HOME/.autopilot/rooms.
async function readRoomText($: EngineInterface): Promise<string | null> {
  try {
    const over = await $.env.get('AUTOPILOT_ROOMS_DIR').catch(() => undefined)
    const home = await $.env.get('HOME').catch(() => undefined)
    const dir = typeof over === 'string' && over.trim() !== '' ? over.trim() : typeof home === 'string' && home.trim() !== '' ? home.replace(/\/$/, '') + '/.autopilot/rooms' : null
    if (dir === null) return ''
    let best: { name: string; mt: number } | null = null
    for (const e of await $.fs.list(dir)) {
      if (e.kind !== 'dir' || !ROOM_RE.test(e.name)) continue
      const mt = typeof (e as { mtimeMs?: number }).mtimeMs === 'number' ? (e as { mtimeMs: number }).mtimeMs : 0
      if (best === null || mt >= best.mt) best = { name: e.name, mt }
    }
    if (best === null) return ''
    const path = dir.replace(/\/$/, '') + '/' + best.name + '/room.jsonl'
    const st = await $.fs.stat(path)
    if (st.kind !== 'file' || st.isLink || !(st.size <= MAX_ROOM_BYTES)) return null
    return String(await $.fs.read(path))
  } catch (_e) {
    return '' // no rooms directory, no log: an empty column, not an error
  }
}
async function shellTick($: EngineInterface, nowMs: number): Promise<void> {
  if (nowMs - shellDrawnMs > SHELL_SEEN_MS) { shellBaseline = undefined; return }
  if (nowMs - panelOpenWrittenMs >= PANEL_OPEN_EVERY_MS) {
    panelOpenWrittenMs = nowMs
    await update($, PANEL_OPEN, () => nowMs).catch(() => undefined)
  }
  const raw = await readRoomText($)
  if (raw === null) return
  if (shellBaseline === undefined) shellBaseline = newestSeq(raw === shellRoom.raw ? shellRoom.rows : parseRoom(raw)) ?? 0 // taken before the unchanged-log return: a reopened shell on an old (or empty) log still gets its baseline
  if (raw === shellRoom.raw) return
  const rows = parseRoom(raw)
  shellRoom = { rows, raw }
  void $.ui.invalidate('ui.render')
}
let decideCursor = 0 // the card the O4 shell's main window shows (an index into the band's batch, bandBatch: the pending cards and the ones closed elsewhere; clamped at every draw)
let decideLastId: string | null = null // the card answered last from the shell (the progress row names it)
// ---- the operator-console mode (plan §3.1; consoletabs.ts): on only where the session's repo has .claude/console.json = {"schema":"autopilot.console/1","mode":"program"} (findConsoleConfig; optional
// "ingest_from": "<address>=pace ..." passes validated ^[a-z0-9._-]+/[a-z0-9._-]+/[a-z0-9._-]+=[a-z]+$ tokens via FLEET_CONSOLE_INGEST_FROM, omitted when absent/empty). Off, the band and
// the legacy console pane are what they were; the snapshot itself (consoleSnap) is still polled, because the framed pages read it in every session. ONE navigation state (consoleTab) for the band's tabs and the pane's: pressing either sets it, both draw it.
// live.consolefeed_seats in ~/.autopilot/config.json enables the command for listed bare seats only (off by default).
// The snapshot comes from consoleSource (a top-level function declaration: the mod loader follows `$` only into declared functions, so it cannot be a swappable variable); it comes from consolefeed.ts: `fleet console --json` (at most once a minute, never while drawing), else the courier's HOME/.local/state/fleet/console.json; neither = null = no source. ----
let consoleOn = false
let consoleTab: ConsoleTab = 'command'
let consoleSnap: ConsoleSnapshot | null = null
let meterPack: MeterPack | null = null
let consoleCwd: string | null = null // the cwd the mode was last read for; a different cwd (a new session in another repo) reads it again at the next tick
let consoleSeatReadMs = -Infinity
let consoleSeatEnabled = false
let consoleReadMs = -Infinity
let consoleIngestFrom: string | null = null
const CONSOLE_MODE_EVERY_MS = 10_000 // the config file is read again at most this often
let consoleFeed = makeConsoleFeed() // per session: startLive makes a new one, so the 60 s throttle and the snapshot of an earlier session do not leak
async function consoleSource($: EngineInterface, runFleet?: FleetCache['run'], enabled = true): Promise<ConsoleSnapshot | null> {
  const nowMs = await $.clock.now()
  const before = consoleFeed.current(nowMs)
  const home = await $.env.get('HOME').catch(() => undefined)
  const path = typeof home === 'string' && home.trim() !== '' ? home.trim().replace(/\/$/, '') + '/' + CONSOLE_FILE : null
  // the fleet runner is injected (consoleTick passes the per-host cache, which prefixes nice itself); the default wraps niceArgv, so the function stays self-contained for the source-extraction tests
  const runArgv: FleetCache['run'] = runFleet ?? ((argv, timeoutMs) => $.process.run(niceArgv(argv), { timeoutMs }))
  // not awaited: the command may take its whole timeout; the next tick draws what it left (an unchanged snapshot keeps its identity, so only a change redraws)
  void (enabled ? pollSeen($, nowMs) : Promise.resolve(true)).then(seen => {
    if (!seen && !(v74Open && consoleFeed.current(nowMs) === null)) return
    return consoleFeed.refresh(enabled ? argv => runArgv(argv, CONSOLE_TIMEOUT_MS) : null, () => (path === null ? Promise.resolve(null) : readText($, path)), parseConsole, nowMs).then(async () => { if (consoleFeed.current(await $.clock.now()) !== before) void $.ui.invalidate('ui.render') })
  }).catch(() => {})
  return consoleFeed.current(nowMs)
}
async function consoleTick($: EngineInterface): Promise<void> {
  const nowMs = await $.clock.now()
  const cwd = await $.session.cwd()
  let changed = false
  if (cwd !== consoleCwd || nowMs - consoleReadMs >= CONSOLE_MODE_EVERY_MS) {
    const found = await findConsoleConfig(cwd, p => readText($, p))
    consoleCwd = cwd
    consoleReadMs = nowMs
    consoleIngestFrom = found.ingestFrom
    consoleFeed.setIngestFrom(found.ingestFrom)
    changed = found.on !== consoleOn
    if (found.on && !consoleOn && barTab !== 'forge') barTab = null // the strip turns to the console tabs: a band tab left open would keep its body under a 指揮 highlight
    consoleOn = found.on
  }
  // the snapshot is fetched in every session, console mode or not: the framed pages draw 待決 / 艦隊 / 額度 from it (a null here is "無來源：沒有 console 快照" on every page).
  // The console mode only decides the band strip and the legacy console pane (both still check consoleOn before reading consoleSnap).
  if (nowMs - consoleSeatReadMs >= CONSOLE_MODE_EVERY_MS) {
    consoleSeatReadMs = nowMs
    const seat = await $.env.get('FLEET_SEAT').catch(() => undefined)
    const home = await $.env.get('HOME').catch(() => undefined)
    const cfg = home ? await readObject($, home + '/.autopilot/config.json') : null
    consoleSeatEnabled = consoleFeedEnabled(seat, cfg)
  }
  const snap = await consoleSource($, (argv, timeoutMs) => bandCache($).run(argv, timeoutMs), consoleSeatEnabled)
  if (snap !== consoleSnap) { consoleSnap = snap; changed = true }
  if (changed) void $.ui.invalidate('ui.render')
}
const consoleNav = (): ConsoleNav => ({ snap: consoleSnap, tab: consoleTab })
// the console pane (pane.tsx consolePane): the same navigation state as the band. The 指揮 page answers cards through the same decide wiring as the 待決 tab (decideState, decideBatch,
// decidePress); a `fill:` press (a waiting_step card's report button) only puts the report line in the prompt box with `$.prompt.fill`, it never submits.
const consolePaneOf = async ($: EngineInterface, e: Parameters<EngineInterface['ui']['resolve']>[0] & { props: { bodyColumns: number | null; scroll?: ScrollView | null } }) => {
  hostScrollHome($, e.props.scroll ?? undefined)
  decideCols = paneWidth(e.props.bodyColumns)
  decideInputs = inputsFor(e.surface)
  await decideRepair($, await read($, DECIDE))
  decideScroll.redraw = () => { void $.ui.invalidate('ui.render') }
  const now = await $.clock.now()
  return Pane($.ui.resolve(e), snapshot, 'now', () => {}, tr, e.props.bodyColumns, () => {}, expanded, (id: string) => { const set = isSectionId(id) ? folded : expanded; if (!set.delete(id)) set.add(id); $.ui.invalidate('ui.render') }, folded, null, null, null, null, {
    nav: consoleNav(),
    onTab: (tab: ConsoleTab) => { consoleTab = tab; $.ui.invalidate('ui.render') },
    onNext: () => { consoleTab = nextConsoleTab(consoleTab); $.ui.invalidate('ui.render') },
    live: snapshot,
    now,
    scroll: e.props.scroll ?? null,
    win: decideScroll,
    folded,
    onToggle: (id: string) => { if (!folded.delete(id)) folded.add(id); $.ui.invalidate('ui.render') },
    decide: {
      state: decideState, batch: decideBatch, now, inputs: decideInputs,
      onPress: (id: string) => {
        if (id.startsWith(FILL_PRESS)) void fillPrompt($, tr('console.command.fill', { id: id.slice(FILL_PRESS.length) }))
        else void decidePress($, id)
      },
      onNote: (key: string, value: string) => { void decideNote($, key, value) },
      onKeep: (key: string, value: string) => { void decideKeep($, key, value) },
    },
  })
}
let bandCollapsed = initialBandCollapsed() // the shell's one band row (pending count, needs-you count, the expand hint). A click on that row expands; d on the open 待決 menu collapses. Reset at session start.
let bandSeenCount: number | null = null // pending cards already shown. Null until the first shell draw, which baselines them so cards already waiting are not marked. A later growth while collapsed marks ⏶N until one expanded draw catches up.
let bandShellOff = false // console mode / framed pages: another page name was pressed, so the default 待決 shell stays closed until 待決 is pressed again; reset at session start
let barTab: BarTabId | null = null // the tab of the band row that is open (its content is drawn under the rule); null = none; a memory state, reset at session start
let shellMenu: ShellMenuId = 'd' // the O4 shell's menu (d 待決 by default). It is not barTab: d/r/u/p/h and 9 only change this.
let geomSeen: string | null = null // `maxRows x bodyColumns` of the last band draw that was logged (band-geometry.log); reset at session start
let geomLines: string[] | null = null // the log's lines (the last 200); read once per session, then kept in memory because the fs hook only writes whole files
let shellOn = false // the last AbovePrompt draw was the shell (ui.scroll follows the card window only then)
const expanded = new Set<string>() // the recent-prompt groups the person opened (by group id)
const folded = new Set<string>() // the Now sections the person folded (SECTION ids); kept across /clear, a view preference and not tied to the transcript
const recentTracker = makeRecentTracker()
let recent: RecentGroup[] | null = null // survives ticks: the snapshot is rebuilt each time, a failed read keeps the last value
let recentSid: string | null = null // group ids are transcript indexes, so a new session id (/clear) drops every opened group
let activity: ActivityItem[] | null = null // survives ticks like `recent`: a failed read keeps the last value
let activitySid: string | null = null // the session id those rows belong to; a failed transcript keeps them only while this id still matches
const tails = new Map<string, { size: number; mtimeMs: number; tail: string | null }>() // a background command's last output line, re-read only when its file changed
const MAX_TAIL_BYTES = 1024 * 1024 // a bigger output file shows its quiet time, not its last line ($.fs.read takes the whole file)
const LIVE_AGENT = new Set(['pending', 'running', 'waiting'])
let quota: QuotaWindow[] = [] // the rate-limit windows; a usage() that throws keeps the last ones
let account: AccountView | null | undefined = undefined // undefined until .claude.json parsed once; a half-written read keeps the last value
// the .claude.json the account was parsed from: its path, stat and when (Claude Code rewrites it often)
let accountFile: { path: string; size: number; mtimeMs: number; parsedMs: number } | null = null
let accountTheme: string | null = null // the `theme` field of that same read: themeLightBg's fallback reuses it, so the multi-megabyte file is not opened a second time for an engine with no `theme` row (autopilot review 01M8N9W33W)
const MAX_ACCOUNT_BYTES = 4 * 1024 * 1024 // $.fs.read's cap
const ACCOUNT_REPARSE_MS = 30_000 // a changed .claude.json is parsed again at most this often after a good parse (it can be megabytes)
let tr: T = T_EN // the active translator, set at the start of every tick (and read by the band / pane draws)
let lightBg = false // the host theme draws on a light background (themeLightBg, set at the start of every tick; the 建議 row reads it — PM 01M8N7WWHSZ, B120)
let pressSeq = 0 // one number per i press, taken before any await; only the latest press may assign paneTab or end the chain
let decided: Promise<PaneTab> | null = null // the tab the latest unfinished press chose: a press landing meanwhile steps on from it (N rapid presses = N tabs)
let previous: { scope: string; counts: Counts | null; acceptance: string | null } | null = null
const jobDates = new Map<string, string>()
// earliest bound progress receipt per root: receipts only accumulate, so a found start never moves earlier
const receiptStarts = new Map<string, number>()

async function readMeterPack($: EngineInterface): Promise<void> {
  try {
    const raw = await $.env.get('AUTOPILOT_R5_FEEDBACK_DIR').catch(() => undefined)
    const over = typeof raw === 'string' ? raw.trim() : ''
    const home = over !== '' ? '' : await $.env.get('HOME').catch(() => undefined)
    const dir = (over !== '' ? over : `${home ?? ''}/${METER_PACK_SUBDIR}`).replace(/\/$/, '')
    const entries = await $.fs.list(dir)
    const files = entries.filter(e => e.kind === 'file' && e.name.endsWith('.json'))
    files.sort((a, b) => {
      const am = typeof (a as { mtimeMs?: number }).mtimeMs === 'number' ? (a as { mtimeMs: number }).mtimeMs : 0
      const bm = typeof (b as { mtimeMs?: number }).mtimeMs === 'number' ? (b as { mtimeMs: number }).mtimeMs : 0
      if (am !== bm) return am - bm
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    })
    const best = files[files.length - 1]
    if (best === undefined) { meterPack = null; return }
    const path = dir + '/' + best.name
    const st = await $.fs.stat(path)
    if (st.kind !== 'file' || st.isLink || !(st.size <= METER_MAX_BYTES)) { meterPack = null; return }
    const text = await readText($, path)
    meterPack = text === null ? null : parseMeterPack(text)
  } catch (_e) {
    meterPack = null
  }
}
// Absent only on stat " failed: ENOENT". A resolved stat or any other rejection stays present (unknown).
// allowEnotdir is only for <dir>/.git/HEAD when <dir>/.git is a file (linked worktree -> ENOTDIR).
const pathAbsent = async ($: EngineInterface, path: string, allowEnotdir = false): Promise<boolean> => {
  try {
    await $.fs.stat(path)
    return false
  } catch (e) {
    const msg = e instanceof Error ? e.message : ''
    if (msg.endsWith(' failed: ENOENT')) return true
    return allowEnotdir && msg.endsWith(' failed: ENOTDIR')
  }
}

async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    const v = await $.fs.read(path)
    return typeof v === 'string' ? v : null
  } catch (_e) {
    return null
  }
}

async function readObject($: EngineInterface, path: string): Promise<Json | null> {
  const text = await readText($, path)
  if (text === null) return null
  const parsed = parseJson(text)
  return parsed.ok && isObject(parsed.value) ? parsed.value : null
}

function plain(state: LiveSnapshot['state'], text: string, over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    state, text, band: null, header: text, pending: [], project_key: null, root_run_id: null, link: null, rows: null, gates: null,
    sections: NO_SECTIONS, review: null, published_at: null, watcher_note: null, session_as_of: null, host_as_of: null, detail: NO_DETAIL, ...over,
  }
}

// The marker's campaign roots, oldest -> newest: plain path segments only (a root names files), not the marker's own root, no repeats.
function campaignRootsOf(marker: Json, markerRoot: string | null): string[] {
  const raw = Array.isArray(marker.campaign_roots) ? marker.campaign_roots : []
  const out: string[] = []
  for (const r of raw) {
    if (typeof r === 'string' && isPlainRoot(r) && r !== markerRoot && !out.includes(r)) out.push(r)
  }
  return out.slice(-MAX_CAMPAIGN_ROOTS)
}

// Which project / root does this session belong to? marker first (an unexpired one with a project_key), then the
// longest path-boundary prefix of the real cwd among the watchers' runs/paths files. Never git, never a hash.
type Scope = { key: string; root: string | null; marker: Json | null; campaign: string[] }

// Same judgement as scripts/session-mode.js readSessionRoot (parity pinned by the ROOT_LIVENESS_CASES table in live.test.ts and
// hooks/session-root-liveness.test.js): alive = marker unexpired, OR expired but <live>/turn/<sid>.json (schema autopilot.session-turn/1) has a
// `since` inside one marker TTL (24 h). SessionEnd removes the turn file, so an ended session stays expired. Never "expired counts as valid".
const MARKER_TTL_MS = 24 * 3600 * 1000
const MARKER_LEVELS = ['l3', 'l4', 'l5', 'l6']
async function markerAlive($: EngineInterface, liveBase: string, sid: string, marker: Json, nowMs: number): Promise<boolean> {
  // level whitelist (readSessionRoot): a missing or null level is a legal plain session; an unknown level is refused
  if (marker.level !== undefined && marker.level !== null && !MARKER_LEVELS.includes(marker.level as string)) return false
  if (typeof marker.expires_at === 'string' && Date.parse(marker.expires_at) > nowMs) return true
  const turn = await readObject($, liveBase + '/turn/' + sid + '.json')
  if (!turn || turn.schema !== 'autopilot.session-turn/1' || typeof turn.since !== 'string') return false
  return Date.parse(turn.since) > nowMs - MARKER_TTL_MS
}

async function resolveScope($: EngineInterface, autopilotHome: string, liveBase: string, sid: string, nowMs: number): Promise<Scope | null> {
  if (sid) {
    const marker = await readObject($, autopilotHome + '/session-mode/' + sid + '.json')
    if (marker && isKey(marker.project_key) && await markerAlive($, liveBase, sid, marker, nowMs)) {
      const root = typeof marker.root_run_id === 'string' && marker.root_run_id ? marker.root_run_id : null
      return { key: marker.project_key, root, marker, campaign: campaignRootsOf(marker, root) }
    }
  }
  const cwd = await $.session.cwd()
  let real = cwd
  try {
    const st = await $.fs.stat(cwd, { resolve: true })
    if (typeof st.realPath === 'string' && st.realPath) real = st.realPath
  } catch (_e) { /* keep the cwd spelling */ }
  const dir = liveBase + '/runs/paths'
  let names: string[] = []
  try {
    names = (await $.fs.list(dir)).filter(entry => entry.kind === 'file' && entry.name.endsWith('.json')).map(entry => entry.name).slice(0, MAX_PATH_FILES)
  } catch (_e) { return null }
  const maps: Json[] = []
  for (const name of names) {
    const map = await readObject($, dir + '/' + name)
    if (map) maps.push(map)
  }
  const key = longestPrefixKey(real, maps)
  return key === null ? null : { key, root: null, marker: null, campaign: [] }
}

// An old envelope is outdated only if something it was built from has changed since: age alone says nothing (a watcher that exited on purpose leaves a
// snapshot that stays true). Only a snapshot whose writer is gone (writer null, the final publish) can be judged by its sources; a writer that is listed but
// stopped publishing is a stuck or dead one, and keeps the age verdict. No `sources` list (an older watcher) keeps the age verdict too.
// The sources are THIS project's (see sourceFingerprint): a listed file newer or gone is a change; a directory whose own mtime moved (anyone's create / rename /
// delete) is listed and each file not seen before is read once and judged by this project's match value.
// What counts as "not this project's", and what does not (an error is never an answer):
//  - only a file that was READ and PARSED as an object whose match field is a STRING that is not this project's goes into `notOurs` (a manifest or marker never changes owner, so
//    it is never read again). A read or parse error is NOT cached: the next poll reads it again, so a file that is repaired into this project's is seen.
//  - a new file that cannot be read or parsed right now does not make the snapshot stale this time: the writers create it by tmp + rename, so a half-written file
//    is not normally visible; it is retried on the next poll.
//  - a listed file or directory of this project that cannot be checked (stat fails: gone, or EACCES, the engine gives a message only) reads as changed (stale),
//    and so does a directory that cannot be listed once its mtime moved: with no way to confirm nothing changed, the age verdict stands.
// The fresh verdict of one publish is MEMOIZED (keyed by the envelope's path + published_at + observed_at: the bytes of a publish are fixed once its tmp + rename
// landed) together with the group dirs' mtimes the full check saw and the new files it could not judge yet (unreadable, unparseable, or a missing / non-string
// owner: "not an answer, not cached"). The next poll of the same publish stats the group DIRS only: every writer creates / replaces / deletes by tmp + rename, so
// any of those moves the dir's own mtime; equal dir mtimes confirm nothing of this project's moved and the memoized fresh stands without a single per-file stat
// (a host's session-mode dir holds thousands of files, and a per-file pass per poll burned 11-22% of a core per seat). The pending files are re-read before the
// memoized fresh is trusted (a repair must be seen on the next poll, exactly as by the full check), and a dir whose mtime moved, or that cannot be confirmed
// (absent / EACCES: the same two outcomes as the full check), runs the full check, which re-memoizes a fresh verdict with what it saw. The memo is bounded
// (SOURCE_MEMO_MAX: cleared whole above it) and a hot reload drops it with the rest of the module state.
const SOURCE_MEMO_MAX = 256
const sourceMemo = new Map<string, { dirs: (number | null)[]; pending: { p: string; g: number }[] }>()
function rememberVerdict(key: string, dirs: (number | null)[], pending: { p: string; g: number }[], verdict: EnvelopeCheck): EnvelopeCheck {
  if (verdict.status === 'fresh') {
    if (sourceMemo.size >= SOURCE_MEMO_MAX) sourceMemo.clear()
    sourceMemo.set(key, { dirs, pending })
  }
  return verdict
}
const notOurs = new Set<string>()
async function judgeByChange($: EngineInterface, check: EnvelopeCheck, idPath: string): Promise<EnvelopeCheck> {
  const env = check.envelope as Json
  if (env.sources === undefined) return check // an older watcher: no list, the age verdict stands
  const moved: EnvelopeCheck = { ...check, status: 'stale', moved: true }
  const groups = sourcesOf(env)
  if (groups === null) return moved // a list that is there but unreadable cannot confirm nothing changed
  // Include the immutable envelope bytes too: timestamp precision alone is not a unique publish identity.
  const memoKey = idPath + '|' + JSON.stringify(env)
  const hit = sourceMemo.get(memoKey)
  if (hit !== undefined) {
    const freshNow: EnvelopeCheck = { status: 'fresh', envelope: env }
    // The last full check of this publish was fresh and saw these dir mtimes. Equal dir mtimes confirm nothing of this project's
    // moved (see above): no per-file stats. A dir that cannot be re-stat'ed gets the full check's own two outcomes: absent then
    // and still absent is no change, anything else cannot confirm nothing changed.
    let same = true
    for (let i = 0; i < groups.length && same; i++) {
      const g = groups[i]
      const dirSt = await $.fs.stat(g.dir).catch(() => null)
      if (dirSt === null) {
        const absent = await $.fs.exists(g.dir).then(x => !x).catch(() => false)
        if (absent && g.dir_mtime_ms === null && hit.dirs[i] === null) continue
        return moved
      }
      same = dirSt.mtimeMs === hit.dirs[i]
    }
    if (!same) return await fullSourceCheck($, check, groups, memoKey)
    // The pending files are the ones the last fresh verdict could not judge: they are re-read, the full check's way (a repair
    // must be seen on the next poll); only a string owner equal to this project's makes the snapshot stale, a different string
    // settles them into notOurs, everything else stays pending.
    const still: { p: string; g: number }[] = []
    for (const pr of hit.pending) {
      const g = groups[pr.g]
      const text = await readText($, pr.p)
      if (text === null) { still.push(pr); continue }
      const parsed = parseJson(text)
      if (!parsed.ok || !isObject(parsed.value)) { still.push(pr); continue }
      const owner = parsed.value[g.match_field]
      if (owner === g.match_value) return moved
      if (typeof owner !== 'string') { still.push(pr); continue }
      if (notOurs.size > 20000) notOurs.clear()
      notOurs.add(pr.p + '|' + g.match_field + '=' + g.match_value)
    }
    if (still.length !== hit.pending.length) rememberVerdict(memoKey, hit.dirs, still, freshNow) // the set shrank: keep the memo current
    return freshNow
  }
  return await fullSourceCheck($, check, groups, memoKey)
}
// The full per-file pass (what this used to be): every listed file is stat'ed, a moved dir is listed and every file not seen
// before is read once and judged by this project's match value. `pending` collects the new files left unanswered, for the memo.
async function fullSourceCheck($: EngineInterface, check: EnvelopeCheck, groups: SourceGroup[], memoKey: string): Promise<EnvelopeCheck> {
  const env = check.envelope as Json
  const moved: EnvelopeCheck = { ...check, status: 'stale', moved: true }
  const dirsSeen: (number | null)[] = []
  const pending: { p: string; g: number }[] = []
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]
    for (const f of g.files) {
      const st = await $.fs.stat(f.path).catch(() => null)
      if (st === null || sourceMoved(f.mtime_ms, st.mtimeMs)) return moved // a listed file that cannot be checked is a change, whatever was recorded
    }
    const dirSt = await $.fs.stat(g.dir).catch(() => null)
    if (dirSt === null) {
      // absent then and still absent is no change; any other failure (EACCES: the engine gives a message only) cannot be told from it by stat, so ask exists
      const absent = await $.fs.exists(g.dir).then(x => !x).catch(() => false)
      if (absent && g.dir_mtime_ms === null) { dirsSeen.push(null); continue }
      return moved
    }
    dirsSeen.push(dirSt.mtimeMs)
    if (!sourceMoved(g.dir_mtime_ms, dirSt.mtimeMs)) continue
    let entries: { name: string; kind: string }[]
    try { entries = await $.fs.list(g.dir) } catch { return moved }
    const known = new Set(g.files.map(f => f.path))
    for (const e of entries) {
      if (e.kind !== 'file' || !e.name.endsWith(g.suffix)) continue
      const p = g.dir.replace(/\/+$/, '') + '/' + e.name
      const memo = p + '|' + g.match_field + '=' + g.match_value
      if (known.has(p) || notOurs.has(memo)) continue
      const text = await readText($, p)
      if (text === null) { pending.push({ p, g: gi }); continue } // unreadable now: not an answer, not cached, read again next poll
      const parsed = parseJson(text)
      if (!parsed.ok || !isObject(parsed.value)) { pending.push({ p, g: gi }); continue } // same: a half-written or foreign shape is retried
      const owner = parsed.value[g.match_field]
      if (owner === g.match_value) return moved
      if (typeof owner !== 'string') { pending.push({ p, g: gi }); continue } // field missing, null or not a string: an incomplete file, not another project's; read again next poll
      if (notOurs.size > 20000) notOurs.clear()
      notOurs.add(memo)
    }
  }
  return rememberVerdict(memoKey, dirsSeen, pending, { status: 'fresh', envelope: env })
}

// The envelope of one scope: the tmpfs file, then the SSD copy; a fresh one beats a stale one.
async function findEnvelope($: EngineInterface, autopilotHome: string, liveBase: string, scope: Scope, nowMs: number): Promise<EnvelopeCheck> {
  const scopeKey = scopeKeyOf(scope.key, scope.root)
  const want = { project_key: scope.key, root_run_id: scope.root }
  const paths = [liveBase + '/runs/' + scopeKey + '.json', autopilotHome + '/review/' + scope.key + '/live/runs.' + scopeKey + '.json']
  let stale: EnvelopeCheck | null = null
  let malformed = false
  for (const path of paths) {
    let check = checkEnvelope(await readText($, path), want, nowMs)
    // a writer that is gone (the final publish) leaves a snapshot judged by what it was built from, never by its age: a change makes it stale even while valid_for_s runs
    if ((check.status === 'fresh' || check.status === 'stale') && check.envelope !== null && check.envelope.writer === null) check = await judgeByChange($, check, path)
    if (check.status === 'fresh') return check
    if (check.status === 'stale' && stale === null) stale = check
    if (check.status === 'malformed') malformed = true
  }
  if (stale !== null) return stale
  return { status: malformed ? 'malformed' : 'missing', envelope: null }
}

// date directory of a job under <autopilot_home>/review/<key>/ — the earliest one that holds the job (the
// watcher's renderer pins the earliest too); null until the job page has been published.
async function findJobDate($: EngineInterface, autopilotHome: string, key: string, job: string): Promise<string | null> {
  const base = autopilotHome + '/review/' + key
  const cacheKey = key + '/' + job
  const cached = jobDates.get(cacheKey)
  if (cached) return cached
  let dates: string[] = []
  try {
    dates = (await $.fs.list(base)).filter(entry => entry.kind === 'dir' && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)).map(entry => entry.name).sort()
  } catch (_e) { return null }
  for (const date of dates) {
    try {
      if ((await $.fs.list(base + '/' + date)).some(entry => entry.name === job)) {
        jobDates.set(cacheKey, date)
        return date
      }
    } catch (_e) { /* not a readable date dir */ }
  }
  return null
}

// The earliest bound progress receipt of a campaign root (W3a elapsed). The root names a directory, so only a plain
// segment is used; an unreadable / absent directory is "no receipt" and the earliest run start takes over.
async function receiptStart($: EngineInterface, identity: unknown, root: string): Promise<number | null> {
  const cached = receiptStarts.get(root)
  if (cached !== undefined) return cached
  const common = commonDirOf(identity)
  if (common === null || !isPlainRoot(root)) return null
  const dir = common + '/autopilot/work-orders/' + root
  let names: string[] = []
  try {
    names = (await $.fs.list(dir)).filter(entry => entry.kind === 'file' && entry.name.endsWith('.json')).map(entry => entry.name).sort().slice(0, MAX_RECEIPT_FILES)
  } catch (_e) { return null }
  const texts: string[] = []
  for (const name of names) {
    const text = await readText($, dir + '/' + name)
    if (text !== null) texts.push(text)
  }
  const ms = earliestReceiptMs(texts, root)
  if (ms !== null) receiptStarts.set(root, ms)
  return ms
}

// The cost fuse's mode as hooks/cost-fuse.js resolves it: AUTOPILOT_COST_FUSE_MODE, else ~/.autopilot/config.json cost_fuse.mode, else warn.
// (env first, then config: the same result as hooks/cost-fuse.js, which loads the config and then applies the env override)
async function fuseModeOf($: EngineInterface, autopilotHome: string): Promise<string> {
  try {
    const env = await $.env.get('AUTOPILOT_COST_FUSE_MODE')
    if (env === 'block' || env === 'warn' || env === 'off') return env
  } catch (_e) { /* no env */ }
  const cfg = await readObject($, autopilotHome + '/config.json')
  const cf = cfg !== null && isObject(cfg.cost_fuse) ? cfg.cost_fuse : null
  return cf !== null && (cf.mode === 'block' || cf.mode === 'warn' || cf.mode === 'off') ? cf.mode : 'warn'
}

// No watcher scope for this cwd (a repo that was never onboarded): the residue reminder still has to reach the person, so read
// `reap --auto`'s own result straight from the repo. The mod cannot run git, so it walks up from the cwd to the FIRST `.git`: a
// directory holds the file directly, a `.git` file (linked worktree / submodule) leads to the common dir via `commondir`. Absent / foreign = 0.
const MAX_GIT_WALK = 16
async function orphanResidueCount($: EngineInterface): Promise<number> {
  try {
    let dir = await $.session.cwd()
    for (let i = 0; i < MAX_GIT_WALK && dir !== ''; i++) {
      // the FIRST `.git` met is the repo: a directory (it holds HEAD) or a gitfile. If its result file cannot be resolved or read the answer
      // is 0; a parent repo's file is never borrowed.
      if (await readText($, dir + '/.git/HEAD') !== null) return autoResidueCount(await readText($, dir + '/.git/autopilot-residue-auto.json'))
      const gitText = await readText($, dir + '/.git')
      if (gitText !== null) { // a `.git` file exists: it is the repo, even when it is empty or unparseable
        const gitdir = gitdirOfGitFile(gitText, dir)
        if (gitdir === null) return 0
        const common = commonDirOfGitdir(gitdir, await readText($, gitdir + '/commondir'))
        return autoResidueCount(await readText($, common + '/autopilot-residue-auto.json'))
      }
      const cut = dir.lastIndexOf('/')
      if (cut <= 0) break
      dir = dir.slice(0, cut)
    }
  } catch (_e) { /* no cwd / unreadable: no reminder */ }
  return 0
}

// Claude Code's own language setting: the `/config` row named `language` when the engine lists one, else `language` in the user's settings.json.
// The row exists (verified on Claude Code 2.1.296: a `text` row, e.g. "正體中文台灣用語"); the file fallback covers an engine that lacks it; any failure is "no setting".
async function claudeLanguage($: EngineInterface, home: string | undefined): Promise<string | null> {
  try {
    const row = (await $.config.list()).find(r => r.key === 'language')
    if (row !== undefined && typeof row.value === 'string' && row.value.trim() !== '') return row.value
  } catch (_e) { /* no such row / the engine cannot list */ }
  if (!home) return null
  const settings = await readObject($, home + '/.claude/settings.json')
  return settings !== null && typeof settings.language === 'string' && settings.language.trim() !== '' ? settings.language : null
}

// Whether the host theme draws on a light background: the `/config` row named `theme` (a `light*` value — light, light-daltonized, light-ansi)
// when the engine lists one, else the `theme` field of ~/.claude.json where /config persists it. Unreadable means dark, which keeps the
// current colours (PM 01M8N7WWHSZ, B120: dark 維持原色; the light 建議 row needs >= 4.5 and reads ctx.lightBg).
async function themeLightBg($: EngineInterface): Promise<boolean> {
  try {
    const row = (await $.config.list()).find(r => r.key === 'theme')
    if (row !== undefined && typeof row.value === 'string' && row.value.trim() !== '') return row.value.trim().startsWith('light')
  } catch (_e) { /* no such row / the engine cannot list */ }
  // No `theme` row: the theme the account read saw. readAccountQuota opens this same file every tick,
  // so reusing its parse avoids a second multi-megabyte read; unread or unseen means dark (the current colours).
  return accountTheme !== null && accountTheme.startsWith('light')
}

async function resolveT($: EngineInterface): Promise<T> {
  let home: string | undefined
  try { home = await $.env.get('HOME') } catch (_e) { home = undefined }
  const cfg = home ? await readObject($, home + '/.autopilot/config.json') : null
  const ui = cfg !== null && isObject(cfg.ui) ? cfg.ui : null
  const envLocale = await $.env.get('AUTOPILOT_LOCALE').catch(() => undefined)
  const lang = (await $.env.get('LC_ALL').catch(() => undefined)) || (await $.env.get('LANG').catch(() => undefined))
  const needLanguage = !(ui !== null && (ui.locale === 'en' || ui.locale === 'zh-TW')) && envLocale !== 'en' && envLocale !== 'zh-TW'
  const language = needLanguage ? await claudeLanguage($, home) : null
  return makeT(resolveLocale({ config: ui === null ? undefined : ui.locale, env: envLocale, language, lang }))
}

// BL-0336: why the watcher did not come up, from the launch record the autostart hook also reads (<autopilot home>/review/<key>/live/):
// the failed result of the CURRENT launch id, or null. Shown instead of "unavailable" / "stale" so the band says the same sentence the hook did.
async function launchFailure($: EngineInterface, autopilotHome: string, key: string): Promise<string | null> {
  const dir = autopilotHome + '/review/' + key + '/live/'
  const rec = await readObject($, dir + 'watcher-launch.json')
  if (rec === null || typeof rec.launch_id !== 'string' || !/^[0-9a-f]{16}$/.test(rec.launch_id)) return null
  const res = await readObject($, dir + 'watcher-start.' + rec.launch_id + '.json')
  if (res === null || res.launch_id !== rec.launch_id || res.ok !== false) return null
  return typeof res.reason === 'string' && res.reason !== '' ? res.reason : 'unknown reason'
}

async function buildSnapshot($: EngineInterface, nowMs: number, t: T): Promise<{ snap: LiveSnapshot; counts: Counts | null; acceptance: string | null }> {
  const next: { open: DecideCard[]; awaiting: typeof durableAwaiting; storeRead: boolean } = { open: [], awaiting: [], storeRead: false }
  const result = await buildSnapshotInto($, nowMs, t, next)
  durableOpenCards = next.open
  durableAwaiting = next.awaiting
  durableStoreKnown = next.storeRead
  return result
}

async function buildSnapshotInto($: EngineInterface, nowMs: number, t: T, next: { open: DecideCard[]; awaiting: typeof durableAwaiting; storeRead: boolean }): Promise<{ snap: LiveSnapshot; counts: Counts | null; acceptance: string | null }> {
  const none = (snap: LiveSnapshot) => ({ snap, counts: null, acceptance: null })
  const STATE_TEXT = stateText(t)
  const home = await $.env.get('HOME')
  // No HOME at all: nothing was read, so the store is not read (drafts stay) — like an unreadable pointer below, not like an absent one.
  if (!home) return none(plain('no-pointer', STATE_TEXT.noPointer))
  const pointerPath = home + '/.autopilot/live-pointer.json'
  const pointerText = await readText($, pointerPath)
  // No pointer file is an empty read. A present file that cannot be read leaves the store unread.
  if (pointerText === null) { next.storeRead = await pathAbsent($, pointerPath); return none(plain('no-pointer', STATE_TEXT.noPointer)) }
  const parsed = parseJson(pointerText)
  if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== POINTER_SCHEMA || typeof parsed.value.live_base !== 'string' || !parsed.value.live_base) {
    return none(plain('unreadable', STATE_TEXT.unreadable))
  }
  const liveBase = parsed.value.live_base.replace(/\/+$/, '')
  setLiveBaseSeen(liveBase)
  void flushPendingLogs($)
  const autopilotHome = typeof parsed.value.autopilot_home === 'string' && parsed.value.autopilot_home ? parsed.value.autopilot_home.replace(/\/+$/, '') : home + '/.autopilot'

  const sid = await $.session.id()
  // A tick that got a pointer may still be non-ok below. Cleanup uses this tick's base, never a stale one from a later failed read.
  if (sid) await pruneBandFacts($, liveBase, autopilotHome, sid, nowMs).catch(() => undefined)
  const scope = await resolveScope($, autopilotHome, liveBase, sid, nowMs)
  if (scope === null) {
    const wt = await orphanResidueCount($)
    next.storeRead = true
    return none(plain('no-project', wt > 0 ? STATE_TEXT.noProjectWt(wt) : STATE_TEXT.noProject))
  }

  // The root set: the marker root first, then the campaign roots (oldest -> newest). Each root is read like the marker root alone
  // used to be; a root whose envelope is missing / stale / malformed is left out and never hides the others.
  const primaryFind = { scope, found: await findEnvelope($, autopilotHome, liveBase, scope, nowMs) }
  const finds: { scope: Scope; found: EnvelopeCheck }[] = [primaryFind]
  for (const root of scope.campaign) {
    const member: Scope = { key: scope.key, root, marker: null, campaign: [] }
    finds.push({ scope: member, found: await findEnvelope($, autopilotHome, liveBase, member, nowMs) })
  }
  const fresh = finds.filter(f => f.found.status === 'fresh')
  // the base envelope: the marker root's when fresh, else the first fresh campaign root's; with none fresh, the marker root's (stale /
  // unavailable / unreadable exactly as before), else the first member that has any envelope
  const baseFind = fresh[0] ?? (primaryFind.found.envelope !== null ? primaryFind : (finds.find(f => f.found.envelope !== null) ?? primaryFind))
  const found = baseFind.found
  const keyed = { project_key: scope.key, root_run_id: scope.root }
  if (found.envelope === null) {
    const failure = await launchFailure($, autopilotHome, scope.key)
    if (failure !== null) return none(plain('unavailable', STATE_TEXT.watcherFailed(failure), keyed))
    const malformed = finds.some(f => f.found.status === 'malformed')
    return none(malformed ? plain('unreadable', STATE_TEXT.unreadable, keyed) : plain('unavailable', STATE_TEXT.unavailable(), keyed))
  }
  const published = typeof found.envelope.published_at === 'string' ? found.envelope.published_at : null

  // pane data: the job page's model.json of each fresh root when it exists (acceptance axis, gate rows, progress, phase), a Link either way
  const jobModelOf = async (root: string | null, env: Json): Promise<{ date: string | null; job: string; model: JobModel | null }> => {
    const jobName = jobOf(env, root)
    const jobDate = await findJobDate($, autopilotHome, scope.key, jobName)
    let m: JobModel | null = null
    if (jobDate !== null) {
      m = readJobModel(await readText($, autopilotHome + '/review/' + scope.key + '/' + jobDate + '/' + jobName + '/current/model.json'))
      if (m === null) jobDates.delete(scope.key + '/' + jobName)
    }
    return { date: jobDate, job: jobName, model: m }
  }
  const baseJob = await jobModelOf(baseFind.scope.root, found.envelope)
  const primaryFresh = primaryFind.found.status === 'fresh'
  // the marker root's own job model, kept apart: the sources-manifest fallback and the review Link belong to the marker root
  const primaryJob = baseFind.scope === scope ? baseJob : null
  const campaignJobs: JobModel[] = []
  for (const f of fresh) {
    if (f.scope === scope) continue
    const cj = f.scope === baseFind.scope ? baseJob : await jobModelOf(f.scope.root, f.found.envelope as Json)
    if (cj.model !== null) campaignJobs.push(cj.model)
  }
  const jobModel: JobModel | null = fresh.length > 0
    ? mergeJobModels(primaryFresh && primaryJob !== null ? primaryJob.model : null, campaignJobs, nowMs)
    : baseJob.model
  const env: Json = fresh.length > 0
    ? mergeEnvelopes(found.envelope, fresh.filter(f => f !== baseFind).map(f => f.found.envelope as Json))
    : found.envelope
  const port = portOf(await readText($, liveBase + '/review/server.json'))
  const common = {
    ...keyed,
    link: reviewLink(port, scope.key, baseJob.date, baseJob.job),
    rows: paneRows(env, nowMs),
    gates: jobModel === null ? null : jobModel.gates,
    published_at: published,
    session_as_of: sessionUsd(env, sid).as_of,
    host_as_of: typeof env.host_today_as_of === 'string' ? env.host_today_as_of : null,
    detail: { ...NO_DETAIL, now_ms: nowMs }, // X4: non-ok snapshots still need the clock to show their data age.
  }
  if (fresh.length === 0) {
    const failure = await launchFailure($, autopilotHome, scope.key)
    if (failure !== null) return { snap: plain('stale', STATE_TEXT.watcherFailed(failure), common), counts: null, acceptance: null }
    const at = published !== null && Number.isFinite(Date.parse(published)) ? hhmm(Date.parse(published)) : null
    // a watcher that is gone (writer null) over sources that moved: say what happened, not that the watcher is "not publishing"
    if (found.moved === true) return { snap: plain('stale', STATE_TEXT.staleMoved(at), common), counts: null, acceptance: null }
    return { snap: plain('stale', STATE_TEXT.stale(at), common), counts: null, acceptance: null }
  }
  // W3a sources. The per-session files are named by the sanitised sid; every sidecar is read for THIS scope only.
  const fileSid = sanitizeSid(sid)
  const want = { project_key: scope.key, root_run_id: scope.root }
  const scopeKey = scopeKeyOf(scope.key, scope.root)
  const manifestText = await readText($, liveBase + '/runs/sources/' + scopeKey + '.json')
  const manifestParsed = manifestText === null ? null : parseJson(manifestText)
  const manifest: Manifest | null = (manifestParsed !== null && manifestParsed.ok ? readManifest(manifestParsed.value, want) : null)
    || (primaryJob === null || primaryJob.model === null ? null : readManifest(primaryJob.model.sources_manifest, want))
  const tasks = readTasks(await readText($, liveBase + '/tasks/' + fileSid + '.json'), sid)
  const attention = readAttention(await readText($, liveBase + '/attention/' + fileSid + '.json'), sid)
  const turn = readTurn(await readText($, liveBase + '/turn/' + fileSid + '.json'), sid, nowMs, await readText($, liveBase + '/turn-effective/' + fileSid + '.json'))
  // decisions: the proxy decisions of every fresh root of the set, summed; the foreman sidecar of the marker root (it is bound by session)
  const decisionViews: DecisionsView[] = []
  for (const f of fresh) {
    const ds = f.scope.root === null ? scopeKey : scopeKeyOf(scope.key, f.scope.root)
    const view = readDecisions(await readText($, liveBase + '/runs/' + ds + '.decisions.json'), { project_key: scope.key, root_run_id: f.scope.root })
    if (view !== null) decisionViews.push(view)
  }
  const decisions = mergeDecisions(decisionViews)
  const foreman = readForeman(await readText($, liveBase + '/runs/' + scopeKey + '.foreman.json'), want)
  const loadSource = readLoadSource(await readText($, liveBase + '/load-source.json'))
  const identity = isObject(env.scope) ? env.scope.repo_identity : null
  // elapsed: the newest campaign root's bound receipt, else the marker root's
  let receiptMs: number | null = null
  let receiptRoot: string | null = null
  for (const r of [...scope.campaign].reverse().concat(scope.root === null ? [] : [scope.root])) {
    receiptMs = await receiptStart($, identity, r)
    if (receiptMs !== null) { receiptRoot = r; break }
  }
  // P7: the stage-graph facts. Each is optional; an absent / foreign file reads as null and its slot / tab says "no data".
  const marker = readMarker(scope.marker)
  const qcText = await readText($, liveBase + '/runs/' + scope.key + '.qc.json')
  const qcScope = { project_key: scope.key, root_run_id: null }
  const qc = readQc(qcText, qcScope)
  const qcAt = readQcAt(qcText, qcScope)
  const residue = readResidue(await readText($, liveBase + '/runs/' + scope.key + '.residue.json'), scope.key)
  const stage = readStageWalk(await readText($, liveBase + '/stage/' + fileSid + '.json'), sid)
  const review = readReview(await readText($, liveBase + '/runs/' + scope.key + '.review.json'), scope.key)
  const src: Sources = { tasks, attention, turn, decisions, manifest, foreman, loadSource, marker, review, qc, residue, stage, quota, startMs: startMsOf(receiptRoot, env, tasks, scope.marker === null ? null : scope.marker.started_at, receiptMs) }
  const ctx = ctxShown(ctxText(await readText($, liveBase + '/context/' + fileSid + '.json'), nowMs), manifest, t)
  // The durable read resolves the common dir from the session's own repo, then the git repo above the session cwd,
  // then the marker's repo root: a session resumed from a cwd outside the marker repo (non-repo or another repo)
  // must still read the cards of the repo its marker names (01M8V347W).
  // Unreadable git on the session walk stays unread even if the marker root later yields cards.
  // A failed cwd() counts as unread only when no common dir is found at all.
  let sessionUnread = false
  let cwdFailed = false
  let commonDir = commonDirOf(identity) ?? await commonDirAt($, await $.session.cwd().catch(() => { cwdFailed = true; return '' }), () => { sessionUnread = true })
  if (commonDir === null) {
    const markerRoot = markerRepoRootOf(scope.marker)
    if (markerRoot !== null) commonDir = await commonDirAt($, markerRoot, () => { sessionUnread = true })
  }
  if (cwdFailed && commonDir === null) sessionUnread = true
  const durable = await readDurableDecisions($, commonDir, scope.key, identity, nowMs)
  if (durable.failed !== true && (!sessionUnread || commonDir !== null)) {
    // partial: show the cards we could read, but do not mark the store read (drafts stay).
    if (!sessionUnread && durable.partial !== true) next.storeRead = true
    next.open = durable.open.flatMap(d => { const c = liveToDecideCard(d); return c === null ? [] : [c] })
    next.awaiting = durable.awaiting
  }
  const dismissed = (await read($, DECIDE).catch(() => NO_DECIDE)).dismissed ?? {}
  const baseDecisions = jobModel === null || !jobModel.needs_decision ? [] : jobModel.decisions
  const mergedPending = mergeDurableDecisions(baseDecisions, durable, dismissed, nowMs)
  const effectiveJobModel: JobModel | null = mergedPending.length > 0
    ? (jobModel === null
        ? { acceptance: 'unknown', gates: [], needs_decision: true, conclusion: null, decisions: mergedPending, progress: null, phase: null, sources_manifest: null }
        : { ...jobModel, needs_decision: true, decisions: mergedPending })
    : baseDecisions.length > 0 && jobModel !== null
      ? { ...jobModel, needs_decision: false, decisions: [] }
      : jobModel
  const band = bandView(env, effectiveJobModel, scope.key, nowMs, src, t)
  return {
    snap: plain('ok', bandLine1(band) + (band.reason === null ? '' : '\n' + band.reason), {
      ...common, watcher_note: typeof env.exit_reason === 'string' && env.exit_reason !== '' && env.writer === null ? STATE_TEXT.watcherNote(env.exit_reason) : null,
      band, header: headerText(env, sid, ctx, t), metrics: { ctx }, pending: mergedPending, awaiting: jobModel === null ? [] : (jobModel.awaiting_operator ?? []), dispatching: jobModel === null ? [] : (jobModel.pending_dispatch ?? []),
      sections: buildSections(src, foreman),
      review,
      detail: {
        counts: countsOf(env), stalled: stalledCount(env, foreman, nowMs),
        now_ms: nowMs, project: projectNameOf(identity, scope.key), marker, qc, ...(qcAt === null ? {} : { qc_at: qcAt }), stage, decisions, load_source: loadSource, residue,
        spend: { session: sessionUsd(env, sid).text, host_all: usd(env.host_today_usd), host_all_n: typeof env.host_today_usd === 'number' && Number.isFinite(env.host_today_usd) ? env.host_today_usd : null, brain: spendOf(env)?.brain ?? null, cap: spendOf(env)?.cap ?? null, mode: await fuseModeOf($, autopilotHome), hourly: hourlySpend(readSpendHistory(await readText($, liveBase + '/runs/spend-history.json')), nowMs) },
      },
    }),
    counts: countsOf(env),
    acceptance: jobModel === null ? null : jobModel.acceptance,
  }
}

// The background-work rows: the shells and watches scanned from the messages, each shell with its output file's last line and quiet time, then the
// running subagents. Each source fails on its own: an unread transcript keeps the previous shell and watch rows; null = neither answered (the caller
// keeps the previous rows). Only the rows the pane shows read their output file.
async function readActivity($: EngineInterface, msgs: unknown, nowMs: number, prev: readonly ActivityItem[] | null): Promise<ActivityItem[] | null> {
  const items: ActivityItem[] = []
  let answered = false
  if (!Array.isArray(msgs)) items.push(...(prev ?? []).filter(it => it.kind !== 'agent').map(it => ({ ...it, quietMs: null }))) // the age would freeze
  else {
    answered = true
    const seen = new Set<string>()
    for (const task of scanBackground(msgs as never)) {
      let tail = task.lastEvent
      let quietMs: number | null = null
      if (task.output !== null) {
        seen.add(task.output)
        try {
          const st = await $.fs.stat(task.output)
          if (st.kind === 'file') {
            quietMs = Math.max(0, nowMs - st.mtimeMs)
            const hit = tails.get(task.output)
            if (hit !== undefined && hit.size === st.size && hit.mtimeMs === st.mtimeMs) tail = hit.tail
            else {
              const text = st.size <= MAX_TAIL_BYTES ? await readText($, task.output) : null
              tail = text === null ? null : lastOutputLine(text)
              tails.set(task.output, { size: st.size, mtimeMs: st.mtimeMs, tail })
            }
          }
        } catch (_e) { /* no output file yet: the row shows without a tail */ }
      }
      items.push({ kind: task.kind, label: task.label, detail: null, tail, quietMs, output: task.output })
    }
    for (const path of [...tails.keys()]) if (!seen.has(path)) tails.delete(path)
  }
  try {
    const agents = await $.agent.list()
    if (Array.isArray(agents)) {
      answered = true
      for (const a of agents) if (LIVE_AGENT.has(a.status)) items.push({ kind: 'agent', label: bgLabel(a.description || a.type), detail: a.description ? bgLabel(a.type) : null, tail: null, quietMs: null })
    }
  } catch (_e) { /* no agent list: the shells still show */ }
  return answered ? items : null
}

// The account and its rate-limit windows. Each source fails on its own and keeps its last value.
async function readAccountQuota($: EngineInterface, nowMs: number): Promise<void> {
  try {
    const usage = await $.session.usage()
    quota = readQuota(isObject(usage) ? usage.rateLimits : null)
  } catch (_e) { /* no reading: keep the last windows */ }
  try {
    // Claude Code keeps it in CLAUDE_CONFIG_DIR when that is set, else in HOME (checked against the real tool)
    const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) || (await $.env.get('HOME'))
    if (!dir) return
    const path = dir.replace(/\/+$/, '') + '/.claude.json'
    const clear = () => { account = undefined; accountFile = null; accountTheme = null } // no stale account, and a file back is read at once
    if (accountFile !== null && accountFile.path !== path) clear() // another directory: the account shown came from the old one
    const st = await $.fs.stat(path).catch(() => null)
    if (st === null) {
      // the rejection carries only a message across the engine boundary (no `code`): ask whether the file is there instead.
      // Gone: clear. Still there (a permission or passing I/O error): keep the last account.
      if (!(await $.fs.exists(path).catch(() => true))) clear()
      return
    }
    if (st.kind !== 'file' || st.size > MAX_ACCOUNT_BYTES) { clear(); return }
    const prev = accountFile // the same path here: another directory cleared it above, so it is read at once
    if (prev !== null && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return
    if (prev !== null && nowMs - prev.parsedMs < ACCOUNT_REPARSE_MS) return // changed again soon after a good parse: wait
    const text = await readText($, path)
    const next = readAccount(text)
    if (next === undefined) return // unreadable or caught mid-rewrite: try again next tick
    account = next
    const parsed = parseJson(text) // theme sits at the top level of this one file, beside oauthAccount
    accountTheme = parsed.ok && isObject(parsed.value) && typeof parsed.value.theme === 'string' ? parsed.value.theme : null
    accountFile = { path, size: st.size, mtimeMs: st.mtimeMs, parsedMs: nowMs }
  } catch (_e) { /* a failed read: keep the last account */ }
}

function bandFactsDir(liveBase: string): string {
  return liveBase.replace(/\/+$/, '') + '/autopilot/band-facts'
}

// Numbers and the shared contract for the statusline. The plugin fs API has no rename, and a hooks
// module cannot import node builtins, so this writes `<sid>.json.tmp` in the same directory and then the destination.
// A tick that throws before the destination write leaves the previous file. A non-ok tick does not call this, so the
// previous file stays; the statusline treats a file whose age is not inside 30 s as absent.
async function publishBandFacts($: EngineInterface, liveBase: string, snap: LiveSnapshot, sessionId: string, nowMs: number): Promise<void> {
  const d = snap.detail
  const brain = d.spend?.brain ?? null
  const cap = d.spend?.cap ?? null
  const doc = bandFactsDocument({
    written_at_ms: nowMs,
    session_id: sessionId,
    live: d.counts?.confirmed_live ?? 0,
    marker: d.marker,
    review: snap.review,
    decisions: d.decisions?.count ?? 0,
    spend: brain !== null && cap !== null ? { brain, cap } : null,
  })
  const dest = bandFactsDir(liveBase) + '/' + sanitizeSid(sessionId) + '.json'
  const tmp = dest + '.tmp'
  const text = JSON.stringify(doc)
  await $.fs.write(tmp, text)
  await $.fs.write(dest, text)
}

// Claude Code 2.1.322's plugin fs exposes read, write, list, exists, stat and ancestors.
// `$.fs.delete`, `$.fs.unlink` and `$.fs.remove` are not functions, and a hooks module cannot import node builtins.
// An empty file fails the reader's JSON parse and `v == 1` check, so the statusline treats it as absent. The name stays.
async function retireBandFacts($: EngineInterface, path: string): Promise<void> {
  await $.fs.write(path, '')
}

function factsEntryName(name: string): boolean {
  return name.length > 0 && !name.includes('/') && !name.includes('\\') && !name.includes('..')
}

// At most once a minute: empty another session's `band-facts/<sid>.json` when that session is not alive by markerAlive,
// and any `*.json.tmp` whose mtime is older than 5 minutes. Never the own session's `<sanitised sid>.json`.
async function pruneBandFacts($: EngineInterface, liveBase: string, autopilotHome: string, sessionId: string, nowMs: number): Promise<void> {
  if (nowMs - factsPrunedAt < FACTS_PRUNE_MS) return
  factsPrunedAt = nowMs
  const dir = bandFactsDir(liveBase)
  const own = sanitizeSid(sessionId) + '.json'
  let entries: Awaited<ReturnType<EngineInterface['fs']['list']>>
  try {
    entries = await $.fs.list(dir)
  } catch (_e) {
    return
  }
  for (const entry of entries) {
    const name = entry.name
    if (entry.kind !== 'file' || entry.isLink === true || !factsEntryName(name) || name === own) continue
    const path = dir + '/' + name
    try {
      if (name.endsWith('.json.tmp')) {
        const st = await $.fs.stat(path)
        if (st.kind === 'file' && st.isLink !== true && nowMs - st.mtimeMs > FACTS_TMP_STALE_MS) await retireBandFacts($, path)
        continue
      }
      if (!name.endsWith('.json')) continue
      const stem = name.slice(0, -'.json'.length)
      if (stem.length === 0) continue
      const doc = await readObject($, path)
      const named = doc !== null && typeof doc.session_id === 'string' ? doc.session_id : null
      const sid = named !== null && sanitizeSid(named) === stem ? named : stem
      if (sid === sessionId) continue
      const marker = await readObject($, autopilotHome + '/session-mode/' + sid + '.json')
      if (marker !== null && await markerAlive($, liveBase, sid, marker, nowMs)) continue
      await retireBandFacts($, path)
    } catch (_e) { /* one name failed: the next minute tries the directory again */ }
  }
}

async function refresh($: EngineInterface): Promise<void> {
  try {
    const nowMs = await $.clock.now()
    tr = await resolveT($)
    lightBg = await themeLightBg($)
    await readAccountQuota($, nowMs)
    const built = await buildSnapshot($, nowMs, tr)
    let msgs: unknown = null
    let sid: string | null = null
    let sidOk = false
    try {
      const rawSid = await $.session.id()
      // unread only for the kept-row decision below: a null id still reads the transcript and updates recent
      sid = rawSid ?? null
      sidOk = rawSid !== null && rawSid !== undefined
      msgs = await $.session.messages()
      if (recentSid !== null && sid !== recentSid) expanded.clear()
      recentSid = sid
      if (Array.isArray(msgs)) recent = recentTracker.update(sid ?? '', msgs as never)
    } catch (_e) {
      // the transcript is optional garnish: keep the previous value. `sid` stays set when only messages() threw.
    }
    // kept shell and watch rows carry no session id. Drop them when the id was read, the transcript is not an array,
    // and the id is not the one those rows belong to (/clear or resume while messages() keeps failing). An unread id keeps them.
    if (sidOk && !Array.isArray(msgs) && sid !== activitySid) {
      activity = null
      activitySid = sid
    }
    try {
      const next = await readActivity($, msgs, nowMs, activity)
      if (next !== null) {
        activity = next
        if (Array.isArray(msgs) && sidOk) activitySid = sid // the rows just built belong to this session
      }
    } catch (_e) {
      // garnish too: keep the previous rows
    }
    petText = petTag(getLiveBaseSeen() === null ? null : await readText($, (getLiveBaseSeen() as string) + '/codeforge/pet.json'))
    snapshot = { ...built.snap, recent, activity, account: { account, quota } }
    bandExpand = bandExpandOnRefresh(bandExpand)
    if (built.snap.state === 'ok' && getLiveBaseSeen() !== null && sidOk && sid) await publishBandFacts($, getLiveBaseSeen() as string, built.snap, sid, nowMs).catch(() => undefined)
    // undokey1224 必修2: cards on the v74 decide list (e.g. another seat's card, only on that list) count as still
    // present; a list not read yet (null) prunes nothing.
    const decideList = decideFeed.cards()
    if (decideList !== null) {
      await syncHeldElsewhere($, decideList).catch(() => undefined)
      const listed = new Set([
        ...built.snap.pending.flatMap(d => (d.id === null ? [] : [d.id])),
        ...decideList.map(c => c.id),
        ...durableOpenCards.map(c => c.id),
      ])
      await pruneDecide($, listed, built.snap.state === 'ok', nowMs).catch(() => undefined)
    }
    $.ui.invalidate('ui.render')
    // toasts: only between two fresh snapshots of the same scope
    if (built.snap.state === 'ok') {
      const scope = (built.snap.project_key || '') + '/' + (built.snap.root_run_id || '')
      if (previous !== null && previous.scope === scope) {
        const texts: string[] = []
        if (previous.counts !== null && built.counts !== null) {
          const t = executionToast(previous.counts, built.counts, tr)
          if (t !== null) texts.push(t)
        }
        if (previous.acceptance !== null && built.acceptance !== null) {
          const t = acceptanceToast(previous.acceptance, built.acceptance, tr)
          if (t !== null) texts.push(t)
        }
        for (const text of texts) $.ui.toast(text)
      }
      previous = { scope, counts: built.counts, acceptance: built.acceptance }
    }
    // The side pane is never opened here (side-pane plan B, owner ruling 2026-11-06): it took 37-40% of the width and left the band 83 columns at 160 and 145 at 240. The person opens it:
    // the i, a slot, or the /live-pane command.
  } catch (_e) {
    // a bad tick must never take the session down; the next tick tries again
  }
}

// A press on the 待決 tab: `pick:<id>:<k>` only SELECTS option k of question id (pressing the chosen one again unselects it; nothing is sent and the card stays editable), `submit` starts the
// undo window for every answered question (DECIDE_UNDO_MS, then the send), `undo:<id>` takes a card back out of it, `fix:<id>` reopens a sent card to correct its answer.
async function decidePress($: EngineInterface, id: string): Promise<void> {
  // a pressed file path (ui.ts linkSegs / cardAttachRows, the background tail) or a `給你看` row: the viewer window has to open in THIS turn, before any await (mods/viewer/show.ts openWindow)
  if (id.startsWith(SHOW_PRESS)) {
    const at = showTarget(id)
    if (at !== null) await showPath($, at.path, at.line).catch(() => undefined)
    return
  }
  if (id.startsWith(LOOK_PRESS)) {
    const lid = id.slice(LOOK_PRESS.length)
    const card = snapshot?.pending.find(d => d.id === lid)
    if (card?.look_target !== undefined && card.look_target !== null) await reopenLook($, card.look_target).catch(() => undefined)
    else {
      const at = firstLocalAttachTarget(card?.attachments)
      if (at !== null) await showPath($, at.path, at.line).catch(() => undefined)
    }
    return
  }
  try {
    if (await syncRollbacks($)) void $.ui.invalidate('ui.render')
    const m = /^pick:(.+):(\d+)$/.exec(id)
    if (m !== null) {
      const k = Number(m[2])
      decideFocus = optKey(m[1], k)
      decideLocal = { ...decideLocal, armed: false } // a pick changes what `s` would send: the preview is over
      await update($, DECIDE, s => applyPick(s, m[1], k))
    } else if (id === 'submit') await holdDecide($)
    else if (id.startsWith('undo:')) await undoDecide($, id.slice(5))
    else if (id.startsWith('fix:')) await reopen(undoDeps($, await $.clock.now()), id.slice(4))
    else if (id.startsWith(DISMISS_PRESS + 'done:')) await dismissCard($, id.slice((DISMISS_PRESS + 'done:').length), true, '做完了')
    else if (id.startsWith(DISMISS_PRESS + 'cancel:')) await cancelDismissConfirmation($, id.slice((DISMISS_PRESS + 'cancel:').length))
    else if (id.startsWith(DISMISS_PRESS)) await requestDismissConfirmation($, id.slice(DISMISS_PRESS.length))
    else if (id.startsWith('clean:')) await cleanPress($, id)
  } catch (_e) {
    // a press never takes the session down
  }
}

// A press on a 殘留 cleanup button (`clean:all` or `clean:<path>`). The button never builds a delete of its own: it runs one of TWO fixed scripts, by argument vector (`$.process.run`,
// no shell, so no quoting), each of which classifies again at that moment: `repo-residue-sweep.js reap --yes --worktree <path>` (clean + integrated, or directory gone; a live,
// dirty or unintegrated worktree is never touched) and `prune-plugin-cache.js --version <v>` (a plain version directory, no live pid, not the loaded copy). The arguments come only
// from the CURRENT clearable lists of the snapshot, so a stale or forged id runs nothing. Owner ruling 2026-10-16 (d-7a7ee75c): no confirmation dialog.
export const CLEAN_SCRIPTS = ['scripts/repo-residue-sweep.js', 'scripts/prune-plugin-cache.js'] as const
// The send's claim (F4) is the one other script the pane runs, from its own list: it only wraps `fleet decision claim` and prints JSON (PM ruling 2026-11-07).
export const CLAIM_SCRIPTS = ['scripts/decision-claim.js'] as const
// Durable card store writer (scripts/open-decision.js): records `show` items (`--kind look`) and closes dismissed step / look rows.
export const DECISION_SCRIPTS = ['scripts/open-decision.js'] as const
// Atomic fleet.json publish: plugin fs has no rename, so this Node script does writeFileSync + renameSync.
export const FLEET_PUBLISH_SCRIPTS = ['scripts/publish-fleet-file.js'] as const
type CleanRun = (argv: string[]) => Promise<{ exitCode: number; stdout: string }>
// the one exec path for the whitelisted script lists: argv is node + a whitelisted script (ui-lint.test.js pins this); the only place `$.process` is used
async function execScript($: EngineInterface, script: (typeof CLEAN_SCRIPTS)[number] | (typeof CLAIM_SCRIPTS)[number] | (typeof DECISION_SCRIPTS)[number] | (typeof FLEET_PUBLISH_SCRIPTS)[number], args: string[], run?: CleanRun, timeoutMs = 120_000, exit?: (code: number, stderr: string) => void): Promise<string> {
  const allowed: readonly string[] = [...CLEAN_SCRIPTS, ...CLAIM_SCRIPTS, ...DECISION_SCRIPTS, ...FLEET_PUBLISH_SCRIPTS]
  if (!allowed.includes(script)) throw new Error('script not allowed')
  const argv = ['node', $.plugin.root + '/' + script, ...args]
  const r = run === undefined ? await $.process.run(argv, { timeoutMs }) : await run(argv)
  exit?.(r.exitCode, 'stderr' in r ? String(r.stderr) : '')
  return r.stdout
}

async function readDurableDecisions($: EngineInterface, commonDir: string | null, projectKey: string, identity: unknown, nowMs: number): Promise<{ open: LiveDecision[]; closedIds: Set<string>; awaiting: DurableAwaiting[]; failed?: boolean; partial?: boolean }> {
  if (commonDir === null) return { open: [], closedIds: new Set(), awaiting: [] }
  const dir = commonDir + '/autopilot/decisions'
  let names: string[] = []
  let partial = false
  try {
    names = (await $.fs.list(dir))
      .filter(e => e.kind === 'file' && e.name.endsWith('.json') && (e.name === projectKey + '.json' || e.name.startsWith(projectKey + '--')))
      .map(e => e.name)
      .sort()
    if (names.length > MAX_PATH_FILES) partial = true // names past the cap were not read: the store is not fully read, so drafts stay
    names = names.slice(0, MAX_PATH_FILES)
  } catch (_e) {
    // Missing decisions dir (ENOENT only) is an empty store. Any other list/probe failure is unread.
    if (await pathAbsent($, dir)) return { open: [], closedIds: new Set(), awaiting: [] }
    return { open: [], closedIds: new Set(), awaiting: [], failed: true }
  }
  const texts: string[] = []
  for (const name of names) {
    const text = await readText($, dir + '/' + name)
    if (text === null) { partial = true; continue }
    const parsed = parseJson(text)
    // Bad read/JSON/schema makes the store unread. Other project_key / repo_identity stays for the filter below.
    if (!parsed.ok || !isObject(parsed.value) || parsed.value.schema !== DECISION_STORE_SCHEMA) { partial = true; continue }
    texts.push(text)
  }
  const result = readDurableDecisionFiles(texts, { project_key: projectKey, repo_identity: identity }, nowMs)
  return partial ? { ...result, partial: true } : result
}

export async function recordShowLook($: EngineInterface, req: ShowRequest): Promise<void> {
  await recordShowLookCore($, req)
  await refresh($)
}

async function requestDismissConfirmation($: EngineInterface, id: string): Promise<void> {
  if (id === '' || !/^[A-Za-z0-9._-]+$/.test(id)) return
  await update($, DECIDE, s => ({ ...s, dismissConfirmId: id }))
  await refresh($)
}
async function cancelDismissConfirmation($: EngineInterface, id: string): Promise<void> {
  await update($, DECIDE, s => s.dismissConfirmId === id ? { ...s, dismissConfirmId: undefined } : s)
  await refresh($)
}
async function dismissCard($: EngineInterface, id: string, done: boolean, key: string): Promise<void> {
  if (id === '' || !/^[A-Za-z0-9._-]+$/.test(id) || key.trim() === '') return
  const script = $.plugin.root + '/' + DECISION_SCRIPTS[0]
  if (!(await $.fs.exists(script).catch(() => false))) return
  const cwd = await $.session.cwd().catch(() => '')
  if (cwd === '') return
  let exitCode = -1
  try {
    await execScript($, DECISION_SCRIPTS[0], ['close', '--cwd', cwd, '--id', id, done ? '--panel-done' : '--panel-dismiss', '--closed-key', key], undefined, 120_000, code => { exitCode = code })
  } catch (_e) { return }
  if (exitCode !== 0) return
  const nowMs = await $.clock.now()
  await update($, DECIDE, s => ({ ...s, dismissed: { ...(s.dismissed ?? {}), [id]: nowMs }, dismissConfirmId: undefined }))
  await refresh($)
}
let cleaning = false
// the common git dir of the checkout a path belongs to: the first `.git` met walking up (a directory holds HEAD, a gitfile names the gitdir); null when there is none (a directory that is gone)
async function commonDirAt($: EngineInterface, start: string, onUnread?: () => void): Promise<string | null> {
  let dir = start
  for (let i = 0; i < MAX_GIT_WALK && dir !== ''; i++) {
    const head = dir + '/.git/HEAD'
    if (await readText($, head) !== null) return normalizeAbs(dir + '/.git')
    // HEAD is there but unreadable: do not borrow a parent repo.
    if (!(await pathAbsent($, head, true))) { onUnread?.(); return null }
    const gitFile = dir + '/.git'
    const gitText = await readText($, gitFile)
    if (gitText !== null) {
      const gitdir = gitdirOfGitFile(gitText, dir)
      // a .git file that names no gitdir (malformed, caught mid-write): unread, not "no repo"
      if (gitdir === null) { onUnread?.(); return null }
      const cd = gitdir + '/commondir'
      const cdText = await readText($, cd)
      // commondir present but unreadable: do not guess the gitdir or strip worktrees/.
      if (cdText === null && !(await pathAbsent($, cd))) { onUnread?.(); return null }
      return commonDirOfGitdir(gitdir, cdText)
    }
    // A .git file that cannot be read. A .git directory without HEAD still walks up.
    if (!(await pathAbsent($, gitFile))) {
      const st = await $.fs.stat(gitFile).catch(() => null) // a failed stat is unknown, same as a failed read
      if (st === null || st.kind === 'file') { onUnread?.(); return null }
    }
    const cut = dir.lastIndexOf('/')
    if (cut <= 0) break
    dir = dir.slice(0, cut)
  }
  return null
}
type CleanNote = { ok: boolean; note: string }
export async function cleanPress($: EngineInterface, id: string, run?: CleanRun): Promise<void> {
  if (cleaning || snapshot === null) return
  const exec = (script: (typeof CLEAN_SCRIPTS)[number], args: string[]): Promise<string> => execScript($, script, args, run)
  // the same list the 全部清掉 count is drawn from (model.ts cleanTargets): what is clearable now and was not already reported on
  const left = cleanTargets(snapshot.detail, (await read($, DECIDE)).clean ?? {})
  const asked = id === 'clean:all' ? left.worktrees.map(e => e.target) : left.worktrees.map(e => e.target).filter(x => 'clean:' + x === id)
  const askedCaches = id === 'clean:all' ? left.caches : left.caches.filter(x => 'clean:' + x === id)
  if (asked.length === 0 && askedCaches.length === 0) return
  cleaning = true
  try {
    const results: Record<string, CleanNote> = {}
    for (const dir of askedCaches) {
      const parts = dir.split('/').filter(x => x !== '')
      const version = parts[parts.length - 1]
      const claudeDir = '/' + parts.slice(0, -5).join('/') // <claude-dir>/plugins/cache/autopilot/autopilot/<version>
      if (!(await $.fs.exists($.plugin.root + '/' + CLEAN_SCRIPTS[1]).catch(() => false))) { results[dir] = { ok: false, note: 'cleanup script not found' }; continue }
      try {
        const out = await exec(CLEAN_SCRIPTS[1], ['--version', version, '--claude-dir', claudeDir])
        const rep = parseJson(out.split('\n').reverse().find(l => l.startsWith('{')) ?? '')
        results[dir] = rep.ok && isObject(rep.value) && rep.value.ok === true ? { ok: true, note: '' } : { ok: false, note: rep.ok && isObject(rep.value) && typeof rep.value.reason === 'string' ? rep.value.reason : 'no report from the cleanup script' }
      } catch (e) {
        results[dir] = { ok: false, note: e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : 'cleanup failed' } // a refusal exits 1 with its JSON reason on stdout (read above); this is a failure to start
      }
    }
    if (asked.length > 0) await cleanWorktrees($, asked, exec, results)
    await update($, DECIDE, s => ({ ...s, clean: { ...(s.clean ?? {}), ...results } }))
  } finally {
    cleaning = false
  }
}
// The worktrees of one press. Each runs under the repository it belongs to (its own checkout's common dir, never just the session's cwd), and only when that is the session's repository.
// A target counts as cleared only when its directory is really gone afterwards, whatever the report says.
async function cleanWorktrees($: EngineInterface, asked: string[], exec: (script: (typeof CLEAN_SCRIPTS)[number], args: string[]) => Promise<string>, results: Record<string, CleanNote>): Promise<void> {
  if (!(await $.fs.exists($.plugin.root + '/' + CLEAN_SCRIPTS[0]).catch(() => false))) { for (const x of asked) results[x] = { ok: false, note: 'cleanup script not found' }; return }
  const cwd = await $.session.cwd()
  const mine = await commonDirAt($, cwd)
  const byRepo = new Map<string, string[]>()
  for (const x of asked) {
    const own = await commonDirAt($, x) // null: the directory is gone, nothing to compare; the sweep only knows worktrees of the repo it is given
    if (own !== null && mine !== null && own !== mine) { results[x] = { ok: false, note: 'this worktree belongs to another repository' }; continue }
    const common = own ?? mine
    const repo = common !== null && common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : cwd
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), x])
  }
  for (const [repo, targets] of byRepo) {
    const kept = new Map<string, string>()
    let failure = ''
    try {
      const out = await exec(CLEAN_SCRIPTS[0], ['reap', '--repo', repo, '--yes', '--json', ...targets.flatMap(x => ['--worktree', x])])
      const line = out.split('\n').reverse().find(l => l.startsWith('{'))
      const report = line === undefined ? null : parseJson(line)
      const acts = report !== null && report.ok && isObject(report.value) && isObject(report.value.actions) ? report.value.actions : null
      if (acts === null) failure = 'no report from the cleanup script'
      else if (Array.isArray(acts.worktrees_kept)) for (const w of acts.worktrees_kept) if (isObject(w) && typeof w.path === 'string') kept.set(normalizeAbs(w.path), typeof w.why === 'string' ? w.why : 'kept')
    } catch (e) {
      failure = e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : 'cleanup failed'
    }
    for (const x of targets) {
      const gone = !(await $.fs.exists(x).catch(() => true))
      results[x] = gone ? { ok: true, note: '' } : { ok: false, note: failure !== '' ? failure : kept.get(normalizeAbs(x)) ?? 'the cleanup script did not handle this path' }
    }
  }
}

// Send (decideundo.ts): a press on send starts the undo window of every answered card (DECIDE_UNDO_MS); the 1 s timer below redraws the countdown and, when a window ends, calls
// sendDecide. Nothing on this path awaits the network or a courier. The clock is the engine's ($.clock), so a test advances time instead of waiting.
const DECIDE_TICK_MS = 1000
// How one card's answer is claimed with the fleet courier (F4) when its send goes out (PM 2026-12-23, 01MAHJ9DP4NJ91ZB3VJ0AG12VJ: nothing is registered inside the undo window): `scripts/decision-claim.js` (CLAIM_SCRIPTS) prints {ok, answer_id, reason}. Its process limit is
// below the window (DECIDE_UNDO_MS 10 s), so a stuck courier is abandoned inside it; the send never waits for it either way. Injectable (`setClaimCard`) so a test needs no process.
const CLAIM_MS = 8000
let claimCard: ClaimCard | null = null
export function setClaimCard(fn: ClaimCard | null): void { claimCard = fn }
const claimWith = ($: EngineInterface): ClaimCard => async (card, answer) => {
  const args = [card.id, ...('option' in answer ? ['--option', answer.option, ...(answer.freeText ? ['--free-text', answer.freeText] : [])] : ['--free-text', answer.freeText])]
  let code = -1
  const out = await execScript($, CLAIM_SCRIPTS[0], args, undefined, CLAIM_MS, c => { code = c })
  // decision-claim.js prints one JSON line on every path it exits 0 (the no-courier case prints
  // {"ok":true,"answer_id":null,"reason":null}), so exit 0 with nothing to read is a broken or old
  // wrapper, not a claim: the parse below fails and the job stays unsent, the next send registers again.
  let j: unknown
  try { j = JSON.parse(out.trim().split('\n').pop() ?? '') } catch (_e) { return { ok: false, answer_id: null, reason: 'claim failed' } }
  const r = j as { ok?: unknown; answer_id?: unknown; reason?: unknown; answered?: { option?: string; free_text?: string } | null } | null
  // a non-zero exit is a failed claim whatever it printed (PM 2026-12-23, fleet 01MAHJ9DP4NJ91ZB3VJ0AG12VJ: the card must not show sent)
  if (code !== 0 || r === null || typeof r !== 'object' || typeof r.ok !== 'boolean') return { ok: false, answer_id: null, reason: 'claim failed' }
  // undokey1224 必修2: a rejection carries `answered` — what the courier already registered for the card; the answered-first line names it (先答先贏)
  const answered = r.answered !== null && typeof r.answered === 'object' ? r.answered : null
  const lost = !r.ok && ((typeof r.reason === 'string' && r.reason.trim().toLowerCase() === 'already answered') || answered !== null)
  const winner = answerTextOf(answered)
  return { ok: r.ok, answer_id: typeof r.answer_id === 'string' && r.answer_id !== '' ? r.answer_id : null, reason: typeof r.reason === 'string' ? r.reason : null, ...(lost ? { already: true, ...(winner !== null ? { winner } : {}) } : {}) }
}
const undoDeps = ($: EngineInterface, nowMs: number): UndoDeps => ({
  now: () => $.clock.now(),
  read: () => read($, DECIDE),
  update: fn => jobUpdate($, fn),
  pool: st => actionable(v74Pool(snapshot === null ? [] : snapshot.pending.filter(d => !isStepCard(d)), mergedDecide(nowMs)), decideBatch.order.length > 0 ? decideBatch : bandBatch, st), // a reopened card the session already closed is kept in whichever batch is open
})

// undokey1224 rule 6: the 已有人先答了 notice is an acknowledgement: it clears on a real cursor move or the next send, but only once a draw has shown it.
// `takenSeen` holds the ids a draw has shown.
const takenSeen = new Set<string>()
const noteTakenSeen = (st: DecideState): void => { for (const j of st.pending ?? []) if (j.taken === true) takenSeen.add(j.id) }
async function clearSeenTaken($: EngineInterface, nowMs: number, keep: string | null = null): Promise<void> {
  const ids = new Set([...takenSeen].filter(id => id !== keep))
  if (ids.size === 0) return
  for (const id of ids) takenSeen.delete(id)
  await clearTaken(undoDeps($, nowMs), ids)
}
// undokey1224 必修5: a card missing from ONE refresh is not proof of an answer — the asker may have withdrawn
// it, and a stale list misses briefly — so the read-only courier lookup arbitrates (decision-claim.js <id>
// --query, never a claim). A list not read yet proves nothing. While the window runs the result changes nothing: its end asks again.
async function syncHeldElsewhere($: EngineInterface, cards: readonly DecideCard[]): Promise<void> {
  const st = await read($, DECIDE).catch(() => null)
  if (st === null) return
  const held = (st.pending ?? []).filter(j => j.stage === 'holding')
  if (held.length === 0) return
  const listed = new Set(cards.map(c => c.id))
  for (const c of durableOpenCards) listed.add(c.id)
  if (snapshot !== null) for (const d of snapshot.pending) if (d.id !== null) listed.add(d.id)
  for (const j of held) if (!listed.has(j.id)) void queryRegistered($, j.id, j.seq).catch(() => undefined)
}
async function stopHoldTimerIfIdle($: EngineInterface): Promise<void> {
  const p = liveProc()
  if (p.hold !== undefined && Object.keys((await read($, DECIDE)).hold ?? {}).length === 0) { p.hold.cancel(); p.hold = undefined }
}
function startHoldTimer($: EngineInterface): void {
  const p = liveProc()
  if (p.hold === undefined) p.hold = $.clock.every(DECIDE_TICK_MS, () => { void holdTick($).catch(() => undefined) }) // a bad tick must never take the session down
}
async function holdDecide($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  if ((await holdSend(undoDeps($, now))).length === 0) return
  startHoldTimer($)
  await clearSeenTaken($, now)
}
// s on the v7.4 list: every answered card is frozen into a job whose 10 s countdown runs like any other send. The card store close (this
// entry's registration step) happens when the countdown ends, in the background (sendDecide); the model prompt is not part of this step.
async function commitV74Send($: EngineInterface, _st: DecideState, feed: readonly DecideCard[], _nowMs: number): Promise<void> {
  v74FeedSize = feed.length
  const now = await $.clock.now()
  if ((await holdSend(undoDeps($, now), 'v74')).length === 0) return
  startHoldTimer($)
  await clearSeenTaken($, now)
}
// The registration of one job when its countdown ends: the entry decides the step. page = one `decision-claim.js` (CLAIM_SCRIPTS) whose
// process limit (CLAIM_MS) bounds it; v74 = one card store close (open-decision.js, writeV74Answers), whose stdout is kept so a close that
// says 已有人先答 can be read as `taken` (decideundo.ts). A failed claim is logged like before.
const closeRunner = ($: EngineInterface) => async (args: string[]): Promise<CloseRun> => {
  if (!(await $.fs.exists($.plugin.root + '/' + DECISION_SCRIPTS[0]).catch(() => false))) return { ok: false, output: '' }
  const cwd = await $.session.cwd().catch(() => '')
  let code = -1, stderr = ''
  const output = await execScript($, DECISION_SCRIPTS[0], cwd === '' ? args : ['close', '--cwd', cwd, ...args.slice(1)], undefined, 120_000, (c, err) => { code = c; stderr = err })
  return { ok: code === 0, output, reason: stderr.split(/\r?\n/).map(line => line.trim()).find(Boolean) }
}
const registerJob = ($: EngineInterface) => async (job: DecideJob): Promise<ClaimResult> => {
  if (job.entry === 'v74') {
    let reason = ''
    const run = closeRunner($)
    const r = await writeV74Answers({ cards: [job.card], state: jobState(job), now: await $.clock.now(), run: async args => { const res = await run(args); reason = res.reason ?? ''; return res } })
    const taken = r.taken.find(x => x.id === job.id)
    if (taken !== undefined) return { ok: false, answer_id: null, reason: null, already: true, winner: taken.winner }
    return { ok: r.failed.length === 0, answer_id: null, reason: r.failed.length === 0 ? null : reason || 'close failed' }
  }
  const r = await (claimCard ?? claimWith($))({ id: job.id, question: job.card.question }, job.answer)
  if (!r.ok && r.already !== true) {
    const oneLine = (r.reason ?? '').replace(/[\r\n]+/g, ' ').trim()
    try { $.ui.toast(tr('decide.send_failed', { reason: (oneLine.length > 120 ? oneLine.slice(0, 119) + '…' : oneLine) || '-' })) } catch { /* a bad notice never takes the sender down */ }
  }
  if (!r.ok) void $.clock.now().then(ts => appendSendLog((p) => $.fs.read(p), (p, t) => $.fs.write(p, t), getLiveBaseSeen(), { ts, event: 'claim_failed', ids: [job.id], reason: r.reason ?? '' })).catch(() => undefined)
  return r
}
async function undoDecide($: EngineInterface, id: string): Promise<void> {
  await undoHold(undoDeps($, await $.clock.now()), id)
  await stopHoldTimerIfIdle($)
}
let ticking = false // a clock jump fires many ticks at once: one runs, the rest are skipped (the next 1 s tick sees any change)
async function holdTick($: EngineInterface): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    // the batch sender is fired, not awaited: the panel never waits on a registration (decideundo.ts sendNow)
    const r = await tickHold(undoDeps($, await $.clock.now()), batch => { void sendDecide($, batch).catch(() => undefined) }) // a session that ended meanwhile refuses the state read; the store keeps the jobs
    if (r.idle) await stopHoldTimerIfIdle($)
    await $.ui.invalidate('ui.render') // awaited so the caller's catch owns a refused redraw
  } finally { ticking = false }
}
// undokey1224 rule 1: ONE read-only lookup of what the courier registered for `id` (decision-claim.js --query, never a claim). Only a confirmed registered
// answer turns the job `taken` and names the winner; nobody, a failure, a timeout, a non-zero exit or unreadable output leaves it unsent with its answer.
// `seq` is the run the lookup belongs to: takeParked drops a result whose run is over (rule 10).
async function queryRegistered($: EngineInterface, id: string, seq: number): Promise<void> {
  let code = 0
  let won: string | null = null
  try {
    const out = await execScript($, CLAIM_SCRIPTS[0], [id, '--query'], undefined, CLAIM_MS, c => { code = c })
    if (code !== 0) return
    const j = JSON.parse(out.trim().split('\n').pop() ?? '') as { answered?: { option?: string; free_text?: string } | null } | null
    won = answerTextOf(j !== null && typeof j === 'object' ? j.answered : null)
  } catch { return }
  // a card that is listed again is the owner's to send: the registered answer may be their own earlier one
  if (won === null || listedNow().has(id)) return
  await takeParked(undoDeps($, await $.clock.now()), id, seq, won)
  decideSync(await read($, DECIDE))
  void $.ui.invalidate('ui.render')
}
// every id the card could currently be listed under: this seat's pending snapshot, the durable card store, the v74 feed (rule 10's guard)
function listedNow(): Set<string> {
  const l = new Set<string>()
  if (snapshot !== null) for (const d of snapshot.pending) if (d.id !== null) l.add(d.id)
  for (const c of durableOpenCards) l.add(c.id)
  for (const c of decideFeed.cards() ?? []) l.add(c.id)
  return l
}
// The one prompt.submit of the mod (ui-lint allowlist): the countdown of `batch` ended, its jobs registered in the background (decideundo.ts
// sendNow) and the registered answers went out as ONE prompt. The cards are marked sent only after the prompt was accepted; a refusal leaves
// them unsent with the answer (and a registration that succeeded is reused on the next send). The shell's own bookkeeping (the card store ids,
// the sent-count row) runs after the batch settled.
async function sendDecide($: EngineInterface, batch: DecideJob[]): Promise<void> {
  try {
    // undokey1224 rule 1: a first send whose card left every list while its countdown ran is not registered: the job stays `unsent` with its answer and one
    // read-only lookup arbitrates. A resend goes out whatever the list says (undomin3-1224), like a correction and a job already registered.
    const deps = undoDeps($, await $.clock.now())
    const listed = new Set(deps.pool(await deps.read()).map(c => c.id))
    const offList = batch.filter(j => !j.correction && j.answerId === undefined && j.resent !== true && !listed.has(j.id))
    if (offList.length > 0) {
      await parkUnsent(deps, offList)
      for (const j of offList) void queryRegistered($, j.id, j.seq).catch(() => undefined)
    }
    const send = batch.filter(j => !offList.includes(j))
    if (send.length === 0) return
    const r = await sendNow({
      ...undoDeps($, await $.clock.now()),
      post: text => $.prompt.submit({ text }),
      register: registerJob($),
      onSendFailed: (reason, failedIds) => {
        const oneLine = reason.replace(/[\r\n]+/g, ' ').trim()
        const truncated = oneLine.length > 120 ? oneLine.slice(0, 119) + '…' : oneLine
        $.ui.toast(tr('decide.send_failed', { reason: truncated || '-' }))
        void $.clock.now().then(ts => appendSendLog((p) => $.fs.read(p), (p, t) => $.fs.write(p, t), getLiveBaseSeen(), { ts, event: 'post_refused', ids: failedIds, reason })).catch(() => undefined)
      },
    }, send)
    for (const id of r.closed) durableClosedIds.add(id)
    if (r.closed.length > 0) {
      v74SendResult = { n: r.closed.length, left: Math.max(0, v74FeedSize - r.closed.length) }
      v74KeysHeld = v74KeysHeldNext(v74KeysHeld, { kind: 'sent' })
    }
    const closeFailed = r.failed.filter(j => j.entry === 'v74' && j.taken !== true) // a taken card is a notice row (已有人先答了), not a failure toast
    if (closeFailed.length > 0) $.ui.toast(tr('decide.send_failed', { reason: closeFailed.map(j => j.error ?? j.id).join(' ') }))
    const typed = submitSuccessor(snapshot === null ? [] : snapshot.pending.filter(d => !isStepCard(d)), r.sent)
    if (typed !== null) await decideAnswered($, typed) // a typed-only card is answered by sending it: the focus goes to its successor even though the send button is gone
  } finally {
    // Panefix2: the next draw reads decideState.sent to tell a self-sent card's departure from a
    // withdrawal — sync the module copy now, before the redraw the invalidate just asked for.
    decideSync(await read($, DECIDE))
    void $.ui.invalidate('ui.render')
  }
}

// An edit of a note field (`note:<id>`).
async function decideNote($: EngineInterface, key: string, value: string): Promise<void> {
  if (!key.startsWith('note:')) return
  const id = key.slice(5)
  try {
    decideFocus = noteKey(id)
    if (draftNotes === null) draftNotes = await readDrafts($)
    if (value === '') delete draftNotes[id]
    else draftNotes[id] = value
    decideState = { ...decideState, notes: { ...decideState.notes, [id]: value } }
    await update($, DECIDE, s => ({ ...s, notes: { ...s.notes, [id]: value } }))
    await writeDrafts($, draftNotes)
  } catch (_e) {
    // keep the last text
  }
}

// Enter in a note field (the Input's submit). The host clears its field on submit (roundtable/register.ts keepDraft), but a note is only SENT by the send Button, so Enter must
// not lose what was typed: keep the text, then draw the pane again so the field is drawn with the kept text. A blank submit is that clear already done: writing it would
// replace notes[id] with ''. Leave the stored note and only redraw.
async function decideKeep($: EngineInterface, key: string, value: string): Promise<void> {
  if (value.trim() !== '') await decideNote($, key, value)
  void $.ui.invalidate('ui.render')
}

// Draft persistence in AUTOPILOT_STATE_DIR (or HOME/.autopilot) so drafts survive refreshes, card switches, and closed cards.
let draftNotes: Record<string, string> | null = null
async function draftsPath($: EngineInterface): Promise<string | null> {
  const stateDir = await $.env.get('AUTOPILOT_STATE_DIR').catch(() => undefined)
  if (typeof stateDir === 'string' && stateDir.trim() !== '') {
    return stateDir.trim().replace(/\/+$/, '') + '/decide-drafts.json'
  }
  const home = await $.env.get('HOME').catch(() => undefined)
  if (typeof home === 'string' && home.trim() !== '') {
    return home.trim().replace(/\/+$/, '') + '/.autopilot/decide-drafts.json'
  }
  return null
}
async function readDrafts($: EngineInterface): Promise<Record<string, string>> {
  const p = await draftsPath($)
  if (p === null) return {}
  const raw = await readText($, p)
  if (raw === null) return {}
  const parsed = parseJson(raw)
  if (!parsed.ok || !isObject(parsed.value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed.value)) {
    if (typeof v === 'string' && v !== '') out[k] = v
  }
  return out
}
async function writeDrafts($: EngineInterface, notes: Record<string, string>): Promise<void> {
  const p = await draftsPath($)
  if (p === null) return
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(notes)) {
    if (typeof v === 'string' && v !== '') clean[k] = v
  }
  const dir = p.slice(0, p.lastIndexOf('/'))
  if (dir !== '') await $.fs.mkdir(dir, { recursive: true }).catch(() => undefined)
  await $.fs.write(p, JSON.stringify(clean)).catch(() => undefined)
}

// Forget the picks and notes of questions that left the list, and sent marks a day old. Writes only when something is dropped (a write redraws the pane).
// Unsent non-empty drafts are preserved even when a card leaves the list, until the operator clears or sends them.
async function pruneDecide($: EngineInterface, listed: ReadonlySet<string>, ok: boolean, nowMs: number): Promise<void> {
  const st: DecideState = await read($, DECIDE)
  const busy = (id: string): boolean => st.hold?.[id] !== undefined || (st.pending ?? []).some(j => j.id === id && j.taken !== true) || (st.fixing?.[id] !== undefined && nowMs - st.fixing[id] <= DECIDE_KEEP_MS) // in an undo window, frozen in a send that did not go out yet, or reopened to correct: its pick and note are still wanted
  const hasUnsentDraft = (id: string): boolean => st.sent[id] === undefined && typeof st.notes[id] === 'string' && st.notes[id] !== ''
  const gone = (id: string): boolean => !listed.has(id) && !busy(id) && !hasUnsentDraft(id) && (
    st.dismissed?.[id] !== undefined
      ? nowMs - st.dismissed[id] > DECIDE_KEEP_MS
      : st.sent[id] !== undefined ? nowMs - st.sent[id] > DECIDE_KEEP_MS : ok
  )
  const ids = new Set([...Object.keys(st.picks), ...Object.keys(st.notes), ...Object.keys(st.sent), ...Object.keys(st.hold ?? {}), ...Object.keys(st.fixing ?? {}), ...Object.keys(st.dismissed ?? {})])
  const drop = [...ids].filter(gone)
  if (drop.length === 0) return
  const keep = <V,>(o: Record<string, V>): Record<string, V> => Object.fromEntries(Object.entries(o).filter(([id]) => !drop.includes(id)))
  await update($, DECIDE, s => ({ ...s, picks: keep(s.picks), notes: keep(s.notes), sent: keep(s.sent), hold: keep(s.hold ?? {}), fixing: keep(s.fixing ?? {}), dismissed: keep(s.dismissed ?? {}), ...(s.done === undefined ? {} : { done: keep(s.done) }) }))
  if (draftNotes !== null) {
    let changed = false
    for (const id of drop) {
      if (id in draftNotes) { delete draftNotes[id]; changed = true }
    }
    if (changed) await writeDrafts($, draftNotes)
  }
}

// r4 B(c): what the host gave the band, once per change, as one JSON line `{ts, maxRows, bodyColumns, shellRows}` in `<live base>/band-geometry.log` (the live base the pointer names, as every other live file),
// so a real-pane screenshot can be set against the rows the draw got. The file is rewritten whole (the plugin fs only writes); it keeps the last 200 lines. A failed write never stops the draw.
async function logBandGeometry($: EngineInterface, maxRows: number, bodyColumns: number, shellRows: number, expanded = true): Promise<void> {
  const key = maxRows + 'x' + bodyColumns + 'x' + shellRows + (expanded ? 'e' : 'c')
  if (key === geomSeen || getLiveBaseSeen() === null) return
  geomSeen = key
  const path = (getLiveBaseSeen() as string) + '/band-geometry.log'
  if (geomLines === null) geomLines = ((await readText($, path)) ?? '').split('\n').filter(l => l !== '')
  geomLines.push(JSON.stringify({ ts: await $.clock.now(), maxRows, bodyColumns, shellRows, expanded }))
  if (geomLines.length > 200) geomLines.splice(0, geomLines.length - 200)
  await $.fs.write(path, geomLines.join('\n') + '\n').catch(() => undefined)
}

// every focus move the host reports (ctrl+x tab stops, clicks, our own focus calls), next to band-geometry.log: requestId (the site), element, origin, component. The last 200 lines. D (ctrl+x tab dwell): which element is each stop.
const appendLogs = new Map<string, string[]>()
const pendingLogs: { name: string; row: Record<string, unknown> }[] = []
async function flushPendingLogs($: EngineInterface): Promise<void> {
  while (getLiveBaseSeen() !== null && pendingLogs.length > 0) { const p = pendingLogs.shift() as { name: string; row: Record<string, unknown> }; await appendLog($, p.name, p.row) }
}
async function appendLog($: EngineInterface, name: string, row: Record<string, unknown>): Promise<void> {
  if (getLiveBaseSeen() === null) { pendingLogs.push({ name, row }); return } // before the first snapshot names the live base: kept, written by flushPendingLogs
  const path = (getLiveBaseSeen() as string) + '/' + name
  let lines = appendLogs.get(name)
  if (lines === undefined) { lines = ((await readText($, path)) ?? '').split('\n').filter(l => l !== ''); appendLogs.set(name, lines) }
  lines.push(JSON.stringify({ ts: await $.clock.now(), ...row }))
  if (lines.length > 200) lines.splice(0, lines.length - 200)
  await $.fs.write(path, lines.join('\n') + '\n').catch(() => undefined)
}
const logFocusStop = ($: EngineInterface, ev: { requestId?: unknown; component?: unknown; element?: unknown; origin?: unknown }): Promise<void> => appendLog($, 'band-focus.log', { requestId: ev.requestId, component: ev.component, element: ev.element, origin: ev.origin })

// the forge tab: the widest label asked of the mod below, the narrowest worth asking for, the cells the indicator keeps at least, the rows the full forge view needs
const FORGE_LABEL_MAX = 30
const FORGE_FULL_ROWS = 12
const FORGE_BELOW_MIN_COLS = 26 // the narrowest the mod below is asked for its view (forge-stats draws a one-row summary under this)
// The one-row ask the band makes of the mod below (PM G33): only with no tab open, an alive forge-stats that draws the summary row, a row to spare under the band's own two, and
// a host at least FORGE_BELOW_MIN_COLS wide. null = not asked.
export function forgeRowAsk(active: unknown, summaryRow: boolean, rows: number, columns: number): { maxRows: 1; bodyColumns: number } | null {
  return active === null && summaryRow && rows >= 3 && columns >= FORGE_BELOW_MIN_COLS ? { maxRows: 1, bodyColumns: columns } : null
}
// BL-0359 closed. The speed view sits `beside` the mod below, as shipped. The label's pet is always read (codeforge's pet.json); a null pet draws nothing.
const SPEED_PLACEMENT: SpeedPlacement = 'beside'

const nextTab = (t: PaneTab): PaneTab => PANE_TABS[(PANE_TABS.indexOf(t) + 1) % PANE_TABS.length]
const PAGE_TAB_OF: Partial<Record<PageId, PaneTab>> = {
  now: 'now', decide: 'decide', dispatch: 'dispatch', review: 'review', spend: 'spend',
  hygiene: 'hygiene', fleet: 'fleet', todo: 'decide', help: 'legend', quota: 'spend', ask: 'decide',
}
const PAGE_CONSOLE_OF: Partial<Record<PageId, ConsoleTab>> = {
  now: 'command', decide: 'command', fleet: 'team', quota: 'quota',
  dispatch: 'self', review: 'self', spend: 'quota', hygiene: 'self',
}
const SLOT_PAGE_OF: Partial<Record<SlotId, BandPageId>> = {
  verdict: 'now', decisions: 'decide', fleet: 'fleet', quota: 'quota',
  dispatch: 'dispatch', review: 'review', spend: 'spend', hygiene: 'hygiene',
}
const pageOfTab = (t: PaneTab): PageId => (t === 'legend' ? 'help' : t as PageId)

// A page digit selects that page; pressing the current page again leaves the pane and its state alone.
async function panePagePress($: EngineInterface, id: PageId): Promise<void> {
  if (id === panePage) return
  panePage = id
  paneTab = PAGE_TAB_OF[id] ?? paneTab
  bandExpand = bandExpandOnPageChange(bandExpand, id)
  keyed(decideScroll, 'page:' + id) // K1: a different page starts at its first row.
  void $.ui.scroll({ in: PANE_ID, to: 'start' }).catch(() => undefined)
  decideLocal = { ...decideLocal, textMode: false, textBuf: '', armed: false } // a tab press ends a note being typed: the mode must not outlive the page
  noteSink = null
  $.ui.invalidate('ui.render')
  // r8-2 keylog: in the band box the tab Buttons keep their keys across pages, so autoFocus does not fire again and the host's ring stays on the
  // tab of the page left (4 → tab:review). Back on 待決, Down then lands on tab:spend, three tabs away, which v74TabStep reads as the wrap (Up).
  // Put the ring on the page's own tab, as armNote does for the note.
  if (v74Open && (id === 'decide' || id === 'todo')) void ringToTab($, id)
  void saveNav($)
}
async function renderLater($: EngineInterface): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve($.ui.invalidate('ui.render')).catch(() => undefined)
}
async function ringToTab($: EngineInterface, id: PageId): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  if (panePage !== id) return
  await $.ui.focus({ requestId: ABOVE_PROMPT, key: 'tab:' + id }).catch(() => undefined)
}

async function paneTabPress($: EngineInterface, t: PaneTab, legacy = false): Promise<void> {
  if (legacy) {
    if (t === paneTab) {
      await markPaneClosed($)
      try { await $.ui.close({ id: PANE_ID }) } catch (_e) { /* already closed */ }
      void saveNav($)
      return
    }
    paneTab = t
    panePage = pageOfTab(t)
    decideLocal = { ...decideLocal, textMode: false, textBuf: '', armed: false }
    $.ui.invalidate('ui.render')
    void saveNav($)
    return
  }
  return panePagePress($, pageOfTab(t))
}

// ---- the framed pages' own state (pages/*.ts are pure): focus + fold per page id, and the 待決 page's nav (cursor, fold, note text) beside the DECIDE atom ----
let pageView: Record<string, { focus: number; expanded: boolean; folded?: boolean }> = {}
// the body offset of a cut page (pane.tsx SCROLL_PAGES), one per page id, and the last draw's window (written by the frame: where it stands, the largest legal offset, the rows it shows)
const pageScroll: Record<string, number> = {}
let bodyWin: { page: string; from: number; max: number; room: number } = { page: '', from: 0, max: 0, room: 0 }
const bodyCut = (page: string): boolean => SCROLL_PAGES.has(page) && bodyWin.page === page && bodyWin.max > 0
// move the cut body of the current page by `by` rows (clamped to [0, max]); false when this page does not scroll or nothing is cut, so the caller keeps its own meaning for the key
function scrollBody($: EngineInterface, by: number): boolean {
  if (!SCROLL_PAGES.has(panePage) || bodyWin.page !== panePage || bodyWin.max <= 0 || by === 0) return false
  pageScroll[panePage] = Math.min(bodyWin.max, Math.max(0, bodyWin.from + by))
  void saveNav($)
  void $.ui.invalidate('ui.render')
  return true
}
// how many rows of a page can hold the focus (▸): fleet shows FOLD_AT lines until unfolded, quota every pool, spend its two meter rows; the clamp for j/k and fold
const focusRows = (id: string, expanded: boolean): number => {
  if (id === 'fleet') { const n = consoleSnap?.lines === null || consoleSnap === null ? 0 : fleetRowsOf(consoleSnap.lines).length; return expanded ? n : Math.min(FOLD_AT, n) }
  if (id === 'quota') return consoleSnap === null ? 0 : (normalizedPools(consoleSnap)?.length ?? 0)
  if (id === 'spend') return spendFocusRows(snapshot)
  if (id === 'review') return Math.max(1, kreviewFeed.rows()?.length ?? 0) // 候選教訓 rows hold the focus (a/x act on the focused one)
  return 1
}
let decideLocal: Pick<DecideNav, 'cursor' | 'folded' | 'textMode' | 'textBuf' | 'opt' | 'detailOffset' | 'armed' | 'snap' | 'stale' | 'style' | 'bgOpen' | 'compactExpanded' | 'tab'> = { cursor: NO_NAV.cursor, folded: NO_NAV.folded, textMode: NO_NAV.textMode, textBuf: NO_NAV.textBuf, opt: NO_NAV.opt, style: 'D', bgOpen: false, compactExpanded: false, tab: 'card' }
let bandExpand: BandExpandState = initialBandExpand('now')
let decideLayout: DecideLayoutMode | null = null
let decideMaxRows = 24
const framePageId = (): string => panePage
// B56: crossing the side-dock width threshold unmounts `<Pane placement="dock">` and mounts `<Pane placement="inline">` (or back).
// On CC 2.1.327 that remount drops the pane's keyboard focus to the prompt and collides on the previous placement's Button keys,
// so digits 1-9 and 0 type into the prompt instead of firing strip hotkeys. Bump the Button key epoch on every placement move and,
// when the pane held (or was opened with) focus, reclaim focus on the new placement's anchor after this render commits.
// v7.4: the page is a full-width framed tree inside the AbovePrompt band, not a host Pane. `v74Open` is its open/closed state (the band's ▴/▾, /live-pane, the i, a slot, Esc);
// `bandLegacy` is the last AbovePrompt draw's legacyTabs (the host's old layout keeps the host Pane and its ui.open / ui.close).
let v74Open = false
// console v5: the wide band (wide/geometry.ts) is on for the last band draw; the pane then docks 94 columns wide and Tab cycles the pages. Set only in the v7.4 band draw.
let bandWide = false
// decide dock: at >= 200 columns the decide page goes to the right dock Pane (width only, never rows); the band keeps one row
let decideDock = false
let lastBandNarrowOpen = false
// the host Pane was opened for the wide layout: closed again when the band leaves wide (the narrow frame has no host Pane)
let wideHostOpen = false
export let wideDecideOverflow: WideDecideOverflow = { steps: [], list: [] } // rows the wide 待決 page could not fit: P2's pane draws them (steps after the question, the list's tail)
// console v5 wide pane (wide/pane.ts): what the band's last draw could not fit (band.ts overflow) and whether `e` has opened the context; the pane draws them
let wideOverflow: { list: WideListRow[]; reply: string[] } = { list: [], reply: [] }
let widePaneCtxOpen = false
let wideSummaries: (string | null)[] = Array.from({ length: 9 }, () => null) // the last wide band draw's per-page summaries (P5b)
let wideHist: { title: string; rows: string[] } | null = null // the shown page's history block from the last wide band draw
const quotaOf = (kind: string): QuotaWindow | undefined => quota.find(w => w.kind === kind)
function widePaneModel(nowMs: number): PaneModel {
  const page = Math.max(1, (V74_PAGES as readonly string[]).indexOf(panePage) + 1)
  const mark = (sid: string): 'running' | 'failed' | 'waiting' => (sid === 'failed' ? 'failed' : sid === 'running' ? 'running' : 'waiting')
  const rows = consoleSnap?.lines != null ? fleetRowsOf(consoleSnap.lines) : null
  const counts = consoleSnap !== null ? consoleFleetCounts(consoleSnap, tr) : null
  const cards = mergedDecide(nowMs)
  const none = (n: number): (string | null)[] => Array.from({ length: n }, () => null) // no source for a page's summary yet: the pane says 無
  const summaries = wideSummaries.slice(0, 9).concat(none(Math.max(0, 9 - wideSummaries.length)))
  if (cards !== null) summaries[1] = `${cards.length} 張要你選`
  const hygSum = wideHygiene({ residue: snapshot?.detail.residue ?? null, loadSource: snapshot?.detail.load_source ?? null, focus: pageView.hygiene?.focus ?? 0, stale: snapshot?.state === 'stale' }).summary
  if (hygSum !== null) summaries[5] = hygSum
  if (counts !== null) summaries[6] = `執行 ${counts.running} · 失敗 ${counts.failed} · 卡住 ${counts.stuck}`
  const todoSum = wideTodo({ todo: V74_TODO, awaiting: awaitingFeed.rows() ?? durableAwaiting, cursor: decideLocal.cursor, picks: decideLocal.opt ? {} : {}, notes: {} }).summary
  if (todoSum !== null) summaries[7] = todoSum
  summaries[8] = wideHelp(pageView.help?.focus ?? 0).summary
  return {
    page, tabs: WIDE_BAND_TABS, moved: page === 2 ? wideDecideOverflow.steps : wideOverflow.reply, more: page === 2 ? wideDecideOverflow.list : wideOverflow.list.map(listRowText), pin: [], ctx: [], ctxFold: false, ctxOpen: widePaneCtxOpen,
    lanes: rows === null ? null : rows.slice(0, 12).map(r => ({ state: mark(r.sid), name: r.line.label, speed: r.word, task: r.line.lead_display ?? '' })),
    lanesHead: rows === null ? '' : `艦隊 · ${rows.length} 條產線`,
    ...(page === 5 ? { meter: (b => ({ head: b.head, rows: b.rows.map(x => ({ text: x.text, role: x.warn ? 'action' as const : x.broken ? 'err' as const : 'text' as const })) }))(meteringPaneBlock(meterPack, 0, tr)) } : {}),
    hist: wideHist, events: null, summaries,
  }
}
// `bandLegacy` is null until the first AbovePrompt draw of this session: the mode is not known yet, so an open asked before it (`/live-pane` at startup) is only recorded
// (v74Open) and the first draw opens the host Pane when it turns out to be the old layout.
let bandLegacy: boolean | null = null
const openHostPane = ($: EngineInterface): Promise<unknown> => $.ui.open({ id: PANE_ID, title: 'Autopilot', focus: true, closeOnEscape: true, ...(bandWide || decideDock ? { columns: PANE_COLS } : {}) } as never)
// console v5: the wide layout draws its right column in the host Pane (94 columns), so an operator open in the wide band opens the host Pane too;
// the narrow v7.4 frame keeps its page inside the band and never opens one.
async function openPane($: EngineInterface): Promise<void> {
  if (bandLegacy !== true && (bandWide || decideDock)) wideHostOpen = true
  if (bandLegacy === true || bandWide || decideDock) await openHostPane($)
  else $.ui.invalidate('ui.render')
}
async function closePane($: EngineInterface): Promise<void> {
  if (bandLegacy === true || paneDocked() || wideHostOpen) { try { await $.ui.close({ id: PANE_ID }) } catch (_e) { /* already closed */ } }
  wideHostOpen = false
  if (bandLegacy !== true) $.ui.invalidate('ui.render')
}
// The docked right-side Pane is the panel's surface: the decide dock, or the v5 wide layout.
const paneDocked = (): boolean => bandWide || decideDock

// sidepanee-1225 follow-up (01MAMYW4NADBTXNDF99J83XJ4D): a page opened from the band (the `2` hotkey, the
// reminder row's 按 2 打開, a slot, the framed digits) owes the docked pane the keyboard — but when the open
// returns the pane is not drawn yet, and the host refuses a focus whose element does not exist. So the open
// only records the debt (widePaneFocusOwed); the wide draw itself (paneTree's wide branch, content on screen)
// pays it one tick later. sidepaneg-1226: the host does not throw on a refused focus — it resolves
// `{ deny: 'that site does not hold the keyboard' }` (success resolves `{}`) — so a refusal is not a payment.
// While the band's own buttons hold the keyboard, the attempt yields: for the retry window the band's render
// draws none of its own buttons (bandYield), the host hands the keyboard back to the prompt input, and every
// WIDE_PANE_FOCUS_RETRY_MS the attempt re-opens the host pane (focus:true takes the keyboard only from an
// empty input) and asks again, at most WIDE_PANE_FOCUS_MAX_TRIES times, then gives up with one keylog line
// (the input holding text is that normal case). The band always comes back in the attempt's finally.
let promptDraftStash: { text: string; cursor: number } | null = null // panelfix1-1227: input text parked while the pane holds the keyboard
let widePaneFocusOwed = false
let widePaneFocusTries = 0
let widePaneFocusSeq = 0
let paneCloseEpoch = 0 // bumped by markPaneClosed: an in-flight open tail (widePaneEnter) must not undo the person's close
let bandYield = false // true while a refused attempt retries: the band's render draws none of its own buttons (the host then returns the keyboard to the prompt input)
let bandFocusBusy = false // one attempt at a time: a second keypress never overlaps a running one
const WIDE_PANE_FOCUS_MAX_TRIES = 10
const WIDE_PANE_FOCUS_RETRY_MS = 30
// panelfix1-1227: park a non-empty prompt draft (text + cursor, in memory and in the store atom) and
// empty the input so the host's focus:true open can take the keyboard. A host without prompt.read/fill,
// or an empty input, needs nothing. Any read/fill failure leaves the input untouched and blocks the open.
function promptDraftSerial<T>(job: () => Promise<T>): Promise<T> {
  const result = fillTurn.catch(() => {}).then(job)
  fillTurn = result.then(() => undefined, () => undefined)
  return result
}
export function stashPromptDraft($: EngineInterface): Promise<boolean> {
  return promptDraftSerial(() => stashPromptDraftNow($))
}
// What the person typed while a stash was emptying the box (prompt.edit): null = not watching. Emptying is a `replace`, and a key it wipes leaves no trace in
// the box, so this is the only way to know one was lost.
let composerTyped: string[] | null = null
export const noteComposerEdit = (text: string): void => { if (composerTyped !== null && text !== '') composerTyped.push(text) }
const STASH_MAX_TRIES = 5
async function stashPromptDraftNow($: EngineInterface): Promise<boolean> {
  const readBox = async (): Promise<{ text: string; cursor?: unknown } | null> => {
    try { const box = await $.prompt.read() as never as { text?: unknown; cursor?: unknown } | undefined; return box && typeof box.text === 'string' ? box as { text: string; cursor?: unknown } : null } catch { return null }
  }
  let cur = await readBox()
  if (cur === null || cur.text === '') return true
  const parked = promptDraftStash
  const park = async (v: typeof promptDraftStash): Promise<void> => {
    promptDraftStash = v
    try { await update($, PROMPT_DRAFT_STASH, () => v) } catch { /* memory copy already holds it */ }
  }
  try {
    for (let attempt = 0; attempt < STASH_MAX_TRIES; attempt += 1) {
      await park(parked !== null
        ? { text: parked.text + '\n' + cur.text, cursor: parked.cursor }
        : { text: cur.text, cursor: typeof cur.cursor === 'number' && Number.isFinite(cur.cursor) ? cur.cursor : cur.text.length })
      // the store write took a moment: read again right before emptying, and park what is there now
      composerTyped = []
      const again = await readBox()
      if (again === null) break
      if (again.text !== cur.text) {
        if (again.text === '') { await park(parked); return true } // the person emptied it
        cur = again
        continue
      }
      let out: { isFilled?: unknown } | undefined
      try { out = await $.prompt.fill({ text: '', mode: 'replace', cursor: 0 }) as never as { isFilled?: unknown } } catch { out = undefined }
      if (out?.isFilled !== true) break
      // a key between that read and the fill is gone from the box: it joins the end of the parked draft, so closing the pane gives it back
      if (composerTyped.length > 0) {
        const after = (await readBox())?.text ?? ''
        // keys are in order, so what survived the emptying is the last few of them; by order, not by letter: the same letter may be typed on both sides
        const typed = composerTyped
        let kept = 0
        while (kept < typed.length && !after.includes(typed.slice(kept).join(''))) kept += 1
        const lost = typed.slice(0, kept).join('')
        if (lost !== '' && promptDraftStash !== null) {
          await park({ text: promptDraftStash.text + lost, cursor: promptDraftStash.cursor === cur.text.length && parked === null ? promptDraftStash.cursor + lost.length : promptDraftStash.cursor })
          $.ui.toast(tr('band.onerow.draft_lost', { text: lost }))
        }
      }
      return true
    }
    await park(parked)
    return false
  } finally { composerTyped = null }
}
function restorePromptDraft($: EngineInterface): Promise<void> {
  return promptDraftSerial(() => restorePromptDraftNow($))
}
async function restorePromptDraftNow($: EngineInterface): Promise<void> {
  const stash = promptDraftStash
  if (stash === null) return
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise<void>(resolve => { setTimeout(resolve, 50) })
    let curText: string | null = null
    try { const cur = await $.prompt.read() as never as { text?: unknown }; curText = typeof cur?.text === 'string' ? cur.text : null } catch { curText = null }
    if (curText === stash.text) {
      promptDraftStash = null
      try { await update($, PROMPT_DRAFT_STASH, () => null) } catch { /* memory copy already cleared */ }
      return
    }
    // an empty box is appended to as well, never replaced: a key typed since the read stays (the same rule as fillOnce)
    const append = curText === null || curText !== ''
    let out: { isFilled?: unknown } | undefined
    try {
      out = await (append
        ? $.prompt.fill({ text: curText ? '\n' + stash.text : stash.text, mode: 'append' })
        : $.prompt.fill({ text: stash.text, mode: 'append', cursor: stash.cursor })) as never as { isFilled?: unknown }
    } catch { out = undefined }
    if (out?.isFilled === true) {
      if (append) $.ui.toast(tr('band.onerow.draft_appended'))
      else {
        const box = await $.prompt.read().then(d => d.text, () => null)
        if (box !== null && box !== stash.text) $.ui.toast(tr('shell.fill_changed')) // a key landed between the read and the fill
      }
      promptDraftStash = null
      try { await update($, PROMPT_DRAFT_STASH, () => null) } catch { /* memory copy cleared; the store copy dies with the next restore */ }
      return
    }
  }
}
async function focusWidePane($: EngineInterface): Promise<void> {
  if (!paneDocked() || !v74Open) return
  widePaneFocusOwed = true
  widePaneFocusTries = 0
  void v74Keylog($, { handler: 'focus_wide_pane', component: 'Pane', page: panePage, focusOwner: 'pane', event: 'armed' })
  void $.ui.invalidate('ui.render')
}
function widePaneFocusCancel(): void {
  widePaneFocusOwed = false
  widePaneFocusTries = 0
}
export const widePaneFocusLeft = (named: string | undefined, requestId: unknown): boolean => named !== undefined && requestId !== PANE_ID && !/^(focus(:\d+)?|v74-note)$/.test(named)
function serviceWidePaneFocus($: EngineInterface): void {
  if (!widePaneFocusOwed) return
  const seq = ++widePaneFocusSeq
  setTimeout(() => {
    if (seq !== widePaneFocusSeq || !widePaneFocusOwed) return
    void widePaneFocusAttempt($)
  }, 0)
}
const widePaneFocusDeny = (res: unknown): string | null => res !== null && typeof res === 'object' && 'deny' in res ? String((res as { deny?: unknown }).deny ?? '') : null
const widePaneFocusStale = (epoch: number): boolean => epoch !== paneCloseEpoch || !paneDocked() || !v74Open || !widePaneFocusOwed
const widePaneFocusAsk = async ($: EngineInterface, key: string): Promise<unknown> => {
  try { return await $.ui.focus({ requestId: PANE_ID, key }) } catch (err: unknown) { return { unsupported: String((err as { message?: string })?.message ?? err) } }
}
const widePaneFocusUnsupported = (res: unknown): boolean => res !== null && typeof res === 'object' && 'unsupported' in res
async function widePaneFocusAttempt($: EngineInterface): Promise<void> {
  if (bandFocusBusy) return
  if (!widePaneFocusOwed) return
  if (!paneDocked() || !v74Open) { widePaneFocusCancel(); return }
  const typing = panePage === 'decide' && (decideLocal.textMode || noteSink !== null)
  const key = typing ? 'v74-note' : focusAnchorKey(panePlacementEpoch)
  bandFocusBusy = true
  const epochAtStart = paneCloseEpoch
  try {
    widePaneFocusTries += 1
    void v74Keylog($, { handler: 'focus_wide_pane', component: 'Pane', element: key, page: panePage, focusOwner: 'pane', event: 'try', tries: widePaneFocusTries })
    const first = await widePaneFocusAsk($, key)
    if (widePaneFocusUnsupported(first)) {
      widePaneFocusCancel()
      if (promptDraftStash !== null) {
        await markPaneClosed($)
        await closePane($)
      }
      return
    }
    const deny = widePaneFocusDeny(first)
    if (deny === null) { widePaneFocusCancel(); return }
    for (let retry = 1; retry <= WIDE_PANE_FOCUS_MAX_TRIES; retry += 1) {
      await new Promise<void>(resolve => { setTimeout(resolve, WIDE_PANE_FOCUS_RETRY_MS) })
      if (widePaneFocusStale(epochAtStart)) return
      void v74Keylog($, { handler: 'focus_wide_pane', component: 'Pane', page: panePage, focusOwner: 'pane', event: 'retry', tries: retry })
      await openHostPane($).catch(() => undefined)
      const ask = widePaneFocusDeny(await widePaneFocusAsk($, key))
      if (ask === null) { widePaneFocusCancel(); return }
      if (retry === 1) {
        bandYield = true
        void $.ui.invalidate('ui.render')
      }
      if (retry === WIDE_PANE_FOCUS_MAX_TRIES) {
        void v74Keylog($, { handler: 'focus_wide_pane', component: 'Pane', element: key, page: panePage, focusOwner: 'pane', event: 'exhausted', tries: WIDE_PANE_FOCUS_MAX_TRIES, deny: ask })
        widePaneFocusCancel()
        await markPaneClosed($)
        await closePane($)
        $.ui.toast(tr('band.onerow.focus_failed'))
      }
    }
  } finally {
    bandFocusBusy = false
    bandYield = false
    void $.ui.invalidate('ui.render')
  }
}
// Before the docked pane takes the keyboard the prompt box must be empty. false = it could not be emptied: said so, and nothing may be opened.
async function parkForDock($: EngineInterface): Promise<boolean> {
  if (await stashPromptDraft($)) return true
  $.ui.toast(tr('band.onerow.draft_blocked'))
  return false
}
// A panel already open on a narrow terminal is widened to dock width: it moves into the host pane along the same road as widePaneEnter.
async function carryPaneToDock($: EngineInterface): Promise<void> {
  const epoch = paneCloseEpoch
  if (!(await parkForDock($))) {
    wideHostOpen = false
    await markPaneClosed($)
    $.ui.invalidate('ui.render')
    return
  }
  if (epoch !== paneCloseEpoch || !paneDocked() || !v74Open) return // closed or narrowed meanwhile: that path restores the draft
  await openHostPane($).catch(() => undefined)
  await focusWidePane($)
}
async function widePaneEnter($: EngineInterface, pageId: PageId): Promise<void> {
  if (!paneDocked()) return
  if (!(await parkForDock($))) return
  const epoch = paneCloseEpoch
  await panePagePress($, pageId)
  if (epoch !== paneCloseEpoch) return
  if (!v74Open) {
    markPaneOpen()
    $.ui.invalidate('ui.render')
    await openPane($)
  } else if (!(await hostPaneListed($))) {
    await openPane($)
  }
  if (epoch !== paneCloseEpoch) return
  await focusWidePane($)
}
async function hostPaneListed($: EngineInterface): Promise<boolean> {
  try { return (await $.ui.panes()).some(p => p.id === PANE_ID) } catch { return true }
}

// K1: module level (a re-render must not reset the in-flight flag): one open / close at a time
type FlightState = { since: number | null }
const toggleFlightState: FlightState = { since: null } // the flag is the only thing shared between draws; every draw builds its own closure over ITS $ (a press never runs a closure of an older engine)
function singleFlight(run: () => Promise<void>, onBusy: (ageMs: number) => void, ttlMs = 2500, now: () => number = Date.now, st: FlightState = { since: null }): () => Promise<void> {
  return async () => {
    const t0 = now()
    if (st.since !== null && t0 - st.since < ttlMs) { onBusy(t0 - st.since); return }
    st.since = t0
    try { await run() } finally { if (st.since === t0) st.since = null }
  }
}
const toggleFlight = (run: () => Promise<void>, onBusy: (ageMs: number) => void): (() => Promise<void>) => singleFlight(run, onBusy, 2500, Date.now, toggleFlightState)
let panePlacement: 'dock' | 'inline' | null = null
let panePlacementEpoch = 0
let paneFocused = false
let paneOpenAsked = false
let paneOpened = false
// r8 #2: whether the band's frame holds the keyboard now, shown as words in the bottom border (`keys in pane` / `ctrl+x tab`). A focus event that names a band element, or a key that reached the frame, says yes;
// a focus event that names nothing (the prompt took it back), the close key and a closed pane say no.
let v74KeysHeld = false
// r8 #3: how many cards the last `s` sent, shown under the send row (`已送出 N 張 · 尚有 M 張待決`); a new pane open clears it
let v74SendResult: { n: number; left: number } | null = null
let v74FeedSize = 0 // the v7.4 list the last s press saw: the 已送出 row's left count reads it when the batch settles
// r10 #2: a focus event the program raised itself (the current tab's autoFocus mounting again after a render, or after Esc handed the keyboard back) is not the person taking the keyboard:
// only an event whose origin is the person sets the word to `keys in pane`; any event that names no band element clears it.
export function v74KeysHeldAfter(was: boolean, named: string | undefined, origin: unknown): boolean {
  if (!bandElement(named)) return false
  return (origin as { kind?: unknown } | undefined)?.kind === 'person' ? true : was
}
// r11 #4: while the send preview is up, a focus event that names no band element is the host's Esc handing the keyboard to the prompt; it cancels the preview instead (one meaning for Esc there).
export const v74EscCancelsPreview = (armed: boolean | undefined, open: boolean, page: string, named: string | undefined): boolean => open && armed === true && page === 'decide' && !bandElement(named)
export const v74EscClosesBg = (bgOpen: boolean | undefined, textMode: boolean, open: boolean, page: string, named: string | undefined): boolean =>
  open && bgOpen === true && !textMode && page === 'decide' && !bandElement(named)
// r11 #2: every change of the border word goes through this one function, so the sequence open -> keys -> send -> Esc is testable without the host.
// A send posts the [待決回覆] line to the prompt and starts a turn; the host then gives the first Esc to the turn (it stops it) and raises no focus event for it, so the pane cannot tell
// when the prompt has the keyboard again. After a send the word therefore falls back to `ctrl+x tab` and comes back only on evidence: a key that reached the pane or a focus event of the person.
export type V74KeysEvent = { kind: 'open' } | { kind: 'closed' } | { kind: 'sent' } | { kind: 'key'; key: KeyAction['kind'] } | { kind: 'focus'; named: string | undefined; origin: unknown }
export function v74KeysHeldNext(was: boolean, ev: V74KeysEvent): boolean {
  if (ev.kind === 'open' || ev.kind === 'closed' || ev.kind === 'sent') return false
  if (ev.kind === 'key') return ev.key === 'close' ? false : ev.key !== 'page' ? true : was
  return v74KeysHeldAfter(was, ev.named, ev.origin)
}
const bandElement = (named: string | undefined): boolean => named !== undefined && /^(tab:|card:|letter:|hotkey:|opt:|v74-note$)/.test(named)
function resetPaneDecideState(): void {
  clearCardLayer()
  decideLocal = { ...decideLocal, cursor: NO_NAV.cursor, detailOffset: 0 }
  cursorCardId = null
  anchorSeenInFleet = null
}
function markPaneOpen(): void {
  v74KeysHeld = false
  v74SendResult = null
  v74Open = true
  bandExpand = { ...bandExpand, expanded: true }
  paneOpened = true
  paneOpenAsked = true
  panePlacement = null
  resetPaneDecideState()
}
async function markPaneClosed($: EngineInterface): Promise<void> {
  wideHostOpen = false // the width switch stops adding the Pane's columns once it is gone
  v74KeysHeld = false
  v74Open = false
  bandExpand = { ...bandExpand, expanded: false }
  paneOpened = false
  paneOpenAsked = false
  paneFocused = false
  panePlacement = null
  resetPaneDecideState()
  widePaneFocusCancel()
  paneCloseEpoch += 1
  noteSink = null
  await restorePromptDraft($)
}
async function restorePaneFocus($: EngineInterface, reopen: boolean, key: string | null, epochAtMove: number): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  if (panePlacementEpoch !== epochAtMove) return
  if (reopen && paneOpened) await $.ui.open({ id: PANE_ID, title: 'Autopilot', focus: true, closeOnEscape: true, ...(paneDocked() ? { columns: PANE_COLS } : {}) } as never).catch(() => undefined)
  if (key === null || panePlacementEpoch !== epochAtMove) return
  await $.ui.focus({ requestId: PANE_ID, key }).catch(() => undefined)
}
function syncPanePlacement($: EngineInterface, placement: 'dock' | 'inline' | undefined, isFocused: boolean | undefined): number {
  const next = placement === 'dock' || placement === 'inline' ? placement : null
  const focused = isFocused === true
  if (next !== null && panePlacement !== null && next !== panePlacement) {
    panePlacementEpoch += 1
    const wantFocus = paneFocused || focused || paneOpenAsked
    const reopen = paneOpened
    panePlacement = next
    if (wantFocus) {
      paneFocused = true
      paneOpenAsked = reopen
      const typingNote = panePage === 'decide' && decideLocal.textMode
      void restorePaneFocus($, reopen, typingNote ? null : focusAnchorKey(panePlacementEpoch), panePlacementEpoch)
    }
    return panePlacementEpoch
  }
  if (next !== null) panePlacement = next
  if (focused) {
    paneFocused = true
    paneOpenAsked = false
  } else if (!paneOpenAsked) {
    paneFocused = false
  }
  return panePlacementEpoch
}
// A key of the framed page (a visible hotkey Button or routeKey, pane.tsx). 待決 goes through decideReduce; fleet, quota and spend keep a focus row and a fold.
const ABOVE_PROMPT = 'above-prompt' // the band site's instance id; $.ui.focus only lands on an element drawn under that request
let noteArmed = false
// m on a card that takes no note (countdown, registering, sent, answered elsewhere) must not leave the next letters to the prompt, where the next
// Enter would send them: the page draws an Input that drops what is typed (Enter leaves). Holds its line, null = not drawn.
let noteSink: string | null = null
const sinkLine = (phase: string): string => phase === 'holding' || phase === 'claiming' ? tr('page.decide.sink_sending') : phase === 'sent' ? tr('page.decide.sink_sent') : phase === 'lost' ? tr('page.decide.sink_lost') : tr('page.decide.sink_locked')
function closeNoteSink($: EngineInterface): void {
  noteSink = null
  noteArmed = false
  void $.ui.invalidate('ui.render')
}
function clearCardLayer(): void {
  decideLocal = { ...decideLocal, ...LIST_LAYER_CLEAR }
  noteArmed = false
  noteSink = null
}
// 3285cb58a37: one ask right after the key is too early for the real host, so the next letters land in the prompt box. Ask again once
// the frame has settled, while the note (or the sink) is still the same untouched one.
const NOTE_REFOCUS_MS = [150, 600]
let noteRefocusSeq = 0
async function armNote($: EngineInterface): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  if (!decideLocal.textMode && noteSink === null) return
  noteArmed = true
  void v74Keylog($, { handler: 'ui.focus', component: 'AbovePrompt', element: 'v74-note', page: panePage, cursor: decideLocal.cursor, focusOwner: 'v74-note', noteOpen: true })
  const seq = ++noteRefocusSeq
  const opened = decideLocal.textBuf
  const ask = () => $.ui.focus({ requestId: wideHostOpen ? PANE_ID : ABOVE_PROMPT, key: 'v74-note' }).catch(() => undefined) // the docked Pane draws the Input under its own request
  await ask()
  for (const ms of NOTE_REFOCUS_MS) {
    setTimeout(() => {
      if (seq !== noteRefocusSeq || !v74Open || panePage !== 'decide' || (!decideLocal.textMode && noteSink === null) || decideLocal.textBuf !== opened) return
      void v74Keylog($, { handler: 'ui.focus', component: 'AbovePrompt', element: 'v74-note', event: 'refocus', page: panePage, cursor: decideLocal.cursor, focusOwner: 'v74-note', noteOpen: true })
      void ask()
    }, ms)
  }
}
let frameKeyChain: Promise<void> = Promise.resolve()
export async function frameKey($: EngineInterface, k: KeyAction): Promise<void> {
  const run = frameKeyChain.then(async () => {
    if (await syncRollbacks($)) void $.ui.invalidate('ui.render')
    await frameKeyBody($, k)
  })
  frameKeyChain = run.then(() => undefined, () => undefined)
  await run
  void saveNav($)
}
async function frameKeyBody($: EngineInterface, k: KeyAction): Promise<void> {
  const cursorBefore = decideLocal.cursor
  void v74Keylog($, {
    handler: 'frameKey', component: 'AbovePrompt', key: k.kind, event: k.kind,
    len: k.kind === 'text' ? [...k.ch].length : undefined,
    page: framePageId(), cursor: cursorBefore, focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode,
    ...(k.kind === 'cursor' ? { cursorBefore, cursorAfter: cursorBefore } : {}),
  })
  const noteWas = decideLocal.textMode
  v74KeysHeld = v74KeysHeldNext(v74KeysHeld, { kind: 'key', key: k.kind })
  try {
    if (k.kind === 'page') { await panePagePress($, k.to as PageId); return }
    if (k.kind === 'toggle_ctx') { widePaneCtxOpen = !widePaneCtxOpen; void $.ui.invalidate('ui.render'); return }
    if (k.kind === 'toggle_expand') {
      const synced = bandExpand.expanded === v74Open ? bandExpand : { ...bandExpand, expanded: v74Open }
      bandExpand = toggleBandExpand(synced)
      if (bandExpand.expanded) {
        if (paneDocked()) await widePaneEnter($, 'now')
        else { await panePagePress($, 'now'); markPaneOpen(); await openPane($) }
      } else {
        panePage = bandExpand.activePage
        paneTab = PAGE_TAB_OF[panePage] ?? paneTab
        await markPaneClosed($)
        await closePane($)
      }
      return
    }
    // Fleet 01M9X56WY2 (review F1): on the 我問 tab (the merged 待決/我問 column, the framed box not the wide console pane) j/k / Enter / Esc
    // drive the ask list via the existing ask_move / ask_expand state, not the card — but ONLY while that column is actually drawn
    // (isMergedLayout, the same width judgment the screen and routeKey use). Below the width threshold the stored 我問 tab is ignored:
    // j/k / Enter fall through to the cards. A folded Esc still closes the pane
    // (falls through); a j/k with no open ask is a no-op, never the card.
    const askTab = framePageId() === 'ask'
    if (askTab && (k.kind === 'move' || k.kind === 'submit' || k.kind === 'close')) {
      const open = openAskRows(asksFeed.rows() ?? [], Date.now())
      if (k.kind === 'move') {
        if (open.length > 0) {
          askPaneCursor = Math.max(0, Math.min(Math.min(open.length, MAX_OPEN_ITEMS) - 1, askPaneCursor + k.by))
          askPaneExpanded = false
        }
        void $.ui.invalidate('ui.render')
        return
      }
      if (k.kind === 'submit') { askPaneExpanded = !askPaneExpanded; void $.ui.invalidate('ui.render'); return }
      if (k.kind === 'close' && askPaneExpanded) { askPaneExpanded = false; void $.ui.invalidate('ui.render'); return }
    }
    if (k.kind === 'close') {
      await markPaneClosed($)
      await closePane($)
      return
    }
    const id = framePageId()
    if ((id === 'decide' || id === 'ask') && k.kind === 'ask_move') {
      // the cursor walks the DRAWN list (open, capped), the same clip askBlockRows uses (review F1)
      const open = openAskRows(asksFeed.rows() ?? [], Date.now())
      if (open.length > 0) {
        askPaneCursor = Math.max(0, Math.min(Math.min(open.length, MAX_OPEN_ITEMS) - 1, askPaneCursor + k.by))
        askPaneExpanded = false
      }
      return
    }
    if ((id === 'decide' || id === 'ask') && k.kind === 'ask_expand') {
      askPaneExpanded = !askPaneExpanded
      return
    }
    if (id === 'decide' && k.kind === 'scroll') {
      scrollPendingPane($, k.by * (k.page ? Math.max(1, pendingScroll.detail.room) : 1))
      return
    }
    if (id === 'decide' && k.kind === 'movePage') {
      // List layer PgUp / PgDn: jump the cursor by the page the frame actually draws (the same
      // room math renderBoxCompactList uses, over decideMaxRows), clamped to the card range —
      // the ends hold, never wrap. A page jump is a move: it never sends, picks or expands.
      // The count is read from the feed directly, the same source decideListModeNow judged with,
      // so the jump lands on the cards the last draw showed.
      const merged = mergeDecideCards(decideFeed.cards(), durableOpenCards)
      const cards = merged === null ? null : durableClosedIds.size === 0 ? merged : merged.filter(c => !durableClosedIds.has(c.id))
      if (cards === null || cards.length === 0) return
      const stripRows = decideCols < STRIP_SPLIT_COLS ? 2 : 1
      // The frame asks the page for frame.rows + strip rows (pane.tsx framedView), so the
      // list's room is decideMaxRows itself (frame.rows = decideMaxRows - 1, plus strip).
      const room = Math.max(1, decideMaxRows - 1 - stripRows - 1 - 1)
      const hasHead = room >= 2 && !(room < 4 && cards.length > room - 1)
      const afterHead = hasHead ? room - 1 : room
      const needHint = cards.length > afterHead
      let listCap = needHint ? Math.max(0, afterHead - 1) : afterHead
      if (!hasHead && needHint && listCap < Math.min(2, cards.length)) listCap = Math.min(afterHead, cards.length)
      const pageSize = Math.max(1, listCap)
      const beforeCursor = decideLocal.cursor
      decideLocal = { ...decideLocal, cursor: Math.max(0, Math.min(cards.length - 1, decideLocal.cursor + k.by * pageSize)) }
      // Re-anchor on the card the new cursor lands on, in the drawn order (mergedDecide is the
      // v74.decide source the frame renders). Without this the next draw's followCard pulls the
      // cursor back to the old anchor. Do not go through v74CtxOf here: its followCard would
      // re-clamp the cursor to the old anchor before we could re-anchor.
      if (decideLocal.cursor !== beforeCursor) {
        const ordered = mergedDecide(await $.clock.now())
        const anchored = ordered === null ? undefined : ordered[decideLocal.cursor]
        cursorCardId = anchored === undefined ? null : anchored.id
      }
      void $.ui.invalidate('ui.render')
      return
    }
    if (id === 'decide') {
      const nowMs = await $.clock.now()
      const st = await read($, DECIDE)
      const v74 = await v74CtxOf($, true)
      if (k.kind === 'text_save' && (!decideLocal.textMode || (cursorCardId !== null && v74.decide?.[decideLocal.cursor]?.id !== cursorCardId))) return
      // Panefix1224: walking to another card (↑↓/j/k) or clicking one lifts the withdrawn-card
      // guard — the user has chosen what the cursor stands on. Every other key keeps it.
      // Panefix2 / undokey1224: e lifts the guard AFTER the reduce (below) so the reducer sees
      // the flag and skips the background expansion — the lift alone is the key's whole job.
      if (anchorGoneId !== null && (k.kind === 'move' || k.kind === 'cursor')) anchorGoneId = null
      if (anchorSentId !== null && (k.kind === 'move' || k.kind === 'cursor')) anchorSentId = null
      // The focus path's cursor event names the card that already has the ▸. Applying it
      // after a move puts the cursor back. A later cursor event in the queue still runs.
      const compactCollapsed = decideListMode({ effMaxRows: decideMaxRows, compactExpanded: decideLocal.compactExpanded, cardCount: v74.decide?.length ?? 0, wide: bandWide || decideDock, cols: decideCols })
      if (k.kind === 'cursor' && k.at === decideLocal.cursor && !compactCollapsed) {
        void v74Keylog($, {
          handler: 'frameKey', component: 'AbovePrompt', key: 'cursor', event: 'cursor',
          page: framePageId(), cursor: decideLocal.cursor, cursorBefore, cursorAfter: decideLocal.cursor,
          focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode,
        })
        return
      }
      const ctx = { live: snapshot, console: consoleSnap, size: { cols: decideCols, rows: 24 }, bodyColumns: decideCols, maxRows: decideMaxRows, wide: bandWide || decideDock, t: tr, nowMs, v74 }
      if (k.kind === 'move' || k.kind === 'cursor' || k.kind === 'prev' || k.kind === 'next') noteSink = null
      const prevStyle = decideLocal.style ?? 'D'
      const cursorAtReduce = decideLocal.cursor
      // Fleet 01M9X56WY2 (review F1): the stored nav never carries the feed's asks, but the reduce-side isMergedLayout gate of the
      // 待決/我問 tab switch reads nav.asks — feed it the same feed rows the screen (the render nav) and the key handlers use, so all
      // three honours of the merged column agree (without it the tab switch was dead at >= 160 cols with only open asks and no awaiting card).
      const r = decideReduce({ ...st, ...decideLocal, anchorGone: anchorGoneId !== null, asks: asksFeed.rows() ?? [] }, k, ctx, nowMs)
      // undokey1224: e under the guard lifted it — the reducer saw the flag and did nothing else
      if (k.kind === 'expand' && anchorGoneId !== null) anchorGoneId = null
      const prevTab = decideLocal.tab
      decideLocal = { cursor: r.nav.cursor, folded: r.nav.folded, textMode: r.nav.textMode, textBuf: r.nav.textBuf, opt: r.nav.opt, detailOffset: r.nav.detailOffset, armed: r.nav.armed, snap: r.nav.snap, stale: r.nav.stale, style: r.nav.style, bgOpen: r.nav.bgOpen, compactExpanded: r.nav.compactExpanded === true, tab: r.nav.tab ?? 'card' } // Fleet 01M9X56WY2: 待決/我問 tab rides the reducer state
      if (decideLocal.tab !== prevTab) askPaneExpanded = false
      if (v74.decide !== null && decideLocal.cursor !== cursorAtReduce) {
        const anchored = v74.decide[decideLocal.cursor]
        cursorCardId = anchored === undefined ? null : anchored.id
      }
      if ((r.nav.style ?? 'D') !== prevStyle) void $.store.set('decide.style', r.nav.style ?? 'D').catch(() => undefined)
      if (k.kind === 'style' || k.kind === 'expand' || k.kind === 'move' || k.kind === 'cursor' || k.kind === 'prev' || k.kind === 'next') pendingScroll.detail.offset = 0
      if (k.kind === 'move' || k.kind === 'cursor' || k.kind === 'prev' || k.kind === 'next') void clearSeenTaken($, nowMs, k.kind === 'cursor' ? v74.decide?.[k.at]?.id ?? null : null) // the 已有人先答 notice clears when the owner moves on (send clears it too); a cursor event naming its own card is not a move
      if (k.kind === 'cursor') {
        void v74Keylog($, {
          handler: 'frameKey', component: 'AbovePrompt', key: 'cursor', event: 'cursor',
          page: framePageId(), cursor: decideLocal.cursor, cursorBefore, cursorAfter: decideLocal.cursor,
          focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode,
        })
      }
      if (r.nav.picks !== st.picks || r.nav.notes !== st.notes) await update($, DECIDE, s => ({ ...s, picks: r.nav.picks, notes: r.nav.notes }))
      await update($, V74_NAV, n => ({ ...n, cursor: r.nav.cursor, picks: r.nav.picks, notes: r.nav.notes, noteMode: r.nav.textMode }))
      if (r.effect?.kind === 'send' && v74.decide !== null) await commitV74Send($, { ...st, ...r.nav }, v74.decide, nowMs)
      else if (r.effect?.kind === 'send') await holdDecide($) // the hold and the claim stay decideundo's: the reducer's own hold is not written
      else if (r.effect?.kind === 'undo') await undoDecide($, r.effect.id)
      else if (r.effect?.kind === 'fill') await fillPrompt($, r.effect.text)
      else if (r.effect?.kind === 'copy_url') $.ui.toast(r.effect.url) // no clipboard call exists in the mod host: the URL is shown for the operator to take
      if (!r.nav.textMode) noteArmed = false
      // the armed preview under the wide draw ignores m altogether (9b167efc7a4): no sink there either
      if (k.kind === 'note' && !r.nav.textMode && !(r.nav.armed === true && ctx.wide)) {
        const id = v74.decide?.[r.nav.cursor]?.id ?? null
        noteSink = sinkLine(id === null ? 'idle' : phaseOf(id, st))
        void $.ui.invalidate('ui.render')
        void armNote($)
      }
    } else if (id === 'todo') {
      const nav = await read($, V74_NAV)
      const cards = (await v74CtxOf($)).todo ?? []
      const last = Math.max(0, cards.length - 1)
      if (k.kind === 'move') await update($, V74_NAV, () => ({ ...nav, cursor: Math.min(last, Math.max(0, nav.cursor + k.by)) }))
      else if (k.kind === 'cursor') await update($, V74_NAV, () => ({ ...nav, cursor: Math.min(last, Math.max(0, k.at)) }))
      else if (k.kind === 'pick') {
        const c = cards[nav.cursor]
        if (c !== undefined) {
          const at = pickIndex(c.options, k.index) // R6: the pressed letter picks the option it labels, not the position (contract.pickKeys)
          if (at >= 0 && at < c.options.length) await update($, V74_NAV, () => ({ ...nav, picks: { ...nav.picks, [c.id]: at } }))
        }
      }
    } else if (id === 'review' && k.kind === 'kreview') {
      // a/x on the focused 候選教訓 row: the CLI writes the same decision file it always does (one protocol), then the list refreshes
      const rows = kreviewFeed.rows() ?? []
      const cand = rows[Math.max(0, Math.min(pageView.review?.focus ?? 0, rows.length - 1))]
      if (cand !== undefined) {
        const nowMs = await $.clock.now()
        const run = bandRawRunner($) // the decision write and its forced list refresh stay outside the cache: a write is never served from a cache hit
        const argv = await krDecideArgv($, k.verdict === 'approved' ? 'approve' : 'reject', cand.key)
        const done = await run(argv)
        if (done.exitCode !== 0) kreviewFeed.fail(done.stderr !== '' ? done.stderr : 'decision failed（rc=' + done.exitCode + '）') // the 缺源 row carries the reason
        // B121: the forced refresh bypasses the cache, so its fresh list is written back — the other seats' next tick within
        // the TTL reads the post-decision state instead of a list up to 30 s stale (writeThrough never throws)
        const withWriteThrough = (a: readonly string[]) => run(a).then(r => { if (r.exitCode === 0) void bandCache($).writeThrough(a, r); return r })
        await krListArgv($).then(listArgv => kreviewFeed.refresh(withWriteThrough, listArgv, nowMs, true))
      }
    } else if ((k.kind === 'move' || k.kind === 'scroll') && scrollBody($, k.by * (k.kind === 'scroll' && k.page ? Math.max(1, bodyWin.room - 1) : 1))) {
      return // a cut body scrolls (j / k / arrows / PgUp / PgDn); scrollBody asked for the redraw
    } else {
      const v = pageView[id] ?? (id === 'review' ? DEFAULT_REVIEW_VIEW : { focus: 0, expanded: false })
      const last = Math.max(0, focusRows(id, v.expanded) - 1)
      if (k.kind === 'move') pageView[id] = { ...v, focus: Math.min(last, Math.max(0, v.focus + k.by)) }
      else if (k.kind === 'fold') { const expanded = !v.expanded; pageView[id] = { expanded, folded: !expanded, focus: Math.min(v.focus, Math.max(0, focusRows(id, expanded) - 1)) } }
    }
  } catch (_e) {
    // a key never takes the session down
  }
  void $.ui.invalidate('ui.render')
  if (decideLocal.textMode && !noteWas && framePageId() === 'decide') void armNote($)
}
export async function paneKey($: EngineInterface, key: string, over: { paneFocus?: boolean; focusedButton?: boolean } = {}): Promise<KeyAction> {
  const page = framePageId()
  const allCards = page === 'decide' ? mergeDecideCards(decideFeed.cards(), durableOpenCards) : null
  const cardCount = allCards === null ? 0 : durableClosedIds.size === 0 ? allCards.length : allCards.filter(c => !durableClosedIds.has(c.id)).length
  const act = routeKey(key, {
    page,
    paneFocus: over.paneFocus ?? true,
    focusedButton: over.focusedButton ?? false,
    textMode: page === 'decide' && decideLocal.textMode,
    armed: page === 'decide' && decideLocal.armed === true,
    bgOpen: page === 'decide' && decideLocal.bgOpen === true,
    compactExpanded: page === 'decide' && decideLocal.compactExpanded === true,
    cardCount,
    wide: bandWide || decideDock,
    askFocus: page === 'ask',
    askExpanded: page === 'ask' && askPaneExpanded,
    maxRows: page === 'decide' ? decideMaxRows : undefined,
    cols: page === 'decide' ? decideCols : undefined,
    // Fleet 01M9X56WY2 (review F1): routeKey's 我問 key routing (j/k / Enter / Esc) honours the stored ask focus only while the merged
    // 待決/我問 column is drawn — the same isMergedLayout judgment the screen and the framed box use. When it is not drawn, the stored
    // 我問 tab is ignored (never cleared) and j/k / Enter drive the cards.
    merged: false,
  })
  if (act.kind !== 'none' && act.kind !== 'pass' && act.kind !== 'button') await frameKey($, act)
  return act
}
// Put `text` in the prompt box and never lose what the owner typed there (Fleet 01MAMYW4): a draft stays and the text goes under it. The relay closes a card only when the
// reply head is the FIRST line (hooks/advisory-relay.js), so a reply added to a box that already is a reply adds its card line only, and one put under other words says so.
// A box that still holds exactly the last fill has nothing of the owner's in it: the new text takes its place.
let lastFill: string | null = null
// One fill at a time: a second press reads the box only after the first one has written it.
let fillTurn: Promise<void> = Promise.resolve()
function fillPrompt($: EngineInterface, text: string): Promise<void> {
  return (fillTurn = fillTurn.catch(() => {}).then(() => fillOnce($, text)))
}
async function fillOnce($: EngineInterface, text: string): Promise<void> {
  const draft = await $.prompt.read().then(d => d.text, () => null)
  const reply = text.startsWith(DECIDE_REPLY_HEAD + '\n')
  const refused = (why: string) => $.ui.toast(reply ? tr('shell.fill_refused', { why }) : tr('console.command.fill_refused'))
  if (draft === null) { refused('-'); return } // unknown content is never overwritten
  const headBelow = (box: string) => reply && box.includes(DECIDE_REPLY_HEAD) && box.split(/\r?\n/, 1)[0] !== DECIDE_REPLY_HEAD
  const fresh = draft.trim() === '' || draft === lastFill
  const inReply = !fresh && reply && draft.split(/\r?\n/, 1)[0] === DECIDE_REPLY_HEAD
  const body = inReply ? text.slice(DECIDE_REPLY_HEAD.length + 1) : text
  if (!fresh && (draft.includes(body) || (inReply && draft.split(/\r?\n/).some(l => l.startsWith(body.slice(0, body.indexOf('｜') + 1)))))) { $.ui.toast(tr(headBelow(draft) ? 'shell.fill_after_draft' : 'shell.fill_already')); return }
  // an empty box is appended to, not replaced: a letter typed since the read stays
  // under a draft the line break is always added: a draft ending in one still gets letters typed since the read, and the card line must start its own line (01MB34RQ)
  const out = await $.prompt.fill(draft === '' ? { text, mode: 'append' } : fresh ? { text, mode: 'replace' } : { text: '\n' + body, mode: 'append' })
  if (!out.isFilled) { refused(out.refusal ?? '-'); return }
  lastFill = fresh ? text : null
  // judged on the box as it is now: a letter typed during the fill also pushes the head off the first line
  const box = await $.prompt.read().then(d => d.text, () => null)
  if (headBelow(box ?? draft + '\n' + text)) $.ui.toast(tr('shell.fill_after_draft'))
  // reading and writing the box are two calls: say so when a key landed between them and something is gone or runs into the card line.
  // Known limit: a key that a 'replace' wiped leaves no trace in the box, so that one cannot be seen here.
  else if (box !== null && ((!fresh && !box.startsWith(draft)) || !('\n' + box).includes('\n' + body))) $.ui.toast(tr('shell.fill_changed'))
}
// A press inside a framed page: `fleet:fold`, `fleet:see:<line_id>` (open the list so the line is on screen; nothing is sent), `fill:quota:<pool>` (the pool's switch suggestion into the prompt) and any other `fill:<text>`.
async function framePress($: EngineInterface, id: string): Promise<void> {
  try {
    if (await syncRollbacks($)) void $.ui.invalidate('ui.render')
    if (id.startsWith(DISMISS_PRESS)) { await decidePress($, id); return }
    else if (id === 'decide:tab:ask') { await panePagePress($, 'ask'); return }
    else if (id === 'decide:tab:card') { await panePagePress($, 'decide'); return }
    else if (id === 'submit') {
      // on the 我問 tab the send row expands / folds the focused ask (existing ask_expand), it does not send (Fleet 01M9X56WY2 review F1:
      // only while the merged column is drawn — isMergedLayout; below the width threshold it sends the card as usual)
      if (framePageId() === 'ask') { askPaneExpanded = !askPaneExpanded; void $.ui.invalidate('ui.render'); return }
      // panefix1224: the withdrawn-card guard holds Enter too — the send row would answer the
      // neighbour card the cursor fell back to. The next move / card click lifts the guard.
      if (anchorGoneId !== null) { void $.ui.invalidate('ui.render'); return }
      await holdDecide($)
    }
    else if (/^decide:detail:\d+$/.test(id)) { decideLocal = { ...decideLocal, detailOffset: Number(id.slice('decide:detail:'.length)) } }
    else if (id === 'decide:list') { clearCardLayer(); decideLocal = { ...decideLocal, detailOffset: 0 } }
    else if (id === 'fleet:fold') { await frameKey($, { kind: 'fold' }); return } // use the same focus clamp as the fold key, including when a tall dock auto-unfolded the body
    else if (id === 'quota:open') { const expanded = !(pageView.quota?.expanded ?? false); pageView.quota = { ...(pageView.quota ?? { focus: 0, expanded: false }), expanded, folded: !expanded } }
    else if (id.startsWith('fleet:see:')) {
      const at = consoleSnap?.lines == null ? -1 : fleetRowsOf(consoleSnap.lines).findIndex(r => r.line.line_id === id.slice('fleet:see:'.length))
      pageView.fleet = { ...(pageView.fleet ?? { focus: 0, expanded: false }), expanded: true, folded: false, ...(at < 0 ? {} : { focus: at }) } // a row is its own Button: pressing it focuses that line and shows it
    } else if (id.startsWith('quota:pool:')) {
      const at = Number(id.slice('quota:pool:'.length))
      const v = pageView.quota ?? { focus: 0, expanded: false }
      const expanded = v.focus === at ? !v.expanded : true
      pageView.quota = { focus: at, expanded, folded: !expanded } // the pool's own row: press it to show its seats, press it again to fold them
    } else if (id.startsWith('spend:meter:')) {
      const at = Number(id.slice('spend:meter:'.length))
      const v = pageView.spend ?? { focus: 0, expanded: false }
      const last = Math.max(0, focusRows('spend', v.expanded) - 1)
      if (Number.isFinite(at)) pageView.spend = { ...v, focus: Math.min(last, Math.max(0, at)) } // a meter row is its own Button: pressing it moves the focus marker
    }
    else if (id.startsWith('fill:quota:')) {
      const rest = id.slice('fill:quota:'.length)
      const sep = rest.indexOf('\x1f')
      const pool = sep < 0 ? rest : rest.slice(0, sep)
      const accountId = sep < 0 ? null : rest.slice(sep + 1)
      const pools = consoleSnap?.quota.pools ?? []
      const match = accountId === null ? pools.find(p => p.pool === pool) : pools.find(p => p.pool === pool && p.account_id === accountId)
      const sug = match?.switch_suggestion ?? null
      if (sug !== null) await fillPrompt($, sug)
    } else if (id.startsWith(FILL_PRESS)) await fillPrompt($, id.slice(FILL_PRESS.length))
  } catch (_e) {
    // a press never takes the session down
  }
  void $.ui.invalidate('ui.render')
  void saveNav($)
}

// Fleet 01M8W0SR37: /reload-plugins re-runs `register` but not `session.start`, so the live mod's
// session-scoped setup (the /live-pane command registration, the tick timer) stays lost and the mod
// looks dead (`Unknown command`, no band). register() re-arms the start (resetLiveStart) and the first
// hook that reaches the live mod re-runs startLive once — but only then: before the first start,
// session.start owns the start, and an eager start from a render would kick an extra fetch and reset
// in-flight band state (G33a, P8 pin this). A plugin reload that re-registers nothing (no hook ever
// fires) is out of the mod's reach — the revive path covers that.
// set by ensureLiveStart when a reload re-arm owes the post-reload tidy: the sending -> unsent switch and the store-mirror
// re-arm are state writes, and the re-arm runs inside a render (AbovePrompt), where the engine refuses a state write. The
// first liveTick after the reload performs the write; the flag clears only when it lands, so a refusal retries (undomin8-1224).
export function resetLiveStart(): void {
  resetCoreStart()
  const p = liveProc()
  if (p.started) p.rearmed = true
}
// /reload-plugins drops the clock subscriptions and leaves the handles. Cancel is best-effort: a throw means the
// subscription is already gone, and the caller still starts a new one.
function cancelClock(h: ClockHandle | undefined): void {
  if (h === undefined) return
  try { h.cancel() } catch (e) { /* already dead */ }
}
export async function ensureLiveStart($: EngineInterface): Promise<void> {
  await ensureCoreStart($)
  const p = liveProc()
  // claude plugin test evaluates this file in the plugin sandbox and again in the test file. Those
  // two globals are not the same object (measured), and the test file is forbidden from calling
  // ensureLiveStart itself ($.state.get is refused: "its hooks module does not call it"). The suite
  // therefore leaves one mark for the plugin copy. A real /reload-plugins never sets it: register()
  // calls resetLiveStart() in the same module that owns the handles.
  const mark = await $.store.get('live.test.reload').catch(() => undefined)
  if (mark === 'drop' || mark === 'drop-rearm') dropLiveTimers()
  if (mark === 'stale') {
    // The mark stands in for handles whose subscriptions are already gone. Cancel the live timers first, then
    // install handles that never fire. Replacing them without the cancel leaves the old countdown running, so
    // a later restart is not what delivers the send (undomin11-1224).
    cancelClock(p.timer)
    cancelClock(p.hold)
    const dead: ClockHandle = { cancel() { /* subscription already gone */ } }
    p.timer = dead
    p.hold = dead
  }
  if (!p.rearmed && (mark === 'rearm' || mark === 'drop-rearm' || mark === 'stale')) p.rearmed = true
  if (!p.rearmed) return
  p.rearmed = false
  p.started = true
  // a plugin reload killed the in-flight batch sender: its jobs go back to `unsent` (the notice shows, the owner sends again — nothing
  // is registered twice), a countdown that was still running keeps its `until` and the restarted timer takes it from there.
  // Existing jobs turn the store mirror back on (undomin4-1224): a reload drops both write flags, and without this the stage
  // switch below — and every later job change — would never reach the store (the next start would read a stale mirror).
  // The write must not happen here (a render hook cannot write state, and a refused one would kill the start below and
  // never be retried): only the intent is recorded, the first liveTick after the reload performs it (undomin8-1224).
  p.tidy = true
  // The handles outlive the subscriptions (globalThis survives the reload). Drop both, then startLive and the tidy
  // open new ones. A live subscription is cancelled here too, so the restart cannot fire the countdown twice.
  cancelClock(p.timer)
  p.timer = undefined
  cancelClock(p.hold)
  p.hold = undefined
  try {
    await startLive($)
  } catch (e) {
    p.rearmed = true // the start failed: the next hook that reaches the live mod tries again (undomin8-1224)
    throw e
  }
}
// the write ensureLiveStart promised: sending jobs go back to `unsent` and existing jobs turn the store mirror back on.
// Consumed by the tick after the reload; a refused update leaves the flag set and the next tick tries again (undomin8-1224).
// The hold timer stays down until this write lands: a hold tick that flipped a due countdown to `sending` in the same
// moment would have this tidy turn it back, and the answer would never go out.
async function liveTidy($: EngineInterface): Promise<void> {
  const p = liveProc()
  if (!p.tidy) return
  try {
    await jobUpdate($, s => {
      const pending = s.pending ?? []
      if (pending.length > 0) pendingStoreReady = true
      return pending.some(j => j.stage === 'sending') ? { ...s, pending: reloadedJobs(pending) } : s
    })
  } catch (e) {
    return // refused: the flag stays set and the next tick tries again
  }
  let st = await read($, DECIDE).catch(() => null)
  // The two evaluations do not share a DECIDE read. undomin1224 sets this mark so the read after a landed
  // tidy write fails once and comes back null; a real refusal hits the catch above. Either way the flag stays.
  if (st !== null && await $.store.get('live.test.decideRead').catch(() => undefined) === 'miss-once') {
    await $.store.set('live.test.decideRead', 'spent').catch(() => undefined)
    st = null
  }
  // the reload already cancelled the countdown timer. A failed read is not an empty board: clearing the flag
  // here would never start a new timer, and that answer would stay in the countdown. Leave the flag; the next
  // tick reads again. startHoldTimer starts at most one timer, so the retry does not register or send twice.
  if (st === null) return
  // a flip that committed after this write still says `sending`: leave the flag set and the next tick converts it
  if ((st.pending ?? []).some(j => j.stage === 'sending')) return
  p.tidy = false
  if (Object.keys(st.hold ?? {}).length > 0 || (st.pending ?? []).some(j => j.stage !== 'unsent')) startHoldTimer($)
}
export async function sessionStart($: EngineInterface): Promise<void> {
  await revivePending($)
  const p = liveProc()
  p.started = true
  p.rearmed = false
  p.tidy = false // a real session start revives the jobs itself (revivePending): the reload tidy is superseded
  await startLive($)
}

// the live mod's session start. A function of its own because Claude Code refuses a second matcher-less `session.start` hook in one plugin: the composed module
// (mods/register.ts) registers the one hook and calls this and the viewer's start; the live mod's own tests use `register` below, which hooks it alone.
export async function startLive($: EngineInterface): Promise<void> {
  navRestored = false
  await readTerminalColour($)
  try {
    await $.command.register({ name: 'live-pane', description: 'Open the Autopilot side pane (it is never opened on its own)' })
  } catch (_e) {
    // a host without commands: the band's own controls still open the pane
  }
  paneTab = 'now'
  panePage = 'now'
  cursorCardId = null
  durableOpenCards = []
  durableAwaiting = []
  durableStoreKnown = false
  anchorSeenInFleet = null
  for (const key of Object.keys(pageScroll)) delete pageScroll[key]
  Object.assign(decideScroll, newScroll())
  bandLegacy = null
  bandWide = false // a new session measures its own size; a carried-over true would skip the wide host-Pane open
  lastBandNarrowOpen = false
  wideHostOpen = false
  bandExpand = initialBandExpand('now')
  decideLayout = null
  decideMaxRows = 24
  askPaneCursor = 0
  askPaneExpanded = false
  askPaneFocus = false
  await markPaneClosed($)
  // panelfix1-1227: a draft parked before a reload comes back from the store atom; the next pane
  // close (or re-open) restores it from memory. Only a well-shaped stash is taken.
  try { const saved = await read($, PROMPT_DRAFT_STASH) as never as { text?: unknown; cursor?: unknown } | null; if (saved !== null && typeof saved === 'object' && typeof saved.text === 'string' && saved.text !== '') promptDraftStash = { text: saved.text, cursor: typeof saved.cursor === 'number' && Number.isFinite(saved.cursor) ? saved.cursor : saved.text.length } } catch { /* no stash persisted */ }
  // Fleet 01M8W0SR37: the person had the pane open when this session (or the plugin) last went away —
  // restore that choice. markPaneClosed above reset the in-memory state; a stored 1 re-opens it.
  if ((await read($, PANE_OPEN)) === 1) markPaneOpen()
  else await restorePromptDraft($) // panelfix3-1227: the pane did not come back — the draft parked before the reload goes home now (a stash already in the input dies unpasted)
  panePlacementEpoch = 0
  pageView = {}
  const savedStyle = await $.store.get('decide.style').catch(() => undefined)
  decideLocal = { cursor: NO_NAV.cursor, folded: NO_NAV.folded, textMode: NO_NAV.textMode, textBuf: NO_NAV.textBuf, opt: NO_NAV.opt, style: savedStyle === 'C' ? 'C' : 'D', bgOpen: false, compactExpanded: false, tab: 'card' }
  Object.assign(pendingScroll, { list: newScroll(), detail: newScroll(), cursor: '', wheeled: false, panelRows: undefined })
  const navRaw = await $.store.get('live.nav:' + (await $.session.cwd())).catch(() => undefined)
  const savedNav = parseSavedNav(navRaw)
  if (savedNav !== null) {
    panePage = savedNav.panePage as PageId
    paneTab = savedNav.paneTab as PaneTab
    cursorCardId = savedNav.cursorCardId
    decideLocal = {
      ...decideLocal,
      cursor: savedNav.decide.cursor,
      folded: savedNav.decide.folded,
      textMode: savedNav.decide.textMode,
      textBuf: savedNav.decide.textBuf,
      opt: savedNav.decide.opt as typeof decideLocal.opt,
      bgOpen: savedNav.decide.bgOpen,
      compactExpanded: savedNav.decide.compactExpanded === true,
      ...(savedNav.decide.detailOffset === undefined ? {} : { detailOffset: savedNav.decide.detailOffset }),
      tab: savedNav.decide.tab ?? 'card', // Fleet 01M9X56WY2: an older save has no tab -> 待決
    }
    askPaneCursor = savedNav.decide.askCursor ?? 0
    askPaneExpanded = savedNav.decide.askExpanded ?? false
    askPaneFocus = savedNav.decide.tab === 'ask'
    pageView = savedNav.pageView
    for (const key of Object.keys(savedNav.pageScroll)) pageScroll[key] = savedNav.pageScroll[key]
    Object.assign(pendingScroll.list, savedNav.pendingList)
    Object.assign(pendingScroll.detail, savedNav.pendingDetail)
    pendingScroll.cursor = savedNav.pendingCursor
    Object.assign(decideScroll, savedNav.decideScroll)
    bandExpand = initialBandExpand(panePage)
    if (v74Open) bandExpand = { ...bandExpand, expanded: true }
  }
  navWritten = JSON.stringify(navSnapshot())
  navRestored = true
  resetNoteInputs()
  consoleSeatReadMs = -Infinity
  consoleSeatEnabled = false
  consoleReadMs = -Infinity
  consoleFeed = makeConsoleFeed(undefined, undefined, consoleIngestFrom)
  seenGate = makeSeenGate()
  bandCacheInstance = null // per session: a fresh cache object takes the new session's $ (the on-disk cache dir is shared across seats and sessions by design)
  barTab = null
  shellMenu = 'd'
  shellOn = false
  bandShellOff = false
  bandCollapsed = initialBandCollapsed()
  bandSeenCount = null
  geomSeen = null
  geomLines = null
  folded.clear() // a new Claude Code session opens every section
  pressSeq += 1 // presses still in flight become stale: they assign nothing and leave the chain alone
  decided = null
  const proc = liveProc()
  proc.hold?.cancel() // the undo-window timer holds the previous session's engine handle: this session starts its own
  proc.hold = undefined
  const startState = await read($, DECIDE)
  // a reload still owes the tidy write: the hold timer starts when that write lands, not here, or the tidy would undo a
  // countdown that flipped to `sending` in the same tick. A real session start has cleared the flag.
  if (!proc.tidy && (Object.keys(startState.hold ?? {}).length > 0 || (startState.pending ?? []).some(j => j.stage !== 'unsent'))) startHoldTimer($) // a send still inside its window when /clear came: the new session takes it over (an expired one goes out on the first tick); jobs frozen when the plugin went away resume their countdown
  draftNotes = await readDrafts($)
  if (Object.keys(draftNotes).length > 0) {
    const saved = draftNotes
    await update($, DECIDE, s => {
      const merged = { ...s.notes }
      for (const [id, text] of Object.entries(saved)) {
        if (typeof merged[id] !== 'string' || merged[id] === '') merged[id] = text
      }
      return { ...s, notes: merged }
    }).catch(() => undefined)
  }
  if (proc.timer === undefined) proc.timer = $.clock.every(TICK_MS, () => liveTick($))
  factsPrunedAt = -Infinity
  await refresh($)
  // A restored textBuf belongs to cursorCardId. refresh has now loaded both sources (feed + durable store),
  // so a card in neither is really gone: drop the draft instead of drawing it on the neighbour at the
  // clamped cursor. A store-only card is in the merged list and keeps its draft.
  if (cursorCardId !== null && decideFeed.cards() !== null && decideLocal.textBuf !== '') {
    const merged = mergedDecide(await $.clock.now().catch(() => 0))
    if (merged !== null && !merged.some(c => c.id === cursorCardId)) {
      decideLocal = { ...decideLocal, textMode: false, textBuf: '' }
      void saveNav($)
    }
  }
}

// every hook of the live mod except `session.start`
export function registerLive(on: Parameters<Register>[0]): void {
  // /live-pane: the pane is never opened on its own (plan B); this and the band's i and slots are the ways to open it
  on('command.run', { command: 'live-pane' }, async ($) => {
    await ensureLiveStart($) // a plugin reload lands here without a session.start: re-init first
    bandExpand = { ...bandExpand, expanded: true, manualExpanded: true }
    if (paneDocked()) { await widePaneEnter($, 'decide'); return {} }
    if (!(v74Open && (decideLocal.textMode || noteSink !== null))) markPaneOpen() // already open with a note being typed: opening again must not wipe it
    await openPane($)
    return {}
  })
  // B73: `@@<q>` completes a fleet seat's full address, `p#<q>` a project's owner address. Answers from the cache only; a stale cache starts one background refresh.
  on('prompt.autocomplete', { token: /^(@@|p#)/ }, async ($, e, next) => {
    const base = await next(e)
    try {
      const nowMs = await $.clock.now()
      const rows = addrSuggestions(e.token, addrFeed, nowMs, () => { void addrFeed.refresh(cliRunner($), nowMs).catch(() => {}) }, await resolveT($))
      return rows === null ? base : { suggestions: [...base.suggestions, ...rows] }
    } catch (_e) {
      return base // completion must never break typing
    }
  })

  // /clear ends the session but no session.start follows and the timer survives it (S7): only a real exit stops it.
  on('session.end', async ($, e, next) => {
    stopCoreTimer(e.reason)
    if (e.reason !== 'clear') dropLiveTimers()
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    await ensureLiveStart($) // a plugin reload lands here without a session.start: re-init first
    if (bandYield) return next(e)
    shellOn = false
    if (e.props.hasSurvey) return next(e)
    const legacyTabs = (e.props as { legacyTabs?: boolean }).legacyTabs === true
    // `o4Shell` (tests only) keeps the pre-v7.4 band + host Pane path alive for the O4 shell suites; no setting or host prop sets it.
    const v74 = !legacyTabs && (e.props as { o4Shell?: boolean }).o4Shell !== true
    const firstDraw = bandLegacy === null
    bandLegacy = !v74
    if (firstDraw && bandLegacy && v74Open) await openHostPane($) // an open asked before the mode was known
    // the i opens the panel on the Now tab; pressed again while the panel is open it shows the next tab (7 tabs, the ? legend last, then Now again) (the pane never gets the keyboard
    // while the person holds the i, so this is the keyboard way to change tab). "Open" is the engine's own record, $.ui.panes() (the pane
    // is listed until it closes, however it was opened). No hotkey: the band's autoFocus puts the keyboard path at Ctrl+x Tab, Enter.
    const info = async () => {
      if (!legacyTabs) return pageOpen('now')
      if (consoleOn) return consoleInfo()
      const seq = ++pressSeq
      const prev = decided
      const nextOf = nextTab
      const mine: Promise<PaneTab> = (async () => {
        if (prev !== null) return nextOf(await prev) // an earlier press is still deciding / opening: $.ui.panes() may not list the pane yet
        let isOpen = false
        try {
          isOpen = (await $.ui.panes()).some(p => p.id === PANE_ID)
        } catch (_e) {
          // the engine could not list panes: treat the pane as closed (Now)
        }
        return isOpen ? nextOf(paneTab) : 'now'
      })()
      decided = mine
      try {
        const tab = await mine
        if (seq === pressSeq) { paneTab = tab; panePage = pageOfTab(tab) }
        markPaneOpen()
        $.ui.invalidate('ui.render')
        await openPane($)
      } finally {
        if (seq === pressSeq) decided = null
      }
    }
    // a slot pressed opens the pane on the tab that explains it (model.ts slotTab). It is a press like the i's: it takes a sequence number, so an
    // i press still in flight becomes stale and cannot drag the tab back, and it records its tab as `decided` while its open is in flight, so an
    // i landing meanwhile steps on from the slot's tab instead of reading a pane $.ui.panes() does not list yet.
    const openOn = async (tab: PaneTab, unfold: string | null = null, pageId: PageId = pageOfTab(tab)) => {
      const seq = ++pressSeq
      decided = Promise.resolve(tab)
      paneTab = tab
      await panePagePress($, pageId) // K1: band and slot navigation also enter at the top.
      if (unfold !== null) folded.delete(unfold)
      try {
        if (paneDocked()) await widePaneEnter($, pageId)
        else { markPaneOpen(); $.ui.invalidate('ui.render'); await openPane($) }
      } finally {
        if (seq === pressSeq) decided = null
      }
    }
    // console mode: band row 2 shows the new page names 1-8 (without digit hotkeys); pressing one opens the pane on that page
    const pageOpen = async (id: BandPageId, unfold: string | null = null, legacyCon?: ConsoleTab) => {
      const tab = PAGE_TAB_OF[id] ?? 'now'
      consoleTab = legacyCon ?? PAGE_CONSOLE_OF[id] ?? 'command'
      if (id === 'decide' && panePage === 'decide' && v74Open && (decideLocal.textMode || noteSink !== null)) { if (paneDocked()) await widePaneEnter($, 'decide'); else await openPane($); return }
      decideLocal = { ...decideLocal, textMode: false, textBuf: '', armed: false }
      await openOn(tab, unfold, id)
    }
    const consoleInfo = async () => {
      let isOpen = false
      try { isOpen = (await $.ui.panes()).some(p => p.id === PANE_ID) } catch (_e) { /* the engine could not list panes: treat the pane as closed */ }
      const nextCon = isOpen ? nextConsoleTab(consoleTab) : 'command'
      const at = BAND_PAGE_TABS.indexOf(panePage as BandPageId)
      const nextPage: BandPageId = isOpen && at >= 0 ? BAND_PAGE_TABS[(at + 1) % BAND_PAGE_TABS.length] : 'now'
      await pageOpen(nextPage, null, nextCon)
    }
    // v7.4 S1 / §2.5: the band's ▾展開 / ▴收合 toggle. Expand switches to page 1 ('now') and remembers previous page; collapse restores previous page and closes the band frame.
    const togglePaneRun = async () => {
      const listed = await $.ui.panes().catch(() => [] as { id: string; isShown: boolean; isFocused: boolean; isPlaced: boolean }[])
      if (v74) {
        const synced = bandExpand.expanded === v74Open ? bandExpand : { ...bandExpand, expanded: v74Open }
        bandExpand = toggleBandExpand(synced)
        void appendLog($, 'band-reload.log', { step: 'toggle-press', panes: listed, v74Open, action: bandExpand.expanded ? 'open' : 'close' })
        if (bandExpand.expanded) { await pageOpen('now'); return }
        panePage = bandExpand.activePage
        paneTab = PAGE_TAB_OF[panePage] ?? paneTab
        await markPaneClosed($)
        await closePane($)
        return
      }
      const action = listed.some(p => p.id === PANE_ID) ? 'close' : 'open'
      void appendLog($, 'band-reload.log', { step: 'toggle-press', panes: listed, v74Open, action })
      if (action === 'open') { await pageOpen('now'); return }
      await markPaneClosed($)
      await closePane($)
    }
    const togglePane = toggleFlight(togglePaneRun, (age) => { void appendLog($, 'band-reload.log', { step: 'toggle-busy', ageMs: age }) })
    const slot = (id: SlotId) => (consoleOn ? pageOpen(SLOT_PAGE_OF[id] ?? 'now', slotUnfolds(id), consoleSlotTab(id)) : openOn(slotTab(id), slotUnfolds(id), id === 'spend' ? 'spend' : undefined))
    // a tab of the band row: the open tab is a memory state; pressing it again closes it. In the console mode a page tab opens the pane on that page (the forge tab keeps its band behaviour)
    const onTab = (id: BarTabId | ConsoleTab | BandPageId) => {
      // the 待決 tab is the O4 card shell (barTab 'decide', drawn at maxRows >= SHELL_ROWS). In the console mode / framed pages the shell is the default and a press on 待決 keeps it open;
      // any other page name closes it and opens the pane on that page (forge keeps its band toggle).
      const paged = !legacyTabs || (consoleOn && id !== 'forge')
      if (paged && id === 'decide') { barTab = 'decide'; bandShellOff = false; $.ui.invalidate('ui.render'); return }
      if (paged) { barTab = null; bandShellOff = true; void pageOpen(id as BandPageId); return }
      barTab = barTab === id ? null : (id as BarTabId)
      $.ui.invalidate('ui.render')
    }
    for (const m of Object.values(bandScroll)) m.framed = false // a draw that does not frame its window hands the scroll to the engine
    const el = $.ui.resolve(e)
    const columns = e.props.bodyColumns
    // a maxRows that is missing or not a number is no room: the mod below is not asked
    const rows = Number.isFinite(e.props.maxRows) ? e.props.maxRows : 0
    const t = tr
    // What the mod below (codeforge's forge-stats) is asked: the same event, only maxRows, bodyColumns and scroll.bodyRows changed (bodyRows follows maxRows, never below 0; a scroll
    // that was not there stays absent). requestId and every other field stay as received.
    const lower = (maxRows: number, bodyColumns: number) => {
      const scroll = e.props.scroll
      return next({ ...e, props: { ...e.props, maxRows, bodyColumns, ...(scroll === undefined ? {} : { scroll: { ...scroll, bodyRows: Math.max(0, scroll.bodyRows - (e.props.maxRows - maxRows)) } }) } })
    }
    // The speed label (BL-0359): the live mod measures it itself (speed.ts), so the mod below is no longer asked for a one-row label and two speeds can never stand on the band.
    // One row. With a fetched fleet summary (and not in the console mode) the fleet segment is fitted onto that line, right after the verdict, and the speed shares its room.
    // Otherwise the label keeps the cells the indicator's narrowest form leaves it (at most FORGE_LABEL_MAX); none while no request was timed.
    let forge: ForgeSegment[] | null = null
    const steps = validSteps(await readSteps($))
    // the label sits on the left after the i (`│ ` + label) and a short forge tab joins the strip; the indicator keeps what it needs at its narrowest, the label gets the rest.
    // Console mode stays at FORGE_LABEL_MAX and never draws the pet (the console band's bytes stay what they were). Outside it, 48 holds a 5-step spark plus the pet: that label is 31 cells and 30 drops the pet.
    const indicatorMin = snapshot !== null && snapshot.band !== null ? Math.min(BAND_MIN_COLS, layoutBand(snapshot.band.slots, BAND_MIN_COLS).width) : BAND_MIN_COLS
    const con = !legacyTabs || consoleOn ? { ...consoleNav(), cols: columns } : null // X1/X4: the shared strip reads the same source health and counts as the pages in every mode.
    const usageOn = con !== null || usageTabFits(columns, t, GLYPHS.structure.speed) // no 用量 tab in the console mode, so it is never hidden behind the `›`
    const labelMax = consoleOn ? FORGE_LABEL_MAX : 48
    const labelCols = Math.min(labelMax, columns - indicatorMin - barStrip(snapshot, t, null, GLYPHS.structure.speed, usageOn, con).width - 1 - 2)
    // forgeMore: something was timed but the band has no room for the label (its smallest form) and its tab; the strip then ends in a dim `›` Button (key 'more') that opens the forge view, so the keyboard still reaches it
    let forgeMore = false
    let bandPreset: { segs: Seg[]; width: number } | null = null
    const snap = snapshot
    const bandNow = await $.clock.now()
    const fleetNow = await readFleetSummary($)
    // X3: a bus snapshot owns every pane/band count. Preserve the existing
    // task-only band when no console snapshot has ever been available.
    // r10 #3: in the v7.4 band the 產線 counts are the 現況 page's own (v74PmCounts over fleet pm status), so the band and the page never disagree; before that feed answers, the older sources stay
    const pmNow = v74 ? pmFeed.status() : null
    const fleetCounts = pmNow !== null ? v74LineCounts(pmNow) : consoleSnap !== null ? consoleFleetCounts(consoleSnap, t) : fleetNow.fetchedMs !== null && fleetNow.totals !== null
      ? { stuck: fleetNow.totals.stuck, running: fleetNow.totals.running, waiting: fleetNow.totals.waiting } : null
    const fleetSlot = snap !== null && snap.band !== null && (!consoleOn || v74) ? slotFleet(fleetCounts, t, v74) : null // v7.4: the band row carries the fleet counts in console mode too (design S1)
    if (fleetSlot !== null && snap !== null && snap.band !== null) {
      const base = snap.band.slots
      const atV = base.findIndex(s => s.id === 'verdict')
      // v7.4 (design S1): `待決 N` after the fleet counts, N = the cards `fleet decision list` returned; a click opens the 待決 page
      const decideN = v74 ? mergedDecide(bandNow)?.length ?? 0 : 0
      const decideSlot: Slot | null = decideN > 0 && !base.some(s => s.id === 'decide') ? { id: 'decide', segs: [{ text: t('v74.b.decide_word'), dim: true, tag: 'chip' }, { text: ' ', tag: 'chip' }, { text: String(decideN), tag: 'chip' }] } : null
      // r8 #12 (design S1): `艦隊 … │ 來源 <load source> ⚑ n │ 待決 N`. The hygiene slot moves up to sit right after the fleet counts and carries the 來源 label; v7.4 only.
      const hyg = v74 ? base.find(s => s.id === 'hygiene') ?? null : null
      const sourceSlot: Slot | null = hyg === null ? null : { ...hyg, segs: [{ text: t('v74.b.source_word'), dim: true, tag: 'chip' }, { text: ' ', tag: 'chip' }, ...hyg.segs] }
      // r8 #4: the band names the question of the card the 待決 page has at its cursor, not the first pending one
      const feedCards = v74 ? mergedDecide(bandNow) : null
      const cur = feedCards === null || feedCards.length === 0 ? null : feedCards[Math.max(0, Math.min(feedCards.length - 1, decideLocal.cursor))]
      const baseQ = cur === null ? base : base.map(s => s.id !== 'verdict' || !s.segs.some(x => x.tag === 'reason') ? s : { ...s, segs: s.segs.map(x => x.tag === 'reason' ? { ...x, text: cur.question } : x) })
      const rest = hyg === null ? baseQ : baseQ.filter(s => s.id !== 'hygiene')
      const atV2 = rest.findIndex(s => s.id === 'verdict')
      const withFleet = [...rest.slice(0, atV2 + 1), fleetSlot, ...(sourceSlot === null ? [] : [sourceSlot]), ...(decideSlot === null ? [] : [decideSlot]), ...rest.slice(atV2 + 1)]
      const parts = rows >= 1 ? v74SpeedParts(steps, petText) : null
      // room is the cells left after the strip and the one-cell gap. The › is not subtracted here: fittedBandWidth counts it when `more` is set.
      // Row 2 owns the tab strip. Subtracting it here left row 1 about 40 cells at 100 columns,
      // and v74FitBand then emptied 艦隊 and 開發 while the separators stayed.
      const roomFor = (_speedTab: boolean) => Math.max(1, columns - 4)
      // v7.4 keeps tok/s on this row (a dash when nothing was timed). Narrowing may drop other chips, not the speed label.
      let fitted = layoutBandLine(withFleet, roomFor(parts !== null), parts, V74_NARROW, !usageOn)
      if (parts !== null && fitted.speed === null) fitted = { ...fitted, speed: parts }
      const drawMore = !usageOn || forgeMore
      const segs = v74FitBand(fitted.band.segs, fitted.speed, drawMore, roomFor(fitted.speed !== null))
      forge = fitted.speed
      bandPreset = { segs, width: fittedBandWidth(segs.reduce((n, s) => n + displayWidth(s.text), 0), null, false) }
    } else if (v74) {
      // No project (or no band slots): the status row still keeps 狀態, 艦隊, 來源, 待決 N, i and tok/s. Only the own-seat segment says there is no project.
      const withFleet = v74BareBandSlots(snap?.text ?? t('band.waiting'), fleetCounts, mergedDecide(bandNow)?.length ?? 0, t)
      const parts = rows >= 1 ? v74SpeedParts(steps, consoleOn ? null : petText) : null
      const roomFor = (_speedTab: boolean) => Math.max(1, columns - 4)
      let fitted = layoutBandLine(withFleet, roomFor(parts !== null), parts, V74_NARROW, false)
      if (parts !== null && fitted.speed === null) fitted = { ...fitted, speed: parts }
      const segs = v74FitBand(fitted.band.segs, fitted.speed, false, roomFor(fitted.speed !== null))
      forge = fitted.speed
      bandPreset = { segs, width: fittedBandWidth(segs.reduce((n, s) => n + displayWidth(s.text), 0), null, false) }
    } else if (rows >= 1) {
      // total comes from the seat metrics ticket (01M959FKQ3); null until it lands
      const parts = speedLabelParts(steps, consoleOn ? null : petText, null, t)
      if (parts !== null) {
        if (labelCols >= FORGE_LABEL_MIN) forge = forgeFit(parts, labelCols)
        forgeMore = forge === null
      }
    }
    if (barTab === 'forge' && forge === null && !forgeMore) barTab = null // nothing is timed: the tab is gone
    // console mode: the band opens on the 待決 shell by default (O4) whenever the host gave the shell its rows; pressing another page name turns the default off
    const active: BarTabId | null = barTab ?? (consoleOn && !bandShellOff && rows >= SHELL_ROWS ? 'decide' : null)
    // the tabs the band has no room for, in strip order; one dim `›` ends the row and steps through them (the last press closes), so the keyboard still reaches each
    const hidden: BarTabId[] = [...(usageOn ? [] : ['usage' as const]), ...(forgeMore ? ['forge' as const] : [])]
    const at = active === null ? -1 : hidden.indexOf(active)
    const moreTo: BarTabId | null = hidden.length === 0 ? null : at < 0 ? hidden[0] : (hidden[at + 1] ?? active)
    const qSrc = consoleSnap?.sources.quota?.state
    // the band is two rows: row 2 is the tab row while the pane is closed. With the pane open the pane's own strip is the only tab row on screen (folds A4).
    let paneOpen = false
    if (v74) paneOpen = v74Open
    else if (!legacyTabs || consoleOn) { try { paneOpen = (await $.ui.panes()).some(p => p.id === PANE_ID) } catch (_e) { /* the engine could not list panes: treat the pane as closed */ } }
    // The O4 shell is the band's normal state whenever the host gave 12 rows and the width holds a main window.
    // It does not wait for a band tab, and it does not care whether the pane is open. legacyTabs keeps the old bar only under 12 rows (the E1 suites).
    // r4: the console band and the framed pages (the PM's pane) take the shell from SHELL_MIN_ROWS up, whatever legacyTabs says and with or without a live snapshot; the older tab-row band
    // (legacyTabs, no console) keeps its own layout and only shows the shell with a band tab open at SHELL_ROWS.
    const shellMode = !legacyTabs || consoleOn
    const shellFits = shellMode
      ? rows >= SHELL_MIN_ROWS && shellGeometry(columns) !== null
      : rows >= SHELL_ROWS && shellGeometry(columns) !== null && snapshot !== null && active !== null && active !== 'forge'
    // No shell and no tab open, a row to spare under the band's own two and a forge-stats that draws the summary row (its heartbeat says so): that row goes to the mod below (PM G33).
    // While it holds the row the repair line is not drawn on the band (it stays in the pane and the page).
    let forgeRow: unknown | null = null
    const forgeAsk = shellFits || v74 ? null : forgeRowAsk(active, forgeSummaryRow, rows, columns)
    if (forgeAsk !== null) {
      const answer = await lower(forgeAsk.maxRows, forgeAsk.bodyColumns)
      if (answer !== undefined && answer !== null && (answer as { type?: string }).type !== 'engine') forgeRow = answer
    }
    const bar = BandBar(el, snapshot, columns, t, { onInfo: info, onSlot: slot, onTab }, active, forge, usageOn, moreTo, con, bandPreset, consoleOn && consoleSnap !== null ? bandQuotaSeg(normalizedPools(consoleSnap), bandNow, t, qSrc) : null, paneOpen || v74, legacyTabs, forgeRow !== null, legacyTabs ? undefined : () => { void togglePane() }, paneOpen)
    // v7.4: single-row fixed-column band (2026-11-23-band-layout v4) + framed page within maxRows.
    // console v5 is opt-in while the 209-column suites still pin the v7.4 frame: AUTOPILOT_LIVE_V5=1 and the size switch (wide/geometry.ts) both have to hold
    const v5On = v74 && (await $.env.get('AUTOPILOT_LIVE_V5').catch(() => undefined)) === '1'
    const wasWide = bandWide
    const wasDock = decideDock
    const narrowOpenBefore = lastBandNarrowOpen
    // the switch reads the terminal's width, not the band's: once the host Pane docks (94 columns) both the band's bodyColumns and its viewport
    // drop to the main column (209x49: 115), and switching on those would close the Pane, widen the band again and reopen it on every draw
    // (seen in a 209x49 tmux run: 236 opens). While the wide layout holds the Pane open, the terminal is that column plus the Pane.
    const termCols = ((e as { viewport?: { columns?: number } }).viewport?.columns ?? columns) + (wideHostOpen ? PANE_COLS : 0)
    decideDock = v74 && !(v5On && rows >= WIDE_MIN_ROWS) && decideDockFor(decideDock, termCols, rows, (e as { viewport?: { rows?: number } }).viewport?.rows)
    bandWide = v5On && !decideDock && wideNext(bandWide, termCols, rows)
    lastBandNarrowOpen = !paneDocked() && v74Open
    const wasDocked = wasWide || wasDock
    if (paneDocked() && !wasDocked && v74Open) { wideHostOpen = true; if (narrowOpenBefore) void carryPaneToDock($); else void openHostPane($).catch(() => undefined) }
    if (!paneDocked() && wasDocked && wideHostOpen) { wideHostOpen = false; widePaneFocusCancel(); void Promise.resolve($.ui.close({ id: PANE_ID })).catch(() => undefined); void restorePromptDraft($) }
    if (v74) {
      decideMaxRows = rows
      decideCols = paneWidth(columns)
      const prevLayout = decideLayout
      decideLayout = decideLayoutMode(columns, decideLayout)
      if (prevLayout === 'single' && decideLayout === 'dual' && !decideLocal.textMode) {
        clearCardLayer()
        decideLocal = { ...decideLocal, style: 'D' }
      }
      bandExpand = bandExpandOnResize(bandExpand, columns)
      const decideCards = mergedDecide(bandNow)
      const height = boxFrameRows(rows, (e as { viewport?: { rows?: number; columns?: number } }).viewport) // box = host allocation minus the band row, capped at viewport.rows - 7 on wide terminals (209x51: 50 -> 44, not 49); total height + 1 is the whole host allocation below the cap
      const paneUp = decideDock && v74Open && (await hostPaneListed($))
      const showBox = v74Open && height >= V74_FRAME_MIN && !(decideDock && (panePage === 'decide' || paneUp))
      const listModeNow = decideListMode({ effMaxRows: decideMaxRows, compactExpanded: decideLocal.compactExpanded, cardCount: decideCards?.length ?? 0, wide: bandWide, cols: decideCols })
      const cursorCard = decideCards !== null && decideCards.length > 0 ? decideCards[Math.max(0, Math.min(decideCards.length - 1, decideLocal.cursor))] : null
      const firstOpenCard = decideCards !== null && decideCards.length > 0
        ? decideCards.find(c => !isCardExpired(c, bandNow) && decideState.sent[c.id] === undefined) ?? decideCards[0]
        : null
      const curCard = v74CurCard(panePage, showBox, bandWide, listModeNow, cursorCard, firstOpenCard)
      const publishedMs = snap?.published_at != null && Number.isFinite(Date.parse(snap.published_at)) ? Date.parse(snap.published_at) : null
      const liveAgeMs = publishedMs !== null ? Math.max(0, bandNow - publishedMs) : null
      const liveStale = snap?.state === 'stale'
      const pmFetched = pmFeed.fetchedMs()
      const tasksSrc = consoleSnap?.sources.tasks
      const lineAgeMs = pmFetched !== null ? Math.max(0, bandNow - pmFetched) : tasksSrc?.at_ms != null ? Math.max(0, bandNow - tasksSrc.at_ms) : fleetNow.fetchedMs !== null ? Math.max(0, bandNow - fleetNow.fetchedMs) : null
      const lineStaleFlag = tasksSrc?.state === 'stale' || tasksSrc?.state === 'expired'
      const decideFetched = decideFeed.fetchedMs()
      const decideAgeMs = decideFetched !== null ? Math.max(0, bandNow - decideFetched) : liveAgeMs
      const pendCount = decideCards !== null ? decideCards.length : (snap !== null ? snap.pending.filter(d => !isStepCard(d)).length : null)
      const ls = snap?.detail.load_source ?? null
      const srcLabel = ls === null ? null : ls.source === 'dev' ? t('band.src_dev') : ls.source === 'cache' ? t('band.src_cache') : t('band.src_unknown')
      const srcFlags = snap?.detail.residue?.needs_human_count ?? ls?.flags.length ?? null
      const qcState = snap?.detail.qc ?? null
      const qcStatus: 'alert' | 'ok' | 'none' = qcState === null ? 'none' : qcState.state === 'owed' ? 'alert' : 'ok'
      const lastStep = steps.length > 0 ? steps[steps.length - 1] : null
      const tpsAgeMs = lastStep !== null ? Math.max(0, bandNow - lastStep.at) : null
      const tpsDataState = dataStateOf(tpsAgeMs, lastStep === null)
      const sparkBars = steps.length > 0 ? sparkText(steps.slice(-5).map(s => s.tps)) : null
      const remText = curCard !== null
        ? t('band.onerow.remind_prefix') + curCard.question
        : snap?.band?.reason ?? (liveStale && snap?.text ? snap.text : null)
      const remState = liveStale ? 'stale' : dataStateOf(decideAgeMs, false, false)
      const oneRowInput: OneRowInput = {
        reminder: { text: remText, cardId: curCard?.id ?? null, state: remState, hasRec: curCard?.options.some(o => o.recommended) ?? false },
        line: {
          stalled: fleetCounts?.stuck ?? null,
          running: fleetCounts?.running ?? null,
          failed: (fleetCounts as { failed?: number } | null)?.failed ?? (fleetCounts !== null ? 0 : null),
          waiting: fleetCounts?.waiting ?? null,
          state: dataStateOf(lineAgeMs, fleetCounts === null, lineStaleFlag),
        },
        source: { label: srcLabel, flags: srcFlags, state: dataStateOf(liveAgeMs, ls === null && snap?.band === null, liveStale) },
        pend: { count: pendCount, hasRec: curCard?.options.some(o => o.recommended) ?? false, state: dataStateOf(decideAgeMs, pendCount === null, liveStale) },
        qc: { status: qcStatus, state: dataStateOf(liveAgeMs, qcState === null, liveStale) },
        tps: { value: lastStep?.tps ?? null, state: tpsDataState },
        spark: { bars: sparkBars, state: tpsDataState },
        pet: { text: petText, state: petText === null ? 'missing' : 'normal' },
        // Codex R3 Major3 / Carbon R3 M1: band toggle MUST match actual visible pane state (never ▴收合 when no pane is shown).
        expanded: showBox || (decideDock && v74Open),
      }
      if (bandWide) {
        // console v5 wide band: page 2 is wide/decide.ts (P3), the others wide/<page>.ts (P4)
        const pageNo = Math.max(1, (V74_PAGES as readonly string[]).indexOf(panePage) + 1)
        const fleetOthers = pageNo === 7 ? await readOthers($, bandNow) : null
        const status = wideStatusText({ verdict: '進行中', running: fleetCounts?.running ?? null, failed: oneRowInput.line.failed, stalled: fleetCounts?.stuck ?? null, pending: pendCount, act: durableAwaiting.length, tps: lastStep?.tps ?? null, spark: sparkBars, labels: { fleet: '艦隊', pending: '待決', act: '動手' } })
        let list: WideListRow[] = []
        let reply: string[] = remText !== null ? [remText] : []
        let stepTitle = ''
        let hints = ''
        const cursorAt = decideCards === null ? 0 : Math.max(0, Math.min(decideCards.length - 1, decideLocal.cursor))
        const wideCardTitle = (c: DecideCard): string => {
          const when = typeof c.openedAtMs === 'number' && Number.isFinite(c.openedAtMs) ? ' · ' + uiClock(c.openedAtMs, bandNow) : ''
          const expired = isCardExpired(c, bandNow) ? ' · ' + t('v74.d.expired') : ''
          return cardSentenceOf(c) + when + expired
        }
        const wideCards: WideCard[] = [
          ...(decideCards ?? []).map(c => ({ id: c.id, title: wideCardTitle(c), question: c.question, background: c.background, options: c.options })),
          // answered cards that wait on the operator's own step: listed and counted (the cursor only walks the open cards, decideReduce is unchanged)
          ...durableAwaiting.map(a => ({ id: a.id, title: cardSentenceOf(a), question: a.question, background: null, options: [], awaiting: { steps: a.operator_steps } })),
        ]
        const wideIn: WideDecideInput = {
          cards: wideCards, cursor: cursorAt, picks: decideState.picks, notes: decideState.notes, sent: decideState.sent,
          textMode: decideLocal.textMode, textBuf: decideLocal.textBuf, armed: decideLocal.armed === true,
          notice: decideLocal.stale === true && decideLocal.armed === true ? { kind: 'changed' } : null,
          source: decideCards === null && decideFeed.error() !== null ? { reason: decideFeed.error() ?? '', retrySec: 30 } : null,
          asks: asksFeed.rows() ?? [],
          askCursor: askPaneCursor,
          askExpanded: askPaneExpanded,
          // the store's own damage report (open-decision.js show --json rc 19): the 待決 page must name the broken files, not look like "no cards"
          damaged: awaitingFeed.damaged() ?? [],
        }
        const reviewCode = snap?.review?.code ?? null // LiveSnapshot.review is null when no review ran: every page is projected each draw (P5b), so this must not throw
        const pageOut = (n: number) => {
          switch (n) {
            case 1:
              return wideNow({
                pending: pendCount,
                act: (snapshot?.awaiting ?? []).length,
                residue: snap?.detail.residue?.needs_human_count ?? null,
                fleetTotal: fleetCounts ? fleetCounts.running + fleetCounts.waiting + fleetCounts.stuck + (oneRowInput.line.failed ?? 0) : null,
                running: fleetCounts?.running ?? null,
                failed: oneRowInput.line.failed,
                stalled: fleetCounts?.stuck ?? null,
                ctxPct: ctxPctOf(snap?.metrics?.ctx ?? null),
                sessionTokens: null,
                qcOwed: qcState === null ? null : qcState.state === 'owed' ? 1 : 0,
                proxyDecided: null,
                oldestPendingAge: null,
                oldestPendingQuestion: curCard?.question ?? null,
                pmUpdatedAt: null,
                pmAge: null,
                failedNames: [],
                recentDone: [],
                stale: liveStale,
                missingPm: pmNow === null,
                missingConsole: consoleSnap === null,
                laneBusy: pmNow === null && consoleSnap === null && fleetNow.fetchedMs !== null ? fleetNow.lanes.filter(l => l.running > 0).length : null,
                laneIdle: pmNow === null && consoleSnap === null && fleetNow.fetchedMs !== null ? fleetNow.lanes.filter(l => l.running === 0).length : null,
              })
            case 3:
              return wideDispatch({
                items: (snap?.runs ?? []).map(r => ({
                  state: r.ended ? (r.final_status === 'done' ? 'done' : 'failed') : 'running',
                  label: r.lane ?? r.run_id ?? '—',
                  engine: r.runner ?? r.model ?? '—',
                  dur: r.elapsed_s !== null ? `${r.elapsed_s}s` : '—',
                  runId: r.run_id ?? undefined,
                })),
                cursor: 0,
                recentRounds: [],
                stale: liveStale,
                missing: snap === null,
              })
            case 4:
              return wideReview({
                items: reviewCode ? [{
                  label: reviewCode.branch ?? reviewCode.head?.slice(0, 8) ?? '—',
                  engine: reviewCode.seats[0]?.family ?? reviewCode.seats[0]?.id ?? '—',
                  verdict: reviewCode.seats[0]?.verdict ?? reviewCode.seats[0]?.status ?? '—',
                }] : [],
                cursor: 0,
                qcOwed: qcState === null ? null : qcState.state === 'owed' ? 1 : 0,
                qcTarget: qcState?.range ?? null,
                decidedCount: snap?.detail.decisions?.rows.length ?? null,
                decidedSummary: null,
                recentReviews: [],
                stale: liveStale,
                missing: snap === null,
              })
            case 5:
              return wideSpend({
                pct5h: quotaOf('five_hour')?.pct ?? null,
                reset5h: untilText(quotaOf('five_hour')?.resetsAtMs ?? null, bandNow),
                eta5h: null,
                hitBeforeReset: null,
                ratePerHour: null,
                pct7d: quotaOf('seven_day')?.pct ?? null,
                reset7d: untilText(quotaOf('seven_day')?.resetsAtMs ?? null, bandNow),
                pools: [],
                todayTokens: null,
                tps: lastStep?.tps ?? null,
                seatUsage: [],
                stale: liveStale,
                missing: consoleSnap === null && snap === null,
                meterLines: meteringWideRows(meterPack, bandNow, t).map(r => (r.warn ? { text: r.text, role: 'action' as const } : r.text)),
              })
            case 6:
              return wideHygiene({ residue: snap?.detail.residue ?? null, loadSource: snap?.detail.load_source ?? null, focus: pageView.hygiene?.focus ?? 0, stale: liveStale })
            case 7: {
              const cards = decideCards !== null && fleetOthers !== null && fleetOthers.present && fleetOthers.unreadable === null ? { local: decideCards.length, remote: fleetOthers.cards.length } : null
              return wideFleet({ lines: consoleSnap?.lines ?? null, counts: consoleSnap !== null ? consoleFleetCounts(consoleSnap, t) : null, steps, nowMs: bandNow, t, focus: pageView.fleet?.focus ?? 0, stale: lineStaleFlag, runsMissing: snap === null, cards })
            }
            case 8:
              return wideTodo({ todo: V74_TODO, awaiting: awaitingFeed.rows() ?? durableAwaiting, cursor: decideLocal.cursor, picks: {}, notes: {}, stale: liveStale })
            case 9:
              return wideHelp(pageView.help?.focus ?? 0)
            case 10:
              return wideAsk({ asks: asksFeed.rows(), nowMs: bandNow, cursor: askPaneCursor, expanded: askPaneExpanded })
            default:
              return null
          }
        }
        const widePage = pageOut(pageNo)
        // the pane's 其他頁 rows: every page's own one-line summary from the same inputs (待決 is counted by widePaneModel), and this page's history block
        wideSummaries = Array.from({ length: 9 }, (_, i) => (i === 1 ? null : pageOut(i + 1)?.summary ?? null))
        wideHist = widePage?.hist ?? null
        if (pageNo === 2) {
          const d = wideDecide(wideIn)
          list = d.list; reply = d.reply; stepTitle = d.stepTitle; hints = d.hints
          wideDecideOverflow = d.overflow
        } else {
          wideDecideOverflow = { steps: [], list: [] }
          if (widePage !== null) { list = widePage.list; reply = widePage.reply; stepTitle = widePage.stepTitle; hints = widePage.hints }
          // C1-C3: another page is shown while a card is open; the band keeps one line about it
          if (curCard !== null) {
            const pk = decideState.picks[curCard.id]
            const cross = wideCrossNote(WIDE_TABS[pageNo - 1] ?? '', { n: cursorAt + 1, pick: pk === undefined ? null : pickKeys(curCard.options)[pk] || null, note: (decideState.notes[curCard.id] ?? '').trim() !== '' })
            if (cross !== null) { reply = cross.reply; stepTitle = cross.stepTitle }
          }
        }
        await logBandGeometry($, rows, columns, 17)
        const wide = wideBand({ page: pageNo, tabs: WIDE_BAND_TABS, stepTitle, list, reply, status, hints, ...(widePage?.replyKeep !== undefined ? { replyKeep: widePage.replyKeep } : {}) })
        wideOverflow = wide.overflow
        const wideTree = WideBandTree(el, wide, (k) => { void paneKey($, k) }, panePlacementEpoch)
        // PM 01MABY9RJK: 我問 is a bottom tab, not a hanging ask band under the wide pane.
        return wideTree
      }
      const onOneRowSegment = (id: BandSegmentId) => {
        const target = bandSlotPage(id, false)
        if (target === null) return
        bandExpand = { ...bandExpand, expanded: true, manualExpanded: true, activePage: target }
        void pageOpen(target as BandPageId)
      }
      const onOneRowPage = (id: PageId) => {
        bandExpand = { ...bandExpand, expanded: true, manualExpanded: true, activePage: id }
        void pageOpen(id as BandPageId)
      }
      dockBand = { input: oneRowInput, speeds: steps.slice(-5).map(s => s.tps) }
      const oneRow = OneRowBand(el, layoutOneRowBand(oneRowInput, columns, t), onOneRowSegment, () => { void togglePane() }, showBox ? undefined : { onPage: onOneRowPage })
      // 01MB34RQ: a painter may draw the folded panel's row itself (wide terminals, where the panel docks). The built-in row stays under it at zero
      // height, so every key it binds (the page digits that open the panel) stays bound: an unbound key is typed into the prompt box.
      const painter = showBox || v74Open || columns < WIDE_MIN_COLS ? null : await dockPainter($) // folded only: an open panel keeps the built-in row
      if (painter?.paintFolded !== undefined) {
        const view = await dockViewNow($, await v74CtxOf($, true), await $.clock.now(), false)
        const frame = painter.paintFolded(view, { cols: columns, rows: 1 })
        if (frame !== null) return stackRows(el, [paintedTree($, e as never, frame, view, { cols: columns, rows: 1 }, 0, () => { void togglePane() }), el.Box({ height: 0, overflow: 'hidden', children: oneRow })])
      }
      // Folded (no box) is exactly one row: the ask and history rows draw only in the expanded page (paneTree askRows).
      if (!showBox) return stackRows(el, [oneRow])
      const page = await paneTree($, e as never, false, height, rows)
      await logBandGeometry($, rows, columns, height + 1)
      return stackRows(el, [page, oneRow])
    }
    if (shellMode && rows < SHELL_MIN_ROWS) {
      const n = snapshot === null ? 0 : new Set(snapshot.pending.filter(d => !isStepCard(d)).map(cardKey)).size
      await logBandGeometry($, rows, columns, 1)
      return stackRows(el, shellNote(el, t('shell.short_height', { n, m: rows, min: SHELL_MIN_ROWS })))
    }
    if (shellMenu !== 'd' || !shellFits) bandBatch = NO_BATCH // the batch lives while the 待決 card view is drawn
    const pendingAll: LiveDecision[] = snapshot === null ? [] : snapshot.pending
    if (shellFits) {
      const nowMs = await $.clock.now()
      const panelRaw = await ($.state.get as (ref: { plugin: string; key: string }) => Promise<{ value: unknown }>)({ plugin: 'forge-stats', key: 'panel' }).then(g => g.value, () => null)
      const fleet = await readFleetSummary($)
      const lanes: FleetLaneSum[] = fleet.lanes.map(l => ({ lane: l.lane, needYou: l.needYou, failed: l.failed, stuck: l.stuck, running: l.running, waiting: l.waiting }))
      const grouped = new Map<string, LiveDecision[]>()
      for (const d of pendingAll) {
        const k = cardKey(d)
        const g = grouped.get(k)
        if (g === undefined) grouped.set(k, [d])
        else g.push(d)
      }
      const nonStep: LiveDecision[] = []
      const stepOnly: LiveDecision[] = []
      const marked = new Set<string>()
      for (const [k, copies] of grouped) {
        const step = copies.find(c => isStepCard(c))
        const plain = copies.find(c => !isStepCard(c))
        if (plain !== undefined) { nonStep.push(plain); if (step !== undefined) marked.add(k) }
        else if (step !== undefined) stepOnly.push(step)
      }
      const st = await read($, DECIDE)
      const pending = shellMenu === 'd' ? nonStep : []
      // The pane's batch (decidebatch.ts batchSync, the same pure function and the same DecideState): the card list keeps its order and its numbers, a card the session or the CLI closed stays greyed in place
      // (`answered elsewhere`), and a sent card is greyed. The batch is the band's own variable (the pane's closes with the pane's tab), synced at every draw of the 待決 tab and closed on any other.
      bandBatch = st === null ? NO_BATCH : batchSync(bandBatch, pending, st, t('decide.elsewhere'))
      const entries: { key: string; d: LiveDecision | null }[] = st === null ? [] : bandBatch.order.map(k => {
        const listed = pending.find(d => cardKey(d) === k)
        const reopened = listed === undefined ? bandBatch.card[k] : undefined // a sent card the session already closed, reopened here to correct: still actionable
        const d = listed ?? (reopened !== undefined && reopened.id !== null && st.fixing?.[reopened.id] !== undefined ? reopened : null)
        return { key: k, d }
      })
      const live = entries.flatMap(e => (e.d === null ? [] : [e.d]))
      const sentOf = (d: LiveDecision): boolean => d.id !== null && st !== null && phaseOf(d.id, st) === 'sent' // the one judge (decidephase): fixing outranks sent underneath, so a correcting card is not "sent" here
      const cards: Card[] = st === null ? [] : entries.map(({ key, d }) => d === null
        ? { id: key, name: cardSentenceOf({ title: bandBatch.card[key]?.title ?? null, question: bandBatch.q[key] }), answer: bandBatch.ans[key] ?? null, sent: false, grey: true, gone: true }
        : { id: key, name: cardSentenceOf(d), answer: draftOf(d, st), sent: sentOf(d), grey: sentOf(d) })
      if (shellMenu === 'd' && st !== null) {
        const have = new Set(cards.map(c => c.id))
        for (const d of stepOnly) {
          const key = cardKey(d)
          if (have.has(key)) continue
          have.add(key)
          entries.push({ key, d })
          cards.push({ id: key, name: t('shell.step_mark') + ' ' + cardSentenceOf(d), answer: null, sent: false, grey: false })
        }
        const mark = t('shell.step_mark') + ' '
        for (const c of cards) if (marked.has(c.id) && !c.name.startsWith(mark)) c.name = mark + c.name
      }
      decideCursor = cards.length === 0 ? 0 : Math.max(0, Math.min(cards.length - 1, decideCursor))
      const cur = entries[decideCursor]?.d ?? undefined
      const curKey = entries[decideCursor]?.key
      const curLocked = cur !== undefined && st !== null && (sentOf(cur) || decideHeld(cur, st) || decideJobLocks(st, cur.id)) // sent, in its undo window, or frozen into a job: no option, no fill (decideundo.ts applyPick would refuse the pick anyway)
      const optN = cur === undefined || cur.id === null || decideDialog(cur) ? 0 : cur.options.length
      // bandlayout: the card view has no right-hand columns (the roundtable and the usage have their own tabs) and its frame grows upward; every other tab keeps the 12-row frame
      const cardMode = shellMenu === 'd' && cards.length > 0 && st !== null && curKey !== undefined
      const menuWord = shellMenu === 'r' ? t('shell.room') : shellMenu === 'u' ? t('shell.usage') : shellMenu === 'p' ? t('tab.pet') : shellMenu === 'h' ? t('shell.help') : t('tab.decide')
      const planInp = {
        columns, t, menuTitle: leftTitle(cardMode ? 'cards' : 'tabs', t('tab.decide'), t),
        mainTitle: cardMode ? t('shell.main_title', { n: decideCursor + 1, total: cards.length }) : menuWord,
        room: { rows: shellRoom.rows, fresh: freshCount(shellRoom.rows, shellBaseline ?? null) }, panelRaw, nowMs, fleet: lanes,
        ...(cardMode ? { footLeft: decideCursor + 1 + '/' + cards.length, footMain: optN > 0 && !curLocked ? t('shell.hint_pick', { n: Math.min(optN, 6) }) : '' } : {}), // the card view re-plans with the hint of the options it actually draws
        ...(cardMode ? { noRight: true } : {}),
        bodyRows: Math.min(BODY_ROWS, shellContentRows(rows) + (isCompact(rows) ? 0 : 2)), compact: isCompact(rows), // r4: a short band gets a short frame
      }
      const plan0 = shellPlan(planInp)
      if (plan0 !== null) {
        let plan: ShellPlan = plan0
        shellDrawnMs = nowMs
        shellOn = true
        const mainCols = plan.geo.main - 1
        const redraw = () => { void $.ui.invalidate('ui.render') }
        const menuItems = SHELL_MENUS.map(id => ({ id, label: id === 'd' ? t('tab.decide') : id === 'r' ? t('shell.room') : id === 'u' ? t('shell.usage') : id === 'p' ? t('tab.pet') : t('shell.help') }))
        const holdIds = Object.keys(st?.hold ?? {})
        const quickOf = (sendN: number, holds: number[], fillBtn: { label: string; onPress: () => void } | null = null) => cardQuick(el, t, {
          fill: fillBtn,
          sendN, ...(holds.length === 0 ? {} : { undo: { secs: Math.max(0, Math.ceil((Math.max(...holds) - nowMs) / 1000)), onUndo: () => { void Promise.all(holdIds.map(i => undoDecide($, i))).then(redraw) } } }), tip: t(plan.geo.tier === 80 ? 'shell.tip_short' : 'shell.tip_full'),
          onSend: () => { void decidePress($, 'submit').then(redraw) },
          onPrev: () => { if (cards.length > 0) { decideCursor = Math.max(0, decideCursor - 1); redraw() } },
          onNext: () => { if (cards.length > 0) { decideCursor = Math.min(cards.length - 1, decideCursor + 1); redraw() } },
          onMenu: () => { shellMenu = nextShellMenu(shellMenu); redraw() },
        })
        const pickMenu = (id: string) => { shellMenu = id as ShellMenuId; redraw() }
        let main: unknown[]
        let left: LeftItem[]
        let onLeft: (id: string) => void
        let progress: unknown
        let quick: unknown[]
        let bare = false
        let bareMain: unknown[] | null = null
        let bareFill: { label: string; onPress: () => void } | null = null
        let barePos = ''
        if (cardMode && st !== null && curKey !== undefined) {
          const pickPress = (k: number) => {
            if (cur === undefined || cur.id === null || curLocked) return
            const id = cur.id
            void decidePress($, 'pick:' + id + ':' + k).then(async () => { // a press only selects: the card stays where it is, so the pick can still be changed before send
              const now = await read($, DECIDE)
              if (now.picks[id] === k) decideLastId = id
              redraw()
            })
          }
          // 附註／其他回答 (an option card) and 打字回答 (a typed one): the button puts the reply line in the prompt box with `$.prompt.fill` (never a submit); the owner types the rest and presses Enter.
          // A draft in the box is kept (fillPrompt). A dialog's card (ask_user_question) is answered in its dialog: no button.
          const fillText = cur === undefined || curLocked ? null : decideFillText(cur, st)
          const fill = fillText === null ? null : {
            label: t(optN === 0 ? 'shell.fill_type' : 'shell.fill_note'),
            onPress: () => { void fillPrompt($, fillText) },
          }
          const { note: noteKey, doneId: stepId } = bandCardNote(cur, curLocked, fill)
          const note = noteKey === null ? null : t(noteKey)
          const confirming = stepId !== null && st.dismissConfirmId === stepId
          const done = stepId === null ? null : confirming ? [
            { label: '做完了', onPress: () => { void dismissCard($, stepId, true, '做完了').then(redraw) } },
            { label: '還沒', onPress: () => { void cancelDismissConfirmation($, stepId).then(redraw) } },
          ] : [{ label: t('decide.step_done'), onPress: () => { void requestDismissConfirmation($, stepId).then(redraw) } }]
          // the pane's state words (tabs.ts decideCards): held, sent, not sent (the send or its claim failed), and for a card closed elsewhere the batch's `answered elsewhere` line; a correcting card (fixing) is open again and says nothing here
          // undokey1224 rule 7: every surface names the phases the one way — the card's phase is decidephase's to judge (a registering card says 送出中, never 已送出)
          const phaseNow = cur !== undefined && cur.id !== null ? phaseOf(cur.id, st) : null
          const heldNow = phaseNow === 'holding'
          const heldLeft = heldNow && cur !== undefined && cur.id !== null ? Math.max(0, Math.ceil(((st.hold?.[cur.id] ?? 0) - nowMs) / 1000)) : 0 // the same countdown v74.d.held draws
          const takenNow = (st.pending ?? []).find(j => j.taken === true && j.id === curKey)
          if (takenNow !== undefined) takenSeen.add(takenNow.id)
          const meta = takenNow !== undefined ? takenText(takenNow, t) : cur === undefined ? (bandBatch.ans[curKey] ?? null) : heldNow ? t('decide.held', { n: heldLeft }) : phaseNow === 'claiming' ? t('v74.d.sending') : phaseNow === 'sent' ? t('decide.sent') : phaseNow === 'unsent' ? t('decide.unsent') : null
          const fixable = cur !== undefined && cur.id !== null && !heldNow && sentOf(cur) && !decideDialog(cur)
          const fixId = cur?.id ?? null
          const view = (split: boolean, tight = false, width = mainCols - 1, noFill = false) => cardMain(el, {
            key: curKey, question: cur === undefined ? bandBatch.q[curKey] : cur.question, background: cur === undefined ? null : cur.background, note, fill: noFill ? null : fill, done, confirmation: confirming ? '做完了嗎？' : null, meta, tight, locked: curLocked, grey: cur === undefined || sentOf(cur), split,
            fix: fixable && fixId !== null ? { label: t('decide.fix'), onPress: () => { void decidePress($, 'fix:' + fixId).then(redraw) } } : null,
            advice: cur === undefined || (cur.recommendation === null && cur.why === null) ? null : { label: cur.recommendation ?? '', why: cur.why },
            notAuthorized: cur === undefined ? null : cur.not_authorized,
            width, onPress: pickPress, compact: plan.compact,
            options: cur === undefined || optN === 0 || cur.id === null ? [] : cur.options.map((o, k) => ({ label: o.label, description: o.description, picked: decidePick(cur, st) === k, recommended: cur.recommendation === o.label, key: optKey(cur.id as string, k) })),
          }, t)
          // the frame is as tall as the card, between the 6 content rows of the ordinary frame and what the host's maxRows leaves (the menu row, the quick row and the two frames take 4, the divider and
          // the progress row 2); the tree is never taller than maxRows (the host would open a window of its own over the quick row). A card taller than that goes to the split view (§12.10): the rows
          // scroll over a scrollbar, the options and the Buttons stand fixed under them. Each card has its own offset (bandScroll).
          // r5: a card that does not fit the frame sheds, in this order: the padding rows and the 建議 reason's own row (tight); the divider and the progress row; the frames and the left window (bare:
          // the card's rows, the menu row, the quick row, the fill Button on the quick row). Only a card still taller than that is split and scrolled.
          const avail0 = shellContentRows(rows)
          let whole = view(false)
          let tight = false
          let forceCompact = false
          if (whole.rows.length > avail0) {
            const t1 = view(false, true)
            if (t1.rows.length <= avail0) { whole = t1; tight = true }
            else if (!plan.compact && t1.rows.length <= rows - 4) { whole = t1; tight = true; forceCompact = true }
            else {
              const b = view(false, true, columns - 3, true)
              if (b.rows.length <= rows - 2) { whole = b; tight = true; bare = true }
            }
          }
          const avail = bare ? rows - 2 : forceCompact ? rows - 4 : avail0
          const split = whole.rows.length > avail
          // the strip has priority (§12.10: the options stand in view): it takes its place whenever one scrolling row and the page row still fit above it, even at 12 rows where that leaves the rows less than the 3 the ruling wants (reported); a strip too tall for that, or a card with nothing to press (locked), scrolls whole with the page Buttons alone
          if (split && !curLocked && !plan.compact) { const sp = view(true); if (avail - (1 + sp.strip.length) >= 2) whole = sp }
          const room = split ? avail : Math.min(avail, Math.max(forceCompact || bare ? 1 : MAIN_CONTENT_ROWS, whole.rows.length))
          const compactNow = plan.compact || forceCompact
          if (!bare && (forceCompact || room + (plan.compact ? 0 : 2) !== plan.bodyRows)) { const again = shellPlan({ ...planInp, compact: compactNow, bodyRows: room + (compactNow ? 0 : 2) }); if (again !== null) plan = again }
          if (bare) { bareFill = fill; bareMain = whole.rows; barePos = t('shell.bare_pos', { n: decideCursor + 1, total: cards.length }) }
          const model = bandModel('decide')
          keyed(model, curKey)
          const page = (by: number) => { model.offset = Math.max(0, Math.min(model.max, model.offset + by * Math.max(1, model.room))); redraw() }
          // the hint names only the options whose Button is in the tree: all of them when drawn whole or in the strip, else those in the window (a Button off the tree has no hotkey)
          let seen = whole.keyed.map(x => x.k)
          if (split && plan.compact) {
            // r4: a window of 4 rows or fewer has no room for a strip or page Buttons: the title, the options and then the rest of the card, scrolled by the wheel and the scroll keys
            const win = fixedWindow(whole.rows.length, room, model)
            main = whole.rows.slice(win.offset, win.offset + win.rows)
            seen = whole.keyed.filter(x => x.at === null || (x.at >= win.offset && x.at < win.offset + win.rows)).map(x => x.k)
          }
          else if (split) { const sc = cardSplit(el, t, { top: whole.rows, strip: whole.strip, room, cells: plan.geo.main, model, onPage: page }); main = sc.rows; seen = whole.keyed.filter(x => x.at === null || (x.at >= sc.from && x.at < sc.to)).map(x => x.k) }
          else { fixedWindow(whole.rows.length, room, model); main = whole.rows }
          const hint = curLocked || seen.length === 0 ? '' : seen.every((k, i) => k === i) && (seen.length > 1 || optN === 1) ? t('shell.hint_pick', { n: seen.length }) : t('shell.hint_pick_some')
          if (bare && hint !== '') barePos += ' · ' + hint // no bottom frame in the bare layout: the pick hint rides on the menu row's note
          if (hint !== (optN > 0 && !curLocked ? t('shell.hint_pick', { n: Math.min(optN, 6) }) : '')) { const again = shellPlan({ ...planInp, footMain: hint, bodyRows: plan.bodyRows }); if (again !== null) plan = again }
          left = cardRows(cards, decideCursor, plan.separate ? plan.leftInner : plan.geo.left, plan.bodyRows)
          onLeft = (id: string) => { const i = cards.findIndex(c => c.id === id); if (i >= 0) { decideCursor = i; redraw() } }
          const lastCard = cards.find(c => c.id === decideLastId)
          const prog = progressSegs({ cards: cards.filter(c => c.gone !== true), last: lastCard === undefined || lastCard.answer === null || lastCard.sent ? null : { name: lastCard.name, answer: lastCard.answer }, wide: plan.geo.tier >= 160, width: mainCols - 1, t })
          progress = progressRow(el, prog)
          const sendN = live.filter(d => d.id !== null && canSend(d.id, st) && decideOpen(d, st) && decideLine(d, st) !== null).length // rule 5: the one send gate counts
          quick = quickOf(sendN, Object.values(st.hold ?? {}), bare ? bareFill : null)
        } else {
          const content = plan.compact ? plan.bodyRows : plan.bodyRows - 2
          const lines = shellMenu === 'u' ? legacyUsageRows(panelRaw, nowMs, mainCols, content, t) : shellMenu === 'r' ? roomLines(shellRoom.rows, mainCols, content) : null
          main = lines === null
            ? shellNote(el, t(shellMenu === 'p' ? 'shell.pet_soon' : shellMenu === 'h' ? 'shell.help_body' : 'decide.none'))
            : usageDraw(el, lines.length === 0 ? [[{ text: t('shell.room_none'), dim: true }]] : lines)
          left = leftItems(menuItems, shellMenu, plan.geo.left)
          onLeft = pickMenu
          progress = progressRow(el, [])
          quick = quickOf(0, [])
        }
        // One row until a click. d on the open 待決 menu collapses; another menu key expands and selects. A new card while collapsed stays collapsed and marks ⏶N.
        // No focus-free key binding exists ($.command.register is a slash command; a Button hotkey needs this surface's keyboard), so the letter d still needs ctrl+x tab.
        const pendingCount = nonStep.length
        const seen = bandSeenCount === null ? pendingCount : bandSeenCount
        if (bandSeenCount === null) bandSeenCount = pendingCount
        const mark = bandCollapsed && collapsedRowMark(seen, pendingCount)
        if (!bandCollapsed) bandSeenCount = pendingCount
        const applyBand = (target: BandTarget) => {
          const fold = toggleBand({ collapsed: bandCollapsed, menu: shellMenu }, target)
          bandCollapsed = fold.collapsed
          shellMenu = fold.menu
          redraw()
        }
        const applyFold = () => {
          const fold = toggleFold({ collapsed: bandCollapsed, menu: shellMenu })
          bandCollapsed = fold.collapsed
          shellMenu = fold.menu
          redraw()
        }
        const foldCell = { collapsed: bandCollapsed, onPress: applyFold }
        const menu = shellMenuRow(el, t, {
          selected: shellMenu, pending: pendingCount, room: shellRoom.rows.length, awaiting: (snapshot?.awaiting ?? []).length, columns,
          onSelect: applyBand, speed: forge === null ? null : forgeBar(forge).segs, onSpeed: redraw,
          ...(bandCollapsed ? { note: t('shell.collapsed', { n: pendingCount, key: 'd' }), onRow: () => applyBand('row'), mark, fold: foldCell } : bare ? { note: barePos } : {}),
        })
        if (bandCollapsed) {
          await logBandGeometry($, rows, columns, 1, false)
          return stackRows(el, [menu])
        }
        if (bareMain !== null) {
          await logBandGeometry($, rows, columns, bareMain.length + 2)
          return stackRows(el, ShellBare(el, { main: bareMain, bar: menu, quick, columns, fold: foldCell }))
        }
        await logBandGeometry($, rows, columns, plan.bodyRows + 4)
        return stackRows(el, Shell(el, { plan, left, onLeft, main, progress, quick, bar: menu, columns, fold: foldCell }))
      }
    }
    let content: unknown[] = []
    if (active === 'forge') {
      // the room under the bar and the rule: the speed view (ours) and, when there is room for it, the mod below's full view (Ferris, pet, memory, brain)
      // When this tab is shut the mod below is not asked and its element is not in our tree. Its Raster is then not mounted, so its `$.ui.blit` is denied (host contract: `{ deny }` when nothing of the
      // caller's is mounted there) and the screen shows only our tree: no stale picture (checked in a real terminal, BL-0359 round 2). The mod resends its frame once it is drawn again.
      const room = rows - 2 // the speed tab's thresholds are pinned by the speed-tab tests (known red until its own follow-up); with the two-row bar it is one row over budget
      if (room >= SPEED_ROWS) {
        const stack = SPEED_PLACEMENT === 'stack'
        // total comes from the seat metrics ticket (01M959FKQ3); null until it lands
        const view = speedLayout(steps, Date.now(), room, columns, t, null)
        const belowRows = stack ? room - SPEED_ROWS : room
        const belowCols = stack ? columns : columns - view.used - COL_GAP
        let below: unknown | null = null
        if (belowRows >= FORGE_FULL_ROWS && belowCols >= FORGE_BELOW_MIN_COLS) {
          const answer = await lower(belowRows, belowCols)
          if (answer !== undefined && answer !== null && (answer as { type?: string }).type !== 'engine') below = answer
        }
        if (view.columns.length > 0) content = speedContent(el, view.columns, below, SPEED_PLACEMENT)
      }
    } else if (active === 'decide') {
      // the pane's own 待決 lines, compact; a press is the pane's decidePress, and the draw is asked again once it has written the state
      content = decideContent(el, snapshot, await read($, DECIDE), columns, t, (id: string) => { void decidePress($, id).then(() => $.ui.invalidate('ui.render')) }, rows - 3, await $.clock.now())
    } else if (active !== null) {
      content = barContent(el, snapshot, active, columns, t, { onSlot: slot })
    }
    if (active !== 'forge' && rows < 3 + content.length) return bar.node // the two bar rows, the rule and the rows do not fit: the two bar rows alone stay
    // The fleet counts are on the band's own line (slotFleet). The mod below gets the row under the band only through forgeRow (above).
    if (forgeRow !== null) return stackBand(el, bar.node, [forgeRow])
    if ((content.length === 0 && (active === null || active === 'forge')) || rows < 3) return bar.node // an open tab with no row of its own still draws its rule: the ━ shows which tab is open
    return stackBand(el, bar.node, [BarRule(el, bar.strip, columns, bar.tabsAt, active), ...content])
  })

  // bandlayout: the band's card view scrolls its own window (the wheel and the scroll keys, when the engine sends them to the band), one offset per tab (bandScroll), kept when the tab is left
  on('ui.focus', ($, e, next) => {
    const raw = e as { element?: unknown; key?: unknown; component?: string }
    const named = typeof raw.element === 'string' ? raw.element : typeof raw.key === 'string' ? raw.key : undefined
    if (widePaneFocusOwed && (raw as { origin?: { kind?: unknown } }).origin?.kind === 'person' && widePaneFocusLeft(named, (raw as { requestId?: unknown }).requestId)) widePaneFocusCancel()
    void v74Keylog($, { handler: 'ui.focus', component: raw.component, element: named, origin: ((raw as { origin?: { kind?: unknown } }).origin?.kind as string | undefined), page: panePage, cursor: decideLocal.cursor, focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode })
    void logFocusStop($, { requestId: (raw as { requestId?: unknown }).requestId, component: raw.component, element: named, origin: (raw as { origin?: { kind?: unknown } }).origin?.kind })
    const noteFocusAction = v74NoteFocusAction(decideLocal.textMode || noteSink !== null, noteArmed, named, noteSink !== null ? 1 : decideLocal.textBuf.length) // the sink re-arms like a non-empty note
    if (noteFocusAction !== null) {
      // An empty note releases focus ownership as before; a NON-empty note must survive the repaint
      // (operator P0 01M8KK4X: the 5s tick wiped the unsent draft), so re-arm instead of cancelling.
      if (noteFocusAction === 'cancel') {
        noteArmed = false
        void frameKey($, { kind: 'text_cancel' })
        return {}
      }
      void armNote($)
      return {}
    }
    if (v74EscClosesBg(decideLocal.bgOpen, decideLocal.textMode, v74Open, panePage, named)) {
      void frameKey($, { kind: 'expand' })
      return {}
    }
    if (v74EscCancelsPreview(decideLocal.armed, v74Open, panePage, named)) {
      void frameKey($, { kind: 'disarm' })
      return {}
    }
    // r8-3: the border word follows the keyboard. It only re-renders when the value really flips, and one tick later (two microtasks, as ringToTab does), never inside the focus event:
    // a render there remounts the tab Buttons and the host's focus lands on a card Button, which wrote the cursor back (r8-1 gate, step 22).
    const keysHeldBefore = v74KeysHeld // false: this focus event is the one that takes the keyboard (ctrl+x Tab)
    if (v74Open) { const was = v74KeysHeld; v74KeysHeld = v74KeysHeldNext(was, { kind: 'focus', named, origin: (raw as { origin?: unknown }).origin }); if (was !== v74KeysHeld) void renderLater($) }
    const step = decideLocal.textMode || bandLegacy || !v74Open ? null : v74TabStep(panePage, named, (raw as { origin?: unknown }).origin, bodyCut(panePage))
    if (step !== null && panePage !== 'decide' && panePage !== 'todo') { // a cut body (spend, now, ...): an arrow walks the ring along the strip and scrolls the body; the ring stays on this page's tab
      if (keysHeldBefore) scrollBody($, step.by) // the focus event that takes the keyboard (ctrl+x Tab) lands on some tab: that is the grab, not an arrow; every later arrow scrolls
      void ringToTab($, panePage)
      return {}
    }
    if (step !== null) {
      if (panePage === 'decide') {
        void decideArrowStep($, step.by)
        void ringToTab($, panePage)
      } else void frameKey($, step)
      return {}
    } // the ring stays on the current tab
    const at = v74FocusAt(raw)
    // A summary's focus is a host ring stop, not a request to select that card.
    if (at === null || decideLocal.textMode || panePage !== 'todo' || bandLegacy || !v74Open) return next(e)
    const act = v74FocusCursor(decideLocal.cursor, typeof raw.element === 'string' ? raw.element : raw.key)
    if (act !== null) void frameKey($, act)
    return {}
  })

  // A scroll that is not the band and not the legacy pane (scrollmath.ts takesScroll / scrollHook). One row moves the card cursor.
  on('ui.scroll', ($, e, next) => {
    const ev = e as { by?: number; component?: string; bodyRows?: number }
    void v74Keylog($, { handler: 'ui.scroll', component: ev.component, by: ev.by, page: panePage, cursor: decideLocal.cursor, focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode })
    if (ev.component === 'AbovePrompt' || ev.component === 'Pane') return next(e)
    if (panePage === 'decide' && v74Open && !decideLocal.textMode && !bandLegacy && typeof ev.by === 'number' && ev.by !== 0) {
      void decideArrowStep($, ev.by, ev.bodyRows)
      return {}
    }
    if (v74Open && !bandLegacy && !decideLocal.textMode && typeof ev.by === 'number' && scrollBody($, ev.by)) return {}
    const arrow = v74HostScroll(ev, panePage, v74Open, bandLegacy, decideLocal.textMode)
    if (arrow !== null) { void frameKey($, arrow); return {} }
    return next(e)
  })

  on('ui.scroll', { component: 'AbovePrompt' }, ($, e, next) => {
    void v74Keylog($, { handler: 'ui.scroll', component: 'AbovePrompt', by: e.by, page: panePage, cursor: decideLocal.cursor, focusOwner: decideLocal.textMode ? 'v74-note' : 'band', noteOpen: decideLocal.textMode })
    if (panePage === 'decide' && v74Open && !decideLocal.textMode && !bandLegacy && typeof e.by === 'number' && e.by !== 0) {
      void decideArrowStep($, e.by, (e as { bodyRows?: number }).bodyRows)
      return {}
    }
    if (v74Open && !bandLegacy && !decideLocal.textMode && typeof e.by === 'number' && scrollBody($, e.by)) return {} // a cut page body scrolls (arrows, wheel, PgUp / PgDn)
    const arrow = v74HostScroll(e, panePage, v74Open, bandLegacy, decideLocal.textMode)
    if (arrow !== null) { void frameKey($, arrow); return {} }
    const model = shellOn && shellMenu === 'd' ? bandModel('decide') : barTab === null ? undefined : bandScroll[barTab]
    return model === undefined ? next(e) : scrollHook(model, e, next, () => { void $.ui.invalidate('ui.render') })
  })

  on('ui.render', { component: 'Pane', requestId: PANE_ID }, async ($, e) => {
    const legacy = (e.props as { legacyTabs?: boolean }).legacyTabs === true
    if (consoleOn && legacy) {
      const tree = await consolePaneOf($, e)
      await probePane($, e, tree)
      return tree
    }
    return paneTree($, e, legacy, null)
  })

  // All live and console tabs share the bottom window; scroll keys move its
  // offset. A host without a frame still receives the event through next(e).
  on('prompt.edit', (_$, e, next) => { noteComposerEdit(e.inputText); return next(e) })
  on('ui.scroll', { component: 'Pane', requestId: PANE_ID }, ($, e, next) => {
    if (paintedDock !== null && paintedDock.page === panePage && typeof e.by === 'number' && !decideLocal.textMode) {
      pageScroll[panePage] = Math.max(0, Math.min(paintedDock.scrollMax, (pageScroll[panePage] ?? 0) + e.by))
      void saveNav($)
      void $.ui.invalidate('ui.render')
      return {}
    }
    if (panePage === 'decide' && typeof e.by === 'number' && wheelPendingList(pendingScroll, e.by)) {
      void saveNav($)
      void $.ui.invalidate('ui.render')
      return {}
    }
    // 01MB34RQ: the dock draws the cursor card under the list in its own window; a list that did not move hands the
    // step to that window, so a long background can be read with PgUp / PgDn as in the box.
    if (panePage === 'decide' && decideDock && !decideLocal.textMode && typeof e.by === 'number' && e.by !== 0) { scrollPendingPane($, e.by); return {} }
    if (typeof e.by === 'number' && scrollBody($, e.by)) return {}
    return scrollHook(decideScroll, e, next, () => { void $.ui.invalidate('ui.render') })
  })
  // mod's close path — the parked draft stayed stranded and the mod kept drawing a dead pane. The host
  // fires `ui.close` with the closer's origin: `person` (the Esc), `unload`, or `plugin` (the mod's own
  // $.ui.close, whose path already ran markPaneClosed). `next(e)` is the host's real close — it runs
  // first; the mirrors and the draft restore come after it.
  on('ui.close', async ($, e, next) => {
    const ev = e as { id?: unknown; origin?: { kind?: unknown } }
    if (ev === null || typeof ev !== 'object' || ev.id !== PANE_ID) return next(e) // another surface's close is none of the mod's business
    const r = await next(e)
    const kind = (ev.origin as { kind?: unknown } | undefined)?.kind
    if (kind !== 'person' && kind !== 'unload') return r // the plugin's own close path already restored the draft
    if (!v74Open && promptDraftStash === null) return r // nothing of ours to close and no draft parked
    if (kind === 'unload') {
      // the session is going away: no host call is guaranteed to land
      try { await markPaneClosed($); $.ui.invalidate('ui.render') } catch { /* the mirrors are module state: they keep what they got */ }
    } else {
      await markPaneClosed($)
      $.ui.invalidate('ui.render')
    }
    return r
  })
}
export function pageNeedsSteps(page: PageId): boolean {
  return page === 'forge' || page === 'spend'
}
// The framed page's tree. `boxRows` null: the Pane surface (the legacy / dock path, as before). A number: v7.4, the page drawn as a full-width box of that many rows (borders included) plus the tab row under it,
// inside the AbovePrompt band (pane.tsx framedView). Same state, same renderers, same press handlers.
let askPaneCursor = 0
let askPaneExpanded = false
let askPaneFocus = false

async function paneTree($: EngineInterface, e: { props: any; surface: string }, legacy: boolean, boxRows: number | null, boxMaxRows: number | null = null): Promise<unknown> {
  if (boxRows === null) hostScrollHome($, e.props.scroll, paneTab)
  decideCols = paneWidth(e.props.bodyColumns)
  decideInputs = inputsFor(e.surface)
  await decideRepair($, await read($, DECIDE))
  decideScroll.redraw = () => { void $.ui.invalidate('ui.render') }
  const decideNow = await $.clock.now()
  const fleet = await fleetFor($)
  const frameNow = legacy ? 0 : await $.clock.now()
  const epoch = legacy || boxRows !== null ? 0 : syncPanePlacement($, e.props.placement, e.props.isFocused)
  const petPanel = !legacy && panePage === 'pet'
    ? await ($.state.get as (ref: { plugin: string; key: string }) => Promise<{ value: unknown }>)({ plugin: 'forge-stats', key: 'panel' }).then(g => g.value, () => null)
    : undefined
  const v74 = legacy ? undefined : await v74CtxOf($, boxRows !== null || (paneDocked() && v74Open))
  const askRowsRaw = asksFeed.rows()
  if (panePage === 'decide' || paneTab === 'decide') noteTakenSeen(decideState) // rule 6: this draw shows the notices
  // panrows1-1227: the dock's rows are `e.props.scroll?.bodyRows` itself, re-read on every ui.render —
  // the next draw follows when the host grows the dock. The `?? 24` in the `rows:` below fires only on
  // first paints where the host has not passed `scroll` yet: the page draws 24 rows then, and the
  // program holds no other value for the dock's own height. The band box (boxRows path) is a different
  // surface — its rows are e.props.maxRows - 1 (at most half the terminal); the 11-row five-card repro
  // is that surface, never producible by the dock path from a 40-row host value.
  // The dock's host allocation is capped by the same wide-terminal reservation as the
  // general path: at 209x51 the host hands bodyRows 50, which would push the panel
  // (50 rows) + band + prompt past the viewport and scroll its header off-screen.
  const painter = legacy || boxRows !== null || !decideDock ? null : await dockPainter($)
  if (boxRows === null && !legacy) paintedDock = null
  const dockRows = decideDock && boxRows === null ? dockFrameRows(e.props.scroll?.bodyRows ?? 24, e.props.placement, (e as { viewport?: { rows?: number; columns?: number } }).viewport) : null
  if (painter !== null) {
    const painted = await paintedPane($, e, painter, v74, { nowMs: decideNow, rows: dockRows ?? 24, epoch })
    if (painted !== null) {
      if (paneDocked() && v74Open) serviceWidePaneFocus($)
      await probePane($, e as never, painted)
      return painted
    }
  }
  const tree = Pane(
    $.ui.resolve(e), snapshot, paneTab, (t: PaneTab) => { void paneTabPress($, t, legacy) }, tr, e.props.bodyColumns,
    () => { paneTab = nextTab(paneTab); panePage = pageOfTab(paneTab); $.ui.invalidate('ui.render') },
    expanded, (id: string) => { const set = isSectionId(id) ? folded : expanded; if (!set.delete(id)) set.add(id); $.ui.invalidate('ui.render') },
    folded, boxRows !== null ? null : e.props.scroll ?? null,
    { state: decideState, batch: decideBatch, now: decideNow, inputs: decideInputs, onPress: (id: string) => { void decidePress($, id) }, onNote: (key: string, value: string) => { void decideNote($, key, value) }, onKeep: (key: string, value: string) => { void decideKeep($, key, value) } },
    decideScroll, fleet, null,
    legacy ? null : { pages: [...PAGES, ...EXTRA_PAGES], pageId: panePage, ...(!legacy ? { pendingScroll } : {}), onPage: (id: PageId) => { void panePagePress($, id) }, console: consoleSnap, meter: meterPack, others: fleet?.others ?? null, nowMs: frameNow, rows: boxRows ?? dockRows ?? paneFrameHeight(e.props.scroll?.bodyRows ?? 24, e.props.placement, (e as { viewport?: { rows?: number; columns?: number } }).viewport), ...((pageScroll[panePage] ?? 0) > 0 ? { scroll: pageScroll[panePage] } : {}), onScroll: (to: number) => { pageScroll[panePage] = to; void saveNav($); void $.ui.invalidate('ui.render') }, onWindow: (page: string, w: { from: number; max: number; room: number }) => { bodyWin = { page, ...w } }, ...(boxMaxRows === null ? {} : { maxRows: boxMaxRows }), bodyColumns: decideCols, ...(boxRows === null ? {} : { v74Box: true as const }), ...(decideDock && boxRows === null ? { dockWide: true as const } : {}),  view: pageView, ...(bandWide && boxRows === null ? { wide: { model: widePaneModel(frameNow), onKey: (k: string) => { void paneKey($, k) }, onPage: (n: number) => { void panePagePress($, V74_PAGES[n - 1] as PageId) } } } : {}), decide: { ...decideState, ...decideLocal, layoutMode: decideLayout, asks: askRowsRaw ?? [], askCursor: askPaneCursor, askExpanded: askPaneExpanded, ...(anchorGoneId !== null ? { anchorGone: true } : {}), ...(anchorSentId !== null ? { anchorSent: true } : {}) }, v74, ...(lightBg ? { lightBg: true } : {}), onPress: (id: string) => { void framePress($, id) }, onKey: (k: KeyAction) => { void frameKey($, k) }, onText: (v: string) => { void v74Keylog($, { handler: 'input', component: 'Input', element: 'v74-note', len: [...v].length, page: panePage, cursor: decideLocal.cursor, focusOwner: 'v74-note', noteOpen: true }); decideLocal = { ...decideLocal, textBuf: v }; void saveNav($); void $.ui.invalidate('ui.render') }, ...(noteSink !== null ? { sink: { line: noteSink, close: () => closeNoteSink($) } } : {}), epoch, ...(pageNeedsSteps(panePage) ? { steps: validSteps(await readSteps($)) } : {}), ...(panePage === 'pet' ? { pet: petPanel } : {}), ...(panePage === 'room' ? { room: parseRoom((await readRoomText($)) ?? '') } : {}) },
  )
  if (boxRows === null && paneDocked() && v74Open) serviceWidePaneFocus($)
  if (boxRows === null) await probePane($, e as never, tree)
  return tree
}

const pendingScroll = { list: newScroll(), detail: newScroll(), cursor: '' }
// 01MB34RQ: the painted dock (mods/live/dock/). The painter only draws; keys, focus, data, sends, drafts and scrolling stay here.
let paintedDock: { page: PageId; scrollMax: number } | null = null // set while the last dock draw came from a painter
let dockBand: { input: OneRowInput; speeds: readonly number[] } | null = null // what the one-row band last worked out
async function dockPainter($: EngineInterface): Promise<DockPainter | null> {
  return painterNamed(await $.env.get('AUTOPILOT_LIVE_PAINTER').catch(() => undefined))
}
async function dockViewNow($: EngineInterface, v74: V74Ctx | undefined, nowMs: number, focused: boolean): Promise<DockView> {
  return buildDockView({
    nowMs, page: panePage, tabs: Object.entries(V74_KEY).map(([id, key]) => ({ key, id })), keyboardHeld: v74?.keysHeld ?? focused, scroll: pageScroll[panePage] ?? 0,
    band: dockBand?.input ?? null, speeds: dockBand?.speeds ?? [], snapshot,
    pm: v74?.pm ?? pmFeed.status(), pmFetchedMs: pmFeed.fetchedMs(), pmError: pmFeed.error(),
    cards: v74 === undefined || v74.decide === null ? null : sortDecideCards(v74.decide, nowMs), cardsFetchedMs: decideFeed.fetchedMs(), cardsError: decideFeed.error(),
    state: decideState, pool: undoDeps($, nowMs).pool(decideState), cursor: decideLocal.cursor, noteOpen: decideLocal.textMode === true, noteDraft: decideLocal.textBuf ?? '', noteSink: panePage === 'decide' && !decideLocal.textMode ? noteSink : null, backgroundOpen: decideLocal.bgOpen === true, t: tr,
  })
}
function paintedTree($: EngineInterface, e: { props: any; surface: string }, frame: DockFrame, view: DockView, size: { cols: number; rows: number }, epoch: number, unfold?: () => void): unknown { // unfold: set for the folded panel's row, which binds no key and whose collapse action opens the panel
  return drawDock($.ui.resolve(e as never) as never, frame, view, size, {
    key: k => { if (unfold !== undefined && k.kind === 'toggle_expand') unfold(); else void frameKey($, k) },
    close: () => closeNoteSink($),
    page: id => { void panePagePress($, id as PageId) },
    press: id => { void framePress($, id) },
    text: v => { decideLocal = { ...decideLocal, textBuf: v }; void saveNav($); void $.ui.invalidate('ui.render') },
  }, { keys: unfold === undefined, epoch, notePlaceholder: tr('page.decide.act_text'), cancelLabel: tr('page.decide.act_cancel'), rank: paneRank })
}
// null = the painter left this page to the built-in drawing
async function paintedPane($: EngineInterface, e: { props: any; surface: string }, painter: DockPainter, v74: V74Ctx | undefined, o: { nowMs: number; rows: number; epoch: number }): Promise<unknown | null> {
  const size = { cols: paneWidth(e.props.bodyColumns), rows: o.rows }
  const view = await dockViewNow($, v74, o.nowMs, e.props.isFocused === true)
  const frame = painter.paint(view, size)
  if (frame === null) return null
  paintedDock = { page: panePage, scrollMax: Math.max(0, frame.scrollMax ?? 0) }
  return paintedTree($, e, frame, view, size, o.epoch)
}
function scrollPendingPane($: EngineInterface, by: number, queue = false): void {
  const model = queue ? pendingScroll.list : pendingScroll.detail
  // contentRows 0: every step is relative and clamps to one drawn window, so a PgDn walk
  // passes through every window on the way down instead of jumping straight to the end
  // (panefix1224: the host page size made PgDn a Home/End-sized move).
  applyScroll(model, { by, contentRows: 0 })
  void saveNav($)
  void $.ui.invalidate('ui.render')
}
// The list-mode judgment for the key / wheel / focus paths: the same decideListMode the frame
// renders with, fed the same facts paneKey feeds routeKey (decideMaxRows, compactExpanded, the
// open-card count, bandWide) — never a second copy of the rule. The card count is read from the
// feed directly (the frame's last draw already used it, so it is present whenever the list is
// on screen), which keeps a wheel / PgUp step synchronous with the draw that follows it.
function decideCardCountNow(): number {
  const cards = mergeDecideCards(decideFeed.cards(), durableOpenCards)
  return cards === null ? 0 : durableClosedIds.size === 0 ? cards.length : cards.filter(c => !durableClosedIds.has(c.id)).length
}
function decideListModeNow(): boolean {
  return decideListMode({ effMaxRows: decideMaxRows, compactExpanded: decideLocal.compactExpanded, cardCount: decideCardCountNow(), wide: bandWide || decideDock, cols: decideCols })
}
// One arrow / wheel / focus step on the decide page: in the list it walks the cards (a wheel notch
// is one card, a step as long as the event's own bodyRows is a page); expanded it scrolls the open
// card's body. textMode never reaches here.
// The list judgment is decideListModeNow alone: the dual-column layout also fills pendingScroll.list,
// so that state says nothing about whether the compact list is the thing on screen.
// In the list a wheel notch is one card however many rows the host counts for it (a notch can be 3):
// only an event whose |by| reaches its own bodyRows is a page (PgUp / PgDn sent as ui.scroll); an
// event with no bodyRows is one card.
// Panewidth 1223: at >= DECIDE_THREE_MIN_COLS (and tall enough for the pair) the two-column
// draw is on screen, so a single-row step walks the cards — the same width judgment keys.ts
// routeKey applies. A page step (and a wider by) scrolls the right body. Panefix1224: the
// judgment is decideTwoColumnNav — at least two cards (a lone card's arrows scroll the body)
// and never the wide band — the same function keys.ts and the frame hint apply.
function decideArrowStep($: EngineInterface, by: number, bodyRows?: number): void {
  if (by === 0) return
  const page = typeof bodyRows === 'number' && bodyRows > 0 && Math.abs(by) >= bodyRows
  if (decideListModeNow()) void frameKey($, page ? { kind: 'movePage', by: by > 0 ? 1 : -1 } : { kind: 'move', by: by > 0 ? 1 : -1 })
  else if (Math.abs(by) <= 1 && decideTwoColumnNav({ cols: decideCols, effMaxRows: decideMaxRows, cardCount: decideCardCountNow(), wide: bandWide || decideDock })) void frameKey($, { kind: 'move', by: by > 0 ? 1 : -1 })
  else scrollPendingPane($, by)
}
const decideScroll = newScroll()
// The band's own scroll models, one per tab (bandlayout, guideline §13.4): leaving a tab keeps its offset, coming back finds the same row. Only the 待決 card view scrolls so far.
const bandScroll: Record<string, ScrollModel> = {}
const bandModel = (tab: string): ScrollModel => (bandScroll[tab] ??= newScroll())

// The 待決 batch (decidebatch.ts): the shell holds it between draws. It closes when nothing is pending or the tab is left; an answer moves the focus to the next card and the scroll offset
// where answerPlan put it, so the next card takes the answered card's place and the list never jumps to the top.
let decideBatch: DecideBatch = NO_BATCH
let bandBatch: DecideBatch = NO_BATCH // the same batch for the band's card view (the O4 shell draw): the band's own variable, synced there, because decideBatch closes with the pane's tab
let decideState: DecideState = NO_DECIDE
let decideCols = DEFAULT_PANE_COLS
let decideInputs = false // whether the surface being drawn has text fields: the pane draws with it and the plans count the note rows with it (decidebatch.ts inputsFor)
let decideFocus: string | null = null // the element key the owner last pressed, typed in or was sent to; the host has no call that reads the focus
async function syncRollbacks($: EngineInterface): Promise<boolean> {
  if (!(await flushRollbacks())) return false
  try { decideSync(await read($, DECIDE)) } catch (_e) { /* the host may refuse reads during a render */ }
  return true
}

function decideSync(st: DecideState): void {
  decideState = st
  decideBatch = paneTab === 'decide' ? batchSync(decideBatch, snapshot === null ? [] : snapshot.pending.filter(d => !isStepCard(d)), st, tr('decide.elsewhere')) : NO_BATCH
}
// The card lines the plans count: the same ones the pane draws (same inputs flag), without the fixed send strip.
function decideCardLines(snap: LiveSnapshot, st: DecideState): PaneLine[] {
  const ctx = { t: tr, cols: decideCols, expanded: new Set<string>(), folded: new Set<string>(), decide: { ...st, inputs: decideInputs, batch: decideBatch } }
  return decideTabLines(snap, ctx).filter(l => l.bar !== true)
}
async function decideFocusTo($: EngineInterface, plan: { focus: string | null; offset: number }): Promise<void> {
  decideScroll.offset = plan.offset
  decideFocus = plan.focus
  decideScroll.redraw?.()
  if (plan.focus === null) return
  const hostKey = plan.focus.startsWith('note:') ? noteInputKey(plan.focus) : plan.focus
  await $.ui.focus({ requestId: PANE_ID, key: hostKey }).catch(() => undefined)
}
// A draw's sync. A card the owner was on that another session or the CLI closed now stays greyed in place (batchSync): the focus goes where a local answer would send it.
async function decideRepair($: EngineInterface, st: DecideState): Promise<void> {
  const prev = decideBatch
  decideSync(st)
  if (snapshot === null || paneTab !== 'decide') return
  const decisionPending = snapshot.pending.filter(d => !isStepCard(d))
  const plan = focusRepair({ prev, batch: decideBatch, focus: decideFocus, lines: decideCardLines(snapshot, st), pending: decisionPending, st, offset: decideScroll.offset, room: Math.max(1, decideScroll.room) })
  if (plan !== null) await decideFocusTo($, plan)
}
async function decideAnswered($: EngineInterface, id: string): Promise<void> {
  const st = await read($, DECIDE)
  const pending = snapshot === null ? [] : snapshot.pending.filter(d => !isStepCard(d))
  decideSync(st)
  const d = pending.find(x => x.id === id)
  if (d === undefined || answerOf(d, st) === null || snapshot === null) return
  const plan = answerPlan({ lines: decideCardLines(snapshot, st), batch: decideBatch, pending, st, answered: id, offset: decideScroll.offset, room: Math.max(1, decideScroll.room) })
  await decideFocusTo($, plan)
}

function buildAskTree(el: Parameters<typeof stackRows>[0], rows: Parameters<typeof askBandRows>[0], cols: number, nowMs: number, keyPrefix: string) {
  const askRows = askBandRows(rows, cols, nowMs, { loc: tr })
  if (askRows.length === 0) return null
  return el.Box({
    key: keyPrefix + '-band',
    flexDirection: 'column',
    flexShrink: 0,
    children: askRows.map((row, y) => el.Box({
      key: keyPrefix + '-row-' + y,
      flexShrink: 0,
      children: row.map((s, i) => el.Text({ key: 's' + i, ...drawSeg(s), wrap: 'truncate', children: s.text })),
    })),
  })
}

// The mod cuts every tab's window itself. Keep the engine's outer window at 0
// so a stale host offset cannot hide the fixed footer.
function hostScrollHome($: EngineInterface, scroll: { offset: number } | undefined, _tab?: PaneTab): void {
  if (scroll !== undefined && scroll.offset > 0) void $.ui.scroll({ in: PANE_ID, to: 'start' }).catch(() => undefined)
}

// COLORTERM/TERM, read once by startLive (the real session.start hook lives in mods/register.ts; the one below is unused by the entry)
export async function readTerminalColour($: any): Promise<void> {
  const colorterm = await $.env.get('COLORTERM').catch(() => undefined)
  const term = await $.env.get('TERM').catch(() => undefined)
  const tmux = await $.env.get('TMUX').catch(() => undefined)
  setTruecolor(isTruecolorValue(colorterm, term, tmux))
}

export const register: Register = on => {
  resetLiveStart()
  registerCore(on)
  registerLive(on)
  on('session.start', async ($, e, next) => {
    try {
      await startCore($)
    } catch (_e) {
      // core start must not stop the live band
    }
    await sessionStart($)
    return next(e)
  })
}
