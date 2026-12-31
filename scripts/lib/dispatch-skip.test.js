require('./test-tmp').isolateTmp('ds-');
'use strict'
// dispatch-skip.test.js — the ONE "must not be auto-dispatched" predicate both dispatch
// entries read (Fleet-Task 01MA3NH4YPFTAHZJJ40EMV91EA).
//
// Negative controls (each asserted below, and shown red by mutating the module):
//   NC1  state=waiting alone must skip. Mutate the state check away -> row is pickable.
//   NC2  a non-empty typed wait must skip. Mutate hasWait to always false -> pickable.
//   NC3  the 不可派 marker must skip. Mutate notDispatchable to always false -> pickable.
//   NC4  an EMPTIED wait ({} / null / "") must NOT skip: the retired String() shape read
//        String({}) as "[object Object]" and stranded every requeued ticket.
//   NC5  the escalation wait is matched on the WHOLE token: a wait that merely contains the
//        phrase must not be read as the repair-loop stop.
const assert = require('node:assert')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  NO_DISPATCH_TAGS, ESCALATION_WAIT_KIND, escalationWait, isEscalationWait,
  hasWait, notDispatchable, skipReason, pinnedToOtherSeat,
  occupiesSlot, mayReacquireImplement, collectTicketEvidence,
} = require('./dispatch-skip.js')

const row = (over) => ({ task_id: '01AAAAAAAAAAAAAAAAAAAAAAAA', state: 'open', ...over })

test('a waiting ticket is skipped on its own state', () => {
  assert.equal(skipReason(row({ state: 'waiting' })), 'state_waiting')
})

test('a non-empty typed wait is skipped', () => {
  // fleet stores waiting_on as an object with kind/target/raw/id.
  assert.equal(skipReason(row({ waiting_on: { kind: 'task', target: '01BBBBBBBBBBBBBBBBBBBBBBBB' } })), 'waiting_on')
  assert.equal(skipReason(row({ waiting_on: 'external:ci-run' })), 'waiting_on')
})

test('an emptied wait is NOT a wait (NC4: the retired String() shape stranded requeued tickets)', () => {
  for (const waiting of [null, undefined, {}, { kind: '', target: '', raw: '', id: '' }, '', '   ']) {
    assert.equal(skipReason(row({ waiting_on: waiting })), null,
      `emptied wait ${JSON.stringify(waiting)} must stay pickable`)
    assert.equal(hasWait(waiting), false)
  }
})

test('the 不可派 marker skips a ticket with no implementation content', () => {
  for (const tag of NO_DISPATCH_TAGS) {
    assert.equal(skipReason(row({ title: `長期用量收件 ${tag}` })), 'not_dispatchable', `tag ${tag}`)
  }
  // Case-insensitive and order-independent: the tag sits inside the title, not on it.
  assert.equal(skipReason(row({ title: 'NO_DISPATCH: usage collector' })), 'not_dispatchable')
  assert.equal(notDispatchable(row({ title: '不可派工' })), true)
})

test('an explicit not_dispatchable field skips without a title tag', () => {
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: true })), 'not_dispatchable')
  assert.equal(skipReason(row({ title: 'plain', no_dispatch: 'long-running' })), 'not_dispatchable')
  // A false/blank field is not a marker: only the title tag decides.
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: false })), null)
  assert.equal(skipReason(row({ title: 'plain', not_dispatchable: '' })), null)
})

test('state_waiting wins over the others, and a plain open ticket is pickable', () => {
  // Both parked and marked: the state is the stronger statement, so it is the one reported.
  assert.equal(skipReason(row({ state: 'waiting', title: '不可派', waiting_on: { kind: 'task' } })), 'state_waiting')
  // A marked ticket that ALSO waits is reported by the marker, not the wait: the marker is the
  // explicit statement from whoever opened the ticket.
  assert.equal(skipReason(row({ title: '不可派', waiting_on: { kind: 'task' } })), 'not_dispatchable')
  assert.equal(skipReason(row({ title: '實作一張單' })), null)
  assert.equal(skipReason(row({})), null)
  assert.equal(skipReason(null), null)
  assert.equal(skipReason('not a row'), null)
})

test('an array wait is a wait only when it carries entries', () => {
  assert.equal(hasWait([]), false)
  assert.equal(hasWait(['external:ci']), true)
})

test('a ticket named to another seat is pinned_to_other_seat; this seat or unnamed is not', () => {
  assert.equal(pinnedToOtherSeat(row({ to: 'fleet-glm--claude', assignee: 'fleet-glm--claude', queue: true }), 'alpha'), true)
  assert.equal(pinnedToOtherSeat(row({ to: 'alpha', assignee: 'alpha' }), 'ns/box/alpha'), false)
  assert.equal(pinnedToOtherSeat(row({ title: 'unnamed' }), 'alpha'), false)
  assert.equal(pinnedToOtherSeat(row({ assignee: { member: 'beta' } }), 'alpha'), true)
})

// ---- the escalation wait (plan 2026-12-19-lane-pipe-cutover.md §3, unit u2) ----
// A spent repair loop parks the ticket on this ONE typed wait; both auto entries skip it
// through the shared hasWait() above. These assertions pin the IDENTITY both sides use.
test('the escalation wait is one spelling, written and read the same way', () => {
  assert.equal(ESCALATION_WAIT_KIND, 'needs_review_escalation')
  assert.equal(escalationWait(), ESCALATION_WAIT_KIND)
  // fleet stores waiting_on as an object with kind/target/raw/id; a bare string is also read.
  for (const waiting of [
    ESCALATION_WAIT_KIND,
    { kind: ESCALATION_WAIT_KIND },
    { raw: ESCALATION_WAIT_KIND },
    { kind: ESCALATION_WAIT_KIND, target: '01BBBBBBBBBBBBBBBBBBBBBBBB' },
  ]) {
    assert.equal(isEscalationWait(waiting), true, `${JSON.stringify(waiting)} must read as the escalation stop`)
  }
})

test('an escalation wait reaches skipReason as a plain waiting_on (the shared class)', () => {
  // No new skip class: the escalation stop IS a typed wait, so both entries already refuse it.
  assert.equal(skipReason(row({ waiting_on: { kind: ESCALATION_WAIT_KIND } })), 'waiting_on')
  assert.equal(skipReason(row({ state: 'waiting', waiting_on: { kind: ESCALATION_WAIT_KIND } })), 'state_waiting')
})

// ---- restart occupancy (plan 2026-12-19-lane-pipe-cutover.md §4, unit u3) ----
test('a committed tip, live child, blocked row, or unsettled completion occupies a slot', () => {
  assert.equal(occupiesSlot({ committedTip: true }), true)
  assert.equal(occupiesSlot({ liveChild: true }), true)
  assert.equal(occupiesSlot({ blocked: true }), true)
  assert.equal(occupiesSlot({ unsettled: true }), true)
  assert.equal(occupiesSlot({ unreconciledRun: true }), true)
  assert.equal(occupiesSlot({ unreconciledRun: true, reconciled: true }), false)
  assert.equal(occupiesSlot({}), false)
  assert.equal(occupiesSlot(null), false)
})

test('implement re-acquire is allowed only for a dead attempt with no tip and no live child', () => {
  assert.equal(mayReacquireImplement({ deadAttempt: true }), true)
  assert.equal(mayReacquireImplement({ deadAttempt: true, committedTip: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: true, liveChild: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: true, blocked: true }), false)
  assert.equal(mayReacquireImplement({ deadAttempt: false }), false)
})

test('journal-merged terminal completion is not unsettled occupancy', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-skip-journal-'))
  const store = path.join(root, 'store')
  const task = '01RCVRSTALEJ0VRNA1MERGED6A'
  const sha = 'a'.repeat(40)
  fs.mkdirSync(path.join(store, 'completion', task), { recursive: true })
  fs.writeFileSync(path.join(store, 'completion', task, `${sha}.json`),
    JSON.stringify({ task, commit_sha: sha, stage: 'committed' }) + '\n')
  fs.writeFileSync(path.join(store, 'completion', task, `${sha}.journal.jsonl`),
    JSON.stringify({ u: true, task, commit_sha: sha, state: { stage: 'merged' } }) + '\n')
  const ev = collectTicketEvidence(task, { claimStore: store, stateDir: root, reconciled: true })
  assert.equal(ev.unsettled, false)
  assert.equal(occupiesSlot(ev), false)
})

function scratchGitRepo(root, task) {
  const { spawnSync } = require('node:child_process')
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, (r.stderr || '') + args.join(' '))
    return (r.stdout || '').trim()
  }
  git(['init', '-q', '-b', 'develop'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'])
  git(['update-ref', 'refs/remotes/origin/develop', 'HEAD'])
  git(['checkout', '-q', '-B', 'feat/auto-staletip'])
  fs.writeFileSync(path.join(repo, 'tip'), task + '\n')
  git(['add', 'tip'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tip', '-m', 'Fleet-Task: ' + task])
  const sha = git(['rev-parse', 'HEAD'])
  git(['update-ref', 'refs/remotes/origin/feat/auto-staletip', sha])
  git(['checkout', '-q', 'develop'])
  git(['branch', '-D', 'feat/auto-staletip'])
  return { repo, sha }
}

test('terminal completion ignores leftover remote git-tip occupancy', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-skip-stale-tip-'))
  const store = path.join(root, 'store')
  const task = '01RCVRSTALETIPREMOTEMERGED'
  const { repo, sha } = scratchGitRepo(root, task)
  fs.mkdirSync(path.join(store, 'completion', task), { recursive: true })
  fs.writeFileSync(path.join(store, 'completion', task, `${sha}.json`),
    JSON.stringify({ task, commit_sha: sha, stage: 'committed' }) + '\n')
  fs.writeFileSync(path.join(store, 'completion', task, `${sha}.journal.jsonl`),
    JSON.stringify({ u: true, task, commit_sha: sha, state: { stage: 'merged' } }) + '\n')
  const ev = collectTicketEvidence(task, { claimStore: store, stateDir: root, repoRoot: repo, reconciled: true })
  assert.equal(ev.unsettled, false)
  assert.equal(ev.committedTip, false)
  assert.equal(occupiesSlot(ev), false)
})

test('git-tip occupancy stays when no completion row exists yet', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-skip-git-tip-'))
  const store = path.join(root, 'store')
  const task = '01RCVRN0C0MPLET10NR0WG1TT1P'
  const { repo } = scratchGitRepo(root, task)
  fs.mkdirSync(store, { recursive: true })
  const ev = collectTicketEvidence(task, { claimStore: store, stateDir: root, repoRoot: repo, reconciled: true })
  assert.equal(ev.committedTip, true)
  assert.equal(occupiesSlot(ev), true)
})

test('git-tip occupancy survives more than two megabytes of matching commit messages', () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-skip-large-'))
  const task = '01LARGETASK000000000000001'
  const { repo } = scratchGitRepo(root, task)
  const git = (args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git(['checkout', '-q', '-b', 'fix/large', 'refs/remotes/origin/feat/auto-staletip'])
  const message = path.join(root, 'message')
  fs.writeFileSync(message, 'large commit\n\nFleet-Task: 01OTHERTASK000000000000001\n' + 'x'.repeat(1100000) + '\n')
  for (let i = 0; i < 2; i++) {
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-F', message])
  }
  assert.equal(collectTicketEvidence(task, { repoRoot: repo }).committedTip, true)
})

test('gitHasTaskTip queries git log once per repoRoot across 50 tickets', () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-skip-git-cache-'))
  const bin = path.join(root, 'bin')
  const repo = path.join(root, 'repo')
  const calls = path.join(root, 'git-calls')
  fs.mkdirSync(bin, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  const fakeGit = path.join(bin, 'git')
  fs.writeFileSync(fakeGit, [
    '#!/usr/bin/env bash',
    'printf \'%s\n\' "$*" >> "$GIT_CALLS_FILE"',
    'case " $* " in',
    '  *" for-each-ref "*) printf \'refs/heads/develop\\nrefs/remotes/origin/develop\\nrefs/heads/fix/other\\n\' ;;',
    '  *" log "*) printf \'work\\n\\nFleet-Task: 01FAKETASK0000000000000001\\n\' ;;',
    '  *) exit 0 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 })
  const probe = (count) => {
    if (fs.existsSync(calls)) fs.unlinkSync(calls)
    const script = [
      "const skip = require(process.argv[1]);",
      "for (let i = 0; i < Number(process.argv[3]); i++) {",
      "  skip.collectTicketEvidence('01TASK' + String(i).padStart(20, '0'), { repoRoot: process.argv[2] });",
      "}",
    ].join('\n')
    const r = spawnSync(process.execPath, ['-e', script, path.join(__dirname, 'dispatch-skip.js'), repo, String(count)], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin + ':' + (process.env.PATH || ''), GIT_CALLS_FILE: calls },
    })
    assert.equal(r.status, 0, r.stderr || 'probe failed')
    const rows = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) : []
    return {
      all: rows,
      log: rows.filter((line) => /(^|\s)log(\s|$)/.test(line)),
      refs: rows.filter((line) => /(^|\s)for-each-ref(\s|$)/.test(line)),
    }
  }
  const one = probe(1)
  const fifty = probe(50)
  assert.equal(one.log.length, 1, 'one git log for one ticket')
  assert.equal(fifty.log.length, 1, 'still one git log for fifty tickets (per-repo cache)')
  assert.equal(fifty.refs.length, 1, 'one for-each-ref for fifty tickets (per-repo cache)')
})

test('failed batch is cached and each ticket uses an individual log', () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-skip-failed-batch-'))
  const bin = path.join(root, 'bin')
  const repo = path.join(root, 'repo')
  const calls = path.join(root, 'calls')
  fs.mkdirSync(bin)
  fs.mkdirSync(repo)
  fs.writeFileSync(path.join(bin, 'git'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$GIT_CALLS_FILE"',
    'case " $* " in',
    '  *" --format=%B%x1e "*) exit 1 ;;',
    '  *) exit 0 ;;',
    'esac',
  ].join('\n') + '\n', { mode: 0o755 })
  const script = "const s = require(process.argv[1]); for (let i = 0; i < 5; i++) s.collectTicketEvidence('TASK-' + i, { repoRoot: process.argv[2] })"
  const r = spawnSync(process.execPath, ['-e', script, path.join(__dirname, 'dispatch-skip.js'), repo], {
    encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, GIT_CALLS_FILE: calls },
  })
  assert.equal(r.status, 0, r.stderr)
  const logs = fs.readFileSync(calls, 'utf8').split('\n').filter(line => /(^|\s)log(\s|$)/.test(line))
  assert.equal(logs.filter(line => line.includes('--format=%B%x1e')).length, 1)
  assert.equal(logs.filter(line => line.includes('--format=%H')).length, 5)
})

test('individual fallback matches whole trailer lines and escapes task regex', () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-skip-exact-trailer-'))
  const repo = path.join(root, 'repo')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(repo)
  fs.mkdirSync(bin)
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
  assert.ok(path.isAbsolute(realGit))
  const git = args => {
    const r = spawnSync(realGit, ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  git(['init', '-q', '-b', 'develop'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'])
  git(['checkout', '-q', '-b', 'fix/tip'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'tip', '-m', 'Fleet-Task: TASK-10\nrelated to Fleet-Task: TASK-2\nFleet-Task: TASK.A'])
  fs.writeFileSync(path.join(bin, 'git'), '#!/usr/bin/env bash\ncase " $* " in *" --format=%B%x1e "*) exit 1 ;; esac\nexec "$REAL_GIT" "$@"\n', { mode: 0o755 })
  const script = [
    "const s = require(process.argv[1]);",
    "for (const task of ['TASK-1', 'TASK-10', 'TASK-2', 'TASK.A', 'TASKXA']) console.log(s.collectTicketEvidence(task, { repoRoot: process.argv[2] }).committedTip)",
  ].join('\n')
  const r = spawnSync(process.execPath, ['-e', script, path.join(__dirname, 'dispatch-skip.js'), repo], {
    encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, REAL_GIT: realGit },
  })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.stdout.trim().split('\n'), ['false', 'true', 'false', 'true', 'false'])
})

test('gitHasTaskTip falls back without origin/develop and still excludes develop', () => {
  const { spawnSync } = require('node:child_process')
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'dispatch-skip-no-origin-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  const git = (args) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, (r.stderr || '') + args.join(' '))
    return (r.stdout || '').trim()
  }
  git(['init', '-q', '-b', 'develop'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'develop only', '-m', 'Fleet-Task: 01DEVELOPONLY0000000000001'])
  const devTask = '01DEVELOPONLY0000000000001'
  const tipTask = '01TIPNOORIGIN00000000000001'
  git(['checkout', '-q', '-b', 'fix/tip-ahead', 'develop'])
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'tip', '-m', 'Fleet-Task: ' + tipTask])
  const devEv = collectTicketEvidence(devTask, { repoRoot: repo })
  const tipEv = collectTicketEvidence(tipTask, { repoRoot: repo })
  assert.equal(devEv.committedTip, false, 'local develop is excluded without origin/develop')
  assert.equal(tipEv.committedTip, true, 'a branch ahead of local develop still reports its tip')
})

test('a no-pid child record is not live when the launch log pid is dead', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-skip-child-'))
  const runs = path.join(root, 'runs')
  const proc = path.join(root, 'proc')
  const task = '01RCVRCH11DN0P1DDEADT1P8AA'
  fs.mkdirSync(runs, { recursive: true })
  fs.mkdirSync(proc, { recursive: true })
  fs.writeFileSync(path.join(proc, '424242'), 'dead\n')
  fs.writeFileSync(path.join(runs, `${task}.np8.child.json`),
    JSON.stringify({ child: 'q-dead', engine: 'local', task }) + '\n')
  fs.writeFileSync(path.join(runs, `${task}.np8.qwen4.log`),
    JSON.stringify({ task, dispatch_pid: 424242, started_epoch: 1 }) + '\n')
  const ev = collectTicketEvidence(task, { stateDir: root, runsDir: runs, procRoot: proc, reconciled: true })
  assert.equal(ev.liveChild, false)
  assert.equal(ev.deadAttempt, true)
  assert.equal(mayReacquireImplement(ev), true)
})

test('NC5: a wait that only CONTAINS the escalation phrase is not the escalation stop', () => {
  // Substring matching would read a different wait as "the repair loop is spent".
  for (const waiting of ['needs_review_escalation_pending', 'not_needs_review_escalation', 'escalation']) {
    assert.equal(isEscalationWait(waiting), false, `${JSON.stringify(waiting)} must not match`)
    assert.equal(hasWait(waiting), true, `a non-empty wait is still a wait`)
  }
  // An emptied wait is neither the stop nor a wait.
  assert.equal(isEscalationWait(null), false)
  assert.equal(isEscalationWait({}), false)
  assert.equal(isEscalationWait(''), false)
})