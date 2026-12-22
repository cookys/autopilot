'use strict'
// dispatch-eligibility.test.js — the ONE pickability verdict the three refill entries
// read (dispatch-refill.sh --target round, classic PICK, refill-sweep.sh seat_queue_rows).
// The order is the contract: a row matching several classes is named by the FIRST class
// that applies, and every entry prints / records that same reason. Mutating the order in
// the module makes these assertions red (e.g. checking the marker before `waiting` names
// a parked marked ticket not_dispatchable, not state_waiting).
const assert = require('node:assert')
const test = require('node:test')
const { eligibilityVerdict, formatSkipLine } = require('./dispatch-eligibility.js')

const CTX = { refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: Date.parse('2026-12-22T00:00:00Z') }
const row = (over) => ({ task_id: '01AAAAAAAAAAAAAAAAAAAAAAAA', state: 'open', priority: 'P2', title: 'plain', created_at: '2026-12-20T00:00:00Z', requester: 'someone--else', ...over })

test('a plain open or queued ticket is pickable', () => {
  assert.deepEqual(eligibilityVerdict(row({}), CTX), { ok: true })
  assert.deepEqual(eligibilityVerdict(row({ state: 'queued' }), CTX), { ok: true })
  assert.equal(eligibilityVerdict(null, CTX).ok, true)
})

test('state_waiting wins over every later class', () => {
  const v = eligibilityVerdict(row({ state: 'waiting', title: '長期用量收件 不可派', waiting_on: { kind: 'task' } }), CTX)
  assert.deepEqual(v, { ok: false, reason: 'state_waiting' })
})

test('a non-pickable state is named with its state, before the marker', () => {
  const v = eligibilityVerdict(row({ state: 'accepted', title: '不可派', waiting_on: 'dependency' }), CTX)
  assert.deepEqual(v, { ok: false, reason: 'state_not_pickable', state: 'accepted' })
})

test('the 不可派 marker beats the typed wait (both, for open and queued rows)', () => {
  assert.equal(eligibilityVerdict(row({ title: '長期用量收件 不可派', waiting_on: { kind: 'task' } }), CTX).reason, 'not_dispatchable')
  assert.equal(eligibilityVerdict(row({ state: 'queued', title: '不可派' }), CTX).reason, 'not_dispatchable')
})

test('a typed wait blocks open rows but not queued rows (requeue cleared it)', () => {
  assert.equal(eligibilityVerdict(row({ waiting_on: { kind: 'task', target: '01BBBBBBBBBBBBBBBBBBBBBBBB' } }), CTX).reason, 'waiting_on')
  assert.equal(eligibilityVerdict(row({ state: 'queued', waiting_on: { kind: 'task' } }), CTX).ok, true)
  // An EMPTIED wait object is not a wait.
  assert.equal(eligibilityVerdict(row({ waiting_on: {} }), CTX).ok, true)
})

test('a claimed queued ticket is named queue_claimed, before the seat pin', () => {
  const v = eligibilityVerdict(row({ state: 'queued', queue_claimed: true, to: 'other--seat' }), CTX)
  assert.equal(v.reason, 'queue_claimed')
})

test('a ticket named to another seat is pinned_to_other_seat, before the title classes', () => {
  assert.equal(eligibilityVerdict(row({ to: 'other--seat', title: 'Escalation: template' }), CTX).reason, 'pinned_to_other_seat')
  assert.equal(eligibilityVerdict(row({ to: 'alpha' }), CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ title: 'unnamed' }), CTX).ok, true)
})

test('title and history classes come in order: no_title, escalation, wait_expired, last_fail', () => {
  assert.equal(eligibilityVerdict(row({ title: '' }), CTX).reason, 'no_title')
  assert.equal(eligibilityVerdict(row({ title: '-- bad' }), CTX).reason, 'no_title')
  assert.equal(eligibilityVerdict(row({ title: 'Escalation: template', wait_opened_at_ms: 1 }), CTX).reason, 'escalation_template')
  assert.equal(eligibilityVerdict(row({ wait_opened_at_ms: 1, comments: [{ text: '[fail: engine]' }] }), CTX).reason, 'wait_expired')
  assert.equal(eligibilityVerdict(row({ comments: [{ text: '[fail: engine]' }] }), CTX).reason, 'last_fail')
})

test('the pick skips run last: L/XL size_requires_plan, then self_opened_recent', () => {
  const v = eligibilityVerdict(row({ size: 'L' }), CTX)
  assert.equal(v.reason, 'size_requires_plan')
  assert.equal(v.size, 'L')
  const self = eligibilityVerdict(row({ requester: 'alpha', created_at: '2026-12-21T23:30:00Z' }), CTX)
  assert.equal(self.reason, 'self_opened_recent')
  assert.equal(self.ageMin, 30)
  // An L ticket opened recently by this seat is named by the size, not the window.
  assert.equal(eligibilityVerdict(row({ size: 'L', requester: 'alpha', created_at: '2026-12-21T23:30:00Z' }), CTX).reason, 'size_requires_plan')
  assert.equal(eligibilityVerdict(row({ size: 'S' }), CTX).ok, true)
})

test('formatSkipLine renders the round stderr vocabulary from one verdict', () => {
  assert.equal(formatSkipLine('01A', { ok: false, reason: 'waiting_on' }), 'refill: skip task=01A reason=waiting_on')
  assert.equal(formatSkipLine('01A', { ok: false, reason: 'state_not_pickable', state: 'accepted' }),
    'refill: skip task=01A reason=state_not_pickable state=accepted')
  assert.equal(formatSkipLine('01A', { ok: false, reason: 'size_requires_plan', size: 'XL' }),
    'refill: skip task=01A reason=size_requires_plan size=XL')
  assert.equal(formatSkipLine('01A', { ok: false, reason: 'self_opened_recent', ageMin: 59 }),
    'refill: skip task=01A reason=self_opened_recent age_min=59')
  assert.equal(formatSkipLine('01A', { ok: true }), '')
})
