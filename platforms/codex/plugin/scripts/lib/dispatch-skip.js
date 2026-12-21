'use strict'
// dispatch-skip.js — ONE definition of "this ticket must not be auto-dispatched".
//
// Both auto-dispatch entries read the same predicate from here, so the sweep and the lane
// owner cannot drift into disagreeing about what is startable:
//   - scripts/refill-sweep.sh  (the courier's seat sweep; starts up to max_start_per_round)
//   - scripts/lane-pipe/queue-owner.sh (the lane owner; starts a fresh implementation lane)
//
// WHY a shared module and not a copy in each script: the 2026-12-18 04:10Z instances were the
// same defect seen from two entries. A copy would have fixed one and left the other.
//
// The three skip classes (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA):
//   state_waiting     the ticket's own state is `waiting`. It is parked, not queued.
//   waiting_on        it carries a typed wait (waiting_on non-empty): something else must move
//                     first. An emptied wait ({} / null / "") is NOT a wait.
//   not_dispatchable  an explicit marker: the ticket has no implementation content to hand a
//                     lane (a long-running intake/collector ticket), so dispatching it burns a
//                     seat on work that has no deliverable.
//
// THE MARKER (minimal — no new fleet field, no new CLI, no schema change):
// The ticket's own TITLE carries the tag `不可派`. The title is already read by both entries
// (`fleet task show`/`fleet tasks --assignee` rows), so the marker costs zero extra calls and
// zero extra state. `fleet task open --kind` cannot carry it: its kinds are a closed enum
// (impl|review|rollout|plan|probe|ops|unclassified) and none of them means "no implementation
// content". A ticket is marked by whoever opens it; the marker is read, never written here.
// Accepted spellings: 不可派, 不可派工, no-dispatch, no_dispatch.
//
// Fail-closed rule for the wait: a wait is present only when a value is demonstrably
// non-empty. `String({})` is "[object Object]", so an older String()-based read treated an
// EMPTIED wait as present and stranded every requeued ticket. This module is the corrected
// shape, shared.
//
//   pinned_to_other_seat  the ticket's to/assignee names a seat other than the refill seat
//                         running this pick (Fleet-Task 01MA8AQTAHF2576FVR06953AYX). An
//                         unnamed ticket, or one named to this seat, stays pickable. A
//                         named other seat is never reassigned to a different engine.
//
// THE ESCALATION WAIT (plan 2026-12-19-lane-pipe-cutover.md §3, unit u2 — Fleet-Task
// 01MA5P35TD47ZYS64P6YQDVNYV): a review/fix loop that ran out of its repair budget stops
// re-dispatching and parks the ticket on the typed wait `needs_review_escalation`. That
// wait is the ONE stop signal shared by both auto entries: ticket-run writes it (the
// escalation), and BOTH refill-sweep and dispatch-refill --target already skip any row
// carrying a non-empty wait — so the shared predicate needs no new class for it. What
// this module adds is the IDENTITY: `escalationWait()` builds the exact value the two
// sides must agree on, so a writer and a reader can never drift onto two spellings of
// the same stop. A different typed wait (a release wait, an external CI wait) is NOT an
// escalation and stays a plain `waiting_on`.
//
// Exports:
//   NO_DISPATCH_TAGS        the accepted marker spellings (lowercased, trimmed for comparison)
//   ESCALATION_WAIT_KIND    the typed wait value that means "the repair loop is spent"
//   escalationWait()        the typed wait value both sides write/read
//   isEscalationWait(w)     true when `w` demonstrably IS the escalation wait
//   notDispatchable(r)      true when the row's title or explicit field carries the marker
//   hasWait(w)              true when waiting_on demonstrably carries a wait
//   namedSeat(row)          the ticket's named to/assignee seat, or '' when unnamed
//   seatMember(value)       the last path segment of a seat token (the refill seat compare)
//   sameSeat(a, b)          true when both tokens name the same member
//   pinnedToOtherSeat(row, seat) true when namedSeat is a different seat than `seat`
//   skipReason(row)         'state_waiting' | 'waiting_on' | 'not_dispatchable' | null
//   occupiesSlot(ev)        true when a restart-reconcile evidence object holds one active slot
//   mayReacquireImplement(ev) true only for a dead attempt with no tip and no live child
//   collectTicketEvidence(task, opts)  reads the four restart sources for one ticket
//
// `skipReason` is PURE: it takes one task row and answers, with no I/O and no state. Callers
// own the surrounding policy (which states are pickable at all, ordering, caps).
//
// RESTART OCCUPANCY (plan 2026-12-19-lane-pipe-cutover.md §4, unit u3): after a restart the
// --target round and claim reclaim share ONE predicate. A ticket with a committed tip, an
// unreconciled run row, a live persisted child, or a blocked completion row occupies one
// active slot and must not be re-dispatched as implement. The only continuation is the
// completion queue's review/gate/merge for (task, SHA). Implement re-acquire is allowed
// only when the attempt is confirmed dead, there is no committed tip, and no live child.

const NO_DISPATCH_TAGS = ['不可派', '不可派工', 'no-dispatch', 'no_dispatch']

// The typed wait a spent repair loop parks the ticket on. One spelling, one place: ticket-run
// writes it through `fleet task progress <id> waiting --waiting-on <value>`, and both auto
// entries read it back through the shared hasWait() below (any non-empty wait already stops
// the pick). Keeping the literal here is what stops a writer from parking on a value the
// readers do not recognize as the same stop.
const ESCALATION_WAIT_KIND = 'needs_review_escalation'

const escalationWait = () => ESCALATION_WAIT_KIND

// The wait token of a waiting_on value: fleet stores it as an object ({kind,target,raw,id}),
// an older row may carry a bare string. `raw` is what the writers put there (see
// release-wait-backfill.js / land-branch.js), so a raw match and a kind match are both read.
function waitToken(waiting) {
  if (waiting === null || waiting === undefined) return ''
  if (typeof waiting === 'object') {
    if (Array.isArray(waiting)) return waiting.map((x) => String(x).trim()).filter(Boolean).join(' ')
    return [waiting.kind, waiting.raw].map((v) => (v === null || v === undefined ? '' : String(v).trim())).filter(Boolean).join(' ')
  }
  return String(waiting).trim()
}

// True when this wait IS the escalation stop. Matched on the whole token, not as a substring:
// a wait that merely CONTAINS the phrase is a different wait and must stay a plain waiting_on.
function isEscalationWait(waiting) {
  const token = waitToken(waiting)
  if (!token) return false
  return token.split(/[\s,]+/).includes(ESCALATION_WAIT_KIND)
}

const nonEmpty = (v) => v !== null && v !== undefined && String(v).trim() !== ''

// An explicit field is the strongest form: `not_dispatchable: true` (or a non-empty string)
// on the row itself. The title tag is the minimal marker; this field is for a caller that
// already has structured data and wants to set it without touching the title.
function marked(row) {
  if (!row || typeof row !== 'object') return false
  const flag = row.not_dispatchable ?? row.no_dispatch
  if (flag === true) return true
  if (typeof flag === 'string' && flag.trim() !== '') return true
  const title = typeof row.title === 'string' ? row.title : ''
  if (!title) return false
  const hay = title.toLowerCase()
  return NO_DISPATCH_TAGS.some((tag) => hay.includes(tag))
}

// A wait is present only when a demonstrably non-empty value sits in it. fleet stores
// waiting_on as an object with kind/target/raw/id; a requeued ticket's emptied object is not
// a wait. A bare string is a wait when it is not blank.
function hasWait(waiting) {
  if (waiting === null || waiting === undefined) return false
  if (typeof waiting === 'object') {
    if (Array.isArray(waiting)) return waiting.length > 0
    return ['kind', 'target', 'raw', 'id'].some((k) => nonEmpty(waiting[k]))
  }
  return String(waiting).trim() !== ''
}

function seatToken(value) {
  if (value == null) return ''
  if (typeof value === 'object') {
    if (typeof value.member === 'string' && value.member.trim()) return value.member.trim()
    if (typeof value.addr === 'string' && value.addr.trim()) return value.addr.trim()
    if (typeof value.address === 'string' && value.address.trim()) return value.address.trim()
    return ''
  }
  return String(value).trim()
}

function seatMember(value) {
  const token = seatToken(value)
  if (!token) return ''
  const parts = token.replace(/@.*$/, '').split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : ''
}

// The named assignee: `to` wins when present (dispatch target), else assignee_addr, else assignee.
function namedSeat(row) {
  if (!row || typeof row !== 'object') return ''
  return seatToken(row.to) || seatToken(row.assignee_addr) || seatToken(row.assignee)
}

function pinnedToOtherSeat(row, seat) {
  const named = seatMember(namedSeat(row))
  const self = seatMember(seat)
  return Boolean(named && self && named !== self)
}

function sameSeat(a, b) {
  const left = seatMember(a)
  const right = seatMember(b)
  return Boolean(left && right && left === right)
}

// One row -> the skip class, or null when nothing here says "skip". The caller decides which
// states are pickable before calling this; a row in a non-pickable state is not this
// module's business. Seat pinning is separate: skipReason stays seat-agnostic.
function skipReason(row) {
  if (!row || typeof row !== 'object') return null
  if (String(row.state || '') === 'waiting') return 'state_waiting'
  if (marked(row)) return 'not_dispatchable'
  if (hasWait(row.waiting_on)) return 'waiting_on'
  return null
}

const TERMINAL_COMPLETION = new Set(['merged', 'handed_in', 'readback'])

// Occupancy is a slot hold, not a pick skip: a blocked row keeps the slot until a typed
// waiting_on is released (emptied). A live child or a committed tip always holds.
// An unreconciled run occupies until the restart pass has reconciled it; after that,
// only a tip, a blocked/unsettled completion row, or a live child keeps the slot.
// A leftover remote feat ref is not a tip once that task's completion rows are all
// terminal (merged/handed_in/readback).
function occupiesSlot(ev) {
  if (!ev || typeof ev !== 'object') return false
  if (ev.committedTip) return true
  if (ev.liveChild) return true
  if (ev.blocked) return true
  if (ev.unsettled) return true
  if (ev.unreconciledRun && !ev.reconciled) return true
  return false
}

function mayReacquireImplement(ev) {
  if (!ev || typeof ev !== 'object') return false
  if (!ev.deadAttempt) return false
  if (ev.liveChild) return false
  if (occupiesSlot(ev)) return false
  return true
}

function readJson(file) {
  try { return JSON.parse(require('fs').readFileSync(file, 'utf8')) } catch { return null }
}

function pidStateOf(pid, procRoot) {
  const fs = require('fs')
  const path = require('path')
  if (procRoot) {
    try {
      const s = fs.readFileSync(path.join(procRoot, String(pid)), 'utf8').split('\n')[0].trim()
      if (s === 'alive' || s === 'dead' || s === 'unknown') return s
    } catch { return 'unknown' }
    return 'unknown'
  }
  if (!/^[0-9]+$/.test(String(pid || ''))) return 'unknown'
  try { process.kill(Number(pid), 0); return 'alive' } catch (e) {
    if (e && e.code === 'EPERM') return 'unknown'
    try { fs.statSync('/proc/' + pid); return 'unknown' } catch { return 'dead' }
  }
}

function gitOut(repo, args, maxBuffer) {
  if (!repo) return null
  const r = require('child_process').spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout: 20000, ...(maxBuffer ? { maxBuffer } : {}), env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (r.status !== 0) return null
  return (r.stdout || '').trim()
}

function runDirTask(runDir) {
  const fs = require('fs')
  const path = require('path')
  const run = readJson(path.join(runDir, 'run.json'))
  if (run && typeof run.task === 'string' && run.task) return run.task
  let text = ''
  try { text = fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8') } catch { return '' }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row.task === 'string' && row.task) return row.task
    } catch {}
  }
  return ''
}

function readLaunchLog(file) {
  const rec = readJson(file)
  if (rec && typeof rec === 'object') return rec
  const fs = require('fs')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  let last = null
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row === 'object' && (row.dispatch_pid != null || row.started_epoch != null)) last = row
    } catch {}
  }
  return last
}

function probeLaunchLog(childPath) {
  const fs = require('fs')
  const path = require('path')
  const candidates = []
  if (childPath.endsWith('.child.json')) {
    const stem = childPath.slice(0, -'.child.json'.length)
    candidates.push(stem + '.log', stem + '.qwen4.log', stem + '.q4l.log')
  } else if (path.basename(childPath) === 'child.json') {
    const dir = path.dirname(childPath)
    candidates.push(path.join(dir, 'qwen4.log'), path.join(dir, 'q4l.log'), path.join(dir, 'dispatch.log'))
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith('.qwen4.log') || name.endsWith('.q4l.log') || name.endsWith('.log')) {
          candidates.push(path.join(dir, name))
        }
      }
    } catch {}
  }
  for (const file of candidates) {
    const rec = readLaunchLog(file)
    if (rec) return rec
  }
  return null
}

function fleetChildLive(identity) {
  if (!identity) return null
  const bin = process.env.AUTOPILOT_FLEET_BIN || process.env.FLEET_BIN || ''
  if (!bin) return null
  const r = require('child_process').spawnSync(bin, ['child', 'live', '--json'], {
    encoding: 'utf8', timeout: 10000,
  })
  if (r.status !== 0) return null
  let doc
  try { doc = JSON.parse(r.stdout || '') } catch { return null }
  if (!doc || !Array.isArray(doc.seats)) return null
  for (const seat of doc.seats) {
    if (!seat || !Array.isArray(seat.children)) continue
    for (const child of seat.children) {
      const id = child && (child.child || child.id || child.name)
      if (id === identity) return true
    }
  }
  return false
}

function scanChildRecords(task, runsDirs, procRoot) {
  const fs = require('fs')
  const path = require('path')
  const out = { present: false, live: false, identity: '', epoch: '', pid: '' }
  for (const dir of runsDirs) {
    if (!dir) continue
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const name of names) {
      const p = path.join(dir, name)
      let rec = null
      let recPath = ''
      if (name === 'child.json' || name.endsWith('.child.json') || name.startsWith(task + '.')) {
        if (name.endsWith('.child.json') || name === 'child.json') {
          rec = readJson(p)
          recPath = p
        }
      }
      if (!rec && fs.existsSync(path.join(p, 'child.json'))) {
        rec = readJson(path.join(p, 'child.json'))
        recPath = path.join(p, 'child.json')
      }
      if (!rec || typeof rec !== 'object') continue
      let recTask = typeof rec.task === 'string' ? rec.task : (name.startsWith(task) ? task : '')
      if (!recTask && recPath && path.basename(recPath) === 'child.json' && path.basename(path.dirname(recPath)) !== 'runs') {
        recTask = runDirTask(path.dirname(recPath))
      }
      if (recTask && recTask !== task) continue
      if (!recTask && !name.includes(task) && rec.run_id !== task) {
        if (!(typeof rec.run_id === 'string' && rec.run_id.includes(task))) continue
      }
      out.present = true
      if (typeof rec.child === 'string' && rec.child) out.identity = rec.child
      if (rec.epoch != null) out.epoch = String(rec.epoch)
      else if (rec.started_epoch != null) out.epoch = String(rec.started_epoch)
      else if (typeof rec.at === 'string') out.epoch = rec.at
      const pid = rec.dispatch_pid || rec.pid || rec.executor
      if (pid != null) out.pid = String(pid)
      const logRec = recPath ? probeLaunchLog(recPath) : null
      if (logRec && typeof logRec === 'object') {
        if (!out.pid && logRec.dispatch_pid != null) out.pid = String(logRec.dispatch_pid)
        if (!out.epoch && logRec.started_epoch != null) out.epoch = String(logRec.started_epoch)
      }
    }
  }
  if (out.present && out.pid) {
    const st = pidStateOf(out.pid, procRoot)
    if (st === 'alive') out.live = true
    else if (st === 'unknown') out.live = true // unknown is never seized
  } else if (out.present && !out.pid) {
    const fleetLive = fleetChildLive(out.identity)
    if (fleetLive === true) out.live = true
    else if (fleetLive === false) out.live = false
    else out.live = true // unconfirmed identity stays live (do not seize)
  }
  return out
}

function mergeCompletionJournal(base, journalText) {
  if (!base || typeof base !== 'object') return null
  let row = base
  if (!journalText) return row
  for (const line of String(journalText).split('\n')) {
    if (!line.trim()) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    if (j && j.u === true && j.state && typeof j.state === 'object') {
      row = Object.assign({}, row, j.state)
    }
  }
  return row
}

function completionRowsFor(task, store) {
  const fs = require('fs')
  const path = require('path')
  const cq = path.join(__dirname, 'completion-queue.js')
  if (fs.existsSync(cq)) {
    const r = require('child_process').spawnSync(process.execPath, [cq, 'list', '--store', store, '--task', task], {
      encoding: 'utf8', timeout: 20000,
    })
    if (r.status === 0) {
      try {
        const parsed = JSON.parse(r.stdout || '')
        if (parsed && Array.isArray(parsed.rows)) return parsed.rows
      } catch {}
    }
  }
  const dir = path.join(store, 'completion', task)
  let names = []
  try { names = fs.readdirSync(dir) } catch { return [] }
  const rows = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.journal.jsonl')) continue
    const base = readJson(path.join(dir, name))
    let journalText = ''
    try { journalText = fs.readFileSync(path.join(dir, name.replace(/\.json$/, '.journal.jsonl')), 'utf8') } catch {}
    const row = mergeCompletionJournal(base, journalText)
    if (row && typeof row === 'object') rows.push(row)
  }
  return rows
}

function attemptsFor(task, store) {
  const fs = require('fs')
  const path = require('path')
  const dir = path.join(store, 'completion', 'attempts', task)
  let names = []
  try { names = fs.readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const rec = readJson(path.join(dir, name))
    if (rec && typeof rec === 'object') out.push(rec)
  }
  return out
}

function attemptIsBlocked(rec) {
  if (!rec || typeof rec !== 'object') return false
  const detail = String(rec.detail || '')
  return detail.startsWith('blocked:') || String(rec.state || '') === 'blocked'
}

// One git log per repoRoot per process: every task-tip check on the same repo reads this set.
// SEMANTIC DIFFERENCE from the old per-ref `git log -20 <ref>` walk: one command cannot cap
// each ref at its last 20 commits, so this asks for every commit on refs/heads + refs/remotes
// not reachable from origin/develop (also excluding local develop; */HEAD is not walked because
// a remote HEAD symref duplicates its target branch's commits). That is a SUPERSET of the old
// per-ref recent window: it still excludes develop/origin/develop and detached HEAD, and never
// misses a recent trailer, but it can see older-than-20 commits ahead of develop on another
// branch. When origin/develop is absent it falls back to excluding local develop if present
// (or walking all branches/remotes when neither exists) and never throws.
const gitTaskTipCache = new Map()

function gitTaskTips(repoRoot) {
  const tips = new Set()
  const refs = gitOut(repoRoot, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
  if (refs === null) {
    console.error('dispatch-skip: git for-each-ref failed; querying task individually')
    return null
  }
  const excludes = []
  for (const ref of refs.split('\n').filter(Boolean)) {
    if (ref === 'refs/heads/develop' || ref === 'refs/remotes/origin/develop') excludes.push(ref)
  }
  const args = ['log', '--branches', '--remotes', '--format=%B%x1e', '--grep=^Fleet-Task:']
  if (excludes.length) args.push('--not', ...excludes)
  const log = gitOut(repoRoot, args, 256 * 1024 * 1024)
  if (log === null) {
    console.error('dispatch-skip: git log failed; querying task individually')
    return null
  }
  const prefix = 'Fleet-Task: '
  for (const raw of log.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith(prefix)) continue
    const id = line.slice(prefix.length)
    if (id) tips.add(id)
  }
  return tips
}

function gitHasTaskTip(task, repoRoot) {
  if (!repoRoot || !task) return false
  if (!gitTaskTipCache.has(repoRoot)) {
    gitTaskTipCache.set(repoRoot, gitTaskTips(repoRoot))
  }
  const tips = gitTaskTipCache.get(repoRoot)
  if (tips) return tips.has(task)
  const excludes = ['refs/heads/develop', 'refs/remotes/origin/develop'].filter(ref =>
    gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', ref]) !== null)
  const escapedTask = task.replace(/[\\.^$|?*+(){}\[\]]/g, '\\$&')
  const args = ['log', '--branches', '--remotes', '-1', '--format=%H', '--extended-regexp', `--grep=^[[:space:]]*Fleet-Task: ${escapedTask}[[:space:]]*$`]
  if (excludes.length) args.push('--not', ...excludes)
  const result = gitOut(repoRoot, args)
  if (result === null) {
    console.error('dispatch-skip: individual git log failed; treating task as occupied')
    return true
  }
  return Boolean(result)
}

function startsMention(task, stateDir) {
  const fs = require('fs')
  const path = require('path')
  const file = path.join(stateDir, 'refill-sweep-starts.jsonl')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return false }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && row.task === task) return true
    } catch {}
  }
  return false
}

function pipeResultMentions(task, stateDir) {
  const fs = require('fs')
  const path = require('path')
  for (const file of [path.join(stateDir, 'pipe.result'), path.join(stateDir, 'runs', 'pipe.result')]) {
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    if (text.includes(task)) return true
  }
  return false
}

// Four sources named by u3: STATE/runs/, pipe.result, refill-sweep-starts.jsonl, git refs.
// Also reads the durable completion queue and persisted child identity.
function collectTicketEvidence(task, opts) {
  const o = opts || {}
  const stateDir = o.stateDir || ''
  const store = o.claimStore || (stateDir ? require('path').join(stateDir, 'refill-claims') : '')
  const repoRoot = o.repoRoot || ''
  const procRoot = o.procRoot || process.env.REFILL_CLAIM_PROC_ROOT || ''
  const runsDirs = []
  if (o.runsDir) runsDirs.push(o.runsDir)
  if (stateDir) {
    runsDirs.push(require('path').join(stateDir, 'runs'))
    runsDirs.push(stateDir)
  }
  const child = scanChildRecords(task, runsDirs, procRoot)
  const rows = store ? completionRowsFor(task, store) : []
  const attempts = store ? attemptsFor(task, store) : []
  const openAttempts = attempts.filter((a) => a.state === 'open')
  let committedTip = gitHasTaskTip(task, repoRoot)
  let blocked = attempts.some(attemptIsBlocked)
  let unsettled = false
  let completionSeen = false
  let completionAllTerminal = true
  for (const row of rows) {
    if (row.superseded_by) continue
    completionSeen = true
    const stage = String(row.stage || '')
    if (TERMINAL_COMPLETION.has(stage)) continue
    completionAllTerminal = false
    unsettled = true
    if (row.commit_sha) committedTip = true
    if (stage === 'blocked') blocked = true
  }
  // After land the local feat branch is deleted, but origin/feat/auto-<id8> usually
  // remains and still carries Fleet-Task. Once every completion row is terminal,
  // that leftover git tip must not keep the seat water level. Keep git-tip
  // occupancy when no completion row exists yet (crash after commit, before attach).
  if (completionSeen && completionAllTerminal && !unsettled) committedTip = false
  const unreconciledRun = openAttempts.length > 0 || (child.present && !child.live) || startsMention(task, stateDir) || pipeResultMentions(task, stateDir)
  let deadAttempt = false
  if (openAttempts.length > 0) {
    deadAttempt = openAttempts.every((a) => pidStateOf(a.executor, procRoot) === 'dead')
  } else if (child.present && !child.live) {
    deadAttempt = true
  }
  return {
    task,
    committedTip,
    unreconciledRun,
    liveChild: child.live,
    blocked,
    unsettled,
    deadAttempt,
    reconciled: Boolean(o.reconciled),
    childIdentity: child.identity,
    childEpoch: child.epoch,
    childPid: child.pid,
    waiting_on: o.waiting_on,
  }
}

module.exports = {
  NO_DISPATCH_TAGS,
  ESCALATION_WAIT_KIND,
  escalationWait,
  isEscalationWait,
  notDispatchable: marked,
  hasWait,
  namedSeat,
  seatMember,
  sameSeat,
  pinnedToOtherSeat,
  skipReason,
  occupiesSlot,
  mayReacquireImplement,
  collectTicketEvidence,
}