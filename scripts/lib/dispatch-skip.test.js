'use strict'
// dispatch-skip.test.js — the ONE "must not be auto-dispatched" predicate both dispatch
// entries read (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA).
//
// Negative controls (each asserted below, and shown red by mutating the module):
//   NC1  state=waiting alone must skip. Mutate the state check away -> row is pickable.
//   NC2  a non-empty typed wait must skip. Mutate hasWait to always false -> pickable.
//   NC3  the 不可派 marker must skip. Mutate notDispatchable to always false -> pickable.
//   NC4  an EMPTIED wait ({} / null / "") must NOT skip: the retired String() shape read
//        String({}) as "[object Object]" and stranded every requeued ticket.
//   NC5  the escalation wait is matched on the WHOLE token: a wait that merely contains the
//        phrase must not be read as the repair-loop stop.
const assert = require('node:assert')
const test = require('node:test')
const {
  NO_DISPATCH_TAGS, ESCALATION_WAIT_KIND, escalationWait, isEscalationWait,
  hasWait, notDispatchable, skipReason, pinnedToOtherSeat,
  occupiesSlot, mayReacquireImplement,
} = require('./dispatch-skip.js')

const row = (over) => ({ task_id: '01AAAAAAAAAAAAAAAAAAAAAAAA', state: 'open', ...over })

test('a waiting ticket is skipped on its own state', () => {
  assert.equal(skipReason(row({ state: 'waiting' })), 'state_waiting')
})

test('a non-empty typed wait is skipped', () => {
  // fleet stores waiting_on as an object with kind/target/raw/id.
  assert.equal(skipReason(row({ waiting_on: { kind: 'task', target: '01BBBBBBBBBBBBBBBBBBBBBBBB' } })), 'waiting_on')
  assert.equal(skipReason(row({ waiting_on: 'external:ci-run' })), 'waiting_on')
})

test('an emptied wait is NOT a wait (NC4: the retired String() shape stranded requeued tickets)', () => {
  for (const waiting of [null, undefined, {}, { kind: '', target: '', raw: '', id: '' }, '', '   ']) {
    assert.equal(skipReason(row({ waiting_on: waiting })), null,
      `emptied wait ${JSON.stringify(waiting)} must stay pickable`)
    assert.equal(hasWait(waiting), false)
  }
})

test('the 不可派 marker skips a ticket with no implementation content', () => {
  for (const tag of NO_DISPATCH_TAGS) {
    assert.equal(skipReason(row({ title: `長期用量收件 ${tag}` })), 'not_dispatchable', `tag ${tag}`)
  }
  // Case-insensitive and order-independent: the tag sits inside the title, not on it.
  assert.equal(skipReason(row({ title: 'NO_DISPATCH: usage collector' })), 'not_dispatchable')
  assert.equal(notDispatchable(row({ title: '不可派工' })), true)
})

test('an explicit not_dispatchable field skips without a title tag', () => {
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: true })), 'not_dispatchable')
  assert.equal(skipReason(row({ title: 'plain', no_dispatch: 'long-running' })), 'not_dispatchable')
  // A false/blank field is not a marker: only the title tag decides.
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: false })), null)
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: '' })), null)
})

test('state_waiting wins over the others, and a plain open ticket is pickable', () => {
  // Both parked and marked: the state is the stronger statement, so it is the one reported.
  assert.equal(skipReason(row({ state: 'waiting', title: '不可派', waiting_on: { kind: 'task' } })), 'state_waiting')
  // A marked ticket that ALSO waits is reported by the marker, not the wait: the marker is the
  // explicit statement from whoever opened the ticket.
  assert.equal(skipReason(row({ title: '不可派', waiting_on: { kind: 'task' } })), 'not_dispatchable')
  assert.equal(skipReason(row({ title: '實作一張單' })), null)
  assert.equal(skipReason(row({})), null)
  assert.equal(skipReason(null), null)
  assert.equal(skipReason('not a row'), null)
})

test('an array wait is a wait only when it carries entries', () => {
  assert.equal(hasWait([]), false)
  assert.equal(hasWait(['external:ci']), true)
})

test('a ticket named to another seat is pinned_to_other_seat; this seat or unnamed is not', () => {
  assert.equal(pinnedToOtherSeat(row({ to: 'fleet-glm--claude', assignee: 'fleet-glm--claude', queue: true }), 'alpha'), true)
  assert.equal(pinnedToOtherSeat(row({ to: 'alpha', assignee: 'alpha' }), 'ns/box/alpha'), false)
  assert.equal(pinnedToOtherSeat(row({ title: 'unnamed' }), 'alpha'), false)
  assert.equal(pinnedToOtherSeat(row({ assignee: { member: 'beta' } }), 'alpha'), true)
})

// ---- the escalation wait (plan 2026-12-19-lane-pipe-cutover.md §3, unit u2) ----
// A spent repair loop parks the ticket on this ONE typed wait; both auto entries skip it
// through the shared hasWait() above. These assertions pin the IDENTITY both sides use.
test('the escalation wait is one spelling, written and read the same way', () => {
  assert.equal(ESCALATION_WAIT_KIND, 'needs_review_escalation')
  assert.equal(escalationWait(), ESCALATION_WAIT_KIND)
  // fleet stores waiting_on as an object with kind/target/raw/id; a bare string is also read.
  for (const waiting of [
    ESCALATION_WAIT_KIND,
    { kind: ESCALATION_WAIT_KIND },
    { raw: ESCALATION_WAIT_KIND },
    { kind: ESCALATION_WAIT_KIND, target: '01BBBBBBBBBBBBBBBBBBBBBBBB' },
  ]) {
    assert.equal(isEscalationWait(waiting), true, `${JSON.stringify(waiting)} must read as the escalation stop`)
  }
})

test('an escalation wait reaches skipReason as a plain waiting_on (the shared class)', () => {
  // No new skip class: the escalation stop IS a typed wait, so both entries already refuse it.
  assert.equal(skipReason(row({ waiting_on: { kind: ESCALATION_WAIT_KIND } })), 'waiting_on')
  assert.equal(skipReason(row({ state: 'waiting', waiting_on: { kind: ESCALATION_WAIT_KIND } })), 'state_waiting')
})

// ---- restart occupancy (plan 2026-12-19-lane-pipe-cutover.md §4, unit u3) ----
test('a committed tip, live child, blocked row, or unsettled completion occupies a slot', () => {
  assert.equal(occupiesSlot({ committedTip: true }), true)
  assert.equal(occupiesSlot({ liveChild: true }), true)
  assert.equal(occupiesSlot({ blocked: true }), true)
  assert.equal(occupiesSlot({ unsettled: true }), true)
  assert.equal(occupiesSlot({ unreconciledRun: true }), true)
  assert.equal(occupiesSlot({ unreconciledRun: true, reconciled: true }), false)
  assert.equal(occupiesSlot({}), false)
  assert.equal(occupiesSlot(null), false)
})

test('implement re-acquire is allowed only for a dead attempt with no tip and no live child', () => {
  assert.equal(mayReacquireImplement({ deadAttempt: true }), true)
  assert.equal(mayReacquireImplement({ deadAttempt: true, committedTip: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: true, liveChild: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: true, blocked: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: false }), false)
})

test('NC5: a wait that only CONTAINS the escalation phrase is not the escalation stop', () => {
  // Substring matching would read a different wait as "the repair loop is spent".
  for (const waiting of ['needs_review_escalation_pending', 'not_needs_review_escalation', 'escalation']) {
    assert.equal(isEscalationWait(waiting), false, `${JSON.stringify(waiting)} must not match`)
    assert.equal(hasWait(waiting), true, `a non-empty wait is still a wait`)
  }
  // An emptied wait is neither the stop nor a wait.
  assert.equal(isEscalationWait(null), false)
  assert.equal(isEscalationWait({}), false)
  assert.equal(isEscalationWait(''), false)
})