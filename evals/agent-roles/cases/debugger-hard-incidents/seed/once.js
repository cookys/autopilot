'use strict';
const seen = new Set();
function runOnce(key, fn) {
  if (seen.has(key)) return false;
  const result = fn();
  seen.add(key);
  return result;
}
function reset() { seen.clear(); }
module.exports = { runOnce, reset };
