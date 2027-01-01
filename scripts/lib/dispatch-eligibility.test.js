'use strict'
// dispatch-eligibility.test.js — the ONE pickability verdict the three refill entries
// read (dispatch-refill.sh --target round, classic PICK, refill-sweep.sh seat_queue_rows).
// The order is the contract: a row matching several classes is named by the FIRST class
// that applies, and every entry prints / records that same reason. Mutating the order in
// the module makes these assertions red (e.g. checking the marker before `waiting` names
// a parked marked ticket not_dispatchable, not state_waiting).
const assert = require('node:assert')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { eligibilityVerdict, formatSkipLine } = require('./dispatch-eligibility.js')

// The unmarked auto-open scope resolves the seat repo from ctx.repoRoot through
// dispatch-config's resolveRepo: a directory whose name is the repo (no origin remote,
// no AUTOPILOT_REPO in the empty env object) resolves to its basename — no git, no network.
const seatRepoDirs = new Map()
const seatRepoRoots = new Set()
const seatRepoDir = (name) => {
  if (!seatRepoDirs.has(name)) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-repo-'))
    seatRepoRoots.add(root)
    fs.mkdirSync(path.join(root, name))
    seatRepoDirs.set(name, path.join(root, name))
  }
  return seatRepoDirs.get(name)
}
const { after } = require('node:test')
after(() => { for (const root of seatRepoRoots) fs.rmSync(root, { recursive: true, force: true }) })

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
  assert.equal(eligibilityVerdict(row({ state: 'queued', wait_opened_at_ms: 1, waiting_on: 'task:01AAAAAAAAAAAAAAAAAAAAAAAA', comments: [{ text: '[fail: engine]' }] }), CTX).reason, 'wait_expired')
  // A historical wait stamp with the wait resolved (waiting_on empty) is not an
  // active wait: the row stays pickable instead of being excluded forever.
  assert.equal(eligibilityVerdict(row({ wait_opened_at_ms: 1, waiting_on: null }), CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ state: 'queued', wait_opened_at_ms: 1, waiting_on: null }), CTX).ok, true)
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
  // Unmarked + unreadable show: the default cannot be verified.
  assert.equal(eligibilityVerdict(row({ refill_ok: null }), absent).reason, 'show_unreadable')
})

test('opt-in: a row missing the field is unmarked even when task show carries true (show is for the default, not the mark)', () => {
  let shows = 0
  let approvals = 0
  const ctx = {
    ...OPTIN_CTX,
    repoRoot: seatRepoDir('autopilot'),
    optin: { list: new Map(), show: () => { shows++; return { ...row({}), refill_ok: true } } },
    approvals: () => { approvals++; return { status: 'ok', approvals: [] } },
  }
  // Default-on: show carrying true is not a mark, but unmarked passes.
  assert.equal(eligibilityVerdict(row({ size: 'S' }), ctx).ok, true)
  assert.equal(shows, 1, 'unmarked row reads show once')
  assert.equal(approvals, 1)
  // A marked row still reads its body through show for the live_service check.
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
  assert.deepEqual(eligibilityVerdict(row({ refill_ok: true, done_when: ['重啟線上服務後讀回'] }), ctx), { ok: false, reason: 'live_service' }, 'array done_when keyword refuses (ok:false)')
  assert.deepEqual(eligibilityVerdict(row({ refill_ok: true, done_when: [{ text: '重啟線上服務後讀回' }] }), ctx), { ok: false, reason: 'live_service' }, 'array of {text} done_when refuses (ok:false)')
  assert.equal(eligibilityVerdict(row({ refill_ok: false, body: '重啟' }), ctx).reason, 'no_refill_optin', 'opt-in is checked before live_service')
})

test('live_service checks the queue row and task show separately (empty row field cannot hide show body)', () => {
  const ctx = { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: '需要重啟線上服務' }) } }
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '' }), ctx).reason, 'live_service')
})

// ---- the three human-only kinds (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) --------------------------------
// Recognised by the SAME non-auto-dispatch judgment as live_service (one call, no second
// check), and the reason names WHICH class matched. Each class has one hit and one
// similar-but-pickable control.
const HUMAN_CTX = { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: 'ok' }) } }

test('human_only: the three classes refuse and each names itself on detail', () => {
  const clock = eligibilityVerdict(row({ refill_ok: true, body: '把顯示卡時脈降回預設' }), HUMAN_CTX)
  assert.equal(clock.reason, 'human_only')
  assert.equal(clock.detail, 'display_or_clock')
  const del = eligibilityVerdict(row({ refill_ok: true, body: '合併後刪分支並收工作樹' }), HUMAN_CTX)
  assert.equal(del.reason, 'human_only')
  assert.equal(del.detail, 'branch_or_worktree_delete')
  const off = eligibilityVerdict(row({ refill_ok: true, title: 'hetero offload 派工失敗重試' }), HUMAN_CTX)
  assert.equal(off.reason, 'human_only')
  assert.equal(off.detail, 'hetero_offload_title')
})

test('human_only: the similar-but-pickable controls stay eligible', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: true, title: '修時脈顯示的錯字' }), HUMAN_CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '讀回分支是否存在後寫回' }), HUMAN_CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: true, title: '修 hetero offload 標題的錯字' }), HUMAN_CTX).ok, true)
})

test('human_only: live_service still wins, and an empty row field cannot hide the show body', () => {
  const ctx = { ...OPTIN_CTX, optin: { list: new Map(), show: () => ({ body: '改顯示卡時脈' }) } }
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '' }), ctx).reason, 'human_only')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '重啟後改顯示卡時脈' }), ctx).reason, 'live_service')
})

test('formatSkipLine names the human-only kind', () => {
  assert.equal(formatSkipLine('01A', { ok: false, reason: 'human_only', detail: 'display_or_clock' }),
    'refill: skip task=01A reason=human_only kind=display_or_clock')
})

test('manual bypasses opt-in, approvals and live_service', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: false, body: '重啟' }),
    { ...CTX, manual: true, approvals: () => ({ status: 'ok', approvals: [{ by: 'pm' }] }) }).ok, true)
})

// ---- unmarked default (PM 2026-12-28) ------------------------------------------------
const CMD_SHOW = { body: 'ok', done_when_items: [{ text: 'cmd git log -1 --format=%s =~ feature' }] }
// The ctx carries the production repo root: the seat this verdict ran on, so an UNMARKED
// row's auto-open scope can resolve a seat repo (see the seatRepoDir helper above).
const defCtx = (show, extra = {}) => ({
  ...OPTIN_CTX,
  repoRoot: seatRepoDir('autopilot'),
  optin: { list: new Map(), listStatus: 'missing', show: () => show },
  approvals: () => ({ status: 'ok', approvals: [] }),
  ...extra,
})

test('default 1: explicit false / list no refuse even with a cmd done_when', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: false }), defCtx(CMD_SHOW)).reason, 'no_refill_optin')
  const noList = defCtx(CMD_SHOW, { optin: { list: new Map([[ID_ROW, 'no']]), listStatus: 'ok', show: () => CMD_SHOW } })
  assert.equal(eligibilityVerdict(row({}), noList).reason, 'no_refill_optin')
})

test('default 2: explicit true / list yes still pass without a cmd done_when', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), defCtx({ body: 'ok' })).ok, true)
  const yes = defCtx({ body: 'ok' }, { optin: { list: new Map([[ID_ROW, 'yes']]), listStatus: 'ok', show: () => ({ body: 'ok' }) } })
  assert.equal(eligibilityVerdict(row({}), yes).ok, true)
})

test('default 3 (default-on): unmarked passes without cmd done_when; only explicit 不要自動開 refuses', () => {
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx(CMD_SHOW)).ok, true)
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx({ body: 'ok', done_when_items: [{ text: 'readback by hand' }] })).ok, true)
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx({ ...CMD_SHOW, body: '不要自動開' })).reason, 'no_refill_optin')
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx({ ...CMD_SHOW, body: '重啟線上服務' })).reason, 'live_service')
  assert.equal(eligibilityVerdict(row({ state: 'blocked' }), defCtx(CMD_SHOW)).reason, 'state_not_pickable')
})

test('successful verdict carries the queue-row mark for the final gate', () => {
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx(CMD_SHOW)).mark, 'unmarked')
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), defCtx(CMD_SHOW)).mark, 'in')
})

test('default 4: non-boolean weird values never default in', () => {
  for (const v of ['true', 1, { x: true }]) {
    assert.equal(eligibilityVerdict(row({ refill_ok: v }), defCtx(CMD_SHOW)).reason, 'no_refill_optin')
  }
})

test('default 5: unreadable / bad_format list still suppresses an unmarked row (fail closed)', () => {
  // The list may hide an explicit `no` entry; a readable/missing list cannot.
  for (const st of ['unreadable', 'bad_format']) {
    const ctx = { ...OPTIN_CTX, optin: { list: new Map(), listStatus: st, show: () => CMD_SHOW },
      approvals: () => ({ status: 'ok', approvals: [] }) }
    const v = eligibilityVerdict(row({}), ctx)
    assert.equal(v.ok, false, st)
    assert.equal(v.detail, 'refill_ok_unmarked', st)
  }
})

test('no_refill_optin carries the diagnosis on detail (01MATKAC9X5G9PBB9PMWDXQ44C)', () => {
  // out: an explicit false is a no
  assert.equal(eligibilityVerdict(row({ refill_ok: false }), OPTIN_CTX).detail, 'refill_ok_false')
  // weird: a non-boolean is not a no, but it is not a yes either
  assert.equal(eligibilityVerdict(row({ refill_ok: 'true' }), OPTIN_CTX).detail, 'refill_ok_non_boolean')
  assert.equal(eligibilityVerdict(row({ refill_ok: 1 }), OPTIN_CTX).detail, 'refill_ok_non_boolean')
  // unmarked + explicit deny text
  assert.equal(eligibilityVerdict(row({}), defCtx({ body: '不要自動開' })).detail, 'auto_open_denied')
  // unmarked: no show provider, so the default cannot be verified
  assert.equal(eligibilityVerdict(row({}), { ...OPTIN_CTX, optin: { list: new Map() } }).detail, 'refill_ok_unmarked')
  // no opt-in context at all: fail closed, named as unavailable
  assert.equal(eligibilityVerdict(row({}), { refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: Date.parse('2026-12-22T00:00:00Z') }).detail, 'refill_optin_unavailable')
  // the reason name is unchanged — the sweep reasons list relies on it
  assert.equal(eligibilityVerdict(row({ refill_ok: false }), OPTIN_CTX).reason, 'no_refill_optin')
})

// ---- the unmarked-only auto-open scope (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C) ------------------
// A mark ('in') never enters the scope; an UNMARKED row does, judged after every class above:
// the five unmarked categories ride the existing human_only (detail = the kind), the size and
// repo refusals ride no_refill_optin with their own detail.

test('unmarked scope: size M or a missing size refuses as unmarked_size', () => {
  const ctx = defCtx({ body: 'ok' })
  assert.deepEqual(eligibilityVerdict(row({ size: 'M' }), ctx), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_size' })
  assert.deepEqual(eligibilityVerdict(row({ title: '分支衛生：逐項合併、接手或封存' }), ctx), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_size' })
  assert.equal(eligibilityVerdict(row({ size: 'XS' }), ctx).ok, true)
  assert.equal(eligibilityVerdict(row({ size: 'S' }), ctx).ok, true)
})

test('unmarked scope: the five categories ride human_only with their kind', () => {
  const ctx = defCtx({ body: 'ok' })
  const cases = [
    ['guard_change', { title: '加一道 read-guard 規則', size: 'S' }],
    ['operator_or_pm_ruling', { title: 'ok', size: 'S', body: '要操作員判斷後才動' }],
    ['permission_or_consent', { title: '持鎖席可同意准換信差', size: 'S' }],
    ['token_or_login', { title: '信差自動換帳號：權杖登入的席要走重開流程', size: 'S' }],
    ['data_delete', { title: 'ok', size: 'S', body: '附件列出的 23 件從待辦移除' }],
  ]
  for (const [kind, over] of cases) {
    const v = eligibilityVerdict(row(over), ctx)
    assert.equal(v.reason, 'human_only', kind)
    assert.equal(v.detail, kind, kind)
  }
  // Mentions and text fixes are not requests: the can-open samples stay open.
  for (const over of [
    { title: '重開席位：能不能開要在停舊行程之前查完', size: 'S', body: '登記不符、帳號不對、額度等\nrestart、switch-pool、revive 都走同一套檢查' },
    { title: 'hook 召回期限那題在忙的主機會假紅', size: 'S', body: 'PM 裁定第 1 項\n把產品的期限那行拿掉會紅\n正式 hook 沒有證據會卡' },
    { title: '修守門文件的錯字', size: 'S' },
    { title: '補測試守門題的文案', size: 'S' },
  ]) {
    assert.equal(eligibilityVerdict(row(over), ctx).ok, true, over.title)
  }
})

test('unmarked scope: the ticket repo markers win over the seat repo, and all must be open', () => {
  // own markers: project / repo field, whole-line `repo: <name>`, [repo:<name>] tag
  assert.deepEqual(eligibilityVerdict(row({ size: 'S', repo: 'hangar' }), defCtx({ body: 'ok' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  assert.deepEqual(eligibilityVerdict(row({ size: 'S', project: 'hangar' }), defCtx({ body: 'ok' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  assert.deepEqual(eligibilityVerdict(row({ size: 'S', body: 'repo: hangar' }), defCtx({ body: 'ok' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  assert.deepEqual(eligibilityVerdict(row({ size: 'S', title: '[repo:hangar] 收尾' }), defCtx({ body: 'ok' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  assert.deepEqual(eligibilityVerdict(row({ size: 'S', body: '做 [repo:hangar] 的檢查' }), defCtx({ body: 'ok' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  // an open own marker passes even on a closed seat
  assert.equal(eligibilityVerdict(row({ size: 'S', title: '[repo:fleet] 收尾' }), defCtx({ body: 'ok' })).ok, true)
  assert.equal(eligibilityVerdict(row({ size: 'S', project: 'fleet' }), defCtx({ body: 'ok' })).ok, true)
  // no marker at all: the seat repo decides — hangar refuses, fleet opens, empty refuses
  assert.deepEqual(eligibilityVerdict(row({ size: 'S' }), defCtx({ body: 'ok' }, { repoRoot: seatRepoDir('hangar') })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
  assert.equal(eligibilityVerdict(row({ size: 'S' }), defCtx({ body: 'ok' }, { repoRoot: seatRepoDir('fleet') })).ok, true)
  assert.deepEqual(eligibilityVerdict(row({ size: 'S' }), defCtx({ body: 'ok' }, { repoRoot: '' })), { ok: false, reason: 'no_refill_optin', detail: 'unmarked_repo' })
})

test('unmarked scope: progress the seat wrote means the work is under way', () => {
  const ctx = defCtx({ body: 'ok' })
  const refused = { ok: false, reason: 'no_refill_optin', detail: 'unmarked_seat_progress' }
  for (const progress of [
    '兩件已補完，提交 abc1234 已驗，送審中\n[stage:explore/auto]',
    '[stage:build] 第一版已寫完',
    '[live_by: 2027-01-07] 改寫中',
  ]) {
    assert.deepEqual(eligibilityVerdict(row({ size: 'S', progress }), ctx), refused, progress)
    assert.deepEqual(eligibilityVerdict(row({ size: 'S' }), defCtx({ body: 'ok', progress })), refused, `show: ${progress}`)
    assert.equal(eligibilityVerdict(row({ size: 'S', refill_ok: true, progress }), ctx).ok, true, `marked: ${progress}`)
  }
  for (const progress of [
    null,
    '',
    '[auto] merged abc1234 into origin/develop\nrepo: fleet\nref: refs/remotes/origin/develop\ncommitted: 1798729200',
    '[waiting] waiting_on: task:01AAAAAAAAAAAAAAAAAAAAAAAA\n[stage:explore/auto]',
    '[waiting_on cleared: task:01AAAAAAAAAAAAAAAAAAAAAAAA done]',
    '[requeue] [running-truth] No live child or watch and no progress in 360 minutes',
    '[dispatch:implementer] run-1 committed sha=abc1234\n[stage:explore/auto]',
    'acknowledged',
  ]) {
    assert.equal(eligibilityVerdict(row({ size: 'S', progress }), ctx).ok, true, String(progress))
  }
})

test('unmarked scope: a marked (in) ticket never enters the scope', () => {
  const ctx = defCtx({ body: 'ok' }, { repoRoot: seatRepoDir('hangar') })
  assert.equal(eligibilityVerdict(row({ refill_ok: true, size: 'M' }), ctx).ok, true, 'the same M ticket with refill_ok true opens as before')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, body: '附件列出的 23 件從待辦移除' }), ctx).ok, true, 'a marked data_delete-text ticket opens as before')
  assert.equal(eligibilityVerdict(row({ refill_ok: true, repo: 'hangar' }), ctx).ok, true, 'a marked ticket keeps its own repo marker inert')
})

test('show details refuse explicit denials and invalid task shells for every mark', () => {
  const { normalizeShowRow } = require('./refill-optin.js')
  const cases = [
    [true, { task: { body: '不要自動開' } }, 'no_refill_optin', 'auto_open_denied'],
    [true, { refill_ok: false, task: { body: 'ok' } }, 'no_refill_optin', 'refill_ok_false'],
    [undefined, { refill_ok: false, task: { body: 'ok' } }, 'no_refill_optin', 'refill_ok_false'],
    [true, { title: '不要自動開', task: { body: 'ok' } }, 'no_refill_optin', 'auto_open_denied'],
    [true, { task: {}, title: 'outer' }, 'show_unreadable'],
    [true, { task: null, title: 'outer' }, 'show_unreadable'],
  ]
  for (const [mark, shown, reason, detail] of cases) {
    const v = eligibilityVerdict(row(mark === undefined ? {} : { refill_ok: mark }), defCtx(null, {
      optin: { list: new Map(), listStatus: 'ok', show: () => normalizeShowRow(shown) },
    }))
    assert.equal(v.reason, reason)
    if (detail) assert.equal(v.detail, detail)
  }
  assert.equal(eligibilityVerdict(row({ refill_ok: true }), defCtx(null, {
    optin: { list: new Map(), listStatus: 'ok', show: () => normalizeShowRow({ task: { body: 'ok' } }) },
  })).ok, true)
})

// ---- flow4 A (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N): the pin is judged by the SAME verdict ----
const { pinnedEligibility, countOptin } = require('./dispatch-eligibility.js')
const PIN_ID = '01AAAAAAAAAAAAAAAAAAAAAAAA'
const pinCtx = (over) => ({ refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: CTX.nowMs, optin: { list: new Map(), listStatus: 'ok' }, ...over })
const shownRow = (over) => ({ task_id: PIN_ID, state: 'open', title: 'plain', body: 'do the thing', waiting_on: null, ...over })

test('ownHeld is the only pin relaxation: task_accepted and running pass, other states do not', () => {
  for (const state of ['task_accepted', 'running']) {
    assert.equal(eligibilityVerdict(row({ state }), CTX).reason, 'state_not_pickable')
    assert.equal(eligibilityVerdict(row({ state }), { ...CTX, ownHeld: true }).ok, true)
    assert.equal(eligibilityVerdict(row({ state, to: 'other--seat' }), { ...CTX, ownHeld: true }).reason, 'pinned_to_other_seat')
    assert.equal(eligibilityVerdict(row({ state, waiting_on: 'task:x' }), { ...CTX, ownHeld: true }).reason, 'waiting_on')
  }
  assert.equal(eligibilityVerdict(row({ state: 'result_reported' }), { ...CTX, ownHeld: true }).reason, 'state_not_pickable')
})

test('pinnedEligibility gives the queue verdict for the same ticket', () => {
  const cases = [
    { title: '長期用量收件 不可派' },
    { title: '刪分支 feat/x' },
    { title: '重啟線上服務' },
    { title: 'Escalation: template' },
    { to: 'other--seat' },
    { size: 'XL' },
    { refill_ok: false },
    {},
  ]
  for (const over of cases) {
    const q = row(over)
    const shown = shownRow(over)
    const scan = eligibilityVerdict(q, pinCtx({ optin: { list: new Map(), listStatus: 'ok', show: () => shown } }))
    const pin = pinnedEligibility(shown, q, pinCtx({}))
    assert.deepEqual([pin.ok, pin.reason, pin.detail], [scan.ok, scan.reason, scan.detail], JSON.stringify(over))
  }
})

test('pinnedEligibility judges the live state and wait from show, the mark from the queue row', () => {
  assert.equal(pinnedEligibility(shownRow({ state: 'result_reported' }), row({}), pinCtx({})).reason, 'state_not_pickable')
  assert.equal(pinnedEligibility(shownRow({ waiting_on: 'task:x' }), row({}), pinCtx({})).reason, 'waiting_on')
  assert.equal(pinnedEligibility(shownRow({ state: 'running', size: 'S' }), row({ state: 'open', size: 'S' }), pinCtx({ repoRoot: seatRepoDir('autopilot') })).ok, true)
  assert.equal(pinnedEligibility(shownRow({ refill_ok: true }), row({ refill_ok: false }), pinCtx({})).reason, 'no_refill_optin')
  // no queue row: the show row is the row and the mark source
  assert.equal(pinnedEligibility(shownRow({ refill_ok: false }), null, pinCtx({})).reason, 'no_refill_optin')
  assert.equal(pinnedEligibility(shownRow({ size: 'S' }), null, pinCtx({ repoRoot: seatRepoDir('autopilot') })).ok, true)
})

test('pinnedEligibility fails closed on unreadable show or queue; manual skips opt-in only', () => {
  assert.equal(pinnedEligibility(null, row({}), pinCtx({})).reason, 'show_unreadable')
  assert.equal(pinnedEligibility({ task: {} }, row({}), pinCtx({})).reason, 'show_unreadable')
  assert.equal(pinnedEligibility(shownRow({ refill_ok: true }), null, pinCtx({ queueUnreadable: true })).reason, 'no_refill_optin')
  assert.equal(pinnedEligibility(shownRow({}), null, pinCtx({ queueUnreadable: true, manual: true })).ok, true)
  assert.equal(pinnedEligibility(shownRow({ title: '重啟' }), row({ title: '重啟' }), pinCtx({ manual: true })).ok, true)
  assert.equal(pinnedEligibility(shownRow({ state: 'waiting' }), row({}), pinCtx({ manual: true })).reason, 'state_waiting')
})

test('pinnedEligibility applies the repeat-failure history (not for manual)', () => {
  const history = ['x', 'x']
  const v = pinnedEligibility(shownRow({}), row({}), pinCtx({ history }))
  assert.deepEqual([v.reason, v.detail], ['stuck_repeat_failure', 'x'])
  assert.equal(pinnedEligibility(shownRow({ size: 'S' }), row({ size: 'S' }), pinCtx({ history: ['x', 'y'], repoRoot: seatRepoDir('autopilot') })).ok, true)
  assert.equal(pinnedEligibility(shownRow({}), row({}), pinCtx({ history, manual: true })).ok, true)
})

test('countOptin counts in+unmarked as marked, out+weird as skipped', () => {
  const rows = [row({ refill_ok: true }), row({}), row({ refill_ok: false }), row({ refill_ok: 'true' }), null, { id: 'short' }]
  assert.deepEqual(countOptin(rows, new Map()), { marked: 2, skipped: 2 })
})

// A pin never starts a waiting ticket, queued or not (the pre-unification pin refused it too).
test('pinned: a queued ticket with a typed wait is refused', () => {
  const shown = { state: 'queued', waiting_on: { raw: 'go:01AAAAAAAAAAAAAAAAAAAAAAAA' }, title: 't', to: '' }
  const v = pinnedEligibility(shown, row({ state: 'queued', waiting_on: 'go:01AAAAAAAAAAAAAAAAAAAAAAAA' }), CTX)
  assert.equal(v.ok, false)
  assert.equal(v.reason, 'waiting_on')
})

// Operator-release waits (go:, card:) are not cleared by being queued: no entry may start them.
test('a queued ticket waiting on go: or card: is refused by all three entries', () => {
  for (const raw of ['go:01AAAAAAAAAAAAAAAAAAAAAAAA', 'card:d-12345678']) {
    for (const waiting_on of [raw, { raw, kind: { kind: raw.split(':')[0] } }]) {
      const r = row({ state: 'queued', waiting_on })
      assert.equal(eligibilityVerdict(r, CTX).reason, 'waiting_on', raw) // scan and --target
      assert.equal(pinnedEligibility({ state: 'queued', waiting_on, title: 't' }, r, CTX).reason, 'waiting_on', raw) // --task
    }
  }
})

test('pinned: a queue wait survives a show row without waiting_on', () => {
  const v = pinnedEligibility(shownRow({ state: 'queued' }), row({ state: 'queued', waiting_on: 'go:01AAAAAAAAAAAAAAAAAAAAAAAA' }), pinCtx({}))
  assert.equal(v.reason, 'waiting_on')
})

test('pinned: a stale queue title cannot hide a restriction on the show row', () => {
  assert.equal(pinnedEligibility(shownRow({ title: 'x 不可派' }), row({ size: 'S' }), pinCtx({ repoRoot: seatRepoDir('autopilot') })).reason, 'not_dispatchable')
  assert.equal(pinnedEligibility(shownRow({ title: 'Escalation: x' }), row({ size: 'S' }), pinCtx({ repoRoot: seatRepoDir('autopilot') })).reason, 'escalation_template')
})

test('parity report: a held-state gap not explained by ownHeld is a difference', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
  const { spawnSync } = require('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'))
  const id = '01AAAAAAAAAAAAAAAAAAAAAAAA'
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([row({ state: 'running', refill_ok: true })]))
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(shownRow({ state: 'waiting' })))
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'refill-entry-parity.js'), '--tasks', path.join(dir, 'tasks.json'), '--shows', dir], { encoding: 'utf8' })
  fs.rmSync(dir, { recursive: true, force: true })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /differences=1/)
})

test('pinned: the show row assignment holds even when the queue row is stale', () => {
  const v = pinnedEligibility(shownRow({ state: 'running', assignee: 'ns/box/beta', size: 'S' }), row({ state: 'running', assignee: 'ns/box/alpha', size: 'S' }), pinCtx({ repoRoot: seatRepoDir('autopilot') }))
  assert.equal(v.reason, 'pinned_to_other_seat')
})

test('parity report: two different refusals are a difference', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
  const { spawnSync } = require('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'))
  const id = '01AAAAAAAAAAAAAAAAAAAAAAAA'
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([row({ state: 'running', title: 'Escalation: x', waiting_on: null, refill_ok: true })]))
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(shownRow({ state: 'running', title: 'Escalation: x', waiting_on: 'task:01BBBBBBBBBBBBBBBBBBBBBBBB' })))
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'refill-entry-parity.js'), '--tasks', path.join(dir, 'tasks.json'), '--shows', dir], { encoding: 'utf8' })
  fs.rmSync(dir, { recursive: true, force: true })
  assert.equal(r.status, 1, r.stdout + r.stderr)
})

test('parity report: saved repeat failures refuse in all three entries', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
  const { spawnSync } = require('node:child_process')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'))
  const id = '01AAAAAAAAAAAAAAAAAAAAAAAA'
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([row({ state: 'open', refill_ok: true })]))
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(shownRow({ state: 'open' })))
  fs.writeFileSync(path.join(dir, 'h.jsonl'), `${JSON.stringify({ task: id, reason: 'x' })}\n`.repeat(2))
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'refill-entry-parity.js'), '--tasks', path.join(dir, 'tasks.json'), '--shows', dir, '--history', path.join(dir, 'h.jsonl')], { encoding: 'utf8' })
  fs.rmSync(dir, { recursive: true, force: true })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  for (const e of ['scan', 'target', 'pinned']) assert.match(r.stdout, new RegExp(`${e}: stuck_repeat_failure=1`))
})

test('pinned: a stale queue field never relaxes what the show row says', () => {
  const stale = [[{ size: 'XL' }, { size: 'S' }], [{ priority: 'P2', title: 'x 不可派' }, { title: 'plain' }]]
  for (const [live, old] of stale) {
    const v = pinnedEligibility(shownRow(live), row(old), pinCtx({}))
    assert.equal(v.ok, false, JSON.stringify(live))
  }
})

// ---- waitDone: a wait on a `task:<id>` whose ticket is already finished does not hold ----
const { waitDone, waitIdle } = require('./dispatch-eligibility.js')
const WAIT_OTHER_ID = '01BBBBBBBBBBBBBBBBBBBBBBBB'

test('waitDone: waiting on a done task is pickable; string and {raw} forms agree', () => {
  const ctx = { ...CTX, waitShow: (q) => (q.task_id === WAIT_OTHER_ID ? { task_id: WAIT_OTHER_ID, state: 'done' } : null) }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), ctx).ok, true)
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: { raw: `task:${WAIT_OTHER_ID}` } }), ctx).ok, true)
  assert.equal(eligibilityVerdict(row({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}` }), ctx).ok, true)
})

test('waitDone: a running, failed, cancelled or unreadable waited ticket keeps the wait', () => {
  for (const state of ['running', 'failed', 'cancelled']) {
    const ctx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state }) }
    assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), ctx).reason, 'state_waiting', state)
    assert.equal(eligibilityVerdict(row({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}` }), ctx).reason, 'waiting_on', state)
  }
  const nullCtx = { ...CTX, waitShow: () => null }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), nullCtx).reason, 'state_waiting')
  const throwCtx = { ...CTX, waitShow: () => { throw new Error('boom') } }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), throwCtx).reason, 'state_waiting')
  assert.equal(eligibilityVerdict(row({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}` }), throwCtx).reason, 'waiting_on')
})

test('waitDone: @merged picks when the waited task has a merge_sha, refuses without one', () => {
  const withSha = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'running', merge_sha: 'abc123' }) }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}@merged` }), withSha).ok, true)
  const noSha = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'running' }) }
  assert.equal(eligibilityVerdict(row({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}@merged` }), noSha).reason, 'waiting_on')
  const emptySha = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'running', merge_sha: '' }) }
  assert.equal(eligibilityVerdict(row({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}@merged` }), emptySha).reason, 'waiting_on')
})

test('waitDone: other wait forms are never treated as done', () => {
  const allDone = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'done' }) }
  for (const w of [`task:${WAIT_OTHER_ID} ;go=X`, 'release:autopilot@abc', 'go:01AAAAAAAAAAAAAAAAAAAAAAAA', 'card:d-12345678', `person:${WAIT_OTHER_ID}`]) {
    assert.equal(waitDone(row({ state: 'waiting', waiting_on: w }), allDone), false, w)
    assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: w }), allDone).reason, 'state_waiting', w)
  }
})

test('waitDone: waiting on itself is refused', () => {
  const ctx = { ...CTX, waitShow: () => ({ task_id: '01AAAAAAAAAAAAAAAAAAAAAAAA', state: 'done' }) }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: 'task:01AAAAAAAAAAAAAAAAAAAAAAAA' }), ctx).reason, 'state_waiting')
})

test('waitDone: a snoozed row keeps its wait until the snooze expires', () => {
  const ctx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'done' }) }
  const future = row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, snoozed_until_ms: CTX.nowMs + 60000 })
  assert.equal(eligibilityVerdict(future, ctx).reason, 'state_waiting')
  const past = row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, snoozed_until_ms: CTX.nowMs - 60000 })
  assert.equal(eligibilityVerdict(past, ctx).ok, true)
})

test('waitDone: the caller row object is not mutated', () => {
  const ctx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'done' }) }
  const r = row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` })
  const before = JSON.parse(JSON.stringify(r))
  assert.equal(eligibilityVerdict(r, ctx).ok, true)
  assert.deepEqual(r, before)
})

test('pinnedEligibility: a waiting row whose waited task is done is pickable with waitShow', () => {
  const shown = shownRow({ task_id: WAIT_OTHER_ID, state: 'done' })
  const ctx = pinCtx({ waitShow: () => shown })
  const q = row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, refill_ok: true })
  assert.equal(pinnedEligibility(shownRow({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, size: 'S' }), null, pinCtx({ waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'done' }), repoRoot: seatRepoDir('autopilot') })).ok, true)
  assert.equal(pinnedEligibility(shownRow({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), q, ctx).ok, true)
  assert.equal(pinnedEligibility(shownRow({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), null, pinCtx({})).reason, 'state_waiting')
  assert.equal(pinnedEligibility(shownRow({ state: 'open', waiting_on: `task:${WAIT_OTHER_ID}` }), null, pinCtx({})).reason, 'waiting_on')
})

test('pinnedEligibility: a stale queue row never relaxes a live snooze or a live waiting state via waitDone', () => {
  let calls = 0
  const ctx = pinCtx({ waitShow: () => { calls++; return { task_id: WAIT_OTHER_ID, state: 'done' } } })
  const stale = row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, snoozed_until_ms: null, refill_ok: true })
  // live show row still snoozed: the queue's stale null snooze must not lift the wait
  const snoozed = shownRow({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}`, snoozed_until_ms: CTX.nowMs + 60000 })
  assert.equal(pinnedEligibility(snoozed, stale, ctx).ok, false)
  // live show row waiting with no typed wait: a stale queue wait on a done task must not relax it
  const bareWaiting = shownRow({ state: 'waiting', waiting_on: null })
  assert.equal(pinnedEligibility(bareWaiting, stale, ctx).reason, 'state_waiting')
  // control: live show agrees and is not snoozed -> pickable, and the waited ticket is read once
  calls = 0
  const ok = pinnedEligibility(shownRow({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), stale, ctx)
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(calls, 1)
})

// ---- waitIdle: a skip names the waited ticket when it is idle, not working ----
test('waitIdle: done is pickable; an open waited ticket is named with its owner; running stays silent', () => {
  const doneCtx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'done', assignee: 'ns/box/beta' }) }
  assert.equal(eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), doneCtx).ok, true)
  const openCtx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'open', assignee_addr: 'ns/box/beta', assignee: 'fallback' }) }
  const v = eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), openCtx)
  assert.equal(v.reason, 'state_waiting')
  assert.deepEqual(v.waitIdle, { task: WAIT_OTHER_ID, state: 'open', assignee: 'ns/box/beta' })
  assert.equal(formatSkipLine(ID_ROW, v), `refill: skip task=${ID_ROW} reason=state_waiting wait_idle=${WAIT_OTHER_ID} wait_state=open wait_owner=ns/box/beta`)
  // waiting_on path names it too
  const v2 = eligibilityVerdict(row({ state: 'open', waiting_on: { raw: `task:${WAIT_OTHER_ID}` } }), openCtx)
  assert.equal(v2.reason, 'waiting_on')
  assert.deepEqual(v2.waitIdle, { task: WAIT_OTHER_ID, state: 'open', assignee: 'ns/box/beta' })
  assert.equal(formatSkipLine(ID_ROW, v2), `refill: skip task=${ID_ROW} reason=waiting_on wait_idle=${WAIT_OTHER_ID} wait_state=open wait_owner=ns/box/beta`)
  const runningCtx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state: 'running', assignee: 'ns/box/beta' }) }
  const rv = eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), runningCtx)
  assert.equal(rv.reason, 'state_waiting')
  assert.equal('waitIdle' in rv, false)
  assert.equal(formatSkipLine(ID_ROW, rv), `refill: skip task=${ID_ROW} reason=state_waiting`)
})

test('waitIdle: unreadable, non-task and self waits carry no waitIdle', () => {
  const throwing = { ...CTX, waitShow: () => { throw new Error('boom') } }
  assert.equal(waitIdle(row({ waiting_on: `task:${WAIT_OTHER_ID}` }), throwing), null)
  assert.equal('waitIdle' in eligibilityVerdict(row({ state: 'waiting', waiting_on: `task:${WAIT_OTHER_ID}` }), throwing), false)
  const allIdle = { ...CTX, waitShow: () => ({ state: 'open', assignee: 'ns/box/beta' }) }
  assert.equal(waitIdle(row({ waiting_on: 'go:01AAAAAAAAAAAAAAAAAAAAAAAA' }), allIdle), null)
  assert.equal(waitIdle(row({ waiting_on: `person:${WAIT_OTHER_ID}` }), allIdle), null)
  assert.equal(waitIdle(row({ waiting_on: 'task:01AAAAAAAAAAAAAAAAAAAAAAAA' }), allIdle), null) // itself
  assert.equal(waitIdle(row({ waiting_on: null }), allIdle), null)
})

test('waitIdle: idle states are named, working states are not; assignee falls back to unknown', () => {
  for (const state of ['open', 'queued', 'waiting', 'failed', 'cancelled']) {
    const ctx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state }) }
    assert.deepEqual(waitIdle(row({ waiting_on: `task:${WAIT_OTHER_ID}@merged` }), ctx), { task: WAIT_OTHER_ID, state, assignee: 'unknown' }, state)
  }
  for (const state of ['running', 'task_accepted', 'result_reported', 'done']) {
    const ctx = { ...CTX, waitShow: () => ({ task_id: WAIT_OTHER_ID, state, assignee: 'x' }) }
    assert.equal(waitIdle(row({ waiting_on: `task:${WAIT_OTHER_ID}` }), ctx), null, state)
  }
  // The optin.show reader is the same fallback waitDone uses.
  assert.deepEqual(waitIdle(row({ waiting_on: `task:${WAIT_OTHER_ID}` }), { optin: { show: () => ({ state: 'queued', assignee: 'ns/box/gamma' }) } }),
    { task: WAIT_OTHER_ID, state: 'queued', assignee: 'ns/box/gamma' })
})

// ---- snoozed + test_ticket_title: the two new automatic-pick skips ----
// CTX carries manual: true (a manual pick bypasses both); the non-manual verdicts below pass
// manual: false with the same opt-in evidence shape the existing non-manual tests use.
const SNOOZE_CTX = { refillSeat: 'ns/box/alpha', selfOpenedSkipMinutes: 60, nowMs: CTX.nowMs, manual: false,
  optin: { list: new Map(), show: () => ({ body: 'ok' }) }, approvals: () => ({ status: 'ok', approvals: [] }) }

test('snoozed: a non-manual pick skips a row whose snooze has not expired', () => {
  assert.deepEqual(eligibilityVerdict(row({ snoozed_until_ms: CTX.nowMs + 60000 }), SNOOZE_CTX), { ok: false, reason: 'snoozed' })
  // The mark never decides this: an opted-in row is snooze-held the same way.
  assert.equal(eligibilityVerdict(row({ refill_ok: true, snoozed_until_ms: CTX.nowMs + 60000 }), SNOOZE_CTX).reason, 'snoozed')
})

test('snoozed: an expired or absent snooze leaves the non-manual verdict untouched', () => {
  assert.equal(eligibilityVerdict(row({ refill_ok: true, snoozed_until_ms: CTX.nowMs - 60000 }), SNOOZE_CTX).ok, true)
  assert.equal(eligibilityVerdict(row({ refill_ok: true, snoozed_until_ms: null }), SNOOZE_CTX).ok, true)
})

test('snoozed: a manual pick is never snooze-held', () => {
  const v = eligibilityVerdict(row({ snoozed_until_ms: CTX.nowMs + 60000 }), { ...CTX, manual: true })
  assert.equal(v.ok, true)
  assert.notEqual(v.reason, 'snoozed')
})

test('human_only: a test-ticket title names itself on detail (test_ticket_title)', () => {
  const v = eligibilityVerdict(row({ refill_ok: true, title: '（測試單，不用做）x' }), SNOOZE_CTX)
  assert.deepEqual(v, { ok: false, reason: 'human_only', detail: 'test_ticket_title' })
})
