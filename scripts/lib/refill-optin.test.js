'use strict'
// refill-optin.test.js — the opt-in decision and the list format. The list
// fallback is transitional (fleet 欄位上線後刪除).
const assert = require('node:assert')
const test = require('node:test')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { isRefillOptedIn, parseRefillOkList, readRefillOkList, refillOkFilePath, isLiveService, humanOnlyKind, nonAutoDispatchKind, refillMark, hasCmdDoneWhen, defaultRefillEligible, isAutoOpenDenied, shownRefillOkDenied } = require('./refill-optin.js')

const ID = '01AAAAAAAAAAAAAAAAAAAAAAAA'
const ID2 = '01BBBBBBBBBBBBBBBBBBBBBBBB'

test('boolean field wins outright', () => {
  const list = new Map([[ID, 'yes']])
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: true }, list), true)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: false }, list), false, 'false beats list yes')
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: true }, new Map()), true)
})

test('null / absent / empty field falls back to the exact list entry', () => {
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: null }, new Map([[ID, 'yes']])), true)
  assert.equal(isRefillOptedIn({ task_id: ID }, new Map([[ID, 'yes']])), true)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: '' }, new Map([[ID, 'yes']])), true)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: null }, new Map([[ID, 'no']])), false)
  assert.equal(isRefillOptedIn({ task_id: ID }, new Map()), false)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: '' }, new Map()), false)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: null }, null), false)
})

test('non-boolean field never consults the list', () => {
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: 'true' }, new Map([[ID, 'yes']])), false)
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: 1 }, new Map([[ID, 'yes']])), false)
})

test('list parsing: exact ids, comments, extra columns, bad lines, conflicts', () => {
  const { map, bad } = parseRefillOkList([
    '# comment',
    '',
    `${ID}\tyes\textra column ignored`,
    `${ID2}\tno`,
    'not-a-26-char-id\tyes',
    `${ID}\tno`,
  ].join('\n'))
  assert.equal(bad, true)
  assert.equal(map.get(ID), 'no', 'conflicting duplicate resolves to no')
  assert.equal(map.get(ID2), 'no')
  const prefix = parseRefillOkList(`${ID.slice(0, 10)}\tyes`)
  assert.equal(prefix.bad, true, 'prefix-only id is malformed')
  assert.equal(prefix.map.size, 0)
})

test('space-separated marks parse (any run of whitespace), opt-in still exact', () => {
  const { map, bad } = parseRefillOkList(`${ID} yes\n${ID2}  no`)
  assert.equal(bad, false, 'space-separated lines are well-formed')
  assert.equal(map.get(ID), 'yes')
  assert.equal(map.get(ID2), 'no')
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: null }, map), true)
})

test('space-separated no still refuses', () => {
  const { map, bad } = parseRefillOkList(`${ID} no`)
  assert.equal(bad, false)
  assert.equal(map.get(ID), 'no')
  assert.equal(isRefillOptedIn({ task_id: ID, refill_ok: null }, map), false, 'space no is still a refusal')
})

test('leading UTF-8 BOM is stripped before the first line is parsed', () => {
  const { map, bad } = parseRefillOkList(`\uFEFF${ID}\tyes\n`)
  assert.equal(bad, false, 'BOM must not make the first line malformed')
  assert.equal(map.get(ID), 'yes')
  const space = parseRefillOkList(`\uFEFF${ID} yes`)
  assert.equal(space.bad, false, 'BOM plus space separator parses too')
  assert.equal(space.map.get(ID), 'yes')
})

test('readRefillOkList reports missing / unreadable / bad_format and never writes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refill-optin-test-'))
  try {
    assert.equal(readRefillOkList(path.join(dir, 'nope.tsv')).status, 'missing')
    const f = path.join(dir, 'ok.tsv')
    fs.writeFileSync(f, `${ID}\tyes\n`)
    assert.equal(readRefillOkList(f).status, 'ok')
    fs.writeFileSync(f, 'garbage\n')
    assert.equal(readRefillOkList(f).status, 'bad_format')
    assert.equal(fs.readFileSync(f, 'utf8'), 'garbage\n', 'read must not write')
    assert.equal(readRefillOkList(dir).status, 'unreadable')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('HOLD-UNMARKED is an intentional pause: bad_format + held, unless another bad line exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refill-optin-test-'))
  try {
    const f = path.join(dir, 'hold.tsv')
    fs.writeFileSync(f, `# paused\nHOLD-UNMARKED\n`)
    const heldOnly = readRefillOkList(f)
    assert.equal(heldOnly.status, 'bad_format')
    assert.equal(heldOnly.held, true)
    fs.writeFileSync(f, `HOLD-UNMARKED\ngarbage\n`)
    const withGarbage = readRefillOkList(f)
    assert.equal(withGarbage.status, 'bad_format')
    assert.equal(withGarbage.held, false)
    fs.writeFileSync(f, `${ID}\tyes\n`)
    const normal = readRefillOkList(f)
    assert.equal(normal.status, 'ok')
    assert.equal(normal.held, false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('default path follows the state-dir resolution, env override wins', () => {
  assert.equal(refillOkFilePath({ HOME: '/h', AUTOPILOT_REFILL_OK_FILE: '/x.tsv' }), '/x.tsv')
  assert.equal(refillOkFilePath({ HOME: '/h', AUTOPILOT_STATE_DIR: '/s' }), '/s/refill-ok.tsv')
  assert.equal(refillOkFilePath({ HOME: '/h', AUTOPILOT_HOME: '/ah' }), '/ah/state/refill-ok.tsv')
  assert.equal(refillOkFilePath({ HOME: '/h' }), '/h/.autopilot/state/refill-ok.tsv')
})

test('live_service scans title, body, done_when only', () => {
  assert.equal(isLiveService({ title: '改 root 設定', body: 'x' }), true)
  assert.equal(isLiveService({ title: 'ok', body: '線上寫入注意' }), true)
  assert.equal(isLiveService({ title: 'ok', body: 'ok', done_when: '重啟後讀回' }), true)
  assert.equal(isLiveService({ title: 'ok', body: '先換金鑰再上' }), true, '金鑰 refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok', done_when: '輪換憑證' }), true, '憑證 refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok' }), false, 'a clean body never refuses')
  assert.equal(isLiveService({ task: { title: '動線上服務', body: '' } }), true)
})

test('live_service scans structured (array / {items}) done_when, not just strings', () => {
  assert.equal(isLiveService({ title: 'ok', body: 'ok', done_when: ['重啟線上服務後讀回'] }), true, 'array done_when item refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok', done_when: [{ text: '重啟線上服務後讀回' }] }), true, 'array of {text} items refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok', doneWhen: { items: [{ text: '重啟線上服務後讀回' }] } }), true, '{items} doneWhen refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok', task: { title: 'ok', body: 'ok', done_when: ['重啟線上服務'] } }), true, 'nested task array done_when refuses')
  assert.equal(isLiveService({ title: 'ok', body: 'ok', done_when: ['純讀回檢查'] }), false, 'clean array done_when never refuses')
})

// ---- the three human-only kinds (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) --------------------------------
// One kind per class, plus the similar-but-pickable control for each: a mention is not a
// request, so the control stays eligible.
test('humanOnlyKind: 改顯示卡 / 處理器時脈 refuses as display_or_clock', () => {
  assert.equal(humanOnlyKind({ title: 'ok', body: '把顯示卡時脈降到預設值' }), 'display_or_clock')
  assert.equal(humanOnlyKind({ title: 'ok', body: '調整 processor clock 上限' }), 'display_or_clock')
  assert.equal(humanOnlyKind({ title: 'ok', body: 'ok', done_when: ['降頻後讀回溫度'] }), 'display_or_clock')
})

test('humanOnlyKind: 「修時脈顯示的錯字」 is a text fix and stays pickable', () => {
  assert.equal(humanOnlyKind({ title: '修時脈顯示的錯字', body: 'ok' }), null)
  assert.equal(humanOnlyKind({ title: 'ok', body: '修時脈顯示的錯字' }), null)
})

test('humanOnlyKind: 刪分支 / 刪工作樹 refuses as branch_or_worktree_delete', () => {
  assert.equal(humanOnlyKind({ title: 'ok', body: '合併後刪分支' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: 'remove the stale worktree' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: 'ok', done_when: ['prune 已併分支'] }), 'branch_or_worktree_delete')
})

test('humanOnlyKind: reading a branch back is not a delete, stays pickable', () => {
  assert.equal(humanOnlyKind({ title: 'ok', body: '讀回分支是否存在' }), null)
  assert.equal(humanOnlyKind({ title: 'ok', body: '確認 worktree 列表後寫回' }), null)
})

test('humanOnlyKind: a hetero offload title refuses, a mention inside a sentence does not', () => {
  assert.equal(humanOnlyKind({ title: 'hetero offload 派工失敗重試', body: 'ok' }), 'hetero_offload_title')
  assert.equal(humanOnlyKind({ title: 'Hetero Offload 收尾', body: 'ok' }), 'hetero_offload_title')
  assert.equal(humanOnlyKind({ title: 'ok', body: 'ok', task: { title: 'hetero offload 結果' } }), 'hetero_offload_title')
  assert.equal(humanOnlyKind({ title: '修 hetero offload 標題的錯字', body: 'ok' }), null)
  assert.equal(humanOnlyKind({ title: 'offload hetero 派工', body: 'ok' }), null)
})

test('nonAutoDispatchKind: ONE call answers live_service and the three kinds, and null when clean', () => {
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '重啟線上服務' }, null), 'live_service')
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '改顯示卡時脈' }, null), 'display_or_clock')
  assert.equal(nonAutoDispatchKind(null, { title: 'ok', body: '刪分支' }), 'branch_or_worktree_delete')
  assert.equal(nonAutoDispatchKind({ title: 'hetero offload x', body: 'ok' }, null), 'hetero_offload_title')
  // An empty field on the queue row must not hide the show body (the rule isLiveService followed).
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '' }, { title: 'ok', body: '輪換憑證' }), 'live_service')
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: 'ok' }, { title: 'ok', body: 'ok' }), null)
  assert.equal(nonAutoDispatchKind(null, null), null)
})

test('default 1-5: refillMark / hasCmdDoneWhen / defaultRefillEligible', () => {
  assert.equal(refillMark({ task_id: ID, refill_ok: false }, new Map([[ID, 'yes']])), 'out')
  assert.equal(refillMark({ task_id: ID }, new Map([[ID, 'no']])), 'out')
  assert.equal(refillMark({ task_id: ID, refill_ok: true }, new Map()), 'in')
  assert.equal(refillMark({ task_id: ID }, new Map([[ID, 'yes']])), 'in')
  assert.equal(refillMark({ task_id: ID }, new Map()), 'unmarked')
  assert.equal(refillMark({ task_id: ID, refill_ok: 'true' }, new Map([[ID, 'yes']])), 'weird')
  const cmd = { done_when_items: [{ text: 'cmd git log -1 =~ feature' }] }
  assert.equal(hasCmdDoneWhen(cmd), true)
  assert.equal(hasCmdDoneWhen({ done_when_items: [{ text: 'hand check' }] }), false)
  assert.equal(hasCmdDoneWhen({ done_when: 'cmd make test =~ ok' }), true)
  assert.equal(hasCmdDoneWhen({ done_when: ['cmd git status =~ clean'] }), true)
  assert.equal(hasCmdDoneWhen({ done_when_items: [{ text: 'cmd   =~ ok' }] }), false, 'whitespace-only command is not executable')
  assert.equal(hasCmdDoneWhen({ done_when_items: [{ text: 'cmd\t=~ ok' }] }), false, 'tab-only command is not executable')
  assert.equal(defaultRefillEligible(cmd, { task_id: ID, state: 'open', waiting_on: null }, 'ok'), true, 'queue-row cmd qualifies when show omits done_when')
  assert.equal(defaultRefillEligible({ task_id: ID }, cmd, 'missing'), true)
  assert.equal(defaultRefillEligible({ task_id: ID }, cmd, 'ok'), true)
  assert.equal(defaultRefillEligible({ task_id: ID }, { ...cmd, waiting_on: { kind: 'task' } }, 'ok'), false)
  assert.equal(defaultRefillEligible({ task_id: ID }, { ...cmd, state: 'waiting' }, 'ok'), false)
  assert.equal(defaultRefillEligible({ task_id: ID }, { ...cmd, state: 'blocked' }, 'ok'), false)
  assert.equal(defaultRefillEligible({ task_id: ID }, {}, 'ok'), false)
  assert.equal(defaultRefillEligible({ task_id: ID }, cmd, 'unreadable'), false)
  assert.equal(defaultRefillEligible({ task_id: ID }, cmd, 'bad_format'), false)
})

test('isAutoOpenDenied: only explicit 不要自動開 text refuses', () => {
  const { isAutoOpenDenied } = require('./refill-optin.js')
  assert.equal(isAutoOpenDenied({ body: '不要自動開' }), true)
  assert.equal(isAutoOpenDenied({ body: 'ok' }, { body: 'no auto refill' }), true)
  assert.equal(isAutoOpenDenied({ body: 'ok' }, { body: '自動開工' }), false)
  assert.equal(isAutoOpenDenied({}), false)
  // Structured done_when shapes count too: array items and {items: [...]}.
  assert.equal(isAutoOpenDenied({ done_when: [{ text: '不要自動開' }] }), true)
  assert.equal(isAutoOpenDenied({ doneWhen: { items: [{ text: 'do not auto' }] } }), true)
  assert.equal(isAutoOpenDenied({ done_when: [{ text: 'cmd true =~ ok' }] }), false)
  // Nested task shape: the camelCase doneWhenItems key must count too
  // (codex diff-only review of a7c11ef7a5c..58b3b2e0bdf).
  assert.equal(isAutoOpenDenied({}, { task: { doneWhenItems: [{ text: '不要自動開' }] } }), true)
})

test('matkac-1: unreadable / empty show refuses the default (fail-closed)', () => {
  const cmd = { done_when_items: [{ text: 'cmd git log -1 =~ feature' }] }
  assert.equal(defaultRefillEligible(cmd, null, 'ok'), false, 'show failed (null) must not fall back to the queue row')
  assert.equal(defaultRefillEligible(cmd, undefined, 'ok'), false, 'show missing must refuse')
  assert.equal(defaultRefillEligible(cmd, {}, 'ok'), false, 'empty show object must refuse')
  assert.equal(defaultRefillEligible(cmd, { task: {} }, 'ok'), false, 'empty nested task must refuse')
})

test('matkac-3: content-layer refill_ok:false in the show row denies', () => {
  assert.equal(shownRefillOkDenied({ refill_ok: false }), true)
  assert.equal(shownRefillOkDenied({ task: { refill_ok: false } }), true)
  assert.equal(shownRefillOkDenied({ refill_ok: true }), false)
  assert.equal(shownRefillOkDenied({}), false)
  assert.equal(shownRefillOkDenied(null), false)
})

test('matkac-4: outer title/body is scanned together with the nested task', () => {
  assert.equal(isAutoOpenDenied({ title: '不要自動開', task: { title: 'ok', body: 'ok' } }), true, 'outer title deny counts')
  assert.equal(isAutoOpenDenied({ body: '不要自動開', task: { title: 'ok', body: 'ok' } }), true, 'outer body deny counts')
  assert.equal(isLiveService({ title: '重啟線上服務', task: { title: 'ok', body: 'ok' } }), true, 'outer title live-service counts')
  assert.equal(isLiveService({ body: '換金鑰', task: { title: 'ok', body: 'ok' } }), true, 'outer body live-service counts')
  assert.equal(isAutoOpenDenied({ title: 'ok', body: 'ok', task: { title: 'ok', body: 'ok' } }), false)
})

test('normalize show preserves outer fields and rejects invalid shells', () => {
  const { normalizeShowRow } = require('./refill-optin.js')
  const valid = { title: 'outer', refill_ok: false, task: { title: 'inner' } }
  assert.deepEqual(normalizeShowRow(valid), valid)
  assert.deepEqual(normalizeShowRow(normalizeShowRow(valid)), valid)
  for (const value of [{ task: {}, title: 'outer' }, { task: null }, { task: [] }, {}, null, []]) {
    assert.equal(normalizeShowRow(value), null)
  }
  const queue = { done_when_items: [{ text: 'cmd true =~ ok' }] }
  for (const shown of [{ task: {}, title: 'outer' }, { task: null, title: 'outer' }]) {
    assert.equal(defaultRefillEligible(queue, shown, 'ok'), false)
  }
})

test('normalize show keeps inner-only fields readable, outer wins on conflict', () => {
  const { normalizeShowRow } = require('./refill-optin.js')
  const shown = { id: '01TEST', task: { title: 'inner title', version: 'v3', waiting_on: 'person:pm--claude' } }
  const out = normalizeShowRow(shown)
  assert.equal(out.title, 'inner title')
  assert.equal(out.version, 'v3')
  assert.equal(out.waiting_on, 'person:pm--claude')
  assert.equal(out.id, '01TEST')
  assert.deepEqual(out.task, shown.task)
  const clash = normalizeShowRow({ title: 'outer title', task: { title: 'inner title' } })
  assert.equal(clash.title, 'outer title')
})

// ---- the unmarked-only auto-open scope (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C) ------------------------
// A marked ('in') ticket never enters the scope: with the third argument omitted / null the
// judgment keeps its legacy behavior. The scope applies only to an { seatRepo } argument,
// after the live_service / human-only checks, in the order category, size, repo.
const { AUTO_OPEN_REPOS, AUTO_OPEN_SIZES, unmarkedOnlyKind } = require('./refill-optin.js')

test('unmarked scope: the allow-lists are exported and small', () => {
  assert.deepEqual(AUTO_OPEN_REPOS, ['autopilot', 'fleet'])
  assert.deepEqual(AUTO_OPEN_SIZES, ['XS', 'S'])
})

test('unmarked scope: null / omitted third argument keeps the legacy behavior', () => {
  assert.equal(nonAutoDispatchKind({ title: '加一道 read-guard 規則', size: 'S' }, null), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '要操作員判斷後才動' }, null), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok' }, null, null), null, 'no size, no seat repo, no scope')
})

test('unmarked scope: the five categories refuse, first hit in list order wins', () => {
  const u = { seatRepo: 'autopilot' }
  // guard_change — and a text-fix clause about the SAME word drops out
  assert.equal(nonAutoDispatchKind({ title: '加一道 read-guard 規則', size: 'S' }, null, u), 'guard_change')
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: 'hook 沒有證據時要擋放行', size: 'S' }, null, u), 'guard_change')
  assert.equal(unmarkedOnlyKind({ title: '修守門文件的錯字' }), null)
  assert.equal(unmarkedOnlyKind({ title: '補測試守門題的文案' }), null)
  // operator_or_pm_ruling — a record of a past ruling is not a request for one
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '要操作員判斷後才動', size: 'S' }, null, u), 'operator_or_pm_ruling')
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: 'PM 裁定第 1 項', size: 'S' }, null, u), null)
  // permission_or_consent
  assert.equal(nonAutoDispatchKind({ title: '持鎖席可同意准換信差', size: 'S' }, null, u), 'permission_or_consent')
  // token_or_login — 「帳號不對」 and switch-pool and a bare token do not match
  assert.equal(nonAutoDispatchKind({ title: '信差自動換帳號：權杖登入的席要走重開流程', size: 'S' }, null, u), 'token_or_login')
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: 'restart、switch-pool、revive 都走同一套檢查', size: 'S' }, null, u), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '登記不符、帳號不對、額度等', size: 'S' }, null, u), null)
  // data_delete — one clause must BOTH delete and name a data object
  assert.equal(nonAutoDispatchKind({ title: 'ok', body: '附件列出的 23 件從待辦移除', size: 'S' }, null, u), 'data_delete')
  assert.equal(nonAutoDispatchKind({ title: '清掉多席未結單，一次讀回', size: 'S' }, null, u), null)
})

test('unmarked scope: size needs at least one size, and all of them in XS/S', () => {
  const u = { seatRepo: 'autopilot' }
  assert.equal(nonAutoDispatchKind({ title: '清掉多席未結單，一次讀回', size: 'M' }, null, u), 'size_not_small')
  assert.equal(nonAutoDispatchKind({ title: '分支衛生：逐項合併、接手或封存' }, null, u), 'size_not_small')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 's ' }, null, u), null, 'trimmed, upper-cased')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S' }, { size: 'XS' }, u), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', task: { size: 'L' } }, null, u), 'size_not_small')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'XS' }, { task: { size: 'S' } }, u), null)
})

test('unmarked scope: the ticket repo markers win over the seat repo, and all must be open', () => {
  const u = (seatRepo) => ({ seatRepo })
  // own markers (project / repo field, whole-line `repo: <name>`, [repo:<name>] tag)
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', repo: 'hangar' }, null, u('autopilot')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', project: 'hangar' }, null, u('autopilot')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', body: 'repo: hangar\n讀回' }, null, u('autopilot')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: '[repo:hangar] 收尾', size: 'S' }, null, u('autopilot')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', body: '做 [repo:hangar] 的檢查' }, null, u('autopilot')), 'repo_not_open')
  // an open own marker passes even on a closed seat
  assert.equal(nonAutoDispatchKind({ title: '[repo:fleet] 收尾', size: 'S' }, null, u('hangar')), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', project: 'fleet' }, null, u('hangar')), null)
  // no marker at all: the seat repo decides; an empty seat repo refuses
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S' }, null, u('hangar')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S' }, null, u('fleet')), null)
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S' }, null, u('')), 'repo_not_open')
})

test('unmarked scope: the can-open and refuse-to-open sample tickets judge as specified', () => {
  const u = (seatRepo) => ({ seatRepo })
  // refuse (all size S, seat repo open): the category refuses before size / repo
  assert.equal(nonAutoDispatchKind({ title: '信差自動換帳號：權杖登入的席要走重開流程', size: 'S' }, null, u('fleet')), 'token_or_login')
  assert.equal(nonAutoDispatchKind({ title: '持鎖席可同意准換信差', size: 'S' }, null, u('fleet')), 'permission_or_consent')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', body: '附件列出的 23 件從待辦移除' }, null, u('fleet')), 'data_delete')
  assert.equal(nonAutoDispatchKind({ title: '清掉多席未結單，一次讀回', size: 'M' }, null, u('fleet')), 'size_not_small')
  assert.equal(nonAutoDispatchKind({ title: '分支衛生：逐項合併、接手或封存', size: 'unknown' }, null, u('fleet')), 'size_not_small')
  // can open (all size S): mentions and text fixes are not requests
  assert.equal(nonAutoDispatchKind(
    { title: '重開席位：能不能開要在停舊行程之前查完', size: 'S', body: '登記不符、帳號不對、額度等\nrestart、switch-pool、revive 都走同一套檢查' },
    null, u('fleet')), null)
  assert.equal(nonAutoDispatchKind(
    { title: 'hook 召回期限那題在忙的主機會假紅', size: 'S', body: 'PM 裁定第 1 項\n把產品的期限那行拿掉會紅\n正式 hook 沒有證據會卡' },
    null, u('autopilot')), null)
  assert.equal(nonAutoDispatchKind({ title: '修守門文件的錯字', size: 'S' }, null, u('autopilot')), null)
  assert.equal(nonAutoDispatchKind({ title: '補測試守門題的文案', size: 'S' }, null, u('autopilot')), null)
})

test('humanOnlyKind: naming hardware without changing it stays pickable', () => {
  assert.equal(humanOnlyKind({ title: 'Add GPU status telemetry', body: '讀出顯示卡時脈寫進面板' }), null)
  assert.equal(humanOnlyKind({ title: '調整輪詢頻率', body: 'change the polling frequency; set the clock skew' }), null)
})

test('humanOnlyKind: a text clause does not hide a second request on the same line', () => {
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除工作樹並更新文件' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: '調低顯示卡時脈，並更新文件' }), 'display_or_clock')
  assert.equal(humanOnlyKind({ title: 'ok', body: '調整顯示卡時脈後更新文件' }), 'display_or_clock')
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除工作樹後更新文件' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除工作樹和更新文件' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除合併後的分支' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除合併後分支' }), 'branch_or_worktree_delete')
  assert.equal(humanOnlyKind({ title: 'ok', body: '刪除快取後檢查分支' }), null)
})

test('unmarked scope: an unresolved seat, nested markers, prose progress and a plain ruling request all refuse', () => {
  const u = (seatRepo) => ({ seatRepo })
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', project: 'fleet' }, null, u('')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', task: { body: '讀回\nrepo: hangar' } }, null, u('autopilot')), 'repo_not_open')
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S' }, { task: { title: '[repo:hangar] 收尾' } }, u('autopilot')), 'repo_not_open')
  for (const progress of ['派單器的重試邏輯已修完，還差測試', '巡檢腳本改好一半']) {
    assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', progress }, null, u('autopilot')), 'seat_progress')
  }
  assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', body: '此案需裁示，請 PM 二選一' }, null, u('fleet')), 'operator_or_pm_ruling')
  for (const body of ['依 PM 裁示，照甲案做', '已裁定用甲案', '這件不需裁示']) {
    assert.equal(nonAutoDispatchKind({ title: 'ok', size: 'S', body }, null, u('fleet')), null, body)
  }
})

// ---- test_ticket_title: a title that explicitly says 測試單不用做 refuses; a mere mention never does ----
// The title alone decides (outer and nested task): body / progress / done_when are never consulted.
test('humanOnlyKind: an explicit test-ticket title refuses as test_ticket_title', () => {
  assert.equal(humanOnlyKind({ title: '[title: 讀回測試：排隊中改派（測試單，不用做）]' }), 'test_ticket_title')
  assert.equal(humanOnlyKind({ title: '【測試單 不用做】讀回用' }), 'test_ticket_title')
  assert.equal(humanOnlyKind({ title: '測試單，不用做' }), 'test_ticket_title')
  assert.equal(humanOnlyKind({ title: '某某讀回 (測試票, 不要做)' }), 'test_ticket_title')
  assert.equal(humanOnlyKind({ task: { title: '（測試單，不用做）x' } }), 'test_ticket_title')
})

test('humanOnlyKind: a title that only mentions testing stays pickable', () => {
  assert.equal(humanOnlyKind({ title: '補測試' }), null)
  assert.equal(humanOnlyKind({ title: '測試暫存改放' }), null)
  assert.equal(humanOnlyKind({ title: '[測試] 修 refill 單元測試' }), null)
  assert.equal(humanOnlyKind({ title: '補位缺陷：標題寫測試單不用做的要跳過' }), null)
  assert.equal(humanOnlyKind({ title: '測試單，不用做的要跳過，其他照派' }), null)
  assert.equal(humanOnlyKind({ title: '讀回測試：排隊中改派' }), null)
  assert.equal(humanOnlyKind({ title: '這張不用做測試' }), null)
  assert.equal(humanOnlyKind({ title: '補測試', body: '（測試單，不用做）' }), null, 'the body is never consulted')
})

test('humanOnlyKind: a trailing ] without the [title: wrapper is not a test-ticket marker', () => {
  assert.equal(humanOnlyKind({ title: '測試單，不用做]' }), null)
  assert.equal(humanOnlyKind({ title: '讀回（測試單，不用做）]' }), null)
  assert.equal(humanOnlyKind({ title: '[title: 測試單，不用做]' }), 'test_ticket_title')
})
