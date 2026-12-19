'use strict';
// fleet-readonly-broker.js — the sandbox-side `fleet` shim talks ONLY to this unix socket; the
// broker runs OUTSIDE the sandbox and spawns the real fleet binary. Plan 2026-12-19-sandbox-outbox
// P2 (Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT) extends the read-only broker into "read-only +
// limited write": the ONLY write verbs the sandbox may ever emit are `fleet task comment` and
// `fleet task progress`, each under the guards below.
//
//   node fleet-readonly-broker.js <socket> <fleet-bin> <ticket-id> [engine] [dispatch-id]
//
// Read verbs (enumeration, not pattern matching): every `tasks` argument must equal one of the
// TASKS_FLAGS flags verbatim; `=value` forms are never accepted. Value-carrying flags (--assignee,
// --held-by, --root, --origin) are deliberately absent.
//
// Write verbs — the only two allowed, and only under every guard:
//   fleet task comment <id> <text>     exactly one non-flag text argument
//   fleet task progress <id> <text>    TEXT ONLY: any `--flag` argument is refused (so
//                                      --waiting-on / --blocked-on / --card never reach fleet),
//                                      and a bare fleet state word (waiting/blocked/…) is refused.
//                                      Status changes are state operations and stay refused.
// Guards, each answering one reason line on stderr:
//   1. the target id must be the dispatched ticket or one of its children — re-derived from the
//      REAL fleet (`tasks --all --json`, parent_task_id/parent_id) on EVERY write request; the
//      sandbox never self-reports its ticket. Independent re-derivation, no trust machinery
//      (ADR-0001; plan § 三家共識 3). Any read failure fails closed.
//   2. per-round write cap and per-message byte cap (constants below; fleet's own comment
//      ceiling is 4,000 bytes).
//   3. outbound secret scan (scripts/lib/outbound-secret-scan.js scanText) on the prefixed text —
//      the category surfaces, never the matched text; a hit refuses the write.
//   4. the text rides as ONE argv element prefixed `[sandbox <engine> <dispatch-id>]`.
// A dispatch with no ticket id refuses every write; the read-only verbs keep working.
// rc: 0 success; 1 fleet write failed (the shim falls back to $AUTOPILOT_OUTBOX/comments.jsonl);
//     2 refused by policy or bad usage.
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { scanText } = require('./outbound-secret-scan.js');

const [socketPath, fleet, ticket, engine, dispatchId] = process.argv.slice(2);
// The ticket id may legitimately be absent: a --fleet-readonly bwrap dispatch with no ticket
// still gets the read-only verbs, and every limited write is refused (runWrite denies with
// "no ticket"). The fleet binary and the socket are mandatory.
if (!socketPath || !fleet) process.exit(2);

// Enumeration, not pattern matching: every tasks argument must equal one of these
// flags verbatim; `=value` forms are never accepted. Value-carrying flags
// (--assignee, --held-by, --root, --origin) are deliberately absent.
const TASKS_FLAGS = new Set([
  '--all', '--archive', '--envelope', '--events', '--include-runs', '--include-terminal',
  '--json', '--lead', '--mine', '--no-origin', '--open-only', '--owned', '--requester',
  '--runs', '--stuck', '--tree',
]);
function allowedRead(a) {
  return Array.isArray(a) && a.every(x => typeof x === 'string' && !x.includes('\0')) && (
    (a.length === 3 && a[0] === 'task' && a[1] === 'show' && a[2] && !a[2].startsWith('-')) ||
    (a.length === 4 && a[0] === 'task' && a[1] === 'done-when' && a[2] && !a[2].startsWith('-') && a[3] === 'show') ||
    (a.length === 1 && a[0] === 'recent') ||
    (a[0] === 'tasks' && a.slice(1).every(x => TASKS_FLAGS.has(x)))
  );
}

// Limited-write constants (plan § 實作分段 P2: 每輪則數與單則長度上限，常數即可).
const MAX_WRITES_PER_ROUND = 20;   // per broker lifetime = per dispatch round
const MAX_TEXT_BYTES = 4000;       // fleet's own `task comment` ceiling; longer refuses
const PREFIX = `[sandbox ${engine || 'unknown'} ${dispatchId || 'unknown'}]`;
// fleet's own progress STATE words (`fleet task progress <id> <state>`, see fleet task --help).
// A sandbox text that IS one of these is a state operation, not progress text; refused.
const PROGRESS_STATES = new Set(['waiting', 'blocked', 'blocked_human', 'running']);
let writesUsed = 0;

// The dispatched ticket plus its children, re-derived from the real fleet on every write request.
// `fleet tasks --all --json` rows carry parent_task_id/parent_id (the shape
// scripts/ticket-reconcile.js childTickets() reads). The dispatched ticket itself is always
// allowed; its children join only when the tree read succeeds — an unreadable tree fails closed
// to {ticket}, never to "everything". runWrite only reaches here with a ticket present.
function fetchAllowedIds() {
  const allowed = new Set([String(ticket)]);
  return new Promise(resolve => {
    const child = spawn(fleet, ['tasks', '--all', '--json'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    let stdout = '';
    child.stdout.on('data', b => { stdout += b; });
    child.on('error', () => resolve(allowed));
    child.on('close', () => {
      const s = stdout.indexOf('{');
      const e = stdout.lastIndexOf('}');
      if (s >= 0 && e > s) {
        try {
          const doc = JSON.parse(stdout.slice(s, e + 1));
          const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.tasks) ? doc.tasks : null);
          if (Array.isArray(rows)) {
            for (const t of rows) {
              if (!t || typeof t !== 'object') continue;
              const parent = String(t.parent_task_id == null ? '' : t.parent_task_id) === String(ticket)
                || String(t.parent_id == null ? '' : t.parent_id) === String(ticket);
              if (!parent) continue;
              const id = t.task_id != null ? String(t.task_id) : (t.id != null ? String(t.id) : '');
              if (id) allowed.add(id);
            }
          }
        } catch { /* unparseable: fail closed, allowed stays {ticket} */ }
      }
      resolve(allowed);
    });
  });
}

// A write request is valid only as one of these exact shapes: `task comment <id> <text>` or
// `task progress <id> <text>`, each with exactly one non-empty, non-flag text element. Anything
// else (send, reply, result, accept, cancel, requeue, done, approve, update, …) is refused by
// shape alone — the enumeration is the allowlist, never a denylist.
function shapeOf(a) {
  if (!Array.isArray(a) || !a.every(x => typeof x === 'string' && !x.includes('\0'))) return null;
  if (a.length !== 4 || a[0] !== 'task') return null;
  const verb = a[1];
  if (verb !== 'comment' && verb !== 'progress') return null;
  if (!a[2] || a[2].startsWith('-')) return null;
  if (!a[3] || a[3].startsWith('-')) return null;
  return { verb, id: a[2], text: a[3] };
}

const server = net.createServer(conn => {
  let data = ''; let handled = false;
  const reply = (rc, stdout, stderr) => { if (!conn.destroyed) conn.end(JSON.stringify({rc, stdout, stderr}) + '\n'); };
  conn.on('data', chunk => {
    if (handled) return;
    data += chunk;
    if (data.length > 65536) { handled = true; reply(2, '', 'request too large\n'); return; }
    if (!data.includes('\n')) return;
    handled = true;
    let args; try { args = JSON.parse(data.slice(0, data.indexOf('\n'))); } catch { return reply(2, '', 'invalid request\n'); }
    if (allowedRead(args)) return spawnRead(args, reply);
    const shape = shapeOf(args);
    if (!shape) return reply(2, '', 'fleet command denied by read-only broker\n');
    return runWrite(shape, reply);
  });
});

function spawnRead(args, reply) {
  const child = spawn(fleet, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; });
  child.stderr.on('data', b => { stderr += b; });
  child.on('error', e => { stderr += `${e.message}\n`; });
  child.on('close', (code, signal) => reply(code === null ? (signal === 'SIGTERM' ? 124 : 1) : code, stdout, stderr));
}

async function runWrite({ verb, id, text }, reply) {
  const deny = (reason) => reply(2, '', `${reason}\n`);
  if (!ticket) return deny(`fleet ${verb} denied by read-only broker: this dispatch carries no ticket id; limited writes are unavailable\n`);
  if (writesUsed >= MAX_WRITES_PER_ROUND) return deny(`fleet ${verb} denied by read-only broker: per-round write cap (${MAX_WRITES_PER_ROUND}) reached\n`);
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return deny(`fleet ${verb} denied by read-only broker: text exceeds ${MAX_TEXT_BYTES} bytes\n`);
  if (verb === 'progress' && PROGRESS_STATES.has(text)) return deny(`fleet progress denied by read-only broker: state changes (waiting/blocked/running) are not sandbox writes\n`);
  const allowed = await fetchAllowedIds();
  if (!allowed.has(String(id))) return deny(`fleet ${verb} denied by read-only broker: target ${id} is not the dispatched ticket or one of its children\n`);
  const prefixed = `${PREFIX} ${text}`;
  const hits = scanText(prefixed);
  if (hits.length) return deny(`fleet ${verb} denied by read-only broker: outbound secret scan hit (${hits[0].category})\n`);
  writesUsed += 1;
  const child = spawn(fleet, ['task', verb, String(id), prefixed], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  let stdout = '', stderr = ''; let replied = false;
  const once = (rc, out, err) => { if (replied) return; replied = true; reply(rc, out, err); };
  child.stdout.on('data', b => { stdout += b; });
  child.stderr.on('data', b => { stderr += b; });
  child.on('error', e => { once(1, '', `${e.message}\n`); });
  child.on('close', (code, signal) => {
    if (code === 0) return once(0, stdout, stderr);
    // Write failure: rc 1 (never 2) so the shim can tell "fleet refused/failed" from "denied by
    // policy" and fall back to the outbox comments.jsonl.
    once(1, '', stderr.trim() ? stderr : `fleet ${verb} failed (exit ${code === null ? signal : code})\n`);
  });
}

const originalCwd = process.cwd();
process.chdir(path.dirname(socketPath));
server.listen(path.basename(socketPath), () => process.chdir(originalCwd));