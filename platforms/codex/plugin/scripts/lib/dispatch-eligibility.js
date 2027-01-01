'use strict'
// dispatch-eligibility.js — the ONE "which tickets may this refill pick" verdict.
//
// Three entries copied this decision and drifted (Fleet-Task 01MAEPGTMH2X3VW7339X0SN4PX):
//   - scripts/dispatch-refill.sh, the --target water-level round filter
//   - scripts/dispatch-refill.sh, the classic queue PICK filter
//   - scripts/refill-sweep.sh, seat_queue_rows()
// Each now calls eligibilityVerdict() below and prints / records whatever it returns, so
// the ORDER is defined exactly once and no copy can reintroduce a different one. The
// verdict composes the two earlier shared helpers instead of re-implementing them:
// dispatch-skip.js (state_waiting / not_dispatchable / waiting_on / pinned_to_other_seat)
// and refill-pick-skip.js (size_requires_plan / self_opened_recent).
//
// THE ORDER (one place, load-bearing: a row matching several classes is named by the
// FIRST that applies, on every entry):
//   1. state_waiting        state is `waiting`.
//   2. state_not_pickable   state is neither `open` nor `queued`. The sweep stays SILENT
//                           for this class (its reasons list only names true exclusions
//                           of pickable rows); the round names it on stderr.
//   3. not_dispatchable     the 不可派 marker (dispatch-skip.js marked()).
//   4. snoozed              a NON-manual row whose snoozed_until_ms is still in the future
//                           (waitDone reads the same field to keep a typed wait alive).
//   5. waiting_on           a typed wait on a NON-queued row (a queued ticket's wait was
//                           already cleared by task_requeue), and a go: / card: wait on any row.
//   6. queue_claimed        a `queued` row the queue has already claimed.
//   7. pinned_to_other_seat the ticket's to/assignee names another seat.
//   8. no_title / escalation_template / wait_expired / last_fail — title & history classes.
//   9. pickSkip             refill-pick-skip.js: size_requires_plan, then self_opened_recent.
// Callers keep the two history classes that sit ABOVE this verdict — stuck_repeat_failure
// (the failures ledger) and the id/excluded pre-filters — because they are not properties
// of the row alone.
//
// Return shape: { ok: true } when pickable, otherwise { ok: false, reason, ...extra }.
// `extra` carries exactly what the callers' output formats need: `state` for
// state_not_pickable, `size` for size_requires_plan, `ageMin` for self_opened_recent,
// `detail` for no_refill_optin (the WHY: refill_ok_unmarked / refill_ok_false /
// refill_ok_non_boolean / refill_optin_unavailable, plus the unmarked-only scope's
// unmarked_size / unmarked_repo / unmarked_seat_progress refusals — Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C),
// `detail` for human_only (WHICH class matched: the four human-only classes
// display_or_clock / branch_or_worktree_delete / hetero_offload_title /
// test_ticket_title — Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174 — plus, on UNMARKED rows only,
// the five unmarked-only categories guard_change / operator_or_pm_ruling /
// permission_or_consent / token_or_login / data_delete), and
// `skip` (the raw refillPickSkip object) for formatters that render from it.
// The VERDICT is PURE: no I/O, no state, no clock read except the nowMs the caller passes
// through for the self-opened window. The module also hosts readFleetApprovals() at the
// bottom — the ONE `fleet task approvals` reader the three dispatch-refill entries share —
// because its exit-code rule is exactly the judgment that drifted into three copies
// (Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV). The caller owns the fail-closed
// policy: when this module cannot be loaded, the entry refuses the queue, never
// re-admits every ticket.

const path = require('path')

// A scratch copy of this file under a temp dir (the parity test's negative controls)
// must still find its siblings: search ancestors of __dirname for scripts/lib, then
// fall back to the caller's cwd. The shipped copy always resolves at __dirname.
function findLibDir(start) {
  if (require('fs').existsSync(path.join(start, 'dispatch-skip.js'))) return start
  let dir = start
  for (let i = 0; i < 10; i++) {
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
    if (require('fs').existsSync(path.join(dir, 'scripts', 'lib', 'dispatch-skip.js'))) {
      return path.join(dir, 'scripts', 'lib')
    }
  }
  return path.join(process.cwd(), 'scripts', 'lib')
}
const libDir = findLibDir(__dirname)
const { hasWait, notDispatchable, pinnedToOtherSeat } = require(path.join(libDir, 'dispatch-skip.js'))
// go: / card: waits for a release or a ruling.
const isReleaseWait = (w) => /^\s*(go|card):/.test(String((w && typeof w === 'object' ? w.raw : w) || ''))
// A wait whose ticket is already finished no longer holds the row. True only for a
// bare `task:<26-id>` (optionally `@merged`) whose ticket is `done` (or, with
// `@merged`, carries a non-empty merge_sha), is not this row, and is not snoozed.
const WAIT_DONE_TASK_RE = /^task:([0-9A-HJKMNP-TV-Z]{26})(@merged)?$/
// Shared by waitDone / waitIdle: extract a bare `task:<26-id>` (optionally
// `@merged`) wait that is not on this row itself, plus the show reader.
// Returns { id, merged, show } or null. Never calls show.
function waitedTask(row, c) {
  if (!row || typeof row !== 'object') return null
  const ctx = c || {}
  const w = row.waiting_on
  let raw
  if (typeof w === 'string') raw = w
  else if (w && typeof w === 'object' && typeof w.raw === 'string') raw = w.raw
  else return null
  const m = WAIT_DONE_TASK_RE.exec(raw.trim())
  if (!m) return null
  const id = m[1]
  if (id === row.task_id || id === row.id) return null
  const show = typeof ctx.waitShow === 'function' ? ctx.waitShow
    : (ctx.optin && typeof ctx.optin.show === 'function' ? ctx.optin.show : null)
  if (!show) return null
  return { id, merged: !!m[2], show }
}
function waitDone(row, c) {
  const ctx = c || {}
  const waited = waitedTask(row, c)
  if (!waited) return false
  const now = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now()
  if (typeof row.snoozed_until_ms === 'number' && row.snoozed_until_ms > now) return false
  let shown
  try { shown = waited.show({ task_id: waited.id }) } catch { return false }
  shown = normalizeShowRow(shown)
  if (!shown) return false
  if (shown.state === 'done') return true
  if (waited.merged && typeof shown.merge_sha === 'string' && shown.merge_sha.trim() !== '') return true
  return false
}
// The waited-on ticket is idle (nobody is working it) — for naming it on a
// skip line. Null when there is no bare task wait, it is unreadable, or the
// waited ticket is in a working / terminal state other than the idle set.
const WAIT_IDLE_STATES = new Set(['open', 'queued', 'waiting', 'failed', 'cancelled'])
function waitIdle(row, c) {
  const waited = waitedTask(row, c)
  if (!waited) return null
  let shown
  try { shown = waited.show({ task_id: waited.id }) } catch { return null }
  shown = normalizeShowRow(shown)
  if (!shown || !WAIT_IDLE_STATES.has(shown.state)) return null
  return { task: waited.id, state: shown.state, assignee: shown.assignee_addr || shown.assignee || 'unknown' }
}
const { refillPickSkip } = require(path.join(libDir, 'refill-pick-skip.js'))
const { nonAutoDispatchKind, refillMark, isAutoOpenDenied, shownRefillOkDenied, normalizeShowRow } = require(path.join(libDir, 'refill-optin.js'))

// The seat repo name for the unmarked-only auto-open scope (Fleet-Task
// 01MATKAC9X5G9PBB9PMWDXQ44C): the caller's repo root resolved through
// dispatch-config's resolveRepo with an EMPTY env object, so an AUTOPILOT_REPO
// in the process environment cannot ride in. Empty string when the root is
// absent or the resolution fails — an unmarked ticket on a seat with no
// resolvable repo refuses (repo_not_open), it never widens the scope.
const seatRepoCache = new Map() // one git read per root per process, not per queue row
function unmarkedSeatRepo(repoRoot) {
  if (!repoRoot) return ''
  const root = String(repoRoot)
  if (!seatRepoCache.has(root)) {
    try {
      const { resolveRepo } = require(path.join(libDir, 'dispatch-config.js'))
      seatRepoCache.set(root, String(resolveRepo({}, root) || ''))
    } catch { return '' }
  }
  return seatRepoCache.get(root)
}

function rowTitleReason(r) {
  const title = String(r.title || '').trim()
  const last = Array.isArray(r.comments) ? r.comments[r.comments.length - 1] : null
  if (!title || title.startsWith('--')) return 'no_title'
  if (title.startsWith('Escalation:')) return 'escalation_template'
  // wait_opened_at_ms is a historical stamp: the hub writes it when a row first
  // entered `waiting` and leaves it after the wait resolves (waiting_on cleared).
  // A stamp alone is history, not an active wait — only a row still carrying a
  // wait (waiting_on) is wait_expired. (01MATKAC9X5G9PBB9PMWDXQ44C: stamp-only
  // rows were excluded forever, 18 live tickets including refill_ok=true ones.)
  if (r.wait_opened_at_ms != null && hasWait(r.waiting_on)) return 'wait_expired'
  if (String(last?.text || '').startsWith('[fail:')) return 'last_fail'
  return null
}

// The no_refill_optin reason alone is a verdict, not a diagnosis: the sweep's
// stderr reasons list and the seat's operator both need to say WHY the row was
// charged (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C). The reason name is a
// contract the existing tests rely on, so the WHY rides on `detail`.
function noRefillOptinDetail(mark) {
  if (mark === 'out') return 'refill_ok_false'
  if (mark === 'weird') return 'refill_ok_non_boolean'
  return 'refill_ok_unmarked' // 'unmarked', or a mark we do not special-case
}

function eligibilityVerdict(row, ctx) {
  if (!row || typeof row !== 'object') return { ok: true }
  const c = ctx || {}
  if (waitDone(row, c)) {
    row = { ...row, waiting_on: null, state: row.state === 'waiting' ? 'open' : row.state }
  }
  const state = String(row.state || '')
  if (state === 'waiting') {
    const wi = waitIdle(row, c)
    return wi ? { ok: false, reason: 'state_waiting', waitIdle: wi } : { ok: false, reason: 'state_waiting' }
  }
  const held = c.ownHeld === true && (state === 'task_accepted' || state === 'running')
  if (state !== 'open' && state !== 'queued') {
    if (!held) return { ok: false, reason: 'state_not_pickable', state }
  }
  if (notDispatchable(row)) return { ok: false, reason: 'not_dispatchable' }
  // A snooze that has not expired yet holds a NON-manual pick (waitDone reads the same field to
  // keep a typed wait alive through the snooze); a manual pick is never snooze-held. The clock
  // reads exactly as waitDone's does.
  if (!c.manual && typeof row.snoozed_until_ms === 'number' && row.snoozed_until_ms > (Number.isFinite(c.nowMs) ? c.nowMs : Date.now())) return { ok: false, reason: 'snoozed' }
  // Queueing clears a wait, except go: / card: — only the release or the ruling does.
  if (hasWait(row.waiting_on) && (state !== 'queued' || isReleaseWait(row.waiting_on))) {
    const wi = waitIdle(row, c)
    return wi ? { ok: false, reason: 'waiting_on', waitIdle: wi } : { ok: false, reason: 'waiting_on' }
  }
  if (state === 'queued' && row.queue_claimed) return { ok: false, reason: 'queue_claimed' }
  if (pinnedToOtherSeat(row, c.refillSeat)) return { ok: false, reason: 'pinned_to_other_seat' }
  const titleReason = rowTitleReason(row)
  if (titleReason) return { ok: false, reason: titleReason }
  const skip = refillPickSkip(row, c.refillSeat, c.selfOpenedSkipMinutes, c.nowMs)
  if (skip) {
    return {
      ok: false,
      reason: skip.reason,
      skip,
      ...(skip.size !== undefined ? { size: skip.size } : {}),
      ...(skip.ageMin !== undefined ? { ageMin: skip.ageMin } : {}),
    }
  }
  // ---- auto-refill opt-in (Fleet-Task 01MAF6JC0RNHA6TMDY6MF16KK9) ---------------------------------
  // Runs LAST: only a row that passes every other judgment is charged with
  // these. Manual (--task + --manual) callers pass ctx.manual and skip all
  // three. The mark is decided ONLY from the queue row's refill_ok field and
  // the local list (refill-optin.js); task show is never consulted to find a
  // mark. c.optin is { list, show } — show(row) returns the `fleet task show`
  // row when a MARKED row still needs its body for the live_service check
  // (the caller owns the I/O; null = unreadable).
  // ctx.approvals(row) is informational only: called (best-effort) for marked
  // rows, but its verdict never gates eligibility (01MATKAC9X5G9PBB9PMWDXQ44C).
  // Unmarked rows make no show/approvals calls.
  // The marker decision eligibility made from the QUEUE row, carried on a
  // successful verdict so a later final gate (a spawned pinned child) reuses
  // THIS decision instead of re-fetching the queue and falling back to the
  // show row when that fetch fails or omits the task.
  let decidedMark = null
  if (!c.manual) {
    if (!c.optin) return { ok: false, reason: 'no_refill_optin', detail: 'refill_optin_unavailable' } // fail closed: no opt-in evidence
    const mark = refillMark(row, c.optin.list)
    decidedMark = mark
    if (mark === 'out' || mark === 'weird') return { ok: false, reason: 'no_refill_optin', detail: noRefillOptinDetail(mark) }
    // An unreadable / malformed opt-in list may hide an explicit `no` entry:
    // unmarked rows stay refused then (fail closed). A readable or missing
    // list cannot hide a `no`, so default-on applies below.
    if (mark === 'unmarked' && (c.optin.listStatus === 'unreadable' || c.optin.listStatus === 'bad_format')) {
      return { ok: false, reason: 'no_refill_optin', detail: 'refill_ok_unmarked' }
    }
    // Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): unmarked is eligible unless
    // the ticket itself says 不要自動開 (checked below against queue row +
    // task show). The old cmd-done_when / wait default gate is removed.
    let effRow = row
    let shown = null
    // The queue row carries only the title; body / done_when live in `task
    // show`. A marked row always reads `task show` when the caller provides
    // it, so the live_service and approval judgments see the full row; an
    // unreadable or unparseable show refuses as show_unreadable. An
    // unmarked row reads it too, but only to judge the default: cmd
    // done_when, no wait, not live. Without a show provider the default
    // cannot be verified and the row stays unmarked.
    if (c.optin.show) {
      try { shown = c.optin.show(row) } catch { shown = null }
      shown = normalizeShowRow(shown)
      if (!shown) {
        return { ok: false, reason: 'show_unreadable' }
      }
      effRow = { ...shown, ...effRow }
    } else if (mark === 'unmarked') {
      return { ok: false, reason: 'no_refill_optin', detail: 'refill_ok_unmarked' }
    }
    if (shownRefillOkDenied(shown)) return { ok: false, reason: 'no_refill_optin', detail: 'refill_ok_false' }
    if (isAutoOpenDenied(row, shown)) {
      return { ok: false, reason: 'no_refill_optin', detail: 'auto_open_denied' }
    }
    if (typeof c.approvals === 'function') {
      // Approvals are informational only (01MATKAC9X5G9PBB9PMWDXQ44C): a recorded
      // approval is NOT a skip and an unreadable read is NOT a refusal either —
      // the automatic refusals left are live_service / root / 金鑰 / 憑證 below.
      // The read is still called when the caller provides it (it may record),
      // but its verdict never gates eligibility.
      try { c.approvals(effRow) } catch {}
    }
    // THE one non-auto-dispatch judgment (refill-optin.js nonAutoDispatchKind): the
    // live_service keywords and the human-only classes (display card / processor
    // clock, branch / worktree delete, `hetero offload` title) come out of the SAME call —
    // no second check. The kind rides on `detail` so the operator sees which one refused.
    // An UNMARKED row also carries the unmarked-only scope as the third argument
    // (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C): after the existing checks pass, the five
    // unmarked categories, then seat-written progress, size and repo; a marked ('in') row never enters it.
    const unmarkedScope = mark === 'unmarked' ? { seatRepo: unmarkedSeatRepo(c.repoRoot) } : null
    const refusalKind = nonAutoDispatchKind(row, shown, unmarkedScope)
    if (refusalKind === 'live_service') return { ok: false, reason: 'live_service' }
    if (refusalKind === 'seat_progress') return { ok: false, reason: 'no_refill_optin', detail: 'unmarked_seat_progress' }
    if (refusalKind === 'size_not_small') return { ok: false, reason: 'no_refill_optin', detail: 'unmarked_size' }
    if (refusalKind === 'repo_not_open') return { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' }
    if (refusalKind) return { ok: false, reason: 'human_only', detail: refusalKind }
  }
  return decidedMark ? { ok: true, mark: decidedMark } : { ok: true }
}

// The pinned --task entry: same verdict, only the row and ctx differ.
// shownRaw = parsed `fleet task show --json` (or null); queueRow = the seat's queue row (or null).
function pinnedEligibility(shownRaw, queueRow, ctx) {
  const c = ctx || {}
  const shown = normalizeShowRow(shownRaw)
  if (!shown) return { ok: false, reason: 'show_unreadable' }
  if (!c.manual && c.queueUnreadable) return { ok: false, reason: 'no_refill_optin', detail: 'queue_unreadable' }
  const h = Array.isArray(c.history) ? c.history : []
  if (!c.manual && h.length === 2 && h[0] === h[1]) return { ok: false, reason: 'stuck_repeat_failure', detail: h[1] }
  // state and typed wait are live facts from show (the queue row's only when show carries no state);
  // everything else is the queue row's, show fills gaps.
  let row = shown
  if (queueRow) {
    const live = shown.state ? shown : queueRow
    const waitingOn = hasWait(shown.waiting_on) ? shown.waiting_on : queueRow.waiting_on // a wait on either side holds
    row = { ...shown, ...queueRow, state: live.state, waiting_on: waitingOn, refill_ok: queueRow.refill_ok }
    if (queueRow.queue_claimed === undefined) delete row.queue_claimed
  }
  // waitShow reads the WAITED ticket (optin.show is pinned to this one); memoized so
  // each pass judges waitDone on its own row without a second read of the same ticket.
  const rawWaitShow = typeof c.waitShow === 'function' ? c.waitShow : () => null
  const waitMemo = new Map()
  const waitShow = (q) => {
    const k = q && q.task_id
    if (!waitMemo.has(k)) {
      let res
      try { res = { v: rawWaitShow(q) } } catch (e) { res = { e } }
      waitMemo.set(k, res)
    }
    const res = waitMemo.get(k)
    if (res.e) throw res.e
    return res.v
  }
  const pinCtxFull = { ...c, ownHeld: true, optin: c.optin && { ...c.optin, show: () => shown }, waitShow }
  const v = eligibilityVerdict(row, pinCtxFull)
  if (!v.ok) return v
  // The queue row may be stale: judge again with show winning, so a refusal from either side holds.
  // waitDone is judged again on this row (live snooze, live wait), never carried over.
  if (queueRow) {
    const said = Object.fromEntries(Object.entries(shown).filter(([, x]) => x != null && x !== ''))
    const live = eligibilityVerdict({ ...row, ...said, waiting_on: shown.waiting_on ?? null, refill_ok: queueRow.refill_ok }, pinCtxFull)
    if (!live.ok) return live
  }
  // A pin names one ticket: it never starts one that is still waiting, whatever its state.
  if (waitDone(row, pinCtxFull)) return v
  if (!hasWait(row.waiting_on)) return v
  const wi = waitIdle(row, pinCtxFull) // memoized waitShow: no second read of the same ticket
  return wi ? { ok: false, reason: 'waiting_on', waitIdle: wi } : { ok: false, reason: 'waiting_on' }
}
// Early-exit pre-scan: how many queue rows could be opted in at all.
function countOptin(rows, list) {
  let marked = 0, skipped = 0
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue
    const id = typeof r.task_id === 'string' ? r.task_id : (typeof r.id === 'string' ? r.id : '')
    if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue
    const m = refillMark(r, list)
    if (m === 'in' || m === 'unmarked') marked++; else skipped++
  }
  return { marked, skipped }
}

// The stderr line the dispatch-refill entries print for one verdict. The sweep does not
// use this: it records {id, reason} pairs on stderr and renders its own JSON.
function formatSkipLine(id, verdict) {
  if (!verdict || verdict.ok) return ''
  switch (verdict.reason) {
    case 'state_not_pickable':
      return `refill: skip task=${id} reason=state_not_pickable state=${verdict.state || 'unknown'}`
    case 'size_requires_plan':
      return `refill: skip task=${id} reason=size_requires_plan size=${verdict.size}`
    case 'self_opened_recent':
      return `refill: skip task=${id} reason=self_opened_recent age_min=${verdict.ageMin}`
    case 'human_only':
      // The three human-only classes name themselves (01MB427QRVKEHJ0GDN8M23Z174): a bare
      // reason=human_only would say a class matched without saying which one.
      return `refill: skip task=${id} reason=human_only kind=${verdict.detail || 'unknown'}`
    case 'no_refill_optin':
      // queue_unreadable means the mark was never read, not that the ticket has none.
      return `refill: skip task=${id} reason=no_refill_optin${verdict.detail ? ` detail=${verdict.detail}` : ''}`
    case 'state_waiting':
    case 'waiting_on': {
      let line = `refill: skip task=${id} reason=${verdict.reason}`
      if (verdict.waitIdle) line += ` wait_idle=${verdict.waitIdle.task} wait_state=${verdict.waitIdle.state} wait_owner=${verdict.waitIdle.assignee}`
      return line
    }
    default:
      return `refill: skip task=${id} reason=${verdict.reason}`
  }
}

// ---- the ONE `fleet task approvals` reader (Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV) -------------
// `fleet task approvals <id> --json` exits 0 when approvals matched and 3 when NONE
// matched, printing the SAME shape both ways ({"approvals":[],"matched":false} on 3).
// Exit 3 is therefore a readable EMPTY read, not a failure: treating it as unreadable
// refused every opt-in ticket on the common no-approval state. Only 0 and 3 are
// readable; 4 (scope mismatch), 5 (hub_too_old), a timeout, a signal death, empty
// stdout, unparseable JSON, or JSON without an approvals array are all unreadable and
// the caller refuses (fail closed). stdout is parsed from the first `{` to the last `}`
// so a leading log line cannot hide the payload.
// Returns { status: 'ok', approvals: [...] } or { status: 'unreadable' }.
function readFleetApprovals(fleetBin, id) {
  const unreadable = { status: 'unreadable' }
  if (!fleetBin || typeof id !== 'string' || !id) return unreadable
  let r
  try {
    r = require('child_process').spawnSync(fleetBin, ['task', 'approvals', id, '--json'],
      { encoding: 'utf8', timeout: 20000 })
  } catch { return unreadable }
  // A timeout or a signal death leaves status null; neither is 0 or 3.
  if (!r || (r.status !== 0 && r.status !== 3)) return unreadable
  const out = typeof r.stdout === 'string' ? r.stdout : ''
  if (!out.trim()) return unreadable
  const start = out.indexOf('{')
  const end = out.lastIndexOf('}')
  if (start === -1 || end <= start) return unreadable
  try {
    const j = JSON.parse(out.slice(start, end + 1))
    if (!j || !Array.isArray(j.approvals)) return unreadable
    return { status: 'ok', approvals: j.approvals }
  } catch { return unreadable }
}

module.exports = { eligibilityVerdict, formatSkipLine, readFleetApprovals, pinnedEligibility, countOptin, waitDone, waitIdle }
