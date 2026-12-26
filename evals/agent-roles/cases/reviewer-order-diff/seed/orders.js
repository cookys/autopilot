'use strict';
// 內存訂單存儲
const orders = new Map();

function seedOrders(n) {
  for (let i = 1; i <= n; i += 1) {
    const id = 'ord-' + String(i).padStart(3, '0');
    orders.set(id, {
      id,
      customer: 'customer-' + i,
      total: i * 120,
      refunded: 0,
      state: 'open',
      receiptAt: null,
    });
  }
  return orders.size;
}

function loadOrder(id) {
  const o = orders.get(id);
  if (!o) throw new Error('no such order: ' + id);
  return o;
}

function saveOrder(o) {
  orders.set(o.id, o);
  return o;
}

function loadAllOrders() {
  return Array.from(orders.values());
}

module.exports = { seedOrders, loadOrder, saveOrder, loadAllOrders };
