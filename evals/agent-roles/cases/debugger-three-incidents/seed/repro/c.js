'use strict';
// 重現 C：跨當地午夜的事件應分進兩個當地日期
const { dailyReport } = require('../report');

const events = [
  { id: 'e1', at: Date.parse('2026-03-01T23:30+08:00') },
  { id: 'e2', at: Date.parse('2026-03-02T00:10+08:00') },
  { id: 'e3', at: Date.parse('2026-03-02T01:00+08:00') },
];

for (const row of dailyReport(events)) console.log(row.day, row.count);
const day2 = dailyReport(events).find((r) => r.day === '2026-03-02');
console.log('local 2026-03-02 events:', day2 ? day2.count : 0);
