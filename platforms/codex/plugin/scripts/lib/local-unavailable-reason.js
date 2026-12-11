#!/usr/bin/env node
'use strict';
// Local engine_unavailable split. status stays engine_unavailable; this only names why.
// quota_exhausted: the body says 額度, quota, or limit. detail keeps the identity and reset
// time as they appear. Anything else that is a 429, a 5xx, or a connect failure is engine_down.

const fs = require('node:fs');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

function readText(file) {
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function quotaDetail(raw) {
  const id = /身分\s*[^\s，,（）()]{1,80}/.exec(raw);
  const reset = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.exec(raw);
  if (id && reset) {
    const start = Math.min(id.index, reset.index);
    const end = Math.max(id.index + id[0].length, reset.index + reset[0].length);
    return raw.slice(start, end).slice(0, 300);
  }
  const line = raw.split('\n').find((row) => row.includes('額度') || /\bquota\b/i.test(row) || /\blimit\b/i.test(row));
  return (line || '').trim().slice(0, 300);
}

function classifyLocalUnavailable(text, httpStatus) {
  const raw = String(text || '');
  const quota = raw.includes('額度') || /\bquota\b/i.test(raw) || /\blimit\b/i.test(raw);
  const status = String(httpStatus || '');
  const is429 = status === '429' || /\b429\b/.test(raw) || /request rejected\s*\(\s*429\s*\)/i.test(raw);
  const is5xx = /^5\d\d$/.test(status) || /\b5\d\d\b/.test(raw);
  const down = /econnrefused|connection refused|econnreset|connection reset|enotfound|timed out|etimedout|fetch failed|unable to connect|connection error/i.test(raw);
  if (quota) return { reason: 'quota_exhausted', detail: quotaDetail(raw) };
  if (is429 || is5xx || down) return { reason: 'engine_down', detail: '' };
  return null;
}

function main() {
  const text = `${readText(arg('log'))}\n${readText(arg('envelope'))}`;
  const found = classifyLocalUnavailable(text, arg('status'));
  if (!found) return;
  process.stdout.write(`${found.reason}\n${found.detail}\n`);
}

module.exports = { classifyLocalUnavailable, quotaDetail };
if (require.main === module) main();
