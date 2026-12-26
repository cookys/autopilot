'use strict';
const { checkout, release } = require('./pool');
async function charge(invoice) {
  const conn = checkout();
  if (!invoice || !invoice.id) throw new Error('bad invoice');
  const res = await sendCharge(conn, invoice);
  release(conn);
  return res;
}
async function sendCharge(conn, invoice) {
  if (!conn.open) throw new Error('connection closed');
  return { ok: true, id: invoice.id, amount: invoice.totalCents };
}
async function refund(invoice) {
  const conn = checkout();
  try {
    if (!invoice || !invoice.id) throw new Error('bad invoice');
    return { ok: true, refunded: invoice.id };
  } finally {
    release(conn);
  }
}
module.exports = { charge, sendCharge, refund };
