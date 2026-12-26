'use strict';
function formatMoney(cents) {
  const value = cents / 100;
  return { value, currency: 'TWD' };
}
function roundHalfUp(x) {
  return Math.floor(x + 0.5);
}
function parseOptional(raw) {
  if (raw == null || raw === '') return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error('bad amount: ' + raw);
  return Math.round(raw);
}
function formatRange(low, high) {
  const from = formatMoney(low);
  const to = formatMoney(high);
  return from.value.toFixed(2) + '..' + to.value.toFixed(2) + ' ' + from.currency;
}
function formatCents(cents) {
  return formatMoney(cents).value.toFixed(2);
}
module.exports = { formatMoney, roundHalfUp, parseOptional, formatCents };
