'use strict';
function parseQuery(s) {
  const out = {};
  for (const part of s.split('&')) {
    if (!part) continue;
    const [k, v] = part.split('=');
    out[k] = v;
  }
  return out;
}
module.exports = { parseQuery };
