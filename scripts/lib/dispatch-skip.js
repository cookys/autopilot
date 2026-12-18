'use strict'
// dispatch-skip.js — ONE definition of "this ticket must not be auto-dispatched".
//
// Both auto-dispatch entries read the same predicate from here, so the sweep and the lane
// owner cannot drift into disagreeing about what is startable:
//   - scripts/refill-sweep.sh  (the courier's seat sweep; starts up to max_start_per_round)
//   - scripts/lane-pipe/queue-owner.sh (the lane owner; starts a fresh implementation lane)
//
// WHY a shared module and not a copy in each script: the 2026-12-18 04:10Z instances were the
// same defect seen from two entries. A copy would have fixed one and left the other.
//
// The three skip classes (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA):
//   state_waiting     the ticket's own state is `waiting`. It is parked, not queued.
//   waiting_on        it carries a typed wait (waiting_on non-empty): something else must move
//                     first. An emptied wait ({} / null / "") is NOT a wait.
//   not_dispatchable  an explicit marker: the ticket has no implementation content to hand a
//                     lane (a long-running intake/collector ticket), so dispatching it burns a
//                     seat on work that has no deliverable.
//
// THE MARKER (minimal — no new fleet field, no new CLI, no schema change):
// The ticket's own TITLE carries the tag `不可派`. The title is already read by both entries
// (`fleet task show`/`fleet tasks --assignee` rows), so the marker costs zero extra calls and
// zero extra state. `fleet task open --kind` cannot carry it: its kinds are a closed enum
// (impl|review|rollout|plan|probe|ops|unclassified) and none of them means "no implementation
// content". A ticket is marked by whoever opens it; the marker is read, never written here.
// Accepted spellings: 不可派, 不可派工, no-dispatch, no_dispatch.
//
// Fail-closed rule for the wait: a wait is present only when a value is demonstrably
// non-empty. `String({})` is "[object Object]", so an older String()-based read treated an
// EMPTIED wait as present and stranded every requeued ticket. This module is the corrected
// shape, shared.
//
// Exports:
//   NO_DISPATCH_TAGS     the accepted marker spellings (lowercased, trimmed for comparison)
//   notDispatchable(r)   true when the row's title or explicit field carries the marker
//   hasWait(w)           true when waiting_on demonstrably carries a wait
//   skipReason(row)      'state_waiting' | 'waiting_on' | 'not_dispatchable' | null
//
// `skipReason` is PURE: it takes one task row and answers, with no I/O and no state. Callers
// own the surrounding policy (which states are pickable at all, ordering, caps).

const NO_DISPATCH_TAGS = ['不可派', '不可派工', 'no-dispatch', 'no_dispatch']

const nonEmpty = (v) => v !== null && v !== undefined && String(v).trim() !== ''

// An explicit field is the strongest form: `not_dispatchable: true` (or a non-empty string)
// on the row itself. The title tag is the minimal marker; this field is for a caller that
// already has structured data and wants to set it without touching the title.
function marked(row) {
  if (!row || typeof row !== 'object') return false
  const flag = row.not_dispatchable ?? row.no_dispatch
  if (flag === true) return true
  if (typeof flag === 'string' && flag.trim() !== '') return true
  const title = typeof row.title === 'string' ? row.title : ''
  if (!title) return false
  const hay = title.toLowerCase()
  return NO_DISPATCH_TAGS.some((tag) => hay.includes(tag))
}

// A wait is present only when a demonstrably non-empty value sits in it. fleet stores
// waiting_on as an object with kind/target/raw/id; a requeued ticket's emptied object is not
// a wait. A bare string is a wait when it is not blank.
function hasWait(waiting) {
  if (waiting === null || waiting === undefined) return false
  if (typeof waiting === 'object') {
    if (Array.isArray(waiting)) return waiting.length > 0
    return ['kind', 'target', 'raw', 'id'].some((k) => nonEmpty(waiting[k]))
  }
  return String(waiting).trim() !== ''
}

// One row -> the skip class, or null when nothing here says "skip". The caller decides which
// states are pickable before calling this; a row in a non-pickable state is not this
// module's business.
function skipReason(row) {
  if (!row || typeof row !== 'object') return null
  if (String(row.state || '') === 'waiting') return 'state_waiting'
  if (marked(row)) return 'not_dispatchable'
  if (hasWait(row.waiting_on)) return 'waiting_on'
  return null
}

module.exports = { NO_DISPATCH_TAGS, notDispatchable: marked, hasWait, skipReason }