'use strict';
const { dueWindows } = require('./windows');
function runDue(now) {
  return dueWindows(now).map((w) => w.job);
}
function nextWindow(now) {
  const due = dueWindows(now);
  return due.length > 0 ? due[0] : null;
}
module.exports = { runDue, nextWindow };
