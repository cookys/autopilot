'use strict'
// refill-pick-skip.js — ONE definition of the refill PICK skips that are not
// "already in flight": L/XL needs a plan first, and a seat's own recently
// opened ticket stays with the opener. Queue PICK, --target PICK, and the
// pinned --task / --target --task admission all read these predicates from
// here so the three entries cannot drift (Fleet-Task 01MABAFZC0MGRJQNGQ9DEPCBXG).
//
//   sizeRequiresPlan(row)  { reason:'size_requires_plan', size } | null
//   selfOpenedRecent(row, seat, minutes, nowMs?)  { reason:'self_opened_recent', ageMin } | null
//   refillPickSkip(row, seat, minutes, nowMs?)    size first, then self-opened
//   formatSkipLine(id, skip)  the `refill: skip task=… reason=…` line
//   encodeSkip(skip)          pinned-path verdict token
//
// A row with no size field stays pickable. Another seat's ticket is unaffected
// by the self-opened window. Pure: no I/O; callers own defaults and policy.

const { seatMember } = require('./dispatch-skip.js')

function sizeRequiresPlan(row) {
  if (!row || typeof row !== 'object') return null
  if (row.size === null || row.size === undefined || String(row.size).trim() === '') return null
  const sizeUp = String(row.size).trim().toUpperCase()
  if (sizeUp === "L" || sizeUp === "XL") {
    return { reason: 'size_requires_plan', size: sizeUp }
  }
  return null
}

function selfOpenedRecent(row, refillSeat, selfOpenedSkipMinutes, nowMs) {
  if (!row || typeof row !== 'object') return null
  const requesterTok = seatMember(row.requester) || seatMember(row.requester_addr)
  const refillMem = seatMember(refillSeat)
  if (!(requesterTok && refillMem && requesterTok === refillMem)) return null
  const opened = Date.parse(String(row.created_at || ''))
  if (!Number.isFinite(opened)) return null
  const now = nowMs == null ? Date.now() : nowMs
  const ageMin = Math.max(0, Math.floor((now - opened) / 60000))
  if (ageMin < selfOpenedSkipMinutes) {
    return { reason: 'self_opened_recent', ageMin }
  }
  return null
}

function refillPickSkip(row, refillSeat, selfOpenedSkipMinutes, nowMs) {
  return sizeRequiresPlan(row) || selfOpenedRecent(row, refillSeat, selfOpenedSkipMinutes, nowMs)
}

function formatSkipLine(id, skip) {
  if (!skip || !skip.reason) return ''
  if (skip.reason === 'size_requires_plan') {
    return `refill: skip task=${id} reason=size_requires_plan size=${skip.size}`
  }
  if (skip.reason === 'self_opened_recent') {
    return `refill: skip task=${id} reason=self_opened_recent age_min=${skip.ageMin}`
  }
  return ''
}

function encodeSkip(skip) {
  if (!skip || !skip.reason) return 'ok'
  if (skip.reason === 'size_requires_plan') return `size_requires_plan:${skip.size}`
  if (skip.reason === 'self_opened_recent') return `self_opened_recent:${skip.ageMin}`
  return 'ok'
}

module.exports = {
  sizeRequiresPlan,
  selfOpenedRecent,
  refillPickSkip,
  formatSkipLine,
  encodeSkip,
}
