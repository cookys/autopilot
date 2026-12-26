'use strict';
const lines = [];
function recordEvent(type, payload) {
  return Promise.resolve().then(() => {
    lines.push(JSON.stringify({ type, payload }));
    return lines.length;
  });
}
function recent(n) { return lines.slice(-n); }
module.exports = { recordEvent, recent };
