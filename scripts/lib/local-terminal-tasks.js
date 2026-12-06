'use strict';
// Task ids already terminal according to LOCAL records only (never a hub call). Used by subagent-refill when the
// hub read failed and the startable list came from `fleet patrol floor`, which can still hold finished tasks.
//   1. fleet's local task store export `<fleet state dir>/tasks.json` (courier-written; a task this seat reported a
//      result on, or that a reply auto-closed, reads done|failed|cancelled|lost|result_reported there);
//   2. `<fleet state dir>/agent-events.jsonl` tail: a dispatch run whose last event is `ended`;
//   3. the hook write outbox journal (fleet-write-outbox outbox.jsonl, carries the argv): `task result <id> <word>`.
// Fleet state dir: FLEET_STATE_DIR, else $XDG_STATE_HOME/fleet, else ~/.local/state/fleet. Unreadable = no evidence.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TERMINAL_STATES = new Set(['done', 'failed', 'cancelled', 'canceled', 'lost', 'declined', 'accepted', 'result_reported']);
const RESULT_WORDS = new Set(['done', 'failed', 'declined', 'accepted']);
// Bounded so a growing task store cannot eat the Stop budget: 16.5 MB parses in ~0.2 s, so 24 MB stays well under it.
const MAX_JSON = 24 * 1024 * 1024;
const EVENT_TAIL = 2 * 1024 * 1024;

function fleetStateDir(env) {
  if (env.FLEET_STATE_DIR) return env.FLEET_STATE_DIR;
  const home = env.HOME || os.homedir();
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'fleet');
}

function fromTaskStore(dir, out) {
  try {
    const file = path.join(dir, 'tasks.json');
    if (fs.statSync(file).size > MAX_JSON) return;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const entry of Array.isArray(doc.tasks) ? doc.tasks : []) {
      const t = entry && (entry.task || entry);
      if (t && typeof t.task_id === 'string' && TERMINAL_STATES.has(t.state)) out.add(t.task_id);
    }
  } catch { /* absent or unreadable: no evidence */ }
}

function fromEventTail(dir, out) {
  let fd;
  try {
    fd = fs.openSync(path.join(dir, 'agent-events.jsonl'), 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, EVENT_TAIL);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const last = new Map();
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e && e.agent_kind === 'dispatch' && typeof e.task_id === 'string') last.set(e.task_id, e.state);
    }
    for (const [id, state] of last) if (state === 'ended') out.add(id);
  } catch { /* absent or unreadable */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function fromOutbox(env, out) {
  try {
    const ob = require('./fleet-write-outbox.js');
    for (const r of ob.readJsonl(ob.paths(env).outbox)) {
      const a = r && r.argv;
      if (Array.isArray(a) && a[0] === 'task' && a[1] === 'result' && typeof a[2] === 'string' && RESULT_WORDS.has(a[3])) out.add(a[2]);
    }
  } catch { /* outbox dir unreadable */ }
}

function localTerminalTasks(env = process.env) {
  const out = new Set();
  const dir = fleetStateDir(env);
  fromTaskStore(dir, out);
  fromEventTail(dir, out);
  fromOutbox(env, out);
  return out;
}

module.exports = { localTerminalTasks, fleetStateDir, TERMINAL_STATES };
