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
//   pinned_to_other_seat  the ticket's to/assignee names a seat other than the refill seat
//                         running this pick (Fleet-Task 01MA8AQTAHF2576FVR06953AYX). An
//                         unnamed ticket, or one named to this seat, stays pickable. A
//                         named other seat is never reassigned to a different engine.
//
// Exports:
//   NO_DISPATCH_TAGS     the accepted marker spellings (lowercased, trimmed for comparison)
//   notDispatchable(r)   true when the row's title or explicit field carries the marker
//   hasWait(w)           true when waiting_on demonstrably carries a wait
//   namedSeat(row)       the ticket's named to/assignee seat, or '' when unnamed
//   pinnedToOtherSeat(row, seat) true when namedSeat is a different seat than `seat`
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

function seatToken(value) {
  if (value == null) return ''
  if (typeof value === 'object') {
    if (typeof value.member === 'string' && value.member.trim()) return value.member.trim()
    if (typeof value.addr === 'string' && value.addr.trim()) return value.addr.trim()
    if (typeof value.address === 'string' && value.address.trim()) return value.address.trim()
    return ''
  }
  return String(value).trim()
}

function seatMember(value) {
  const token = seatToken(value)
  if (!token) return ''
  const parts = token.replace(/@.*$/, '').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

// The named assignee: `to` wins when present (dispatch target), else assignee_addr, else assignee.
function namedSeat(row) {
  if (!row || typeof row !== 'object') return ''
  return seatToken(row.to) || seatToken(row.assignee_addr) || seatToken(row.assignee)
}

function pinnedToOtherSeat(row, seat) {
  const named = seatMember(namedSeat(row))
  const self = seatMember(seat)
  return Boolean(named && self && named !== self)
}

// One row -> the skip class, or null when nothing here says "skip". The caller decides which
// states are pickable before calling this; a row in a non-pickable state is not this
// module's business. Seat pinning is separate: skipReason stays seat-agnostic.
function skipReason(row) {
  if (!row || typeof row !== 'object') return null
  if (String(row.state || '') === 'waiting') return 'state_waiting'
  if (marked(row)) return 'not_dispatchable'
  if (hasWait(row.waiting_on)) return 'waiting_on'
  return null
}

module.exports = { NO_DISPATCH_TAGS, notDispatchable: marked, hasWait, namedSeat, pinnedToOtherSeat, skipReason }