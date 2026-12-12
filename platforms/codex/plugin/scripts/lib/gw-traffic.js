'use strict';

// gw-traffic.js — read-only side reader for a gateway Prometheus exposition.
//
// Takes two samples `sampleMs` apart from a caller-supplied metrics URL and
// turns cumulative llmgw_* series into per-backend rows: in/out token rates,
// inflight and queue depth. Every dependency is injectable so the reader can
// run offline: `fetchImpl` replaces the HTTP call (default global fetch) and
// `now` replaces Date.now(), so callers control elapsed time without the wall
// clock. Nothing here dials, sleeps beyond the injected interval, or knows any
// gateway address: the URL arrives as an argument.
//
// Series parsed (a series that is absent is empty, never an error):
//   llmgw_tokens_total{backend="...",direction="in"|"out"}  cumulative counter
//   llmgw_inflight{backend="..."}  or unlabelled llmgw_inflight  gauge
//   llmgw_queue_depth{backend="..."}  gauge
// An unlabelled llmgw_inflight fills in for backends that have no labelled
// value of their own; on its own it never creates a backend row.
//
// Token rate = (second cumulative - first cumulative) / elapsed seconds, where
// elapsed comes from the two `now()` readings taken around the fetches.
// Negative deltas clamp to 0; a non-positive elapsed time yields 0 rates.
// Rates are returned as raw numbers; formatting lives in formatRow().

const DEFAULT_SAMPLE_MS = 1000;

// metric[optional{labels}] <value> [optional timestamp]
const METRIC_LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{([^}]*)\})?\s+([^\s]+)/;

function parseLabels(labelText) {
  const labels = {};
  if (!labelText) return labels;
  const label = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g;
  let match;
  while ((match = label.exec(labelText)) !== null) {
    // Prometheus escapes inside label values are \" and \\ only.
    labels[match[1]] = match[2].replace(/\\(["\\])/g, '$1');
  }
  return labels;
}

// Parse Prometheus text exposition format into one snapshot. Unknown metrics,
// comment lines and non-finite values are skipped; known series missing from
// the text simply stay absent from the snapshot.
function parseExposition(text) {
  const snapshot = { totals: {}, inflight: {}, queue: {}, globalInflight: null };
  if (typeof text !== 'string') return snapshot;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = METRIC_LINE.exec(line);
    if (!match) continue;
    const name = match[1];
    if (
      name !== 'llmgw_tokens_total' &&
      name !== 'llmgw_inflight' &&
      name !== 'llmgw_queue_depth'
    ) {
      continue;
    }
    const value = Number(match[3]);
    if (!Number.isFinite(value)) continue;
    const labels = parseLabels(match[2]);
    if (name === 'llmgw_tokens_total') {
      const direction = labels.direction;
      if (!labels.backend || (direction !== 'in' && direction !== 'out')) continue;
      const bucket = snapshot.totals[labels.backend] || (snapshot.totals[labels.backend] = {});
      bucket[direction] = value;
    } else if (name === 'llmgw_inflight') {
      if (labels.backend) snapshot.inflight[labels.backend] = value;
      else snapshot.globalInflight = value;
    } else if (labels.backend) {
      snapshot.queue[labels.backend] = value;
    }
  }
  return snapshot;
}

// (next - prev) over elapsedMs seconds. Missing, non-finite or non-positive
// elapsed time gives 0; a negative delta (counter reset) clamps to 0.
function ratePerSecond(prev, next, elapsedMs) {
  if (!Number.isFinite(prev) || !Number.isFinite(next) || !(elapsedMs > 0)) return 0;
  const delta = next - prev;
  if (!(delta > 0)) return 0;
  return delta / (elapsedMs / 1000);
}

function toIntegerGauge(value) {
  return Number.isFinite(value) ? Math.round(value) : 0;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Two samples `intervalMs` apart (0 skips the pause, which keeps tests
// timer-free), rows sorted by backend name. Raw rates; see formatRow().
async function readTraffic({ fetchImpl, now, url, sampleMs } = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const clock = typeof now === 'function' ? now : () => Date.now();
  const intervalMs =
    Number.isFinite(sampleMs) && sampleMs >= 0 ? sampleMs : DEFAULT_SAMPLE_MS;

  const firstAt = clock();
  const firstRes = await doFetch(url);
  if (!firstRes.ok) throw new Error('metrics fetch failed: HTTP ' + firstRes.status);
  const first = parseExposition(await firstRes.text());
  if (intervalMs > 0) await sleep(intervalMs);
  const secondAt = clock();
  const secondRes = await doFetch(url);
  if (!secondRes.ok) throw new Error('metrics fetch failed: HTTP ' + secondRes.status);
  const second = parseExposition(await secondRes.text());

  const elapsedMs = secondAt - firstAt;
  const backends = new Set();
  for (const snapshot of [first, second]) {
    for (const table of [snapshot.totals, snapshot.inflight, snapshot.queue]) {
      for (const backend of Object.keys(table)) backends.add(backend);
    }
  }

  const rows = [];
  for (const backend of [...backends].sort()) {
    const prev = first.totals[backend] || {};
    const next = second.totals[backend] || {};
    let inflight = second.inflight[backend];
    if (!Number.isFinite(inflight)) inflight = second.globalInflight;
    rows.push({
      backend,
      inTokS: ratePerSecond(prev.in, next.in, elapsedMs),
      outTokS: ratePerSecond(prev.out, next.out, elapsedMs),
      inflight: toIntegerGauge(inflight),
      queue: toIntegerGauge(second.queue[backend]),
    });
  }
  return rows;
}

// Decimal notation, at most one decimal place: 10 -> "10", 2.5 -> "2.5",
// 12.36 -> "12.4".
function fmtRate(value) {
  const rounded = Math.round((Number.isFinite(value) ? value : 0) * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatRow(row) {
  return (
    `${row.backend} in_tok_s=${fmtRate(row.inTokS)} ` +
    `out_tok_s=${fmtRate(row.outTokS)} ` +
    `inflight=${row.inflight} queue=${row.queue}`
  );
}

module.exports = {
  DEFAULT_SAMPLE_MS,
  parseExposition,
  ratePerSecond,
  readTraffic,
  fmtRate,
  formatRow,
};