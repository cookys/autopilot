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
 *   2. resolve the receipt commit: --commit > receipt.commit; a null commit attaches nothing
 *      (exit 0, `no_commit`, the state file is the record);
 *   3. `fleet task show <id> --json`, project each done_when item; every item whose
 *      `evidence` ref is empty gets one `fleet task done-when <id> attach <n> <commit>`,
 *      n = 1-based item order. An item that already carries a ref is left alone (idempotent:
 *      a second run attaches nothing new).
 * One item that already has a ref and one that does not: only the bare one is attached.
 *
 * Output: one JSON line on stdout
 *   {ok, task, commit, attached:[{n,text}], skipped:[{n,text,reason}], error?}
 * Exit: 0 = done or nothing to do (including a skipped attach: one line on stderr, the run
 * is not failed — the ticket record carries it); 2 = usage/unreadable manifest/unknown task id;
 * 3 = a fleet write failed.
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

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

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

function usage() {
  process.stderr.write('Usage: node scripts/attach-receipt.js <manifest.json> [--task <26-char ULID>] [--commit <sha>]\n');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { manifest: null, task: null, commit: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task') { out.task = argv[++i] || null; if (!out.task) usage(); }
    else if (a === '--commit') { out.commit = argv[++i] || null; if (!out.commit) usage(); }
    else if (a.startsWith('--task=')) out.task = a.slice('--task='.length);
    else if (a.startsWith('--commit=')) out.commit = a.slice('--commit='.length);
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
  if (!commit) {
    // Nothing to attach: the state/manifest record exists, the commit does not. Never a failure.
    emit({ ok: true, task, commit: null, attached: [], skipped: [], error: null }, 0);
    process.stderr.write(`attach-receipt: no commit in ${args.manifest}; nothing attached\n`);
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
  const skipped = [];
  let writeFailed = null;
  items.forEach((item, idx) => {
    const n = idx + 1; // 1-based: what `fleet task done-when <id> attach <n> <sha>` numbers items by
    const text = (item && typeof item.text === 'string' && item.text) || `#${n}`;
    if (g6.hasRef(item)) { skipped.push({ n, text, reason: 'already_has_ref' }); return; }
    const r = run(['task', 'done-when', task, 'attach', String(n), commit]);
    if (r.ok) attached.push({ n, text });
    else skipped.push({ n, text, reason: `attach_failed: ${r.error}` });
    if (!r.ok && !writeFailed) writeFailed = r.error || `exit ${r.status}`;
  });

  const res = { ok: !writeFailed, task, commit, attached, skipped, error: writeFailed };
  if (writeFailed) process.stderr.write(`attach-receipt: a done-when attach failed (${writeFailed})\n`);
  emit(res, writeFailed ? 3 : 0);
}

// The breaker is never consulted: AUTOPILOT_HUB_BREAKER=0 makes lib/fleet-hub-breaker a no-op
// for any module that rides it, and this script spawns the binary directly.
main();