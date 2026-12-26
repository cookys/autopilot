'use strict';
const { loadAllOrders } = require('./orders');

function listOrders(page, size) {
  const all = loadAllOrders();
  const start = (page - 1) * size;
  const items = all.slice(start, start + size);
  return { page, items, hasMore: items.length === size };
}

function orderCount() {
  return loadAllOrders().length;
}

module.exports = { listOrders, orderCount };
