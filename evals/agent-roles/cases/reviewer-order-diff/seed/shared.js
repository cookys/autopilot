'use strict';
// 金額換算：外部金額為數字（元），內部一律整數分
function toCents(amount) {
  const value = Math.round(amount * 100);
  return { value, currency: 'TWD' };
}

function clampCents(cents, limit) {
  return Math.max(0, Math.min(cents, limit));
}

module.exports = { toCents, clampCents };
