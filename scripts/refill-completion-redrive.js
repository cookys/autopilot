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
// class_key = row.failure.kind, else `committed_unmerged`. The class command comes from
// --class-cmd / REFILL_REPAIR_CLASS_CMD; with none, nothing is repaired and no row is touched.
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
const classCmd = opt('class-cmd') || process.env.REFILL_REPAIR_CLASS_CMD || '';
const here = __dirname;

function node(script, a) {
  const r = cp.spawnSync(process.execPath, [path.join(here, script), ...a], { encoding: 'utf8', timeout: 300000 });
  let j = null;
  try { j = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* not json */ }
  return { rc: r.status, json: j, stderr: (r.stderr || '').trim() };
}

const listed = node('lib/completion-queue.js', ['list', '--store', store, '--task', task]);
const rows = listed.rc === 0 && listed.json && Array.isArray(listed.json.rows) ? listed.json.rows : [];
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
if (stuck.length === 0) out({ task, candidates: 0, results: [] });
if (!classCmd) out({ task, candidates: stuck.length, skipped: 'no_class_cmd', results: [] });

// The current claim: the fencing token the repair verb checks (active/<task>/<version>/claim.json).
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
if (!version) out({ task, candidates: stuck.length, skipped: 'claim_unreadable', results: [] });

const results = [];
for (const r of stuck) {
  const classKey = (r.failure && r.failure.kind) || 'committed_unmerged';
  const a = ['repair', '--store', store, '--task', task, '--version', version, '--token', token,
    '--repo', repo, '--rejected-sha', r.commit_sha, '--class-key', classKey, '--class-cmd', classCmd];
  const res = node('completion-repair.js', a);
  results.push({ rejected_sha: r.commit_sha, class_key: classKey, rc: res.rc, code: res.json && res.json.code, new_sha: res.json && res.json.new_sha });
  if (res.rc !== 0) process.stderr.write(`refill-completion-redrive: repair rc=${res.rc} task=${task} sha=${r.commit_sha}: ${res.stderr}\n`);
}
out({ task, candidates: stuck.length, results });
