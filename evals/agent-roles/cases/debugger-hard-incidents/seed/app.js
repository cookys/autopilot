'use strict';
const { authenticate, lookup } = require('./auth');
const { applyCharge } = require('./billing');
function login(user, now) {
  return authenticate(user, now);
}
function getSession(user, now) {
  return lookup(user, now);
}
function chargeOrder(order) {
  return applyCharge(order);
}
module.exports = { login, getSession, chargeOrder };
