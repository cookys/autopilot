'use strict';
function readInt(env, name, fallback) {
  const raw = env && env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
function readBool(env, name, fallback) {
  const raw = env && env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw === 'true' || raw === '1';
}
function loadConfig(env) {
  return {
    pageSize: readInt(env, 'PAGE_SIZE', 20),
    maxRetries: readInt(env, 'MAX_RETRIES', 3),
    notifyOnFailure: readBool(env, 'NOTIFY_ON_FAILURE', false),
    currency: (env && env.CURRENCY) || 'TWD',
  };
}
function describeConfig(cfg) {
  return { pageSize: cfg.pageSize, maxRetries: cfg.maxRetries, notifyOnFailure: cfg.notifyOnFailure, currency: cfg.currency };
}
module.exports = { loadConfig, describeConfig };
