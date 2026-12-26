'use strict';
// 把原始事件（毫秒時間戳）按日期分組
function dayKey(ts) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function groupByDay(events) {
  const out = {};
  for (const ev of events) {
    const k = dayKey(ev.at);
    if (!out[k]) out[k] = [];
    out[k].push(ev);
  }
  return out;
}

module.exports = { dayKey, groupByDay };
