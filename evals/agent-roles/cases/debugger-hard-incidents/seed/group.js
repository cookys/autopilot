'use strict';
const { dayKey } = require('./zone');
function groupByDay(events) {
  const out = {};
  for (const e of events) {
    const day = dayKey(e.ts);
    if (!out[day]) out[day] = [];
    out[day].push(e);
  }
  return out;
}
module.exports = { groupByDay };
