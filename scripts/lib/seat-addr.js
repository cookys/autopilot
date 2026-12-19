'use strict';
// Full seat address helpers (`namespace/courier/member`). Plan fleet-views-resume §1.1: a short member name is
// completed with the local `ns/courier`, a full address passes through unchanged, and a task is "mine" only when
// one of its holder fields resolves to the same full address, never by substring (same member name on another
// courier must not mix in).

// fleet tasks --json holder fields: assignee_addr (full address) and assignee (short name, compat).
const HOLDER_FIELDS = ['assignee_addr', 'assignee'];
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function stripAt(v) {
  return String(v == null ? '' : v).trim().replace(/@.*$/, '');
}

/** This seat's own full address: FLEET_ADDRESS minus any `@session` suffix when it has the ns/courier/member
 *  shape, else AUTOPILOT_FLEET_ADDRESS under the same rule, else null. */
function ownAddr(env = process.env) {
  for (const k of ['FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS']) {
    const parts = stripAt(env && env[k]).split('/');
    if (parts.length === 3 && parts.every((x) => SEG_RE.test(x))) return parts.join('/');
  }
  return null;
}

function segs(addr) {
  return stripAt(addr).split('/').filter(Boolean);
}

/** Full `ns/courier/member` for `seat`: a full address as-is; a short name completed from the local FLEET_ADDRESS
 *  (only when its member segment is that short name); else null (no guess). */
function resolveSeatAddr(seat, env = process.env) {
  const s = segs(seat);
  if (s.length === 3) return s.join('/');
  const ownFull = ownAddr(env);
  if (!ownFull) return null;
  const own = ownFull.split('/');
  const member = s[s.length - 1];
  if (!member) return own.join('/');
  if (own[2] !== member) return null;
  if (s.length === 2 && own[1] !== s[0]) return null;
  return own.join('/');
}

/** Does one holder value name this seat? Full address: exact. `courier/member`: last two segments (local
 *  namespace). Bare member (legacy short data): the member name, read as local. */
function addrMatches(value, seat, env = process.env) {
  const v = segs(value);
  if (!v.length) return false;
  const full = resolveSeatAddr(seat, env);
  const want = full ? full.split('/') : segs(seat);
  if (!want.length) return false;
  if (v.length === 3) return want.length === 3 && v.join('/') === want.join('/');
  if (v.length === 2) return want.length >= 2 && v[0] === want[want.length - 2] && v[1] === want[want.length - 1];
  return v[0] === want[want.length - 1];
}

function holderValues(task) {
  const out = [];
  if (!task || typeof task !== 'object') return out;
  // assignee_addr (full address) wins: a non-empty one is the only holder; short `assignee` is the fallback
  // only when it is absent, else a foreign courier's addr + shared member short name would match.
  const fields = typeof task.assignee_addr === 'string' && task.assignee_addr.trim() ? ['assignee_addr'] : HOLDER_FIELDS;
  for (const k of fields) {
    const v = task[k];
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string') out.push(x);
  }
  return out;
}

function taskHeldBy(task, seat, env = process.env) {
  return holderValues(task).some((v) => addrMatches(v, seat, env));
}

module.exports = { ownAddr, resolveSeatAddr, addrMatches, taskHeldBy, stripAt };
