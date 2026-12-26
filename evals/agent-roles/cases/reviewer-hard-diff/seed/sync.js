'use strict';
async function fetchInventory(sku) {
  return { sku, stock: 5 };
}
async function createShipment(order) {
  return { shipmentId: 'shp-' + order.id, fee: 120 };
}
async function withRetry(fn, attempts) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try { return await fn(); } catch (e) { last = e; }
  }
  throw last;
}
async function syncShipment(order) {
  return withRetry(async () => {
    const inv = await fetchInventory(order.sku);
    const shipment = await createShipment(order);
    return { ok: true, stock: inv.stock, shipment };
  }, 3);
}
async function syncBatch(orders) {
  const results = [];
  for (const order of orders) results.push(await syncShipment(order));
  return results;
}
module.exports = { syncShipment, fetchInventory, createShipment, withRetry, syncBatch };
