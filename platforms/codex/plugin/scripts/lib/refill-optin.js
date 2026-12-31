'use strict'
// refill-optin.js — the refill opt-in decision, shared by every automatic refill
// entry (dispatch-refill.sh --target round, classic PICK, pinned --task,
// refill-sweep.sh seat_queue_rows). The mark is read ONLY from the queue row's
// `refill_ok` field and the local transitional list — never by calling
// `fleet task show` per ticket (task show is only for a marked ticket's body /
// live_service check). PURE: no I/O; the caller reads the list file
// (readRefillOkList is the one file-touching helper, kept here so the format
// lives in exactly one place) and fetches `fleet task show` / `fleet task
// approvals` through ctx-supplied functions for marked rows only.
//
// ORDER (load-bearing, first match wins):
//   1. row.refill_ok === false, or list entry `no` → no (beats everything).
//   2. row.refill_ok === true, or list entry `yes` → opt-in.
//   3. Unmarked (field missing / null / '' and no list entry) → opt-in only
//      when the default applies: list readable (not unreadable / bad_format),
//      a machine-checkable `cmd ... =~ ...` done_when item, not live_service,
//      and no waiting_on / not waiting / not blocked (defaultRefillEligible
//      plus the live_service check in dispatch-eligibility).
//   4. anything else (string "true", number, object) → no, and the list is
//      NEVER consulted for such rows.
// Reason for every no: no_refill_optin.
//
// fleet 欄位上線後刪除: the list fallback below exists only until the fleet
// `refill_ok` column ships; once every row carries the boolean, delete
// readRefillOkList / parseRefillOkList / resolveRefillOk and the list branch.
//
// The live-service refusal is a REJECTION ONLY: liveServiceText() never opts a
// ticket in, it only names the live_service refusal.

const fs = require('fs')
const path = require('path')

// One live_service judgment for every automatic entry: 動線上/root work and key/credential
// rotation (金鑰/憑證) both touch the running service, so both refuse (01MATKAC9X5G9PBB9PMWDXQ44C).
const LIVE_SERVICE_KEYWORDS = ['root', '線上寫入', '線上服務', '動線上', '重啟', '金鑰', '憑證']

// ---- the three human-only kinds (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) -------------------------------
// The ONE non-auto-dispatch judgment (nonAutoDispatchKind below) recognises three more classes on
// the SAME text pass — no second check, no second gate. Each hit is named on the verdict's
// `detail` so the operator sees WHICH class refused:
//   display_or_clock           改顯示卡 / 處理器時脈 — hardware or its clock/voltage setting
//   branch_or_worktree_delete  刪分支 / 刪工作樹
//   hetero_offload_title       標題以 hetero offload 開頭
// The hardware and delete classes are LINE-scoped and exclusion-guarded: a mention is not a
// request. 「修時脈顯示的錯字」 carries 時脈 but asks for a text fix, and a line about reading a
// branch back carries 分支 but deletes nothing — both stay pickable.
const HARDWARE_RE = /時脈|功耗上限|\btdp\b|\b[sm]clk\b|(顯示卡|顯存|處理器|\bgpu|\bcpu|\bprocessor).*(頻率|電壓|clock|freq|voltage)|(頻率|電壓|clock|freq|voltage).*(顯示卡|顯存|處理器|\bgpu|\bcpu|\bprocessor)/i
// Naming the hardware is not enough: the clause has to ask for a change.
const HARDWARE_CHANGE_RE = /(改|調|降|升|設|鎖|提高|拉高|壓低|\bset\b|change|lower|raise|\block\b|adjust|tune)/i
const OVERCLOCK_RE = /(超頻|降頻|overclock|underclock|undervolt)/i
// One line can ask for two things (刪除工作樹並更新文件), so each clause is judged alone.
// 合併後 is no split: in 刪除合併後的分支 it only says which branch.
const CLAUSE_SPLIT_RE = /[，,。；;、]|並|和|與|及|然後|(?<!併)後|再|同時|順便|\band\b|\bthen\b/i
// A line that is about WORDS, not hardware: the typo/text control class.
const TEXT_FIX_RE = /(錯字|錯別字|typo|文案|字卡|拼寫|spelling|錯譯|翻譯|註解|注釋|說明文字|字串|文件名|readme|文件|doc\b)/i
const DELETE_RE = /(刪|移除|清除|清掉|去除|delete|remove|prune|\bdrop\b|(?:^|\s)rm\s+-)/i
const BRANCH_OBJECT_RE = /(分支|branch|工作樹|worktree|work\s?tree)/i
const HETERO_OFFLOAD_TITLE_RE = /^\s*hetero[\s_-]+offload\b/i

// Whether a row opts in. `list` is the parsed list map (id -> 'yes'|'no'|undefined)
// or null when the list could not be read / is absent. Returns true only on a
// definite opt-in; every other shape is false.
// Classify the mark. 'in' (boolean true / list yes), 'out' (boolean false /
// list no), 'unmarked' (field missing / null / '' and no list entry), 'weird'
// (non-boolean, non-empty value — never consulted further).
function refillMark(row, list) {
  if (!row || typeof row !== 'object') return 'out'
  const v = row.refill_ok
  if (typeof v === 'boolean') return v ? 'in' : 'out'
  if (v === null || v === undefined || v === '') {
    const entry = list && typeof list.get === 'function' ? list.get(row.task_id || row.id) : undefined
    if (entry === 'yes') return 'in'
    if (entry === 'no') return 'out'
    return 'unmarked'
  }
  return 'weird'
}

function isRefillOptedIn(row, list) {
  return refillMark(row, list) === 'in'
}

// The done_when command shape: `cmd <command> =~ <needle>` (land-fields.js).
const DONE_WHEN_CMD_RE = /^cmd\s+(\S.*?)\s+=~\s*(\S.*?)\s*$/
function doneWhenItemTexts(src) {
  const texts = []
  const push = (v) => {
    if (typeof v === 'string') texts.push(v)
    else if (v && typeof v === 'object' && typeof v.text === 'string') texts.push(v.text)
  }
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(push)
    else if (typeof v === 'string') v.split(/\r?\n/).forEach((l) => { if (l.trim()) texts.push(l) })
    else if (v && typeof v === 'object' && Array.isArray(v.items)) v.items.forEach(push)
  }
  if (src && typeof src === 'object') {
    collect(src.done_when_items)
    collect(src.doneWhenItems)
    collect(src.done_when)
    collect(src.doneWhen)
    if (src.task && typeof src.task === 'object') collect(src.task.done_when_items), collect(src.task.doneWhenItems), collect(src.task.done_when), collect(src.task.doneWhen)
  }
  return texts
}
// True when any done_when item is a machine-checkable `cmd ... =~ ...` item.
function hasCmdDoneWhen(row) {
  return doneWhenItemTexts(row).some((t) => DONE_WHEN_CMD_RE.test(t.trim()))
}

// Preserve both show layers, but reject an absent or malformed task shell.
function normalizeShowRow(j) {
  const nonEmptyPlainObject = (value) => value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Object.keys(value).length > 0
  if (!nonEmptyPlainObject(j)) return null
  if (Object.prototype.hasOwnProperty.call(j, 'task') && !nonEmptyPlainObject(j.task)) return null
  return { ...j.task, ...j }
}

// Default (unmarked) eligibility, conditions (a)+(c) only — (b) live_service
// is enforced separately by isLiveService and never bypassed. `listStatus`
// is readRefillOkList's status: unreadable / bad_format suppresses the default.
function defaultRefillEligible(row, shown, listStatus) {
  if (listStatus === 'unreadable' || listStatus === 'bad_format') return false
  // Fail-closed (01MATKAC9X5G9PBB9PMWDXQ44C): an unreadable or empty
  // `fleet task show` must not fall back to the queue row — the queue row
  // alone cannot prove the ticket's body / done_when, so no default.
  if (!normalizeShowRow(shown)) return false
  const src = shown
  if (!src || typeof src !== 'object') return false
  if (!hasCmdDoneWhen(src) && !(row && hasCmdDoneWhen(row))) return false
  const waitOf = (r) => r && typeof r === 'object' ? r.waiting_on : undefined
  const hasWait = (w) => {
    if (w === null || w === undefined || w === '') return false
    if (typeof w === 'string') return w.trim() !== ''
    if (typeof w === 'object') return Object.keys(w).length > 0
    return !!w
  }
  if (hasWait(waitOf(src)) || (row && hasWait(waitOf(row)))) return false
  // Either row's held state refuses: a queue row blocked/waiting must not be
  // hidden by an open show row (or vice versa).
  for (const r of [src, row]) {
    const st = String((r && r.state) || '')
    if (st === 'waiting' || st === 'blocked') return false
  }
  return true
}

// Parse one refill-ok.tsv text. Returns { map: Map<id, 'yes'|'no'>, bad: boolean, held: boolean }.
// A line is: <26-char id> <whitespace> yes|no (a tab or any run of spaces),
// extra columns ignored, `#` comments and blank lines skipped, a leading UTF-8
// BOM stripped. Any malformed line sets bad (the caller treats affected
// tickets as unmarked and says so); a duplicate id with conflicting values
// resolves to 'no' (a duplicate with the same value is fine). A line that is
// exactly HOLD-UNMARKED is an intentional pause: bad stays true, held is true
// only when no other malformed line is present.
function parseRefillOkList(text) {
  const map = new Map()
  let bad = false
  let heldSeen = false
  let otherBad = false
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line === 'HOLD-UNMARKED') {
      heldSeen = true
      bad = true
      continue
    }
    const parts = line.split(/\s+/)
    if (parts.length < 2 || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(parts[0].trim())
      || !['yes', 'no'].includes(parts[1].trim())) {
      bad = true
      otherBad = true
      continue
    }
    const id = parts[0].trim()
    const val = parts[1].trim()
    const prev = map.get(id)
    if (prev !== undefined && prev !== val) map.set(id, 'no')
    else map.set(id, val)
  }
  return { map, bad, held: heldSeen && !otherBad }
}

// Read the list file once. Returns { map, status, held } where status is 'ok',
// 'missing', 'unreadable' or 'bad_format' (bad_format keeps the parsed map
// for the well-formed lines but the caller must still report it). NEVER writes.
function readRefillOkList(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { map: new Map(), status: e && e.code === 'ENOENT' ? 'missing' : 'unreadable', held: false }
  }
  const { map, bad, held } = parseRefillOkList(text)
  return { map, status: bad ? 'bad_format' : 'ok', held }
}

// Default list path: <state dir>/refill-ok.tsv, state dir resolved exactly the
// way the two refill programs resolve their state files
// (AUTOPILOT_STATE_DIR, else AUTOPILOT_HOME/state, else $HOME/.autopilot/state),
// AUTOPILOT_REFILL_OK_FILE overriding outright. Never hardcodes a home path.
function refillOkFilePath(env) {
  const e = env || process.env
  if (e.AUTOPILOT_REFILL_OK_FILE) return e.AUTOPILOT_REFILL_OK_FILE
  const state = e.AUTOPILOT_STATE_DIR || (e.AUTOPILOT_HOME ? path.join(e.AUTOPILOT_HOME, 'state') : path.join(e.HOME || '', '.autopilot', 'state'))
  return path.join(state, 'refill-ok.tsv')
}

// Title/body of BOTH the outer row and its nested `task`, plus every
// done_when shape (doneWhenItemTexts already recurses into `task`).
function mergedTextParts(r) {
  const parts = []
  if (!r || typeof r !== 'object') return parts
  if (typeof r.title === 'string') parts.push(r.title)
  if (typeof r.body === 'string') parts.push(r.body)
  if (r.task && typeof r.task === 'object') {
    if (typeof r.task.title === 'string') parts.push(r.task.title)
    if (typeof r.task.body === 'string') parts.push(r.task.body)
  }
  return parts.concat(doneWhenItemTexts(r))
}

// The text the live_service refusal scans: title, body, done_when. Only used
// to REFUSE. `row` may carry them at top level or under row.task — both count.
function liveServiceText(row) {
  return mergedTextParts(row).join('\n')
}

// Content-layer denial: a `fleet task show` row carrying refill_ok:false
// refuses even when the queue row is unmarked (01MATKAC9X5G9PBB9PMWDXQ44C).
function shownRefillOkDenied(shown) {
  if (!shown || typeof shown !== 'object') return false
  if (shown.refill_ok === false) return true
  return !!(shown.task && typeof shown.task === 'object' && shown.task.refill_ok === false)
}

function isLiveService(row) {
  const text = liveServiceText(row)
  return LIVE_SERVICE_KEYWORDS.some((kw) => text.includes(kw))
}

// Which of the three human-only classes a row's text names, or null. PURE: one text pass,
// clause by clause, so a clause about WORDS (錯字/typo/文案/文件) never reads as a hardware request
// and a line that only reads a branch back never reads as a delete. The title prefix is its
// own class and is checked on the title alone (outer and nested task), never on the body.
function humanOnlyKind(row) {
  if (!row || typeof row !== 'object') return null
  const titleOf = (r) => String((r && (r.title ?? (r.task && r.task.title))) || '')
  if (HETERO_OFFLOAD_TITLE_RE.test(titleOf(row)) || HETERO_OFFLOAD_TITLE_RE.test(titleOf(row.task))) return 'hetero_offload_title'
  const lines = liveServiceText(row).split('\n')
  for (const line of lines) {
    // Clauses that ask for a text fix drop out; the rest of the line still counts.
    const asks = line.split(CLAUSE_SPLIT_RE).filter((c) => !TEXT_FIX_RE.test(c))
    if (asks.some((c) => OVERCLOCK_RE.test(c) || (HARDWARE_RE.test(c) && HARDWARE_CHANGE_RE.test(c)))) return 'display_or_clock'
    if (asks.some((c) => DELETE_RE.test(c) && BRANCH_OBJECT_RE.test(c))) return 'branch_or_worktree_delete'
  }
  return null
}

// THE one non-auto-dispatch judgment, extended (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174): it
// answers 'live_service' for the running-service keywords and one of the three human-only kind
// names otherwise, or null when nothing refuses. `row` and `shown` are judged separately so an
// empty field on one cannot hide the other's text — the same rule isLiveService already followed.
// Callers keep ONE call site and render the kind from the return value.
function nonAutoDispatchKind(row, shown) {
  for (const r of [row, shown]) {
    if (!r || typeof r !== 'object') continue
    if (isLiveService(r)) return 'live_service'
    const kind = humanOnlyKind(r)
    if (kind) return kind
  }
  return null
}

// Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): an unmarked ticket may be
// auto-opened unless it EXPLICITLY says not to. Only this text refuses.
const AUTO_OPEN_DENY_RE = /不要自動開|不要自動派|no[ _-]?auto[ _-]?refill|do[ _-]?not[ _-]?auto/i
function isAutoOpenDenied(row, shown) {
  const textOf = (r) => mergedTextParts(r).join('\n')
  return AUTO_OPEN_DENY_RE.test(textOf(row) + '\n' + textOf(shown))
}

module.exports = {
  LIVE_SERVICE_KEYWORDS,
  HETERO_OFFLOAD_TITLE_RE,
  isRefillOptedIn,
  refillMark,
  hasCmdDoneWhen,
  defaultRefillEligible,
  normalizeShowRow,
  parseRefillOkList,
  readRefillOkList,
  refillOkFilePath,
  liveServiceText,
  isLiveService,
  humanOnlyKind,
  nonAutoDispatchKind,
  isAutoOpenDenied,
  shownRefillOkDenied,
}
