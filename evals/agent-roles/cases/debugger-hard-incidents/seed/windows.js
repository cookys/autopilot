'use strict';
const { contains } = require('./bounds');
const windows = [
  { start: 0, end: 1000, job: 'job-1' },
  { start: 1000, end: 2000, job: 'job-1' },
];
function dueWindows(now) {
  return windows.filter((w) => contains(w.start, w.end, now));
}
module.exports = { dueWindows };
