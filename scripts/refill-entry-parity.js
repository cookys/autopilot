#!/usr/bin/env node
'use strict'
// Offline comparison of the three refill entries' eligibility judgment over one saved batch of tickets.
// Read-only: no fleet calls. Each non-terminal ticket is judged as its assignee seat, with the ctx each entry builds.
//   scan   = scripts/refill-sweep.sh seat_queue_rows
//   target = scripts/dispatch-refill.sh queue pick (--target round and classic pick)
//   pinned = scripts/dispatch-refill.sh pinned_verdict_run (--task)
// Usage: refill-entry-parity.js --tasks <`fleet tasks --json` file> --shows <dir of <id>.json> [--list <refill-ok.tsv>]
// Exit 0 = no difference, 1 = differences, 2 = usage.
const fs = require('fs')
const path = require('path')
const { eligibilityVerdict, pinnedEligibility } = require('./lib/dispatch-eligibility')
const { readRefillOkList, normalizeShowRow } = require('./lib/refill-optin')

const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? '' : process.argv[i + 1] || '' }
const tasksFile = arg('--tasks'), showsDir = arg('--shows'), listFile = arg('--list')
if (!tasksFile || !showsDir) { process.stderr.write('usage: refill-entry-parity.js --tasks <json> --shows <dir> [--list <tsv>]\n'); process.exit(2) }

const parsed = JSON.parse(fs.readFileSync(tasksFile, 'utf8'))
const rows = Array.isArray(parsed) ? parsed : parsed.tasks || []
const list = listFile ? readRefillOkList(listFile) : { map: new Map(), status: 'ok' }
const selfOpenedSkipMinutes = Number(JSON.parse(fs.readFileSync(path.join(__dirname, 'lib', 'refill-defaults.json'), 'utf8')).self_opened_skip_minutes)
const nowMs = Date.now()
const TERMINAL = new Set(['accepted', 'rejected', 'cancelled', 'done', 'closed', 'expired', 'failed', 'lost', 'superseded'])

const readShow = (id) => {
  try { return JSON.parse(fs.readFileSync(path.join(showsDir, `${id}.json`), 'utf8')) } catch { return null }
}
const label = (v) => (v.ok ? 'ok' : v.reason)
const seatOf = (a) => (a && typeof a === 'object' ? [a.namespace, a.courier, a.member].filter(Boolean).join('/') : String(a || ''))

const counts = { scan: {}, target: {}, pinned: {} }
const diffs = []
let judged = 0, noShow = 0, relaxed = 0
for (const row of rows) {
  const id = row && (row.task_id || row.id)
  if (!id || TERMINAL.has(String(row.state || ''))) continue
  const shownRaw = readShow(id)
  if (!shownRaw) { noShow++; continue }
  judged++
  const base = { refillSeat: seatOf(row.assignee), selfOpenedSkipMinutes, nowMs, approvals: () => ({ status: 'unreadable' }) }
  const optin = { list: list.map, listStatus: list.status, show: () => normalizeShowRow(shownRaw) }
  const v = {
    scan: label(eligibilityVerdict(row, { ...base, optin })),
    target: label(eligibilityVerdict(row, { ...base, optin })),
    pinned: label(pinnedEligibility(shownRaw, row, { ...base, optin: { list: list.map, listStatus: list.status }, history: [] })),
  }
  for (const e of Object.keys(counts)) counts[e][v[e]] = (counts[e][v[e]] || 0) + 1
  // The one legal pin difference: the seat's own task_accepted / running ticket.
  if (v.scan === 'state_not_pickable' && v.pinned !== v.scan && (row.state === 'task_accepted' || row.state === 'running') &&
      // ownHeld explains it only if the pin then gives the same verdict (show fills the gaps in the queue row).
      v.pinned === label(eligibilityVerdict({ ...normalizeShowRow(shownRaw), ...row }, { ...base, optin, ownHeld: true }))) {
    relaxed++
    if (v.target === v.scan) continue
  }
  if (v.scan !== v.target || v.scan !== v.pinned) diffs.push(`DIFF ${id} state=${row.state} scan=${v.scan} target=${v.target} pinned=${v.pinned}`)
}

console.log(`judged=${judged} no_show=${noShow} allowed_pin_relaxation=${relaxed} differences=${diffs.length}`)
for (const [entry, c] of Object.entries(counts)) {
  console.log(`${entry}: ${Object.keys(c).sort().map((k) => `${k}=${c[k]}`).join(' ')}`)
}
for (const d of diffs) console.log(d)
// A ticket without a show was not compared: the report is incomplete, not clean.
if (noShow || !judged) console.log(`INCOMPLETE judged=${judged} no_show=${noShow}`)
process.exit(diffs.length ? 1 : noShow || !judged ? 2 : 0)
