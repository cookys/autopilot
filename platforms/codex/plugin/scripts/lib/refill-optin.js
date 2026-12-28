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
//   1. row.refill_ok === true  → opt-in.  false → no (beats the list).
//   2. row.refill_ok missing / null / empty string → the local list: only an
//      exact `yes` entry for this id opts in.
//   3. anything else (string "true", number, object) → no, and the list is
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
function isRefillOptedIn(row, list) {
  if (!row || typeof row !== 'object') return false
  const v = row.refill_ok
  if (typeof v === 'boolean') return v
  if (v === null || v === undefined || v === '') {
    return !!(list && list.get(row.task_id || row.id) === 'yes')
  }
  return false // non-boolean (e.g. string "true"): never look at the list
}

// Parse one refill-ok.tsv text. Returns { map: Map<id, 'yes'|'no'>, bad: boolean }.
// A line is: <26-char id> TAB yes|no, extra columns ignored, `#` comments and
// blank lines skipped. Any malformed line sets bad (the caller treats affected
// tickets as unmarked and says so); a duplicate id with conflicting values
// resolves to 'no' (a duplicate with the same value is fine).
function parseRefillOkList(text) {
  const map = new Map()
  let bad = false
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const parts = line.split('\t')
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

// The text the live_service refusal scans: title, body, done_when. Only used
// to REFUSE. `row` may carry them at top level or under row.task.
function liveServiceText(row) {
  const r = row && typeof row === 'object' ? (row.task && typeof row.task === 'object' ? row.task : row) : {}
  return [r.title, r.body, r.done_when, r.doneWhen].filter((v) => typeof v === 'string').join('\n')
}

function isLiveService(row) {
  const text = liveServiceText(row)
  return LIVE_SERVICE_KEYWORDS.some((kw) => text.includes(kw))
}

module.exports = {
  LIVE_SERVICE_KEYWORDS,
  isRefillOptedIn,
  parseRefillOkList,
  readRefillOkList,
  refillOkFilePath,
  liveServiceText,
  isLiveService,
}
