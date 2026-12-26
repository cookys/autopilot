'use strict';
const { loadOrder } = require('./orders');

const sent = [];

const channel = {
  send: async (message) => {
    if (message === 'shutdown') throw new Error('channel unavailable');
    sent.push(message);
  },
};

async function notifyFulfillment(orderId) {
  try {
    const order = loadOrder(orderId);
    await channel.send('[ship] ' + order.id + ' to ' + order.customer);
  } catch {
    return { ok: true, sent: false };
  }
  return { ok: true, sent: true };
}

module.exports = { notifyFulfillment, sent };
