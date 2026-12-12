#!/usr/bin/env node
'use strict';

// gw-traffic.js — CLI side reader: prints one line per backend from the
// gateway metrics endpoint named by the environment. The URL and the sample
// interval come only from the environment; nothing is hardcoded here.
//
//   AUTOPILOT_GW_METRICS_URL  required; missing or blank => stderr line
//                             "missing AUTOPILOT_GW_METRICS_URL" and exit 2
//   AUTOPILOT_GW_SAMPLE_MS    milliseconds between the two samples,
//                             default 1000; a non-numeric or negative value
//                             falls back to the default
//
// Line shape (backends sorted by name, tok/s at most one decimal):
//   <backend> in_tok_s=<n> out_tok_s=<n> inflight=<n> queue=<n>
//
// Exit codes: 0 success (possibly zero lines when the exposition has no
// llmgw_* series), 1 the metrics fetch failed, 2 the URL env is missing.

const { readTraffic, formatRow, DEFAULT_SAMPLE_MS } = require('./lib/gw-traffic.js');

const URL_ENV = 'AUTOPILOT_GW_METRICS_URL';
const MS_ENV = 'AUTOPILOT_GW_SAMPLE_MS';

function parseSampleMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SAMPLE_MS;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_SAMPLE_MS;
}

// env and deps are injectable for tests: deps may carry fetchImpl, now, and
// stdout/stderr sinks (default process streams). Returns the exit code.
async function main(env = process.env, deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const url = typeof env[URL_ENV] === 'string' ? env[URL_ENV].trim() : '';
  if (!url) {
    stderr.write(`missing ${URL_ENV}\n`);
    return 2;
  }
  let rows;
  try {
    rows = await readTraffic({
      url,
      sampleMs: parseSampleMs(env[MS_ENV]),
      fetchImpl: deps.fetchImpl,
      now: deps.now,
    });
  } catch {
    // Deliberately terse: never echo the URL or fetch internals to stderr.
    stderr.write('gw-traffic: metrics fetch failed\n');
    return 1;
  }
  for (const row of rows) stdout.write(`${formatRow(row)}\n`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('gw-traffic: unexpected failure\n');
      process.exitCode = 1;
    },
  );
}

module.exports = { main, parseSampleMs, URL_ENV, MS_ENV };