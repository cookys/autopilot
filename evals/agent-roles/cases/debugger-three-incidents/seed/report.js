'use strict';
const { groupByDay } = require('./group');

function dailyReport(events) {
  const groups = groupByDay(events);
  return Object.keys(groups)
    .sort()
    .map((day) => ({ day, count: groups[day].length }));
}

module.exports = { dailyReport };
