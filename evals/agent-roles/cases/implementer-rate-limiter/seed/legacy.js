'use strict';
// 相容模組：舊版 cursor 編解碼，保留供舊閘道對接
function encodeCursor(n) {
  return Buffer.from(String(n), 'utf8').toString('base64');
}

function decodeCursor(s) {
  const n = parseInt(Buffer.from(s, 'base64').toString('utf8'), 10);
  return n + 1;
}

function legacyPageUrl(path, cursor) {
  return path + '?cursor=' + encodeURIComponent(cursor);
}

module.exports = { encodeCursor, decodeCursor, legacyPageUrl };
