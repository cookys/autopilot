#!/usr/bin/env node
'use strict';

/**
 * attach-receipt.js — at a merged terminal, attach the delivery receipt to the ticket's
 * done_when items that carry no evidence ref yet, so acceptance reads the same record the
 * merge wrote.
 *
 *   node scripts/attach-receipt.js <manifest.json> [--task <26-char ULID>] [--commit <sha>]
 *
 * <manifest.json> is a delivery document, not a new format — either rail's own output:
 *   - the dispatch-hetero.sh manifest (write_manifest + manifest_finalize), or
 *   - the ticket-run.sh --out state (write_state).
 * `lib/delivery-receipt.js` normalizes it to {task, commit, files, tip_verify, evidence_ref,
 * final_status}. What attach-receipt does with it:
 *   1. resolve the task id: --task > receipt.fleet_task/task (must be a 26-char ULID);
 *   2. resolve the receipt commit: --commit > receipt.commit, effective value must be a
 *      7..64 hex sha; a null commit attaches nothing (exit 0, `no_commit`, the state file is
 *      the record; one stderr line); an empty or non-hex --commit is refused (exit 2) before
 *      any fleet write — an arbitrary string must never reach Fleet as evidence;
 *   3. an explicitly unsuccessful delivery (final_status is a known failure status:
 *      boundary_rejected, dirty, failure, failed, secret_in_diff, scope_violation,
 *      target_precommit_failed, verify_failed, verify_timeout, no_matching_test,
 *      verify_env_error, verify_inconclusive, question_suspected, no_op,
 *      impl_failed, needs_fix, escalated, red, push_failed, merge_failed, hot_path,
 *      hot_judge_failed, dry_run)
 *      attaches nothing (exit 0, `delivery_unsuccessful`): a ref attached from a rejected
 *      round would block the next successful delivery's attach (done-when is idempotent);
 *   4. `fleet task show <id> --json`, project each done_when item; every item whose
 *      `evidence` ref is empty gets one `fleet task done-when <id> attach <n> <commit>`,
 *      n = 1-based item order. An item that already carries a ref is left alone (idempotent:
 *      a second run attaches nothing new).
 * One item that already has a ref and one that does not: only the bare one is attached.
 *
 * Output: one JSON line on stdout
 *   {ok, task, commit, attached:[{n,text}], queued:[{n,text}], skipped:[{n,text,reason}], error?}
 * `queued` lists the attaches parked in the seat write outbox (a detached run's
 * seat-identity refusal): they ride the seat's next foreground flush, so they count as
 * delivered here.
 * Exit: 0 = done or nothing to do (including a skipped attach and every no-commit /
 * unsuccessful-delivery path — the ticket record carries them); 2 = usage/unreadable
 * manifest/unknown task id/empty or invalid --commit; 3 = a fleet write failed (exactly one
 * stderr line: the wrapper owns the failure line, this script stays silent on the stream).
 *
 * Binary: FLEET_BIN (test seam), else ~/.local/bin/fleet when it exists, else `fleet` on PATH.
 * The hub-down breaker is off (AUTOPILOT_HUB_BREAKER=0): a merged terminal must not open or
 * ride shared breaker state — same posture as ticket-run.sh's [intake] comments.
 * Node >= 20.10, built-ins only. Fleet 01M9SR02W3XQEVVMX4FYV5PS7E.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const { readReceiptFile } = require(path.join(__dirname, 'lib', 'delivery-receipt.js'));
const g6 = require(path.join(__dirname, 'lib', 'g6-fleet-fields.js'));
const seatWrite = require(path.join(__dirname, 'lib', 'fleet-seat-write.js'));

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
// The receipt's own commit rule (lib/delivery-receipt.js SHA_RE): an effective commit — the
// --commit override or the manifest's — must pass it before any fleet write, so an arbitrary
// string can never ride a done-when ref.
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
// final_status values that mark an explicitly unsuccessful delivery: attaching their commit
// would pin the ticket's done_when refs to a round that was rejected, failed or produced no
// delivery, and a done-when ref is never replaced — the next successful delivery could not
// attach its own evidence afterwards. Only these are skipped: an unknown or absent status
// still attaches (fail-open toward the record), and a merged/committed delivery attaches.
const UNSUCCESSFUL_STATUSES = new Set([
  'boundary_rejected', 'dirty', 'failure', 'failed', 'secret_in_diff', 'scope_violation',
  'target_precommit_failed', 'verify_failed', 'verify_timeout', 'no_matching_test',
  'verify_env_error', 'verify_inconclusive', 'question_suspected', 'no_op',
  // ticket-run.sh's known non-delivery terminals (the --out state's `terminal` maps to
  // final_status): a run that stopped before a merged delivery never attaches its sha.
  'impl_failed', 'needs_fix', 'escalated', 'red', 'push_failed', 'merge_failed',
  'hot_path', 'hot_judge_failed', 'dry_run',
]);

function bin(env = process.env) {
  if (env.FLEET_BIN) return env.FLEET_BIN;
  const home = String(env.HOME || '');
  if (home) {
    const cand = path.join(home, '.local', 'bin', 'fleet');
    if (require('fs').existsSync(cand)) return cand;
  }
  return 'fleet';
}

function run(args, timeoutMs = 15000) {
  const r = spawnSync(bin(), args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return { ok: false, error: r.error.code === 'ETIMEDOUT' ? `timed out after ${timeoutMs}ms` : r.error.message };
  if (r.signal) return { ok: false, error: `signal ${r.signal}` };
  if (r.status !== 0) {
    const detail = (r.stderr || '').trim().split('\n')[0];
    return { ok: false, status: r.status, error: detail || `exit ${r.status}` };
  }
  return { ok: true, stdout: r.stdout || '' };
}

function usage(msg) {
  if (msg) process.stderr.write(msg + '\n');
  process.stderr.write('Usage: node scripts/attach-receipt.js <manifest.json> [--task <26-char ULID>] [--commit <sha>]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { manifest: null, task: null, commit: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task') { out.task = argv[++i] || null; if (!out.task) usage(); }
    else if (a === '--commit') { out.commit = argv[++i] || null; if (!out.commit) usage(); }
    else if (a.startsWith('--task=')) { out.task = a.slice('--task='.length); if (!out.task) usage('--task= requires a value'); }
    else if (a.startsWith('--commit=')) { out.commit = a.slice('--commit='.length); if (!out.commit) usage('--commit= requires a value (a 7..64 hex sha); an empty override is never a silent manifest fallback'); }
    else if (a.startsWith('--')) usage();
    else if (!out.manifest) out.manifest = a;
    else usage();
  }
  if (!out.manifest) usage();
  return out;
}

function emit(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exit(code);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const read = readReceiptFile(args.manifest);
  if (!read.ok) emit({ ok: false, error: read.error }, 2);
  const receipt = read.receipt;

  const task = args.task || receipt.task;
  if (!task || !ULID_RE.test(task)) {
    emit({ ok: false, error: `no 26-char task id in the receipt or --task (got ${task === null ? 'null' : JSON.stringify(task)})` }, 2);
  }

  const commit = args.commit || receipt.commit;
  if (args.commit && !COMMIT_RE.test(args.commit)) {
    // An empty equals-form override (--commit=) never falls back silently, and an arbitrary
    // string never reaches Fleet as evidence: refuse before any fleet write.
    emit({ ok: false, task, commit: args.commit, error: `--commit must be a 7..64 hex sha (got ${JSON.stringify(args.commit)})` }, 2);
  }
  if (!commit) {
    // Nothing to attach: the state/manifest record exists, the commit does not. Never a failure.
    // The diagnostic goes out BEFORE emit — emit exits, so a write after it is dead code.
    process.stderr.write(`attach-receipt: no commit in ${args.manifest}; nothing attached\n`);
    emit({ ok: true, task, commit: null, attached: [], skipped: [], error: null }, 0);
    return;
  }
  if (UNSUCCESSFUL_STATUSES.has(String(receipt.final_status || ''))) {
    // An explicitly unsuccessful delivery (boundary_rejected, dirty, failure, ...) never
    // pins the ticket's done_when refs to this round: a ref attached now would block the
    // next successful delivery's attach, and refs are never replaced. Not a failure.
    process.stderr.write(`attach-receipt: delivery ${receipt.final_status}; nothing attached\n`);
    emit({ ok: true, task, commit, attached: [], skipped: [], error: null }, 0);
    return;
  }

  const show = run(['task', 'show', task, '--json']);
  if (!show.ok) emit({ ok: false, task, commit, error: `task show failed: ${show.error}` }, 2);
  let doc;
  try { doc = JSON.parse(show.stdout); } catch { emit({ ok: false, task, commit, error: 'task show returned invalid JSON' }, 2); }
  const items = g6.itemsOf(doc);
  if (!items.length) {
    emit({ ok: true, task, commit, attached: [], skipped: [], error: null }, 0); // done_when (無): nothing to attach
    return;
  }

  const attached = [];
  const queued = [];
  const skipped = [];
  let writeFailed = null;
  items.forEach((item, idx) => {
    const n = idx + 1; // 1-based: what `fleet task done-when <id> attach <n> <sha>` numbers items by
    const text = (item && typeof item.text === 'string' && item.text) || `#${n}`;
    if (g6.hasRef(item)) { skipped.push({ n, text, reason: 'already_has_ref' }); return; }
    // Shared seat-write entry (ticket 01M9TH43500T3NVNW7517GKB3V): direct first; a
    // seat-identity refusal (a detached run) parks the attach in the write outbox for the
    // seat's next foreground flush — a queued attach is a delivery, not a failure.
    const r = seatWrite.seatWrite({ argv: ['task', 'done-when', task, 'attach', String(n), commit], purpose: 'delivery_receipt', timeoutMs: 15000 });
    if (r.ok && r.mode === 'queued') queued.push({ n, text });
    else if (r.ok) attached.push({ n, text });
    else skipped.push({ n, text, reason: `attach_failed: ${r.error}` });
    if (!r.ok && !writeFailed) writeFailed = r.error || `exit ${r.status}`;
  });

  const res = { ok: !writeFailed, task, commit, attached, queued, skipped, error: writeFailed };
  // No stderr line here: the wrapper (ticket-run.sh) owns the single failure line for a
  // failed attach. A line from both would break the documented single-line behavior.
  emit(res, writeFailed ? 3 : 0);
}

// The breaker is never consulted: AUTOPILOT_HUB_BREAKER=0 makes lib/fleet-hub-breaker a no-op
// for any module that rides it, and this script spawns the binary directly.
main();