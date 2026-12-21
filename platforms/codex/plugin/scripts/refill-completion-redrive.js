#!/usr/bin/env node
// refill-completion-redrive.js — the refill re-drive hook for completion-repair.js
// (plan project/plans/2026-12-19-u3-repair-wiring.md; Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E).
//
// scripts/dispatch-refill.sh calls this once per real (non-dry-run) re-dispatch, after the
// admission lease is held and before the brief/ticket-run start. For the ticket being
// re-dispatched it finds completion rows that are stuck — committed with no merge receipt, or
// carrying a failure (rejected) — and not yet superseded/repaired, then runs
// `completion-repair.js repair` on each (the verb reserves atomically, so a second re-dispatch
// of the same (task, rejected_sha, class_key) is refused with exit 6 and never repairs twice).
//
//   node scripts/refill-completion-redrive.js --task T --repo R [--store D] [--class-cmd CMD]
//
// class_key = row.failure.kind, else `committed_unmerged`. Three modes, all work with NO host config:
//  - class command given (--class-cmd / REFILL_REPAIR_CLASS_CMD): `completion-repair.js repair`
//    (reserve + class command in an isolated worktree + new row + superseded_by).
//  - none (the default): the DEFAULT class command scripts/repair-class-ancestry.js runs —
//    `completion-repair.js repair` with the origin/develop ancestry check; a tip already
//    merged upstream reports merged and the row gets its merge receipt, a not-merged tip
//    lands no_change (row untouched).
//  - REFILL_REPAIR_DISABLE=1: the re-dispatch ITSELF is the repair. The hook only `reserve`s
//    (repairs/<task>/ file: operation_id, rejected_sha, class_key), so one
//    (task, rejected_sha, class_key) is re-driven at most once. When the re-dispatched
//    ticket-run later enqueues a new-sha row, the next hook pass writes superseded_by + a
//    repair record (status redriven, result_sha) on the reserved old row. No row is edited
//    before then.
// REFILL_COMPLETION_REDRIVE=0 disables the hook (negative-control seam).
// Output: one JSON line on stdout. Exit is always 0 unless usage is wrong (2): a failed repair is
// reported, never fatal — ticket-run's check-merge precheck still gates every merge (indeterminate
// => blocked; a superseded tip never merges).
//
// Node >= 20.10, built-ins only. Mirrored to platforms/codex/plugin/scripts/.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf('--' + k); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : ''; };
const task = opt('task');
const repo = opt('repo');
if (!/^[A-Za-z0-9._-]{1,128}$/.test(task) || !repo) {
  process.stderr.write('refill-completion-redrive: usage: --task T --repo R [--store D] [--class-cmd CMD]\n');
  process.exit(2);
}
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(0); };
if (process.env.REFILL_COMPLETION_REDRIVE === '0') out({ task, skipped: 'disabled' });

const store = opt('store') || process.env.REFILL_CLAIM_STORE
  || path.join(process.env.AUTOPILOT_STATE_DIR
    || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || os.homedir(), '.autopilot'), 'state'), 'refill-claims');
// The class command: --class-cmd / REFILL_REPAIR_CLASS_CMD override, otherwise the
// DEFAULT class command scripts/repair-class-ancestry.js (the origin/develop ancestry
// check — a merged tip reports {"result":"merged",...} and the repair writes the row's
// merged receipt; a not-merged tip lands no_change). REFILL_REPAIR_DISABLE=1 falls back
// to the reserve-only default (no class command runs; the re-dispatch itself is the
// repair).
const disable = process.env.REFILL_REPAIR_DISABLE === '1';
const classCmd = disable ? '' : (opt('class-cmd') || process.env.REFILL_REPAIR_CLASS_CMD
  || `node ${path.join(__dirname, 'repair-class-ancestry.js')}`);
const here = __dirname;

function node(script, a) {
  const r = cp.spawnSync(process.execPath, [path.join(here, script), ...a], { encoding: 'utf8', timeout: 300000 });
  let j = null;
  try { j = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* not json */ }
  return { rc: r.status, json: j, stderr: (r.stderr || '').trim() };
}

function listRows() {
  const l = node('lib/completion-queue.js', ['list', '--store', store, '--task', task]);
  return l.rc === 0 && l.json && Array.isArray(l.json.rows) ? l.json.rows : [];
}
let rows = listRows();

// The current claim: the fencing token the repair/reserve verbs check (active/<task>/<version>/claim.json).
let version = '';
let token = '';
try {
  const dir = path.join(store, 'active', task);
  for (const v of fs.readdirSync(dir).sort()) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(dir, v, 'claim.json'), 'utf8'));
      if (c && c.fencing) { version = v; token = c.fencing; }
    } catch { /* not a claim dir */ }
  }
} catch { /* no claims */ }

const classKeyOf = (r) => (r.failure && r.failure.kind) || 'committed_unmerged';
const resvFile = (sha, key) => path.join(store, 'completion', 'repairs', task,
  `${sha}--${crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

// Default mode follow-up: a row reserved by an earlier re-dispatch (no repair record yet) whose
// re-dispatched run has since enqueued a DIFFERENT, newer sha row is superseded by that row.
const superseded = [];
if (version) {
  for (const r of rows) {
    if (!r || !/^[0-9a-f]{40}$/.test(r.commit_sha || '') || r.superseded_by || r.repair || r.merge) continue;
    const resv = readJson(resvFile(r.commit_sha, classKeyOf(r)));
    if (!resv || resv.status !== 'reserved') continue;
    const next = rows.filter((x) => x && x.commit_sha !== r.commit_sha && /^[0-9a-f]{40}$/.test(x.commit_sha || '')
      && (x.created_at || 0) > (resv.reserved_at || 0)).sort((a, b) => (a.created_at || 0) - (b.created_at || 0))[0];
    if (!next) continue;
    const patch = { superseded_by: next.commit_sha, repair: { rejected_sha: r.commit_sha, class_key: classKeyOf(r),
      operation_id: resv.operation_id, status: 'redriven', result_sha: next.commit_sha } };
    const res = node('lib/completion-queue.js', ['set', '--store', store, '--task', task, '--version', version,
      '--token', token, '--sha', r.commit_sha, '--json', JSON.stringify(patch)]);
    if (res.rc === 0) superseded.push({ rejected_sha: r.commit_sha, superseded_by: next.commit_sha });
  }
  if (superseded.length) rows = listRows();
}

// A clean repair leaves TWO rows for one episode: the old row (superseded_by + repair set) and a
// NEW (task, new_sha) row at stage committed awaiting its own review. The new tip must not be
// re-repaired on the next re-dispatch while it is simply waiting to be reviewed — a row whose
// commit_sha is the superseded_by of another row is that repaired tip, never a stuck row of its
// own. A merged row is done whatever it carries. Conversely the failure branch ignores BOTH the
// repair record and the repaired-tip rule: a later real rejection on an already-repaired tip IS
// stuck again and must re-drive exactly once.
const repairedTips = new Set(rows.map((r) => r && r.superseded_by).filter(Boolean));
const stuck = rows.filter((r) => r && /^[0-9a-f]{40}$/.test(r.commit_sha || '')
  && r.stage !== 'merged' && !r.superseded_by && !r.merge
  && ((!r.repair && r.stage === 'committed' && !repairedTips.has(r.commit_sha)) || Boolean(r.failure)));
if (stuck.length === 0) out({ task, candidates: 0, superseded, results: [] });
if (!version) out({ task, candidates: stuck.length, skipped: 'claim_unreadable', superseded, results: [] });

const results = [];
for (const r of stuck) {
  const classKey = classKeyOf(r);
  const a = classCmd
    ? ['repair', '--store', store, '--task', task, '--version', version, '--token', token,
      '--repo', repo, '--rejected-sha', r.commit_sha, '--class-key', classKey, '--class-cmd', classCmd]
    : ['reserve', '--store', store, '--task', task, '--version', version, '--token', token,
      '--rejected-sha', r.commit_sha, '--class-key', classKey];
  const res = node('completion-repair.js', a);
  results.push({ rejected_sha: r.commit_sha, class_key: classKey, mode: classCmd ? 'repair' : 'reserve', rc: res.rc,
    code: res.json && res.json.code, new_sha: res.json && res.json.new_sha });
  if (res.rc !== 0) process.stderr.write(`refill-completion-redrive: ${a[0]} rc=${res.rc} task=${task} sha=${r.commit_sha}: ${res.json && res.json.code ? res.json.code : res.stderr}\n`);
}
out({ task, candidates: stuck.length, superseded, results });
