'use strict';
const { create, get } = require('./session');
function authenticate(user, now) {
  return create(user, now);
}
function lookup(user, now) {
  return get(user, now);
}
module.exports = { authenticate, lookup };
