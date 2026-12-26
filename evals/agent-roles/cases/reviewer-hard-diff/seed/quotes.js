'use strict';
const RATES = { TWD: 1, USD: 32 };
const cache = new Map();
function computeQuote(id, currency) {
  return { id, currency, cents: 1000 * (RATES[currency] || 1) };
}
function getQuote(id, currency) {
  const key = 'quote:' + id;
  if (cache.has(key)) return cache.get(key);
  const quote = computeQuote(id, currency);
  cache.set(key, quote);
  return quote;
}
function refreshQuote(id, currency) {
  cache.delete('quote:' + id + ':' + currency);
  return getQuote(id, currency);
}
function clearQuoteCache() { cache.clear(); }
module.exports = { getQuote, computeQuote, clearQuoteCache, refreshQuote };
