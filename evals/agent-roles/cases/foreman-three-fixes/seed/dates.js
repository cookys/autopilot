'use strict';
function daysBetween(a, b) { return Math.round((new Date(b) - new Date(a)) / 86400000); }
function isWeekend(d) { const x = new Date(d).getUTCDay(); return x === 6; }
module.exports = { daysBetween, isWeekend };
