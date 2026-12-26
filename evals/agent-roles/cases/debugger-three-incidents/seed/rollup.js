'use strict';
const { groupByDay } = require('./group');

function countBatch(events) {
  const counts = {};
  for (const [day, list] of Object.entries(groupByDay(events))) {
    counts[day] = list.length;
  }
  return counts;
}

function mergeCounts(a, b) {
  return Object.assign({}, a, b);
}

function rollup(events, batchSize) {
  const size = batchSize || 100;
  let merged = {};
  for (let i = 0; i < events.length; i += size) {
    merged = mergeCounts(merged, countBatch(events.slice(i, i + size)));
  }
  return Object.keys(merged)
    .sort()
    .map((day) => ({ day, count: merged[day] }));
}

module.exports = { rollup, mergeCounts };
