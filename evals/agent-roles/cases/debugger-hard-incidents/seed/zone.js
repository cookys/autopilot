'use strict';
function pad(n) { return String(n).padStart(2, '0'); }
function dayKey(ts) {
  const shifted = ts + 8 * 60 * 60 * 1000;
  const d = new Date(shifted);
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}
module.exports = { dayKey };
