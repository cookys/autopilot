'use strict';

// fleet-seat-write.js — the ONE fleet-write entry for a run segment that may execute OUTSIDE
// the seat's process tree (ticket-run detached by dispatch-ticket: setsid, no tty, no seat
// ancestry). A direct write from such a process is refused by fleet with
//
//   refused: seat_mismatch | refused: unattributed
//
// and the run used to lose every write — stage comments ([intake]), the escalation wait, the
// delivery receipt, the delivery writeback, the close — so a merged ticket stayed `running`
// forever and judged evidence_missing (ticket 01M9TH43500T3NVNW7517GKB3V).
//
//   seatWrite({bin?, argv, stdin?, purpose?, timeoutMs?}, {env?}) ->
//     { ok: true, mode: 'direct' }                — sent synchronously (the common case)
//     { ok: true, mode: 'queued', id, after? }    — parked in the seat write outbox
//     { ok: false, status?, error }               — refused for any other reason
//   and NEVER throws.
//
// Rules:
//   1. Direct first. A write that lands synchronously is unchanged. ONLY a refusal whose
//      stderr carries `seat_mismatch` or `unattributed` switches to the outbox (the seat's
//      own foreground flushSeat delivers it — existing hook timing, no new hook). Every
//      other refusal (task_terminal, not_assignee, ...) is returned as ok:false: the caller
//      reports it exactly as before and NOTHING is queued.
//   2. Order. Once one row of a task is queued, later rows of the SAME task queue too (a
//      direct write would jump the queue), and every queued row carries `after: <previous
//      row id>` so flushSeat/the drainer deliver the rows in enqueue order or not at all;
//      a row whose predecessor is dead or blocked is blocked in its turn and traced.
//   3. The queue is keyed by FLEET_SEAT (lib/fleet-write-outbox.js) and survives the run.
//
// queuedRows(env, taskId) lists the task's still-parked purpose rows ({id, purpose, after}):
// ticket-run's result file embeds it, so a caller reading --out sees what is still queued and
// why. The hub-down breaker is NOT consulted here (the callers that must not ride shared
// breaker state already pin AUTOPILOT_HUB_BREAKER=0; a refusal is returned, never retried).
// Node >= 20.10, built-ins only.

const { spawnSync } = require('child_process');
const outbox = require('./fleet-write-outbox.js');
const fleetTask = require('./fleet-task.js');

// Only these refusals mean "this process has no seat identity": every other refusal is a
// fleet verdict about the row itself and stays on the synchronous path.
const SEAT_REFUSAL_RE = /refused: (seat_mismatch|unattributed)\b/;

/** The task id a `task ...` argv targets ('' otherwise). Reads and writes share the shape. */
function taskOf(argv) {
  return Array.isArray(argv) && argv[0] === 'task' && argv[2] ? String(argv[2]) : '';
}

/** This task's still-queued purpose rows, in enqueue order: [{id, purpose, after}].
 *  Read-only: a seat that never queued anything reads as [], no dir is created. */
function queuedRows(env = process.env, taskId) {
  const want = String(taskId || '');
  return outbox
    .pendingIfPresent(env)
    .filter((r) => r && r.purpose && (!want || taskOf(r.argv) === want))
    .map((r) => ({ id: r.id, purpose: r.purpose, after: r.after || null }));
}

function firstLine(text) {
  return String(text || '').trim().split('\n')[0];
}

// obsfold-1224 (M1): fleet refuses ANY task write whose text carries a 32+ hex run
// (secret_detected / long_hex_run) — the stage event's [stage:merged] sha, the close row's
// `sha=`, a comment body's claim digest. The shortening happens HERE at the entry, BEFORE
// the queue decision, so the direct send and the queued row carry the SAME shortened text
// (the writeback key comparison in lib/fleet-task.js writebackKey is already shortened and
// matches either path). The one exception: `task done-when ... attach` keeps every arg —
// its commit argument must stay FULL for the evidence attach.
function shortenArgvText(argv) {
  if (!Array.isArray(argv) || argv[0] !== 'task' || argv[1] === 'done-when') return argv;
  return argv.map((a, i) => (i >= 3 && typeof a === 'string' ? fleetTask.shortHex(a) : a));
}

function seatWrite(row, opts = {}) {
  const env = opts.env || process.env;
  const argv = Array.isArray(row && row.argv) ? row.argv : null;
  if (!argv) return { ok: false, status: null, error: 'seatWrite: argv required' };
  // obsfin-1224: an explicit row.after binds THIS row to its own predecessor — the close row
  // carries the writeback row id this run queued (write_id in the result record), not just
  // whatever happens to be parked. gone (that row was dead-lettered or blocked by a
  // foreground flush) means this row can never follow it: refuse WITHOUT sending or
  // queueing, so a permanently refused writeback blocks its own close instead of the close
  // racing ahead as an unconditional row. pending and ok fall through to the existing
  // rules below; a row without row.after behaves exactly as before. The pending verdict is
  // REMEMBERED (obsfin3-1224): the upfront check is the one afterStateOf answer the close
  // decision reasons over, so a pending predecessor never degrades into a direct send just
  // because the queue drained between here and the queue decision.
  let afterState = null;
  if (row && row.after) {
    afterState = outbox.afterStateOf(outbox.paths(env), row.after);
    if (afterState === 'gone') return { ok: false, status: null, error: `blocked_after:${row.after}` };
  }
  const sendArgv = shortenArgvText(argv);
  const bin = row.bin || fleetTask.bin(env);
  const purpose = row.purpose ? String(row.purpose) : '';
  const taskId = taskOf(argv);
  const timeoutMs = Number(row.timeoutMs) > 0 ? Number(row.timeoutMs) : 15000;
  const queued = (after) => {
    const q = outbox.enqueue({ bin, argv: sendArgv, stdin: row.stdin, after, purpose }, { env });
    return q.ok ? { ok: true, mode: 'queued', id: q.id, after: after || null } : null;
  };

  // Sticky order: a purpose row of this task is still parked — queue behind it, never send
  // direct (a direct write would land before the parked row: 插隊).
  const ahead = purpose ? queuedRows(env, taskId) : [];
  if (ahead.length) {
    const q = queued(ahead[ahead.length - 1].id);
    if (q) return q;
    // The outbox refused the row (off/full): fall through to the direct send and let its
    // verdict stand — the caller reports exactly the pre-outbox behavior.
  }
  // obsfin3-1224: the predecessor still reads pending and NOTHING is parked ahead — the
  // queue emptied precisely because the foreground flush just judged that row permanently
  // refused. A run that carries a seat identity would now send DIRECT and land the close
  // past its own rejected writeback. Queue behind the predecessor instead (after = its id,
  // so the flush blocks this row the moment it re-reads the dead predecessor); when even the
  // enqueue is refused, report after_pending and never fall through to a send.
  if (!ahead.length && afterState === 'pending' && row.after) {
    const q = queued(row.after);
    if (q) return q;
    return { ok: false, status: null, error: `after_pending:${row.after}` };
  }

  let res;
  try {
    res = spawnSync(bin, sendArgv, {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      input: row.stdin == null ? undefined : row.stdin,
      stdio: row.stdin == null ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      env,
    });
  } catch (err) {
    return { ok: false, status: null, error: firstLine(err && err.message) || 'spawn failed' };
  }
  if (!res || res.error) {
    const code = res && res.error && res.error.code;
    return { ok: false, status: null, error: code === 'ETIMEDOUT' ? `timed out after ${timeoutMs}ms` : String((res && res.error && res.error.message) || 'spawn failed') };
  }
  if (res.signal) return { ok: false, status: null, error: `signal ${res.signal}` };
  if (res.status === 0) {
    // Additive: surface the courier's message_id (the ack JSON) so callers can record evidence
    // without a second lookup. `fleet send` does not promise the ack is the whole stdout — it
    // may print a human line (「已送出 <id>」) first — so the whole-string JSON.parse used to
    // throw on exactly the sends that carry an id. Parse line by line, keep the first object
    // with a non-empty message_id string, and only then retry the trimmed whole stdout (an ack
    // spanning lines). No regex over the human line: an id is taken from parsed JSON or not at
    // all, and nothing parseable stays plain success (no invented id, no null field).
    const stdout = String(res.stdout || '');
    const ackId = (doc) => (doc && typeof doc === 'object' && typeof doc.message_id === 'string' && doc.message_id ? doc.message_id : '');
    for (const line of stdout.split(/\r?\n/)) {
      let doc = null;
      try { doc = JSON.parse(line); } catch { continue; }
      const id = ackId(doc);
      if (id) return { ok: true, mode: 'direct', message_id: id };
    }
    try {
      const id = ackId(JSON.parse(stdout.trim()));
      if (id) return { ok: true, mode: 'direct', message_id: id };
    } catch { /* fall through to plain success */ }
    return { ok: true, mode: 'direct' };
  }
  const stderr = String(res.stderr || '');
  if (SEAT_REFUSAL_RE.test(stderr)) {
    // No seat identity here: park the row for the seat's own foreground flush. The chain
    // starts at the last parked purpose row; with none parked (`ahead` empty) an explicit
    // row.after still binds this row to its OWN predecessor — the flush's afterStateOf
    // blocks it if that row died between the check above and this queue decision.
    const q = queued(ahead.length ? ahead[ahead.length - 1].id : row.after || undefined);
    if (q) return q;
  }
  return { ok: false, status: res.status, error: firstLine(stderr) || `exit ${res.status}` };
}

module.exports = { seatWrite, queuedRows, taskOf, SEAT_REFUSAL_RE };
