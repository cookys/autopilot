'use strict';
const { groupByDay } = require('./group');
function dailyReport(events) {
  const grouped = groupByDay(events);
  return Object.keys(grouped).sort().map((day) => ({ day, count: grouped[day].length }));
}
module.exports = { dailyReport };
