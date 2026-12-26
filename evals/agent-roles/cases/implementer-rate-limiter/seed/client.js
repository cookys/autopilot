'use strict';

function isPlainObject(x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

function merge(base, extra) {
  const out = {};
  for (const k of Object.keys(base)) out[k] = base[k];
  if (isPlainObject(extra)) {
    for (const k of Object.keys(extra)) out[k] = extra[k];
  }
  return out;
}

function coerceUnits(u) {
  if (!Number.isInteger(u) || u <= 0) return null;
  return u;
}

function createClient(send) {
  let closed = false;
  return {
    async request(key, opts = {}) {
      if (closed) throw new Error('client closed');
      if (!isPlainObject(opts)) throw new Error('opts must be an object');
      const normalized = merge({ units: 1 }, opts);
      const units = coerceUnits(normalized.units);
      if (units === null) throw new Error('units must be a positive integer');
      return send(key, normalized);
    },
    close() {
      closed = true;
    },
  };
}

module.exports = { createClient, isPlainObject, merge, coerceUnits };
