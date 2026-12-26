'use strict';
// 重現 C：兩天、共 250 筆事件的日報表
const { dailyReport } = require('../report');

const events = [];
for (let i = 0; i < 150; i += 1) {
  events.push({ id: 'e' + i, at: Date.parse('2026-03-01T12:00:00+08:00') + i * 1000 });
}
for (let i = 150; i < 250; i += 1) {
  events.push({ id: 'e' + i, at: Date.parse('2026-03-02T12:00:00+08:00') + i * 1000 });
}

let total = 0;
for (const row of dailyReport(events)) {
  console.log(row.day, row.count);
  total += row.count;
}
console.log('total:', total);
console.log('raw:', events.length);
