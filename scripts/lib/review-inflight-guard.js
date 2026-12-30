'use strict';
// review-inflight-guard — refuse a duplicate dispatch-review for the same task+head.
//
// Why: direct dispatch-review.sh calls bypass ticket-run's persisted fixcap
// (scripts/ticket-run.sh fixcap_*), and this rail had no lock of its own. A
// caller re-invoking it for the same fleet_task+head therefore re-ran the
// reviewer every time (2026-12-30: task 01MAKR2MQWD241R4T6S3KGD50Q reviewed
// 21 times in ~2h; each re-dispatch used fresh prompt/diff temp files, so the
// prompt_file-keyed duplicate count in wait-dispatch-results.js never matched).
// The dedup key is fleet_task + reviewed head + reviewing house
// (the manifest `runner` — one house is one runner; model does not
// distinguish houses), NOT the prompt file. A second house reviewing
// the same head is independent evidence (root tools need two non-author
// houses), so it is allowed; the same house re-reviewing the same head
// is not. A new head after a fix is a different review and is allowed;
// the same head is not. Callers that pass no --runner fall back to the
// task+head key.
//
// Refuse (exit 3, reason on stdout) when a prior manifest for the same
// fleet_task+head is either:
//   - in flight: ended_epoch empty/0/null AND its pid is alive and not ours, or
//   - already reviewed: final_status === 'reviewed' (a verdict exists for
//     this exact head; re-reviewing it cannot produce new evidence).
// A manifest whose pid is dead is stale (killed run), not in flight. A
// no_verdict / precondition_failed run leaves the head re-reviewable.
// Unreadable manifests are skipped, never fatal. No fleet_task or no head
// => no key to dedup on => allow (exit 0).
// Usage: node review-inflight-guard.js --runs-dir D --fleet-task T --head H
//          [--self-pid P] [--self-run-id R] [--runner R] [--model M]
const fs = require('fs');
const path = require('path');

function parse(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--runs-dir') out.runsDir = argv[++i];
    else if (k === '--fleet-task') out.task = argv[++i];
    else if (k === '--head') out.head = argv[++i];
    else if (k === '--self-pid') out.selfPid = Number(argv[++i]);
    else if (k === '--self-run-id') out.selfRunId = argv[++i];
    else if (k === '--runner') out.runner = argv[++i];
    else if (k === '--model') out.model = argv[++i];
    else { process.stderr.write(`review-inflight-guard: unknown argument ${k}\n`); process.exit(2); }
  }
  return out;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function headOf(row) {
  return typeof row.head === 'string' && row.head ? row.head
    : typeof row.read_sha === 'string' && row.read_sha ? row.read_sha : '';
}

function main() {
  const o = parse(process.argv.slice(2));
  if (!o.runsDir || !o.task || !o.head) process.exit(0);
  let names;
  try { names = fs.readdirSync(o.runsDir).filter((f) => f.endsWith('.manifest.json')); }
  catch { process.exit(0); } // no runs dir yet: nothing in flight
  for (const name of names) {
    let row;
    try { row = JSON.parse(fs.readFileSync(path.join(o.runsDir, name), 'utf8')); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    if (o.selfRunId && row.run_id === o.selfRunId) continue;
    if (row.role !== 'reviewer') continue;
    if (row.fleet_task !== o.task || headOf(row) !== o.head) continue;
    // Per-house key (runner+model): a prior run by a different runner or
    // model is independent evidence, not a duplicate. A prior manifest
    // with a missing/empty house field cannot prove it is a different
    // house, so it is treated as the same house (conservative: refuse).
    // write_review_manifest always writes both fields, so this only
    // affects hand-made or legacy manifests.
    if (o.runner && typeof row.runner === 'string' && row.runner !== '' && row.runner !== o.runner) continue;
    if (o.model && typeof row.model === 'string' && row.model !== '' && row.model !== o.model) continue;
    const ended = row.ended_epoch;
    const inFlight = ended === null || ended === undefined || ended === '' || Number(ended) === 0;
    if (inFlight && Number.isInteger(row.pid) && row.pid !== o.selfPid && pidAlive(row.pid)) {
      process.stdout.write(`already_in_flight run=${row.run_id} pid=${row.pid} task=${o.task} head=${o.head}\n`);
      process.exit(3);
    }
    if (row.final_status === 'reviewed') {
      process.stdout.write(`already_reviewed run=${row.run_id} task=${o.task} head=${o.head}\n`);
      process.exit(3);
    }
  }
  process.exit(0);
}

if (require.main === module) main();
module.exports = { pidAlive, headOf };
