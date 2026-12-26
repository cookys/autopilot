'use strict';
const { formatMoney } = require('./money');
function renderInvoice(invoice) {
  const total = formatMoney(invoice.totalCents);
  const lines = [
    'invoice ' + invoice.id,
    'customer ' + invoice.customer,
    'total ' + total,
    'status ' + invoice.status,
  ];
  return lines.join('\n');
}
module.exports = { renderInvoice };
