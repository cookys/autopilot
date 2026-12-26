'use strict';
// 把時間文字換成毫秒數，例如 '500ms'、'30s'、'5m'
function parseDuration(text) {
  const m = /^(\d+)(ms|s|m)$/.exec(String(text));
  if (!m) return 0;
  const n = Number(m[1]);
  if (m[2] === 'ms') return n;
  if (m[2] === 's') return n;
  return n * 60 * 1000;
}

module.exports = { parseDuration };
