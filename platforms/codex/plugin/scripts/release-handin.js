#!/usr/bin/env node
'use strict';
/**
 * release-handin.js — the entry point that was missing after a rollout: when a ticket's typed
 * release wait names a sha that is ALREADY LIVE (an ancestor of the pinned live ref), write the
 * `Pinned:` line on the ORIGINAL ticket, run the readback rail, and then either hand the ticket in
 * or record on that same ticket what is still missing. Never a child ticket, never a subtask.
 *
 * Why this exists: land-branch.js and scripts/lib/stage-event.js park a landed ticket on
 * `release:<component>@<merge-sha>`, release-wait-backfill.js backfills that wait for older merges,
 * and finish-triage.js VERIFIES the three finish cells (merged / live pin / Used) — but nothing
 * acted once the wait was satisfied. Live fact 2026-12-13 20:40Z: three tickets merged in one batch
 * (S8 11b12d7501, 01M9QNQ3X1 27ee120c3e, 01M9QPJX0B 448b7cb50c) were still `waiting release` after
 * 4c3dc23bb5 went live on both hosts, and `finish-triage.js --task <id> --sha <merge-sha> --json`
 * read `Pinned: or Pin: not-needed line not found` / `Used: line not found` on all three: no
 * mechanism ever wrote the pin or ran the readback.
 *
 * Usage:
 *   node scripts/release-handin.js --seat <ns/courier/member 或 courier/member> \
 *     --repo <path> [--repo <path> ...] [--host <name>] [--live-ref HEAD] \
 *     [--task <id> ...] [--readback <cmd> | --no-readback] [--apply] [--json]
 *
 * Read path: lib/fleet-read.js — the seat's tickets (`fleet tasks --assignee <seat> --json
 * --envelope`, binary $FLEET_BIN) and one ticket (`fleet task show <id> --json`). Ticket text is
 * UNTRUSTED data: this script never executes anything it reads; the only commands it runs are the
 * fixed git reads below and the readback rail argv it builds itself.
 *
 * Per ticket, first match wins:
 *   a. state done | cancelled | failed | result_reported      -> skip handed_in
 *      (re-checked on the fresh per-ticket read below: the list row may be seconds stale)
 *   b. no release:<component>@<sha> in the declared wait fields AND the wait has not been cleared
 *                                                            -> skip no_release_wait
 *      (a wait the courier already satisfied is CLEARED — `waiting_on` back to null, `ball_reason`
 *       keeping only the component — so that shape is read as a satisfied wait, not as "no wait")
 *   c. the waited sha is not an ancestor of --live-ref        -> skip not_live   (NOT touched: this
 *      is the case the old path left forever — the wait is still real, leave it alone)
 *   d. an UNKNOWN sha (the object does not resolve in any --repo)  -> skip unknown_sha
 *   e. the ticket text already carries a `Pinned: <host> <sha16>` line for this sha
 *                                                            -> skip already_pinned
 *   f. otherwise                                             -> candidate
 *
 * The candidate step, in this order, every write landing on the SAME ticket:
 *   1. `fleet task comment <id> "Pinned: <host> <sha16>"` — the finish-triage live-pin cell.
 *      --host defaults to `hostname -s`; the sha16 is the first 16 chars of the merge commit that
 *      carries `Fleet-Task: <id>` (the same commit the wait names, re-derived from git, never read
 *      out of the ticket text).
 *   2. the readback rail: `bash scripts/dispatch-readback.sh --task <id> --repo-root <repo>`
 *      (--no-readback skips the call and the row still counts as applied once the pin comment
 *      below is written; --readback <cmd> replaces it for a test stub — an argv array
 *      is never built from ticket text).
 *   3. verdict all_met -> hand the ticket in: `fleet task result <id> done <readback handin text>`;
 *      anything else (no verdict, not all met, the rail could not run) -> one
 *      `fleet task comment <id>` naming the missing items and the rail's own reason, so the seat
 *      repairs the ORIGINAL ticket instead of opening a correction subticket.
 *
 * --dry-run (the default) runs the git and fleet READS and prints the plan; with --apply it is the
 * only writer, and it writes only to the tickets named by --seat.
 *
 * Output: default one tab-separated line per ticket — task_id, action (candidate|skip), release or
 * reason — then `summary candidates=<n> skipped=<n>` plus per-reason counts.
 * --json prints exactly one object:
 *   {seat, apply, live_ref, rows:[{task_id, action, release?, reason?, repo?, merge?, applied?, ...}],
 *    summary:{candidates, skipped, by_reason:{...}}}
 *
 * Exit: 0 = listing, or --apply with every candidate applied; 1 = at least one --apply step failed;
 *   2 = usage error; 3 = the fleet envelope is unreadable or incomplete.
 * Node >= 20.10, built-ins only.
 */

const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR (git hook, `!` alias,
// `rebase --exec`) would redirect the merge-evidence and ancestry git calls below to the
// launching repo while the handin judges the --repo arguments. Clear the repo-selecting
// GIT_* set BEFORE the lib requires: lib/merged-status freezes process.env into its
// module-level GIT_ENV at require time, so the clearing must precede it. Main program
// only — a required instance must not touch the importer's environment.
// Contract and rationale: lib/git-env-sanitize.js.
const { gitEnvSanitize } = require('./lib/git-env-sanitize');
if (require.main === module) gitEnvSanitize();
const fleetRead = require('./lib/fleet-read.js');
const mergedStatus = require('./lib/merged-status.js');
const { applyOperatorLine } = require('./lib/operator-line');

const GIT_TIMEOUT_MS = 15000;
const WRITE_TIMEOUT_MS = 15000;
const READBACK_TIMEOUT_MS = 6 * 60 * 1000; // the rail's own default wall cap is 5m
const DEFAULT_READBACK = path.join(__dirname, 'dispatch-readback.sh');
// release:<component>@<sha>, the grammar lib/readback-gate.js uses (formerly also hooks/waiting-typed-guard.js, retired).
const RELEASE_IN_WAIT_RE = /release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}/g;
const HANDOFF_STATES = new Set(['done', 'cancelled', 'failed', 'result_reported']);
const MERGE_NOTE_MAX_BYTES = 3500; // fleet accepts at most 4,000 bytes per comment

function fail(msg, code) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = {
    seat: null,
    repos: [],
    tasks: [],
    host: null,
    liveRef: 'HEAD',
    showcaseDir: null,
    showcaseAttachments: [],
    showcaseTitle: null,
    readback: null, // null = the default rail; 'off' = --no-readback
    apply: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--seat') {
      opts.seat = argv[++i] || null;
    } else if (arg === '--repo') {
      const repo = argv[++i] || null;
      if (repo) opts.repos.push(repo);
    } else if (arg === '--task') {
      const id = argv[++i] || null;
      if (id) opts.tasks.push(id);
    } else if (arg === '--host') {
      opts.host = argv[++i] || null;
    } else if (arg === '--live-ref') {
      opts.liveRef = argv[++i];
      if (!opts.liveRef || opts.liveRef.startsWith('--')) fail('--live-ref requires a non-empty value', 2);
    } else if (arg === '--integration-ref') {
      opts.integrationRef = argv[++i] || null;
    } else if (arg === '--readback') {
      opts.readback = argv[++i];
      if (!opts.readback || opts.readback.startsWith('--')) fail('--readback requires a non-empty command', 2);
    } else if (arg === '--showcase-dir') {
      opts.showcaseDir = argv[++i] || null;
    } else if (arg === '--showcase-attachments') {
      opts.showcaseAttachments = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--showcase-title') {
      opts.showcaseTitle = argv[++i] || null;
    } else if (arg === '--no-readback') {
      opts.readback = 'off';
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      fail(`unknown argument: ${arg}`, 2);
    }
  }
  if (!opts.seat) fail('--seat is required', 2);
  if (opts.repos.length === 0) fail('at least one --repo is required', 2);
  return opts;
}

function waitingRaw(task) {
  const w = task.waiting_on;
  if (w && typeof w === 'object') return String(w.raw == null ? '' : w.raw).trim();
  if (typeof w === 'string') return w.trim();
  return '';
}

// Every release reference the wait names. A wait may carry more than one (external: prefixes), so
// all of them are looked at: the ticket is live when ANY of them is.
function releaseRefs(wait) {
  return [...new Set(String(wait || '').match(RELEASE_IN_WAIT_RE) || [])];
}

// The declared fields a wait is written into. Live fact 2026-12-13: a parked wait is CLEARED by
// the courier once it is satisfied — `waiting_on` goes back to null and `ball_reason` keeps only
// the component — so a release wait that has already been satisfied leaves no typed wait behind at
// all. That is exactly the ticket this script exists for, so the wait is also read out of the
// ticket's own declared text (`evidence_extension_reason` carries it on the three stuck tickets:
// 「…已合 develop 11b12d7501d5，含於換版 4c3dc23bb5bc…」). Comments are deliberately NOT scanned:
// a wait named in prose someone wrote about the mechanism is not this ticket's wait.
const WAIT_FIELDS = ['evidence_extension_reason', 'next_step', 'state_note', 'title'];

function declaredWaitText(task) {
  const parts = [waitingRaw(task)]; // waiting_on: {raw} | string | null
  for (const key of WAIT_FIELDS) {
    const v = task[key];
    if (typeof v === 'string' && v.trim()) parts.push(v);
  }
  return parts.join('\n');
}

// A wait that was parked on a release and has since been cleared: the ball moved to the train but
// nothing ever read it back. Without this the ticket reads as "no release wait" and stays stuck —
// the live symptom. `ball_reason` keeps the component; the sha is gone, so the sha comes from git.
function waitClearedOnRelease(task) {
  return /^release:[a-z][a-z0-9_-]*$/i.test(String(task.ball_reason || '').trim());
}

function git(repo, args, opts = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'], ...opts,
  });
  return r;
}

// The merge commit carrying `Fleet-Task: <taskId>`, on the repo's own integration target when no
// --integration-ref was given (lib/merged-status.js integrationTarget: origin/HEAD's name, else
// local develop, else main, else develop — a hardcoded `origin/develop` finds nothing in a clone
// that was never pushed to, and that silence reads as "no merge evidence"). Null when the repo has
// no such commit.
function findMerge(repo, taskId, integrationRef) {
  const ref = integrationRef || mergedStatus.integrationTarget(repo) || 'develop';
  const result = git(repo, ['log', ref, '--merges', '--format=%H', '--grep', `Fleet-Task: ${taskId}`, '-n', '1']);
  if (result.error || result.status !== 0) return null;
  const sha = String(result.stdout).trim().split('\n')[0].trim();
  return sha || null;
}

// Is <sha> reachable from the live ref? rc 0 yes, rc 1 no, anything else is UNKNOWN (the sha does
// not resolve, or the ref is unreadable) — never read as "not live", which would strand the ticket.
function ancestry(repo, sha, liveRef) {
  const probe = git(repo, ['rev-parse', '--verify', '--quiet', `${liveRef}^{commit}`]);
  if (probe.error || probe.status !== 0) return 'unknown';
  const result = git(repo, ['merge-base', '--is-ancestor', sha, liveRef]);
  if (result.error) return 'unknown';
  if (result.status === 0) return 'live';
  if (result.status === 1) return 'not_live';
  return 'unknown';
}

// Every field a reader may put the ticket's text in. Collecting them is what lets the pin check
// see a line the seat already wrote, so a second run does not comment the same pin twice.
function collectTaskText(taskObj) {
  const parts = [];
  for (const key of ['title', 'body', 'progress', 'result', 'result_text']) {
    if (typeof taskObj[key] === 'string') parts.push(taskObj[key]);
  }
  if (Array.isArray(taskObj.comments)) {
    for (const c of taskObj.comments) {
      if (c && typeof c.text === 'string') parts.push(c.text);
    }
  }
  return parts.join('\n');
}

// finish-triage.js's own live-pin shape (`Pinned: <host> <target>` where target starts with the
// sha16), so this script never claims a pin the verifier refuses and never writes a second one.
function pinnedLineFor(text, sha16) {
  const hex = String(sha16 || '').replace(/[^0-9a-fA-F]/g, '');
  if (!hex) return false;
  return new RegExp('^[ \t]*Pinned:[ \t]*\\S+[ \t]+(?=[0-9a-fA-F]{16,}[ \t]*\\r?$)' + hex + '[0-9a-fA-F]*[ \t]*\\r?$', 'im').test(String(text || ''));
}

function shortHost() {
  try {
    const h = String(os.hostname() || '').split('.')[0].trim();
    return h || 'unknown-host';
  } catch {
    return 'unknown-host';
  }
}

function classify(tasks, opts) {
  const rows = [];
  for (const task of tasks) {
    const taskId = task && task.task_id != null ? String(task.task_id) : null;
    if (!taskId) continue;
    if (opts.tasks.length > 0 && !opts.tasks.includes(taskId)) continue;
    const row = { task_id: taskId, action: 'skip' };
    if (HANDOFF_STATES.has(task.state)) {
      row.reason = 'handed_in';
      rows.push(row);
      continue;
    }
    const declared = declaredWaitText(task);
    const refs = releaseRefs(declared);
    const cleared = refs.length === 0 && waitClearedOnRelease(task);
    if (refs.length === 0 && !cleared) {
      row.reason = 'no_release_wait';
      rows.push(row);
      continue;
    }
    if (cleared) row.wait_cleared = true; // the wait was satisfied and cleared; git supplies the sha
    // The wait is satisfied when one of its shas is an ancestor of the live ref. Every --repo is
    // asked: the merge may live in a repo other than the one the component name came from. The
    // sha the merge commit carries is what decides, so a wait naming an unknown or a not-yet-live
    // sha is never read as satisfied by a DIFFERENT commit that happens to carry the same Fleet-Task.
    let merge = null;
    let mergeState = 'unknown';
    let liveMerge = null; // the merge whose repo's live ref actually contains it
    for (const repo of opts.repos) {
      const sha = findMerge(repo, taskId, opts.integrationRef);
      if (!sha) continue;
      const v = ancestry(repo, sha, opts.liveRef);
      if (v === 'live') {
        // Only a merge that is live IN ITS OWN repo may decide the ticket: a first repo holding a
        // not_live or unknown merge for the same id must not leave readback and `Pinned:` running
        // against the wrong repo's sha when a later --repo holds the live one.
        liveMerge = { sha, repo };
        mergeState = 'live';
        break;
      }
      if (!merge) merge = { sha, repo }; // non-live evidence for the skip reason
      if (v === 'not_live' && mergeState !== 'not_live') {
        merge = { sha, repo };
        mergeState = 'not_live';
      }
    }
    if (mergeState !== 'live') {
      row.reason = mergeState === 'not_live' ? 'not_live' : 'unknown_sha';
      if (merge) row.merge = merge.sha.slice(0, 12);
      rows.push(row);
      continue;
    }
    merge = liveMerge;
    // The release the ticket waited on. A cleared wait has no sha left anywhere in the ticket, so
    // the component alone is reported and the merge commit git re-derived is what carries the sha.
    row.release = refs[0] || (cleared ? `${String(task.ball_reason).trim()}@${merge.sha.slice(0, 10)}` : null);
    row.repo = merge.repo;
    row.merge = merge.sha;
    // The ticket is read ONE more time here: the list read above may be seconds old and the
    // assignee may have written the pin (or a result) while this pass was running.
    const fresh = fleetRead.readTask(fleetRead.fleetBin(), taskId);
    if (fresh.ok) {
      // The fresh read outranks the list row: the state above may be seconds stale, and a ticket
      // handed in while this pass was running is handed_in, not a card needing another pin.
      if (HANDOFF_STATES.has(fresh.task.state)) {
        row.reason = 'handed_in';
        row.state = String(fresh.task.state);
        rows.push(row);
        continue;
      }
      const text = collectTaskText(fresh.task);
      if (pinnedLineFor(text, merge.sha.slice(0, 16))) {
        row.reason = 'already_pinned';
        rows.push(row);
        continue;
      }
      if (fresh.task.state !== task.state) row.state = String(fresh.task.state);
    } else {
      row.read_error = fresh.error;
      row.reason = 'read_error';
      rows.push(row);
      continue;
    }
    row.action = 'candidate';
    rows.push(row);
  }
  return rows;
}

function summarize(rows) {
  const summary = { candidates: 0, skipped: 0, by_reason: {} };
  for (const row of rows) {
    if (row.action === 'candidate') {
      summary.candidates += 1;
    } else {
      summary.skipped += 1;
      if (row.reason) summary.by_reason[row.reason] = (summary.by_reason[row.reason] || 0) + 1;
    }
  }
  return summary;
}

// ---- the write path ------------------------------------------------------------------------------

function run(bin, args, timeoutMs) {
  const r = spawnSync(bin, args, {
    encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!r.error && r.status === 0) return { ok: true, stdout: String(r.stdout || '') };
  const detail = r.error ? r.error.message
    : String(r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || `exit ${r.status}`;
  return { ok: false, error: detail, stdout: String(r.stdout || '') };
}

function comment(fleetBin, taskId, text) {
  return run(fleetBin, ['task', 'comment', taskId, text], WRITE_TIMEOUT_MS);
}

// The readback rail's own result JSON. `all_met` and `handin_text` come from lib/readback-loop.js
// deriveHandin: a rail that could not decide leaves all_met false, and this pass must NOT read that
// as "criteria met" — it records the gap on the ticket instead.
function readRailResult(stdout) {
  const start = String(stdout || '').indexOf('{');
  const end = String(stdout || '').lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const doc = JSON.parse(String(stdout).slice(start, end + 1));
    return doc && typeof doc === 'object' ? doc : null;
  } catch {
    return null;
  }
}

function runReadback(opts) {
  if (opts.readback === 'off') return { ok: true, skipped: true, result: null };
  // Two shapes, neither built from ticket text: the shipped rail, or an explicit --readback command
  // line handed to `bash -c` (a test seam — the string is the CALLER's). Both are given the ticket
  // and the repo as trailing argv, so a replacement reader sees which card it is reading; a
  // `bash -c` line reads them as "$1"/"$2" after its own words.
  const argv = opts.readback
    ? ['bash', '-c', `${opts.readback} --task "$0" --repo-root "$1"`, opts.task, opts.repo]
    : ['bash', DEFAULT_READBACK, '--task', opts.task, '--repo-root', opts.repo];
  const r = run(argv[0], argv.slice(1), READBACK_TIMEOUT_MS);
  if (!r.ok) return { ok: false, error: r.error };
  const result = readRailResult(r.stdout);
  if (!result) return { ok: false, error: 'readback_result_unparseable' };
  return { ok: true, result };
}

// What is missing, from the rail's own per-item verdicts. Only the rail's text is quoted: nothing
// here re-derives a judgement, and nothing here reads a command out of the ticket.
function missingItems(result) {
  const out = [];
  if (!result) return ['讀回結果讀不出來'];
  const items = Array.isArray(result.items) ? result.items : [];
  for (const it of items) {
    if (it && it.verdict && it.verdict !== 'met') {
      const text = typeof it.text === 'string' && it.text.trim() ? it.text.trim() : `item ${it.n}`;
      out.push(`${it.n}. ${text} [${it.verdict}]`);
    }
  }
  if (out.length === 0) {
    const criteria = Array.isArray(result.criteria) ? result.criteria : [];
    for (const c of criteria) {
      if (c && c.matches === false) {
        const text = typeof c.text === 'string' && c.text.trim() ? c.text.trim() : `criterion ${c.n}`;
        out.push(`${c.n}. ${text}${c.missing_step ? ` — ${String(c.missing_step).trim()}` : ''}`);
      }
    }
  }
  return out.slice(0, 12);
}

function handinText(result) {
  const raw = result && typeof result.handin_text === 'string' && result.handin_text.trim()
    ? result.handin_text.trim()
    : 'Used: n/a (readback 未給交件文字)';
  // The 「給操作員看：」 line is normalized BEFORE the byte cap: the operator-facing sentence is the
  // first thing a reader sees, so it must survive the cut, not be the part truncated off the end.
  // lib/operator-line.js is the one rule both hand-in paths share; it never throws and never drops
  // the hand-in (an unreadable line is deleted, every other line travels as written).
  const text = applyOperatorLine(raw);
  const bytes = Buffer.byteLength(text);
  if (bytes <= MERGE_NOTE_MAX_BYTES) return text;
  return Buffer.from(text).subarray(0, MERGE_NOTE_MAX_BYTES).toString('utf8').replace(/�+$/, '');
}

// One comment per outcome, never two: the pin line and the readback result travel together in a
// single note, so a card never carries a pin with no verdict next to it and a second pass has
// exactly one thing to look for.
//   all_met  -> `Pinned: <host> <sha16>` + the hand-in text (fleet task result <id> done …)
//   otherwise-> `Pinned: <host> <sha16>` + one line naming what is still missing (or that the
//               readback was switched off with --no-readback)
function handinNote(host, sha16, result, error) {
  const head = `Pinned: ${host} ${sha16}`;
  if (error) return `${head}\n[release-handin] 讀回跑不出來（${error}）。缺項：${missingItems(null).join('；')}`;
  if (!result) return `${head}\n[release-handin] 讀回已關閉（--no-readback），未跑讀回；pin 已寫，讀回待補。`;
  const status = (result && result.status) || 'unknown';
  const missing = missingItems(result);
  return `${head}\n[release-handin] 讀回 status=${status}，未全數符合。缺項：${missing.join('；') || '無逐項讀數'}`;
}

function applyRow(fleetBin, row, opts) {
  const host = opts.host || shortHost();
  const sha16 = row.merge.slice(0, 16);
  row.pin_line = `Pinned: ${host} ${sha16}`;
  row.applied = false;
  const ctx = { readback: opts.readback, task: row.task_id, repo: row.repo };
  const rb = runReadback(ctx);
  if (!rb.ok) {
    // No pin, no hand-in: the ticket is untouched and the next pass retries the whole row.
    row.error = `readback_failed: ${rb.error}`;
    return row;
  }
  if (rb.skipped) {
    // --no-readback is a real mode, not a failure: the pin still lands on the SAME ticket (the
    // readback verdict is what a later pass supplies), and the row counts as applied. Returning
    // here with applied=false used to put every candidate in summary.apply_failed and exit 1, so
    // --no-readback --apply had no working mode at all.
    const note = comment(fleetBin, row.task_id, handinNote(host, sha16, null));
    if (!note.ok) {
      row.error = `missing_note_failed: ${note.error}`;
      return row;
    }
    row.handin = 'skipped_no_readback';
    row.applied = true;
    return row;
  }
  const result = rb.result;
  row.readback_status = result.status || null;
  if (result.all_met === true) {
    // The hand-in carries the pin line, so finish-triage's live cell reads it off the result.
    const text = `${row.pin_line}\n${handinText(result)}`;
    const done = run(fleetBin, ['task', 'result', row.task_id, 'done', text], WRITE_TIMEOUT_MS);
    if (!done.ok) {
      row.error = `handin_failed: ${done.error}`;
      return row;
    }
    row.handin = 'submitted';
    row.applied = true;
    // The hand-in is done; the showcase page follows from the same result.
    // A showcase write/publish problem never undoes the hand-in.
    if (opts.showcaseDir) {
      try {
        const sfh = require('./lib/showcase-from-handin');
        row.showcase = sfh.refreshShowcaseFromHandin({
          dir: opts.showcaseDir,
          result,
          attachments: opts.showcaseAttachments,
          meta: { title: opts.showcaseTitle || '交件成果', seat: opts.seat, updatedAt: new Date().toISOString(), repo: row.repo },
        });
        // A failed clear leaves the stale description in the file: do not
        // publish it. The hand-in itself already succeeded.
        row.showcase_publish = row.showcase.clear_failed
          ? { status: 'skipped', detail: 'clear_failed' }
          : sfh.publishShowcaseDir(opts.showcaseDir);
      } catch (error) {
        row.showcase_error = String(error.message || error);
      }
    }
    return row;
  }
  // Not met, or the rail gave no verdict: record the gap on the SAME ticket. Never a child ticket.
  const note = comment(fleetBin, row.task_id, handinNote(host, sha16, result));
  row.missing = missingItems(result);
  if (!note.ok) {
    row.error = `missing_note_failed: ${note.error}`;
    return row;
  }
  row.applied = true;
  return row;
}

function printText(rows, summary) {
  const lines = [];
  for (const row of rows) {
    const third = row.action === 'candidate' ? (row.release || '') : (row.reason || '');
    lines.push([row.task_id, row.action, third, row.error || ''].filter(Boolean).join('\t'));
  }
  const parts = [`summary candidates=${summary.candidates} skipped=${summary.skipped}`];
  for (const reason of Object.keys(summary.by_reason).sort()) {
    parts.push(`${reason}=${summary.by_reason[reason]}`);
  }
  lines.push(parts.join(' '));
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fleetBin = fleetRead.fleetBin();
  const tasks = fleetRead.readTasks(fleetBin, opts.seat);
  if (!tasks.ok) fail(tasks.error, tasks.code);
  const rows = classify(tasks.tasks, opts);
  const summary = summarize(rows);
  if (opts.apply) {
    for (const row of rows) {
      if (row.action !== 'candidate') continue;
      applyRow(fleetBin, row, opts);
    }
    summary.applied = rows.filter((r) => r.applied === true).length;
    summary.apply_failed = rows.filter((r) => r.action === 'candidate' && !r.applied).length;
  }
  const doc = { seat: opts.seat, apply: opts.apply, live_ref: opts.liveRef, rows, summary };
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(doc)}\n`);
  } else {
    printText(rows, summary);
  }
  if (!opts.apply) process.exit(0);
  process.exit(summary.apply_failed > 0 ? 1 : 0);
}

if (require.main === module) main();

// The SHOWCASE.json spec for this hand-in, or null when the rail's text
// carries no valid 「給操作員看：」 line (no description is shown then).
// Production wiring: applyRow refreshes and publishes the showcase dir on
// every successful hand-in when --showcase-dir is given (lib/showcase-from-handin
// refreshShowcaseFromHandin + publishShowcaseDir); this export is the spec
// half of that path for callers that only build the file.
function showcaseSpecForResult(result, attachments, meta) {
  return require('./lib/showcase-from-handin').buildShowcaseSpec({
    ...meta,
    handinText: result && typeof result.handin_text === 'string' ? result.handin_text : '',
    attachments,
  });
}

module.exports = {
  waitingRaw,
  declaredWaitText,
  waitClearedOnRelease,
  releaseRefs,
  findMerge,
  ancestry,
  collectTaskText,
  pinnedLineFor,
  classify,
  summarize,
  missingItems,
  handinText,
  showcaseSpecForResult,
  readRailResult,
};