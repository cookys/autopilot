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

// Parse one refill-ok.tsv text. Returns { map: Map<id, 'yes'|'no'>, bad: boolean }.
// A line is: <26-char id> <whitespace> yes|no (a tab or any run of spaces),
// extra columns ignored, `#` comments and blank lines skipped, a leading UTF-8
// BOM stripped. Any malformed line sets bad (the caller treats affected
// tickets as unmarked and says so); a duplicate id with conflicting values
// resolves to 'no' (a duplicate with the same value is fine).
function parseRefillOkList(text) {
  const map = new Map()
  let bad = false
  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2 || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(parts[0].trim())
      || !['yes', 'no'].includes(parts[1].trim())) {
      bad = true
      continue
    }
    const id = parts[0].trim()
    const val = parts[1].trim()
    const prev = map.get(id)
    if (prev !== undefined && prev !== val) map.set(id, 'no')
    else map.set(id, val)
  }
  return { map, bad }
}

// Read the list file once. Returns { map, status } where status is 'ok',
// 'missing', 'unreadable' or 'bad_format' (bad_format keeps the parsed map
// for the well-formed lines but the caller must still report it). NEVER writes.
function readRefillOkList(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    return { map: new Map(), status: e && e.code === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  const { map, bad } = parseRefillOkList(text)
  return { map, status: bad ? 'bad_format' : 'ok' }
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

// Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): an unmarked ticket may be
// auto-opened unless it EXPLICITLY says not to. Only this text refuses.
const AUTO_OPEN_DENY_RE = /不要自動開|不要自動派|no[ _-]?auto[ _-]?refill|do[ _-]?not[ _-]?auto/i
function isAutoOpenDenied(row, shown) {
  const textOf = (r) => mergedTextParts(r).join('\n')
  return AUTO_OPEN_DENY_RE.test(textOf(row) + '\n' + textOf(shown))
}

module.exports = {
  LIVE_SERVICE_KEYWORDS,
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
  isAutoOpenDenied,
  shownRefillOkDenied,
}
