'use strict';
const rows = [
  { id: 'r1', ts: 1000 }, { id: 'r2', ts: 1000 }, { id: 'r3', ts: 1000 },
  { id: 'r4', ts: 2000 }, { id: 'r5', ts: 2000 }, { id: 'r6', ts: 3000 },
];
function listAfter(cursor, size) {
  let rest = rows;
  if (cursor !== null && cursor !== undefined) {
    rest = rows.filter((r) => r.ts > cursor);
  }
  const items = rest.slice(0, size);
  const next = items[items.length - 1] || null;
  return { items, cursor: next ? next.ts : null };
}
function countAll() { return rows.length; }
function pageCount(size) {
  if (!size || size <= 0) return 0;
  return Math.ceil(rows.length / size);
}
module.exports = { listAfter, countAll, pageCount };
