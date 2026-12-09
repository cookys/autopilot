'use strict';

// src/status/look-target.js — canonical LookTarget cleanup rule (BL-0452).
// Consumed by src/status/decision-input.js (CJS; mirrored to platforms/codex/plugin/src/status/).
// mods/live/look-target.ts is generated verbatim from the canonical block below by
// `node mods/live/gen-look-target.js` because a hooks module cannot require src/.

// BEGIN CANONICAL LOOK_TARGET
const LOOK_TARGET_CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

function cleanLookTarget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.kind === 'path' && typeof raw.path === 'string' && raw.path.trim() && !LOOK_TARGET_CONTROL.test(raw.path)) {
    return {
      kind: 'path',
      path: raw.path.trim(),
      start: Number.isInteger(raw.start) && raw.start >= 1 ? raw.start : null,
      end: Number.isInteger(raw.end) && raw.end >= 1 ? raw.end : null,
      ...(raw.tail === true ? { tail: true } : {}),
    };
  }
  if (raw.kind === 'diff' && Array.isArray(raw.args)) {
    return { kind: 'diff', args: raw.args.filter((x) => typeof x === 'string' && !LOOK_TARGET_CONTROL.test(x)) };
  }
  return null;
}
// END CANONICAL LOOK_TARGET

module.exports = { cleanLookTarget, LOOK_TARGET_CONTROL };
