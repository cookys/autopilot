'use strict';
function pad(n) { return String(n).padStart(2, '0'); }
function dayKey(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function isSameDay(a, b) {
  return dayKey(a) === dayKey(b);
}
function addDays(ts, days) { return ts + days * 24 * 60 * 60 * 1000; }
module.exports = { dayKey, isSameDay, addDays };
