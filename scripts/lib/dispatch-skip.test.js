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
const assert = require('node:assert')
const test = require('node:test')
const { NO_DISPATCH_TAGS, hasWait, notDispatchable, skipReason, pinnedToOtherSeat } = require('./dispatch-skip.js')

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