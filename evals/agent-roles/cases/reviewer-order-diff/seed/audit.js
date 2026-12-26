'use strict';
// 內存稽核寫入隊列
const lines = [];

function recordOrderEvent(type, payload) {
  return Promise.resolve().then(() => {
    lines.push(JSON.stringify({ type, payload, at: Date.now() }));
    return lines.length;
  });
}

function recent(n) {
  return lines.slice(-n);
}

module.exports = { recordOrderEvent, recent };
