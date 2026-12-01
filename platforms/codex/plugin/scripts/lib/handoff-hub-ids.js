'use strict';
// handoff-hub-ids.js — verify task ids against the hub so a ref that is actually an open ticket
// is not reported as "possibly beyond truncation" (a false positive when the live view is partial
// or quota-cut). One `fleet task show <id>` per id, spawnSync, bounded count and timeout.
// Verdict per id: 'open' | 'closed' | 'unknown'. Never throws.

const { spawnSync } = require('child_process');
const { bin } = require('./fleet-task.js');

const MAX_IDS = 5;
const TIMEOUT_MS = 4000;
const CLOSED_RE = /^(done|accepted|cancel|failed|rejected)/i;

// verifyOpen(ids, env) -> { [id]: 'open' | 'closed' | 'unknown' }; at most MAX_IDS ids are checked,
// the rest come back 'unknown' so callers keep their soft wording.
function verifyOpen(ids, env = process.env) {
  const out = {};
  const list = [...new Set(ids)].filter(Boolean).slice(0, MAX_IDS);
  const show = (id) => {
    try {
      const r = spawnSync(bin(env), ['task', 'show', id], {
        encoding: 'utf8', timeout: TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024,
      });
      if (r.error || (r.status !== 0 && !r.stdout)) return 'unknown';
      const m = /^state\s+(\S+)$/m.exec(r.stdout || '');
      if (!m) return r.status === 0 ? 'open' : 'unknown';
      return CLOSED_RE.test(m[1]) ? 'closed' : 'open';
    } catch { return 'unknown'; }
  };
  for (const id of list) out[id] = show(id);
  return out;
}

module.exports = { verifyOpen, MAX_IDS, TIMEOUT_MS };
