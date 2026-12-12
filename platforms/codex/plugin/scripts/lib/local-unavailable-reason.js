#!/usr/bin/env node
'use strict';
// Local engine_unavailable split. status stays engine_unavailable; this only names why.
// quota_exhausted only when this text is a 429 and a 429 line (or the whole body, when the
// HTTP status is 429 and no line says 429) says 額度, quota, or limit. detail is that one
// line. A 5xx, a connect failure, or any other 429 is engine_down. Callers pass the envelope
// first; the log is used only when the envelope is empty or classifies as nothing.

const fs = require('node:fs');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : '';
}

function readText(file) {
  if (!file) return '';
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function lineIsQuota(row) {
  return row.includes('額度') || /\bquota\b/i.test(row) || /\blimit\b/i.test(row);
}

function lineIs429(row) {
  return /\b429\b/.test(row) || /request rejected\s*\(\s*429\s*\)/i.test(row);
}

function oneLine(text) {
  return String(text || '').replace(/[\r\n]+/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();
}

// Last 身分 quota line, else the last other quota line that belongs to this 429.
function quotaLine(raw, httpStatus) {
  const lines = String(raw || '').split(/\r?\n/);
  const statusIs429 = String(httpStatus || '') === '429';
  const any429Line = lines.some(lineIs429);
  const eligible = (row) => {
    if (!lineIsQuota(row)) return false;
    if (lineIs429(row)) return true;
    return statusIs429 && !any429Line;
  };
  let chosen = '';
  for (const row of lines) {
    if (eligible(row) && row.includes('身分')) chosen = row;
  }
  if (!chosen) {
    for (const row of lines) {
      if (eligible(row)) chosen = row;
    }
  }
  return chosen;
}

function quotaDetail(raw, httpStatus) {
  const line = oneLine(quotaLine(raw, httpStatus));
  const id = /身分\s*[^\s，,（）()]{1,80}/.exec(line);
  const reset = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.exec(line);
  if (id && reset) {
    const start = Math.min(id.index, reset.index);
    const end = Math.max(id.index + id[0].length, reset.index + reset[0].length);
    return oneLine(line.slice(start, end)).slice(0, 300);
  }
  return line.slice(0, 300);
}

function classifyLocalUnavailable(text, httpStatus) {
  const raw = String(text || '');
  const status = String(httpStatus || '');
  const is429 = status === '429' || /\b429\b/.test(raw) || /request rejected\s*\(\s*429\s*\)/i.test(raw);
  const is5xx = /^5\d\d$/.test(status) || /\b5\d\d\b/.test(raw);
  const down = /econnrefused|connection refused|econnreset|connection reset|enotfound|timed out|etimedout|fetch failed|unable to connect|connection error/i.test(raw);
  // An explicit 5xx status is the outcome of this call; a 429 quota line earlier in the log is history.
  if (/^5\d\d$/.test(status)) return { reason: 'engine_down', detail: '' };
  if (is429 && quotaLine(raw, status)) return { reason: 'quota_exhausted', detail: quotaDetail(raw, status) };
  if (is429 || is5xx || down) return { reason: 'engine_down', detail: '' };
  return null;
}

// Envelope wins when it classifies. An empty envelope falls through to the log.
function classifyReported(log, envelope, httpStatus) {
  const env = String(envelope || '');
  if (env.trim()) {
    const fromEnv = classifyLocalUnavailable(env, httpStatus);
    if (fromEnv) return fromEnv;
  }
  return classifyLocalUnavailable(String(log || ''), httpStatus);
}

function main() {
  const found = classifyReported(readText(arg('log')), readText(arg('envelope')), arg('status'));
  if (!found) return;
  process.stdout.write(`${oneLine(found.reason)}\n${oneLine(found.detail)}\n`);
}

module.exports = { classifyLocalUnavailable, classifyReported, quotaDetail };
if (require.main === module) main();
