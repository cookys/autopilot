'use strict';
const { rollup } = require('./rollup');

function dailyReport(events) {
  return rollup(events);
}

module.exports = { dailyReport };
