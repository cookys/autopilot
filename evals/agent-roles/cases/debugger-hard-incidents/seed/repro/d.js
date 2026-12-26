'use strict';
const { dailyReport } = require('../report');
const events = [{ id: 'e1', ts: Date.UTC(2026, 11, 26, 20, 0, 0) }];
console.log(JSON.stringify(dailyReport(events)));
