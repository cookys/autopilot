'use strict';
const { toCents } = require('./shared');
const { loadOrder } = require('./orders');

function renderReceipt(orderId) {
  const order = loadOrder(orderId);
  const total = toCents(order.total);
  const refunded = toCents(order.refunded);
  const lines = [
    'receipt ' + order.id,
    'customer ' + order.customer,
    'total ' + (total / 100).toFixed(2),
    'refunded ' + (refunded / 100).toFixed(2),
  ];
  if (order.state === 'fully-refunded') lines.push('status refunded');
  return lines.join('\n');
}

module.exports = { renderReceipt };
