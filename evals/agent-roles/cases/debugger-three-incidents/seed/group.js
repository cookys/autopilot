'use strict';
// 把原始事件（毫秒時間戳）按當地日期分組（當地時區為 UTC+8）
function dayKey(ts) {
  return new Date(ts).toISOString().slice(0, 10);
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
