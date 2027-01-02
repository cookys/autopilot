#!/usr/bin/env node
'use strict';

// auto-review.js — automatic cross-family review of a branch ticket-run delivers (Fleet-Task
// 01MB4VD4YYQT2SYS22A3ZNQSYR).
//
//   node scripts/auto-review.js --task <id> --repo-root <dir> --branch <b> \
//        --head <40-hex> --base <ref> --impl-model <m> --impl-runner <r>
//
// When ticket-run ends a run with `--branch-only` (terminal `branch_delivered`: the branch is
// delivered, never reviewed, merged or pushed there), it starts this script detached. The
// script reviews the delivered diff with a seat from the resolve-dispatch trio whose model
// family DIFFERS from the implementer's (familyOfEngine, scripts/lib/stage-write.js), and
// leaves the verdict on the ticket:
//
//   SHIP-AS-IS  -> one [auto-review] 審過 comment naming reviewer and implementer engines and
//                 asking the project chair to merge (@<lead|owner> from
//                 `fleet owners <project> --json`, else @主席). NEVER merges, pushes, closes.
//   other       -> one [auto-review] 未過 comment with the verdict and collapsed findings.
//   no reviewer / no verdict -> one [auto-review] 未審 comment (fail closed).
//
// Switch: AUTOPILOT_AUTO_REVIEW=1 forces on, =0 forces off; unset is on ONLY when the
// repo-root's `git remote get-url origin` last path component (without .git) is exactly
// `fleet`. Off -> outcome "off", nothing else happens.
// Idempotency: one marker per (task, head-12) under the state dir
// (AUTOPILOT_AUTO_REVIEW_STATE_DIR, else $HOME/.local/state/autopilot/auto-review), created
// with flag wx BEFORE reviewing; a second run for the same head is outcome "already".
// Reviewer pool: `bash <resolve> --role trio` lines `runner:model available:true|false
// [effort:x]` (the regex review_pool() in scripts/ticket-run.sh parses); runner "grok" is
// skipped; only available seats with a known family different from the implementer's remain;
// at most 2 seats are tried, each through
//   bash <review-script> --runner <r> --model <m> --diff-file <f> --spec-file <s>
//        --head-sha <head> --fleet-task <task>
// (AUTOPILOT_AUTO_REVIEW_RESOLVE / AUTOPILOT_AUTO_REVIEW_SCRIPT override the two scripts;
// defaults: scripts/resolve-dispatch.sh / scripts/dispatch-review.sh), cwd = repo-root,
// 12-minute cap per seat. A seat whose status is not "reviewed" (or that gives no verdict)
// moves to the next seat; no verdict at all -> "no_verdict".
// Work-field writes (task work ...) happen ONLY when AUTOPILOT_AUTO_REVIEW_WORK=1 (default
// off), through the same seat-write entry with purpose auto_review_work.
//
// A comment is a record, not a wake-up: once a FINAL outcome is known, lib/review-wake.js sends
// the project chair ONE fleet message (可收 for SHIP, 要人處理 otherwise) pointing at the
// review file written under the state dir. It never merges either — the merge stays the
// chair's. The wake is deduped per (task, head-12, conclusion), so an `already` re-run that
// never got its message out can send it late without waking the chair twice.
//
// Every fleet WRITE goes through lib/fleet-seat-write.js seatWrite (parked in the seat
// outbox on a seat-identity refusal); `fleet` is never called directly for writes. Reads
// (task show, owners) resolve the binary through lib/fleet-task.js bin(). Every exit is 0
// except bad arguments (exit 2); stdout carries exactly one JSON line
// {"outcome": "off"|"already"|"no_reviewer"|"no_verdict"|"ship"|"not_ship", ...}.
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { familyOfEngine } = require('./lib/stage-write.js');
const fleetTask = require('./lib/fleet-task.js');
const { seatWrite } = require('./lib/fleet-seat-write.js');
const { notify: reviewWake } = require('./lib/review-wake.js');

const GIT_TIMEOUT_MS = 60 * 1000;
const FLEET_READ_TIMEOUT_MS = 15 * 1000;
const RESOLVE_TIMEOUT_MS = 60 * 1000;
const REVIEW_TIMEOUT_MS = 12 * 60 * 1000; // 12 minutes per seat, per the contract.
const MAX_SEATS = 2;
const SHIP_VERDICT = 'SHIP-AS-IS'; // dispatch-review.sh verdict strings: SHIP-AS-IS | FIX-THEN-SHIP | null
// The one line regex review_pool() in scripts/ticket-run.sh parses from the resolver:
//   runner:model available:true|false [effort:<x>]
const POOL_LINE_RE = /^(\S+):(\S+) available:(true|false)(?: effort:\S+)?$/;

// Newlines (and any whitespace run) collapse to single spaces; then cap.
function collapse(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max);
}

// ---- argument parsing ---------------------------------------------------------------

const FLAGS = {
  '--task': 'task',
  '--repo-root': 'repoRoot',
  '--branch': 'branch',
  '--head': 'head',
  '--base': 'base',
  '--impl-model': 'implModel',
  '--impl-runner': 'implRunner',
};
const FLAG_OF = Object.fromEntries(Object.entries(FLAGS).map(([flag, key]) => [key, flag]));

function parseArgs(argv) {
  const out = { task: '', repoRoot: '', branch: '', head: '', base: '', implModel: '', implRunner: '' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const key = FLAGS[argv[i]];
    if (!key) return { error: `unknown argument ${argv[i]}` };
    if (i + 1 >= argv.length) return { error: `${argv[i]} requires a value` };
    out[key] = argv[++i];
    seen.add(key);
  }
  for (const key of Object.keys(out)) {
    if (!seen.has(key)) return { error: `missing ${FLAG_OF[key]}` };
  }
  if (!out.task) return { error: '--task must not be empty' };
  if (!out.branch) return { error: '--branch must not be empty' };
  if (!out.base) return { error: '--base must not be empty' };
  if (!/^[0-9a-fA-F]{40}$/.test(out.head)) return { error: '--head must be a 40-char hex sha' };
  out.head = out.head.toLowerCase();
  let st = null;
  try { st = fs.statSync(out.repoRoot); } catch { /* below */ }
  if (!st || !st.isDirectory()) return { error: `--repo-root is not a directory: ${out.repoRoot}` };
  return { args: out };
}

// ---- fleet reads (never writes) ------------------------------------------------------

// The repository name of `git -C <repo-root> remote get-url origin`: the last path component
// (https:// or scp-style), without a trailing `.git`. '' when origin is absent or unreadable.
function repoNameOf(repoRoot) {
  const r = spawnSync('git', ['-C', repoRoot, 'remote', 'get-url', 'origin'], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
  if (r.error || r.status !== 0) return '';
  const url = String(r.stdout || '').trim().replace(/[/:]+$/, '');
  if (!url) return '';
  const last = url.split(/[/:]/).filter(Boolean).pop() || '';
  return last.replace(/\.git$/, '');
}

// The project chair for the SHIP comment: `fleet owners <project> --json` ->
// {"owners":[{"owner":"...","lead":"..."}]}; the first entry's lead when non-empty, else
// its owner. Fails (or an empty list) -> '@主席'.
function chairMention(repoName) {
  if (repoName) {
    try {
      const r = spawnSync(fleetTask.bin(process.env), ['owners', repoName, '--json'], { encoding: 'utf8', timeout: FLEET_READ_TIMEOUT_MS });
      if (!r.error && r.status === 0) {
        const doc = JSON.parse(String(r.stdout || ''));
        const owners = doc && Array.isArray(doc.owners) ? doc.owners : [];
        for (const o of owners) {
          if (!o || typeof o !== 'object') continue;
          const lead = typeof o.lead === 'string' ? o.lead.trim() : '';
          const owner = typeof o.owner === 'string' ? o.owner.trim() : '';
          const who = lead || owner;
          if (who) return `@${who}`;
        }
      }
    } catch { /* fall through to 主席 */ }
  }
  return '@主席';
}

// The spec baseline for the reviewer: title, body and done_when from `fleet task show <task>
// --json` (the object may be wrapped in {task:...}). Any failure degrades to the task id.
function specText(task) {
  try {
    const r = spawnSync(fleetTask.bin(process.env), ['task', 'show', task, '--json'], { encoding: 'utf8', timeout: FLEET_READ_TIMEOUT_MS });
    if (r.error || r.status !== 0) return task;
    let doc = JSON.parse(String(r.stdout || ''));
    if (doc && typeof doc === 'object' && doc.task && typeof doc.task === 'object') doc = doc.task;
    const title = typeof doc.title === 'string' ? doc.title.trim() : '';
    const body = typeof doc.body === 'string' ? doc.body : (typeof doc.description === 'string' ? doc.description : '');
    const rawItems = [
      ...(Array.isArray(doc.done_when_items) ? doc.done_when_items : []),
      ...(Array.isArray(doc.done_when) ? doc.done_when : (typeof doc.done_when === 'string' ? [doc.done_when] : [])),
    ];
    const items = rawItems
      .map((it) => (typeof it === 'string' ? it : (it && typeof it.text === 'string' ? it.text : '')))
      .map((t) => t.trim())
      .filter(Boolean);
    const lines = [];
    if (title) lines.push(`# ${title}`);
    const b = String(body || '').trim();
    if (b) lines.push(b);
    if (items.length) {
      lines.push('## done_when');
      for (const t of items) lines.push(`- ${t}`);
    }
    const text = lines.join('\n').trim();
    return text || task;
  } catch {
    return task;
  }
}

// ---- fleet writes (always through seatWrite, never `fleet` directly) ------------------

// A refused (not parked) write is logged with its text. A lost comment is also kept in the
// marker (main), so a second run for this head re-sends it without reviewing again.
function writeRow(argv, purpose) {
  let res;
  try {
    res = seatWrite({ argv, purpose });
  } catch (e) {
    res = { ok: false, error: String((e && e.message) || e) };
  }
  if (!res || !res.ok) {
    const error = String((res && res.error) || 'write failed');
    process.stderr.write(`auto-review: write failed (${error}): ${argv.join(' ')}\n`);
    if (argv[1] === 'comment') ctx.commentFailed = { error, text: argv[3] };
  }
  return res;
}

function taskComment(task, text) {
  return writeRow(['task', 'comment', task, text], 'auto_review');
}

function workWrite(argv) {
  return writeRow(argv, 'auto_review_work');
}

// ---- review result parsing -----------------------------------------------------------

// dispatch-review.sh prints its result document on stdout (one JSON object, possibly
// pretty-printed). Same grow-the-{ line parse review uses in ticket-run.sh.
function parseReviewJson(stdout) {
  const lines = String(stdout || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim().startsWith('{')) continue;
    for (let k = i; k < lines.length; k++) {
      let j;
      try { j = JSON.parse(lines.slice(i, k + 1).join('\n')); } catch { continue; }
      if (j && typeof j === 'object' && 'verdict' in j) return j;
      break;
    }
  }
  return null;
}

// ---- the run --------------------------------------------------------------------------

// Marker state, shared between run() and main() (main writes the final outcome last).
const ctx = { markerPath: null, markerCreated: false, commentFailed: null, reviewFile: '', branch: '', wake: null };

// What each terminal outcome owes the chair. SHIP is 可收 (the merge stays the chair's); every
// other terminal result is 要人處理. `off` owes nothing — nothing was decided.
// The two halves are named apart (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E): a review that came
// back FIX-THEN-SHIP has an opinion to act on, so the chair is pointed at it; a review that
// never concluded has no opinion at all, and telling it to 「決定重派或改任務書」 there reads as
// a judgement that was never made.
const WAKE = {
  ship: { conclusion: 'accept', next: '主席審閱後合併（不自動合併）' },
  not_ship: { conclusion: 'human', next: '審查沒過，看審查檔' },
  no_reviewer: { conclusion: 'human', next: '沒審成，重送審查' },
  no_verdict: { conclusion: 'human', next: '沒審成，重送審查' },
};

function stateDir() {
  return process.env.AUTOPILOT_AUTO_REVIEW_STATE_DIR
    || path.join(process.env.HOME || os.homedir(), '.local', 'state', 'autopilot', 'auto-review');
}

// The review record the wake-up message points at, so the message itself stays four lines and
// the chair can still read the whole opinion. Under the state dir, never in the repo. '' when
// the write fails or nothing was reviewed — the message then says `-`.
function writeReviewFile(dir, task, sha12, result) {
  const file = path.join(dir, `${task}-${sha12}.review.txt`);
  try {
    fs.writeFileSync(file, [
      `verdict: ${result.verdict}`,
      `reviewer: ${result.runner}/${result.model}`,
      '',
      String(result.findings || '').trim(),
      '',
    ].join('\n'));
    return file;
  } catch {
    return '';
  }
}

// Available trio seats whose family is known and differs from the implementer's, in pool order.
function resolvePool(implFamily) {
  const resolveScript = process.env.AUTOPILOT_AUTO_REVIEW_RESOLVE || path.join(__dirname, 'resolve-dispatch.sh');
  const pool = [];
  try {
    const r = spawnSync('bash', [resolveScript, '--role', 'trio'], { encoding: 'utf8', timeout: RESOLVE_TIMEOUT_MS });
    if (r.error || r.status !== 0) return pool;
    for (const line of String(r.stdout || '').split('\n')) {
      const m = POOL_LINE_RE.exec(line.trim());
      if (!m) continue;
      const [, runner, model, avail] = m;
      if (runner === 'grok') continue; // the resolver's grok seat never reviews here
      if (avail !== 'true') continue;
      const fam = familyOfEngine(model);
      if (!fam || fam === 'unknown') continue;
      if (fam === implFamily) continue; // a same-family reviewer is the implementer's shadow
      pool.push({ runner, model });
    }
  } catch { /* an unreadable pool is an empty pool */ }
  return pool;
}

// The one write a marker still owes. Never reviews; {} when nothing is owed.
function resendComment(task, markerPath) {
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { return {}; }
  if (!marker || !marker.pending_comment) return {};
  const res = taskComment(task, marker.pending_comment);
  if (!res || !res.ok) return { write_failed: ctx.commentFailed.error };
  delete marker.pending_comment;
  delete marker.write_failed;
  try { fs.writeFileSync(markerPath, JSON.stringify(marker)); } catch { /* best effort */ }
  return { resent: true };
}

// Record what an outcome owes the chair. main() sends it once the marker is final.
// A review that never concluded has no verdict to report, so the verdict field carries
// 「沒審成（<reason>）」: the four-line message then says WHY nothing was concluded instead of
// leaving a blank where a verdict word belongs. ship / not_ship keep the reviewer's own verdict.
function setWake(outcome, verdict, reason) {
  const w = WAKE[outcome];
  if (!w) return;
  const unreviewed = outcome === 'no_reviewer' || outcome === 'no_verdict';
  const said = unreviewed ? (collapse(reason, 200) ? `沒審成（${collapse(reason, 200)}）` : '沒審成') : (verdict || '');
  ctx.wake = { conclusion: w.conclusion, verdict: said, reviewFile: ctx.reviewFile, next: w.next };
}

// The wake-up an EXISTING marker owes, read back off that marker. A marker with no terminal
// outcome (a review still running, or one that died before writing) owes nothing: this run is
// the one that will conclude, and concluding is what sends.
function setWakeFromMarker(markerPath) {
  let marker;
  try { marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')); } catch { return; }
  const w = WAKE[marker && marker.outcome];
  if (!w) return;
  ctx.reviewFile = typeof marker.review_file === 'string' ? marker.review_file : '';
  // The conclusion belongs to the branch it was reached on, not to whatever this rerun names.
  ctx.branch = typeof marker.branch === 'string' ? marker.branch : '';
  // The marker carries the same `reason` the run returned, so a wake-up re-sent from it says
  // 「沒審成（<reason>）」 exactly as the run that wrote it would have.
  setWake(marker.outcome, typeof marker.verdict === 'string' ? marker.verdict : '', typeof marker.reason === 'string' ? marker.reason : '');
}

function run(args) {
  const sha12 = args.head.slice(0, 12);
  const finish = (outcome, text, extra = {}) => {
    if (text) taskComment(args.task, text);
    setWake(outcome, extra.verdict, extra.reason);
    return { outcome, task: args.task, branch: args.branch, head12: sha12, ...extra };
  };

  // 1. Switch. "0" off; "1" on; unset on only for the fleet repository.
  const sw = process.env.AUTOPILOT_AUTO_REVIEW;
  if (sw === '0') return { outcome: 'off' };
  let repoName = null;
  const getRepoName = () => (repoName === null ? (repoName = repoNameOf(args.repoRoot)) : repoName);
  if (sw !== '1' && getRepoName() !== 'fleet') return { outcome: 'off' };

  // 2. Idempotency marker: wx BEFORE reviewing; an existing marker is "already".
  const dir = stateDir();
  ctx.markerPath = path.join(dir, `${args.task}-${sha12}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(ctx.markerPath, JSON.stringify({
      task: args.task, head: args.head, branch: args.branch, repo_root: args.repoRoot, started_ms: Date.now(),
    }), { flag: 'wx' });
    ctx.markerCreated = true;
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      // No review here, but the wake-up this head owes may never have gone out (an older run
      // wrote the marker, or the send failed after it). Ask once more from the marker's own
      // outcome; the dedup claim in review-wake.js is what stops a genuine duplicate.
      setWakeFromMarker(ctx.markerPath);
      return { outcome: 'already', task: args.task, head12: sha12, ...resendComment(args.task, ctx.markerPath) };
    }
    // The state dir is unwritable: fail closed — no review, one 未審 comment.
    return finish('no_verdict', `[auto-review] 未審 ${args.branch} ${sha12}：狀態檔無法建立（${collapse(e && e.message, 120)}）。`, { reason: 'state marker unwritable' });
  }

  // 3. Implementer family (fail closed: unknown means not reviewed).
  const implFamily = familyOfEngine(args.implModel || args.implRunner);
  if (!implFamily || implFamily === 'unknown') {
    return finish('no_reviewer', `[auto-review] ${args.branch} ${sha12}: implementer engine family unknown, not reviewed`, { reason: 'implementer engine family unknown' });
  }

  // 4. Reviewer pool: cross-family available seats only.
  const pool = resolvePool(implFamily);
  if (!pool.length) {
    return finish('no_reviewer', `[auto-review] 未審 ${args.branch} ${sha12}：審查席池中沒有與實作者不同家族的可用席。`, { reason: 'no cross-family reviewer available' });
  }

  // 5. Diff + spec under one temp dir (removed at the end).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-review-'));
  try {
    const mb = spawnSync('git', ['-C', args.repoRoot, 'merge-base', args.base, args.head], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS });
    if (mb.error || mb.status !== 0 || !String(mb.stdout || '').trim()) {
      return finish('no_verdict', `[auto-review] 未審 ${args.branch} ${sha12}：無法解析 base 與 head 的共同祖先。`, { reason: 'merge-base failed' });
    }
    const baseSha = String(mb.stdout).trim();
    const diffFile = path.join(tmp, 'diff.patch');
    let diffR;
    {
      const fd = fs.openSync(diffFile, 'w');
      try {
        diffR = spawnSync('git', ['-C', args.repoRoot, 'diff', baseSha, args.head], { stdio: ['ignore', fd, 'pipe'], timeout: 2 * GIT_TIMEOUT_MS });
      } finally {
        fs.closeSync(fd);
      }
    }
    if (diffR.error || diffR.status !== 0) {
      return finish('no_verdict', `[auto-review] 未審 ${args.branch} ${sha12}：git diff 失敗。`, { reason: 'git diff failed' });
    }
    const specFile = path.join(tmp, 'spec.txt');
    fs.writeFileSync(specFile, specText(args.task));

    // 8a. Work field: review started (only when AUTOPILOT_AUTO_REVIEW_WORK=1).
    const workOn = process.env.AUTOPILOT_AUTO_REVIEW_WORK === '1';
    const repo = getRepoName();
    if (workOn) {
      workWrite(['task', 'work', args.task, '--repo', repo, '--branch', args.branch, '--step', 'review', '--head', args.head]);
    }

    // 6. Review: at most MAX_SEATS seats; a seat answers "reviewed" with a real verdict or
    // the walk moves on. The diff and the spec stay trusted inputs; nothing of the
    // implementer's own narrative rides along (verifier isolation).
    const reviewScript = process.env.AUTOPILOT_AUTO_REVIEW_SCRIPT || path.join(__dirname, 'dispatch-review.sh');
    let result = null;
    for (const seat of pool.slice(0, MAX_SEATS)) {
      const r = spawnSync('bash', [
        reviewScript,
        '--runner', seat.runner,
        '--model', seat.model,
        '--diff-file', diffFile,
        '--spec-file', specFile,
        '--head-sha', args.head,
        '--fleet-task', args.task,
      ], { cwd: args.repoRoot, encoding: 'utf8', timeout: REVIEW_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
      const j = r.error ? null : parseReviewJson(r.stdout);
      if (!j || j.status !== 'reviewed') continue;
      const verdict = typeof j.verdict === 'string' ? j.verdict.trim() : '';
      if (!verdict) continue;
      result = { runner: seat.runner, model: seat.model, verdict, findings: typeof j.findings === 'string' ? j.findings : '' };
      break;
    }
    if (!result) {
      return finish('no_verdict', `[auto-review] 未審 ${args.branch} ${sha12}：審查者未給出判定。`, { reason: 'no verdict from the review pool' });
    }

    // The reviewer's findings on disk (state dir, never the repo) so the wake-up message can
    // point at them instead of carrying the whole opinion. '' when nothing was reviewed.
    ctx.reviewFile = writeReviewFile(dir, args.task, sha12, result);

    // 7. Comment (+ 8b/8c work writes). Never merges, pushes or closes: the merge is the
    // chair's, named in the comment.
    if (result.verdict === SHIP_VERDICT) {
      const impl = args.implModel || args.implRunner;
      taskComment(args.task, `[auto-review] 審過 ${args.branch} ${sha12}；審查 ${result.runner}/${result.model}，作者 ${impl}（不同家）。${chairMention(repo)} 請合併；這裡不自動合併。`);
      if (workOn) {
        workWrite(['task', 'work', args.task, '--repo', repo, '--branch', args.branch, '--step', 'merge', '--head', args.head]);
      }
      setWake('ship', result.verdict);
      return { outcome: 'ship', task: args.task, branch: args.branch, head12: sha12, verdict: result.verdict, reviewer: `${result.runner}/${result.model}`, impl };
    }
    const findings = collapse(result.findings, 600);
    taskComment(args.task, `[auto-review] 未過（${result.verdict}） ${args.branch} ${sha12}；審查 ${result.runner}/${result.model}。意見：${findings}`);
    if (workOn) {
      workWrite(['task', 'work', args.task, '--repo', repo, '--branch', args.branch, '--step', 'write', '--head', args.head, '--reason', 'review_failed', '--note', collapse(result.findings, 200)]);
    }
    setWake('not_ship', result.verdict);
    return { outcome: 'not_ship', task: args.task, branch: args.branch, head12: sha12, verdict: result.verdict, reviewer: `${result.runner}/${result.model}`, findings };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`auto-review: ${parsed.error}\n`);
    process.stderr.write('usage: node scripts/auto-review.js --task <id> --repo-root <dir> --branch <b> --head <40-hex> --base <ref> --impl-model <m> --impl-runner <r>\n');
    process.stdout.write(`${JSON.stringify({ outcome: 'bad_args', error: parsed.error })}\n`);
    process.exitCode = 2;
    return;
  }
  const args = parsed.args;
  let result;
  try {
    result = run(args);
  } catch (e) {
    // Fail closed: an unexpected internal error is a lost review (one 未審 comment), never
    // a crash and never a silent success.
    const reason = String((e && e.message) || e);
    result = { outcome: 'no_verdict', task: args.task, branch: args.branch, head12: args.head.slice(0, 12), reason };
    taskComment(args.task, `[auto-review] 未審 ${args.branch} ${args.head.slice(0, 12)}：${collapse(reason, 200)}。`);
    setWake('no_verdict', '', reason);
  }
  if (ctx.commentFailed) result.write_failed = ctx.commentFailed.error;
  if (ctx.markerCreated && ctx.markerPath) {
    const owed = ctx.commentFailed ? { pending_comment: ctx.commentFailed.text } : {};
    try {
      // The marker records the conclusion, the branch and where the reviewer's opinion landed
      // (`review_file`) — the last one is what the `already` path reads back to re-send a
      // wake-up that never went out.
      fs.writeFileSync(ctx.markerPath, JSON.stringify({
        ...result, branch: args.branch, review_file: ctx.reviewFile, ...owed, finished_ms: Date.now(),
      }));
    } catch { /* best effort */ }
  }
  // The wake-up goes out LAST, once the marker already records the conclusion: a chair woken by
  // a message that the marker then contradicts is worse than one woken a moment later. Never
  // merges — review-wake.js sends a message and nothing else.
  if (ctx.wake) {
    reviewWake({
      repoRoot: args.repoRoot, task: args.task, branch: ctx.branch || args.branch, head: args.head,
      conclusion: ctx.wake.conclusion, verdict: ctx.wake.verdict, reviewFile: ctx.wake.reviewFile, next: ctx.wake.next,
    }, process.env);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

main();