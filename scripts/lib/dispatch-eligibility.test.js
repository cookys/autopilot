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

const CTX = { refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: Date.parse('2026-12-22T00:00:00Z'), manual: true } // manual: legacy rows predate refill_ok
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

// ---- auto-refill opt-in (01MAF6JC0RNHA6TMDY6MF16KK9) ----------------------------------------------
const ID_ROW = '01AAAAAAAAAAAAAAAAAAAAAAAA'
const OPTIN_CTX = { refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: Date.parse('2026-12-22T00:00:00Z'),
  optin: { list: new Map([[ID_ROW, 'no']]), show: () => ({ body: 'ok' }) },
  approvals: () => ({ status: 'ok', approvals: [] }) }

test('opt-in: refill_ok true passes, false / null / absent / string do not', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), OPTIN_CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: false }), OPTIN_CTX).reason, 'no_refill_optin')
  assert.equal(eligibilityVerdict(row({ refill_ok: null }), OPTIN_CTX).reason, 'no_refill_optin')
  assert.equal(eligibilityVerdict(row({}), OPTIN_CTX).reason, 'no_refill_optin')
  assert.equal(eligibilityVerdict(row({ refill_ok: 'true' }), OPTIN_CTX).reason, 'no_refill_optin')
})

test('opt-in: false beats a list yes; null + list yes passes; null + list no / missing does not', () => {
  const yes = { ...OPTIN_CTX, optin: { list: new Map([[ID_ROW, 'yes']]), show: () => ({ body: 'ok' }) } }
  assert.equal(eligibilityVerdict(row({ refill_ok: false }), yes).reason, 'no_refill_optin')
  assert.equal(eligibilityVerdict(row({ refill_ok: null }), yes).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: null }), OPTIN_CTX).reason, 'no_refill_optin')
  const absent = { ...OPTIN_CTX, optin: { list: new Map(), show: () => null } }
  assert.equal(eligibilityVerdict(row({ refill_ok: null }), absent).reason, 'no_refill_optin')
})

test('opt-in: a row missing the field is unmarked even when task show carries true (no show/approvals calls)', () => {
  let shows = 0
  let approvals = 0
  const ctx = {
    ...OPTIN_CTX,
    optin: { list: new Map(), show: () => { shows++; return { ...row({}), refill_ok: true } } },
    approvals: () => { approvals++; return { status: 'ok', approvals: [] } },
  }
  assert.equal(eligibilityVerdict(row({}), ctx).reason, 'no_refill_optin')
  assert.equal(shows, 0, 'unmarked rows never call task show to look for a mark')
  assert.equal(approvals, 0, 'unmarked rows never call approvals')
  // A marked row still reads the body through show for the live_service check.
  let bodyShows = 0
  const marked = {
    ...OPTIN_CTX,
    optin: { list: new Map(), show: () => { bodyShows++; return { ...row({}), refill_ok: true, body: 'ok' } } },
  }
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), marked).ok, true)
  assert.equal(bodyShows, 1, 'marked row reads its body once for the live_service check')
})

test('opt-in runs after every other class and only when opted in', () => {
  assert.equal(eligibilityVerdict(row({ state: 'waiting', refill_ok: false }), OPTIN_CTX).reason, 'state_waiting')
  assert.equal(eligibilityVerdict(row({ size: 'L', refill_ok: false }), OPTIN_CTX).reason, 'size_requires_plan')
})

test('marked row with no body whose show is unreadable refuses show_unreadable', () => {
  for (const bad of [null, undefined, 'not-an-object', 42, true, [], () => { throw new Error('boom') }]) {
    const show = typeof bad === 'function' ? bad : () => bad
    const ctx = { ...OPTIN_CTX, optin: { list: new Map(), show }, approvals: () => ({ status: 'ok', approvals: [] }) }
    assert.equal(eligibilityVerdict(row({ refill_ok: true }), ctx).reason, 'show_unreadable')
  }
  // A body already on the queue row needs no show, and a readable object is merged.
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: 'ok' }), OPTIN_CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: 'ok' }) } }).ok, true)
})

test('marked row with body/done_when/doneWhen still reads task show; unreadable show refuses', () => {
  for (const field of ['body', 'done_when', 'doneWhen']) {
    let shows = 0
    const ctx = {
      ...OPTIN_CTX,
      optin: { list: new Map(), show: () => { shows++; return null } },
      approvals: () => ({ status: 'ok', approvals: [] }),
    }
    const r = row({ refill_ok: true, [field]: 'ok' })
    assert.equal(eligibilityVerdict(r, ctx).reason, 'show_unreadable')
    assert.equal(shows, 1, `show runs once for a marked row carrying ${field}`)
    const bad = { ...ctx, optin: { list: new Map(), show: () => 'not-an-object' } }
    assert.equal(eligibilityVerdict(r, bad).reason, 'show_unreadable')
  }
})

test('approvals: unreadable read does not refuse (01MATKAC9X5G9PBB9PMWDXQ44C); approval is not a skip', () => {
  const base = { ...OPTIN_CTX, optin: { list: new Map([[ID_ROW, 'yes']]), show: () => ({ ...row({}), refill_ok: true }) } }
  assert.equal(eligibilityVerdict(row({}), { ...base, approvals: () => ({ status: 'ok', approvals: [{ by: 'pm' }] }) }).ok, true, 'a go approval is not a skip')
  assert.equal(eligibilityVerdict(row({}), { ...base, approvals: () => ({ status: 'unreadable' }) }).ok, true, 'unreadable approvals must not block an eligible ticket')
  assert.equal(eligibilityVerdict(row({}), { ...base, approvals: () => ({ status: 'ok', approvals: [] }) }).ok, true)
})

test('live_service: title/body/done_when keyword refuses even when opted in; never admits', () => {
  const ctx = { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: 'ok' }) } }
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '重啟後讀回' }), ctx).reason, 'live_service')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '先換金鑰再部署' }), ctx).reason, 'live_service', '金鑰 is a live_service keyword')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, title: '輪換憑證' }), ctx).reason, 'live_service', '憑證 is a live_service keyword')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, title: 'root 設定' }), ctx).reason, 'live_service')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, done_when: '線上寫入完成' }), ctx).reason, 'live_service')
  assert.equal(eligibilityVerdict(row({ refill_ok: false, body: '重啟' }), ctx).reason, 'no_refill_optin', 'opt-in is checked before live_service')
})

test('live_service checks the queue row and task show separately (empty row field cannot hide show body)', () => {
  const ctx = { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: '需要重啟線上服務' }) } }
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '' }), ctx).reason, 'live_service')
})

test('manual bypasses opt-in, approvals and live_service', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: false, body: '重啟' }),
    { ...CTX, manual: true, approvals: () => ({ status: 'ok', approvals: [{ by: 'pm' }] }) }).ok, true)
})
