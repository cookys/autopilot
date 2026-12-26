'use strict';
const { loadOrder, saveOrder } = require('./orders');
const { recordOrderEvent } = require('./audit');

const locks = new Map();

async function acquireLock(orderId) {
  const prev = locks.get(orderId) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  locks.set(orderId, prev.then(() => gate));
  await prev;
  return release;
}

function parseCents(raw) {
  if (raw == null) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error('bad cents: ' + raw);
  return Math.round(raw);
}

async function refund(orderId, cents) {
  const c = parseCents(cents);
  if (c <= 0) throw new Error('refund cents must be positive');
  const order = loadOrder(orderId);
  if (c > order.total) throw new Error('refund exceeds order total');
  return refundOnce(order, c);
}

async function refundOnce(order, cents) {
  if (order.state === 'closed') throw new Error('order is closed');
  const release = await acquireLock(order.id);
  try {
    if (order.state === 'closed') throw new Error('order is closed');
    order.refunded += cents;
    order.state = order.refunded >= order.total ? 'fully-refunded' : 'partly-refunded';
    saveOrder(order);
    return { ok: true, refunded: order.refunded };
  } finally {
    release();
  }
}

function confirmReceipt(orderId) {
  const order = loadOrder(orderId);
  order.receiptAt = Date.now();
  saveOrder(order);
  recordOrderEvent('receipt', { orderId });
  return order;
}

module.exports = { refund, refundOnce, parseCents, confirmReceipt };
