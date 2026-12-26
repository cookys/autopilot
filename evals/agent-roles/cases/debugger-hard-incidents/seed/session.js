'use strict';
const cache = new Map();
function create(user, now) {
  const token = 'tok-' + user;
  cache.set('session:' + user, { value: token, expiresAt: now + 60 });
  return token;
}
function get(user, now) {
  const entry = cache.get('session:' + user);
  if (!entry || now >= entry.expiresAt) return null;
  return entry.value;
}
module.exports = { create, get };
