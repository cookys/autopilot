'use strict';
const chains = new Map();
async function acquireOne(id) {
  const prev = chains.get(id) || Promise.resolve();
  let release;
  const gate = new Promise((r) => { release = r; });
  chains.set(id, prev.then(() => gate));
  await prev;
  return release;
}
async function acquireAll(ids) {
  const ordered = [...ids].sort();
  const releases = [];
  for (const id of ordered) releases.push(await acquireOne(id));
  return () => { for (const r of releases.reverse()) r(); };
}
function heldCount() { return chains.size; }
module.exports = { acquireOne, acquireAll, heldCount };
