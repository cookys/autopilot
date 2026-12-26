'use strict';
const { runOnce } = require('./once');
const charges = [];
function applyCharge(order) {
  const key = 'charge:' + order.id;
  return runOnce(key, () => {
    charges.push(order.id);
    if (order.nested) applyCharge({ id: order.id, nested: false });
    return { ok: true, id: order.id };
  });
}
function chargeCount() { return charges.length; }
module.exports = { applyCharge, chargeCount };
