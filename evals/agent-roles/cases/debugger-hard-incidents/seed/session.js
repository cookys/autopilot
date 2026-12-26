'use strict';
const cache = new Map();
function set(key, value, ttlMs) {
  cache.set(key, { value, expiresAt: null, ttlMs });
}
function create(user, now) {
  const token = 'tok-' + user;
  cache.set('session:' + user, { token, expiresAt: now + 60 }, 60);
  return token;
}
function get(user, now) {
  const entry = cache.get('session:' + user);
  if (!entry || now >= entry.expiresAt) return null;
  return entry.value;
}
module.exports = { create, get, set };
