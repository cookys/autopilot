'use strict';
// 金額一律用整數分計算
function split(total, n) { const each = Math.floor(total / n); return Array.from({ length: n }, () => each); }
function format(cents) { return '$' + cents / 100; }
module.exports = { split, format };
