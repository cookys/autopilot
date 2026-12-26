'use strict';
let nextId = 0;
const idle = [];
function checkout() {
  const conn = idle.pop() || { id: ++nextId, open: true };
  return conn;
}
function release(conn) {
  if (conn) idle.push(conn);
}
function poolSize() { return idle.length; }
function stats() { return { idle: idle.length, created: nextId }; }
module.exports = { checkout, release, poolSize, stats };
