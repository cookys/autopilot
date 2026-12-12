'use strict';

// Inversion names (P1): removing the matching guard must turn that test red.
//   missing-url-exits-2            (drop the env check in scripts/gw-traffic.js main)
//   rate-clamped-at-zero           (drop the negative-delta clamp in ratePerSecond)
//   rows-sorted-by-backend         (drop the sort in readTraffic)
//   unlabelled-inflight-fallback   (drop the globalInflight fallback in readTraffic)
//   gauge-defaults-to-empty        (drop the absent-series defaults in readTraffic)
//   first-sample-non-2xx-exits-1   (drop the first res.ok guard in readTraffic)
//   second-sample-non-2xx-exits-1  (drop the second res.ok guard in readTraffic)
//
// Offline by construction: fetchImpl and now are injected everywhere, sampleMs
// is 0 so no timer fires, and the one spawn test exits before any fetch.
// Counters below are synthetic small numbers, not real gateway values.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  DEFAULT_SAMPLE_MS,
  parseExposition,
  ratePerSecond,
  readTraffic,
  fmtRate,
  formatRow,
} = require('./gw-traffic.js');
const cli = require('../gw-traffic.js');

const execFileAsync = promisify(execFile);
const CLI_PATH = path.join(__dirname, '..', 'gw-traffic.js');

// Synthetic placeholder path: fetchImpl is injected in every readTraffic call,
// so nothing is ever dialled. Deliberately not an IP, hostname or port.
const FAKE_URL = '/metrics';

const SAMPLE_1 = [
  '# HELP llmgw_tokens_total Cumulative tokens served.',
  '# TYPE llmgw_tokens_total counter',
  'llmgw_tokens_total{backend="alpha",direction="in"} 0',
  'llmgw_tokens_total{backend="alpha",direction="out"} 10',
  'llmgw_tokens_total{backend="beta",direction="in"} 20',
  'llmgw_inflight{backend="alpha"} 1',
  'llmgw_queue_depth{backend="alpha"} 2',
  'llmgw_queue_depth{backend="beta"} 0',
].join('\n');

const SAMPLE_2 = [
  'llmgw_tokens_total{backend="alpha",direction="in"} 20',
  'llmgw_tokens_total{backend="alpha",direction="out"} 10',
  'llmgw_tokens_total{backend="beta",direction="in"} 25',
  'llmgw_inflight{backend="alpha"} 3',
  'llmgw_queue_depth{backend="beta"} 4',
].join('\n');

function fakeFetch(...bodies) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const body = bodies.length > 1 ? bodies.shift() : bodies[0];
    return { ok: true, status: 200, text: async () => body };
  };
  impl.calls = calls;
  return impl;
}

// A clock that walks the given stamps and then holds the last one; the
// interval between samples is the difference of two readings, never wall time.
function fakeNow(...stamps) {
  let i = 0;
  return () => stamps[Math.min(i++, stamps.length - 1)];
}

function sink() {
  const chunks = [];
  return { chunks, write: (s) => chunks.push(s) };
}

test('parseExposition reads comments, counters, gauges and labels', () => {
  const snap = parseExposition(SAMPLE_1);
  assert.deepEqual(snap, {
    totals: { alpha: { in: 0, out: 10 }, beta: { in: 20 } },
    inflight: { alpha: 1 },
    queue: { alpha: 2, beta: 0 },
    globalInflight: null,
  });
});

test('parseExposition accepts unlabelled llmgw_inflight and skips the rest', () => {
  const snap = parseExposition(
    [
      'llmgw_inflight 7',
      'llmgw_tokens_total{backend="alpha",direction="up"} 5',
      'llmgw_tokens_total{backend="alpha",direction="in"} 3',
      'llmgw_tokens_total{backend="beta",direction="in"} NaN',
      'process_cpu_seconds_total 1.5',
      'not a metric line',
      '',
    ].join('\n'),
  );
  assert.equal(snap.globalInflight, 7);
  assert.deepEqual(snap.totals, { alpha: { in: 3 } });
});

test('missing or non-text exposition degrades to an empty snapshot', () => {
  const empty = { totals: {}, inflight: {}, queue: {}, globalInflight: null };
  assert.deepEqual(parseExposition(''), empty);
  assert.deepEqual(parseExposition('something_else 1\n'), empty);
  assert.deepEqual(parseExposition(undefined), empty);
});

test('ratePerSecond divides by elapsed seconds and clamps at zero', () => {
  assert.equal(ratePerSecond(0, 20, 2000), 10);
  assert.equal(ratePerSecond(20, 25, 2000), 2.5);
  assert.equal(ratePerSecond(20, 5, 1000), 0); // negative delta -> 0
  assert.equal(ratePerSecond(5, 5, 1000), 0);
  assert.equal(ratePerSecond(undefined, 5, 1000), 0);
  assert.equal(ratePerSecond(0, 20, 0), 0); // no elapsed time -> 0, never Infinity
  assert.equal(ratePerSecond(0, 20, -5), 0);
});

test('readTraffic turns two samples into sorted per-backend rows', async () => {
  const fetchImpl = fakeFetch(SAMPLE_1, SAMPLE_2);
  const rows = await readTraffic({
    fetchImpl,
    now: fakeNow(1000, 3000), // 2 s between samples
    url: FAKE_URL,
    sampleMs: 0,
  });
  assert.deepEqual(rows, [
    { backend: 'alpha', inTokS: 10, outTokS: 0, inflight: 3, queue: 0 },
    { backend: 'beta', inTokS: 2.5, outTokS: 0, inflight: 0, queue: 4 },
  ]);
  assert.deepEqual(fetchImpl.calls, [FAKE_URL, FAKE_URL]);
});

test('readTraffic clamps a negative counter delta to zero', async () => {
  const rows = await readTraffic({
    fetchImpl: fakeFetch(
      'llmgw_tokens_total{backend="alpha",direction="in"} 20\n',
      'llmgw_tokens_total{backend="alpha",direction="in"} 5\n',
    ),
    now: fakeNow(0, 1000),
    url: FAKE_URL,
    sampleMs: 0,
  });
  assert.equal(rows[0].inTokS, 0);
});

test('readTraffic yields zero rates when the two samples share a timestamp', async () => {
  const rows = await readTraffic({
    fetchImpl: fakeFetch(
      'llmgw_tokens_total{backend="alpha",direction="in"} 0\n',
      'llmgw_tokens_total{backend="alpha",direction="in"} 10\n',
    ),
    now: fakeNow(500, 500),
    url: FAKE_URL,
    sampleMs: 0,
  });
  assert.equal(rows[0].inTokS, 0);
});

test('readTraffic sorts rows by backend name regardless of exposition order', async () => {
  const text = [
    'llmgw_tokens_total{backend="gamma",direction="in"} 1',
    'llmgw_tokens_total{backend="alpha",direction="in"} 1',
    'llmgw_queue_depth{backend="beta"} 1',
  ].join('\n');
  const rows = await readTraffic({
    fetchImpl: fakeFetch(text, text),
    now: fakeNow(0, 1000),
    url: FAKE_URL,
    sampleMs: 0,
  });
  assert.deepEqual(
    rows.map((row) => row.backend),
    ['alpha', 'beta', 'gamma'],
  );
});

test('unlabelled llmgw_inflight fills in for backends without their own gauge', async () => {
  const text = [
    'llmgw_tokens_total{backend="alpha",direction="in"} 1',
    'llmgw_tokens_total{backend="beta",direction="in"} 1',
    'llmgw_inflight{backend="alpha"} 2',
    'llmgw_inflight 9',
  ].join('\n');
  const rows = await readTraffic({
    fetchImpl: fakeFetch(text, text),
    now: fakeNow(0, 1000),
    url: FAKE_URL,
    sampleMs: 0,
  });
  const byBackend = Object.fromEntries(rows.map((row) => [row.backend, row]));
  assert.equal(byBackend.alpha.inflight, 2);
  assert.equal(byBackend.beta.inflight, 9);
});

test('an unlabelled llmgw_inflight on its own creates no backend rows', async () => {
  const text = 'llmgw_inflight 9\n';
  const rows = await readTraffic({
    fetchImpl: fakeFetch(text, text),
    now: fakeNow(0, 1000),
    url: FAKE_URL,
    sampleMs: 0,
  });
  assert.deepEqual(rows, []);
});

test('readTraffic defaults to global fetch', async () => {
  const original = globalThis.fetch;
  const fetchImpl = fakeFetch(SAMPLE_1, SAMPLE_2);
  globalThis.fetch = fetchImpl;
  try {
    const rows = await readTraffic({
      now: fakeNow(0, 2000),
      url: FAKE_URL,
      sampleMs: 0,
    });
    assert.equal(rows.length, 2);
    assert.equal(fetchImpl.calls.length, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('fmtRate keeps at most one decimal and formatRow fixes the field order', () => {
  assert.equal(DEFAULT_SAMPLE_MS, 1000);
  assert.equal(fmtRate(10), '10');
  assert.equal(fmtRate(0), '0');
  assert.equal(fmtRate(2.5), '2.5');
  assert.equal(fmtRate(12.34), '12.3');
  assert.equal(fmtRate(12.36), '12.4');
  assert.equal(
    formatRow({ backend: 'alpha', inTokS: 2.5, outTokS: 0, inflight: 3, queue: 4 }),
    'alpha in_tok_s=2.5 out_tok_s=0 inflight=3 queue=4',
  );
});

test('parseSampleMs defaults on missing, blank, non-numeric and negative input', () => {
  assert.equal(cli.parseSampleMs(undefined), DEFAULT_SAMPLE_MS);
  assert.equal(cli.parseSampleMs(''), DEFAULT_SAMPLE_MS);
  assert.equal(cli.parseSampleMs('abc'), DEFAULT_SAMPLE_MS);
  assert.equal(cli.parseSampleMs('-1'), DEFAULT_SAMPLE_MS);
  assert.equal(cli.parseSampleMs('250'), 250);
  assert.equal(cli.parseSampleMs('0'), 0);
});

test('main exits 2 with the missing-URL line when the env is absent or blank', async () => {
  for (const env of [{}, { AUTOPILOT_GW_METRICS_URL: '' }, { AUTOPILOT_GW_METRICS_URL: '  ' }]) {
    const err = sink();
    const code = await cli.main(env, { stderr: err });
    assert.equal(code, 2);
    assert.deepEqual(err.chunks, ['missing AUTOPILOT_GW_METRICS_URL\n']);
  }
});

test('main prints one sorted line per backend from the env URL', async () => {
  const out = sink();
  const err = sink();
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    { fetchImpl: fakeFetch(SAMPLE_1, SAMPLE_2), now: fakeNow(0, 2000), stdout: out, stderr: err },
  );
  assert.equal(code, 0);
  assert.deepEqual(err.chunks, []);
  assert.deepEqual(out.chunks, [
    'alpha in_tok_s=10 out_tok_s=0 inflight=3 queue=0\n',
    'beta in_tok_s=2.5 out_tok_s=0 inflight=0 queue=4\n',
  ]);
});

test('main exits 1 without echoing internals when the fetch fails', async () => {
  const err = sink();
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    {
      fetchImpl: async () => {
        throw new Error('boom');
      },
      stderr: err,
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(err.chunks, ['gw-traffic: metrics fetch failed\n']);
});

test('main exits 1 when the first sample returns non-2xx', async () => {
  // Negative control for the first res.ok guard in readTraffic: dropping the
  // guard turns this red (the HTML body parses as an empty snapshot).
  const out = sink();
  const err = sink();
  const resps = [
    { ok: false, status: 404, text: async () => '<html>404 not found</html>' },
    { ok: true, status: 200, text: async () => SAMPLE_2 },
  ];
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    {
      fetchImpl: async () => resps.shift(),
      now: fakeNow(0, 2000),
      stdout: out,
      stderr: err,
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(out.chunks, []);
  assert.deepEqual(err.chunks, ['gw-traffic: metrics fetch failed\n']);
});

test('main exits 1 when the second sample returns non-2xx', async () => {
  // Negative control for the second res.ok guard in readTraffic.
  const out = sink();
  const err = sink();
  const resps = [
    { ok: true, status: 200, text: async () => SAMPLE_1 },
    { ok: false, status: 503, text: async () => '<html>503 unavailable</html>' },
  ];
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    {
      fetchImpl: async () => resps.shift(),
      now: fakeNow(0, 2000),
      stdout: out,
      stderr: err,
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(out.chunks, []);
  assert.deepEqual(err.chunks, ['gw-traffic: metrics fetch failed\n']);
});

test('a 200 response that is not a Prometheus exposition prints zero rows', async () => {
  // Documented decision: a 2xx body that carries no llmgw_* series (for
  // example an HTML page from a proxy) degrades to an empty snapshot and
  // exit 0 with zero rows; it is not treated as a fetch failure.
  const out = sink();
  const err = sink();
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    {
      fetchImpl: fakeFetch('<html><body>maintenance</body></html>'),
      now: fakeNow(0, 1000),
      stdout: out,
      stderr: err,
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(out.chunks, []);
  assert.deepEqual(err.chunks, []);
});

test('main exits 1 when a response body cannot be read', async () => {
  const err = sink();
  const code = await cli.main(
    { AUTOPILOT_GW_METRICS_URL: FAKE_URL, AUTOPILOT_GW_SAMPLE_MS: '0' },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('body read failed');
        },
      }),
      now: fakeNow(0, 1000),
      stderr: err,
    },
  );
  assert.equal(code, 1);
  assert.deepEqual(err.chunks, ['gw-traffic: metrics fetch failed\n']);
});

test('the CLI exits 2 with the missing-URL line when run directly', async () => {
  const env = { ...process.env, AUTOPILOT_GW_METRICS_URL: '' };
  await assert.rejects(execFileAsync(process.execPath, [CLI_PATH], { env }), (err) => {
    assert.equal(err.code, 2);
    assert.equal(err.stderr, 'missing AUTOPILOT_GW_METRICS_URL\n');
    assert.equal(err.stdout, '');
    return true;
  });
});