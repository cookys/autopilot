// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
require('../hooks/tests/isolate-self.js');
// scripts/local-dispatch-board.test.js — the local dispatch board over fake dispatch_usage/1 ledgers. Tempdirs only:
// every run points --state-dir / --file at a throwaway dir, so the real ledger is never read or written.
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const http = require('node:http');

const CLI = path.join(__dirname, 'local-dispatch-board.js');
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-'));

// Pinned clock: 2026-12-12T03:00:00Z, so "today" is 2026-12-12 UTC and anything up to 3 h ago is still today.
const NOW = Date.UTC(2026, 11, 12, 3, 0, 0) / 1000;
// "secs ago" -> epoch. A LARGER argument is EARLIER, so a run's started_at is always less than its predecessor's.
const T = (secsAgo) => NOW - secsAgo;

const row = (runId, seat, extra) => Object.assign({
  schema: 'dispatch_usage/1', run_id: runId, seat, host: 'h', requester: { member: null },
  role: 'implementer', runner: 'cc-shim', model: 'qwen-local', status: 'committed',
  started_at: T(600), ended_at: T(500), usage: null,
}, extra || {});

// seatA: a strictly sequential local chain, each run starting after the previous one ended, plus the negative cases.
//   a-stale     still running, started 90 min ago  -> past --stale-mins 30, so NOT running_local
//   a-live      still running, started 10 min ago  -> running_local
//   a-cloud     grok, committed today              -> not local, counted nowhere
//   a-yest      committed, ended 2026-12-11T22:59Z -> not handed_in_today, and far from today's chain
//   a-1..a-5    local, committed today; gaps to the previous end are 300 / 80 / 600 / 60 s, so a-3 and a-5 refill
// seatB: one committed today; its first local run of the day has no predecessor, so no refill.
const FIXTURE = [
  row('a-stale', 'seatA', { status: 'running', started_at: T(90 * 60), ended_at: null }),
  row('a-live', 'seatA', { status: 'running', started_at: T(600), ended_at: null }),
  row('a-cloud', 'seatA', { runner: 'grok', model: 'grok-4.7', status: 'committed', started_at: T(3000), ended_at: T(2900) }),
  row('a-yest', 'seatA', { status: 'committed', started_at: T(4 * 3600), ended_at: T(4 * 3600) - 60 }),
  row('a-1', 'seatA', { status: 'committed', started_at: T(2400), ended_at: T(2300) }),
  row('a-2', 'seatA', { status: 'committed', started_at: T(2000), ended_at: T(1900) }),
  row('a-3', 'seatA', { status: 'committed', started_at: T(1820), ended_at: T(1700) }),
  row('a-4', 'seatA', { status: 'committed', started_at: T(1100), ended_at: T(1000) }),
  row('a-5', 'seatA', { status: 'committed', started_at: T(940), ended_at: T(900) }),
  row('b-done', 'seatB', { status: 'committed', started_at: T(2000), ended_at: T(1900) }),
];

function write(dir, name, lines) {
  fs.writeFileSync(path.join(dir, name), lines.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// A throwaway state dir holding the fixture as the ledger file for 2026-12.
function seed(lines) {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', lines || FIXTURE);
  return dir;
}

// Gateway env cleared by default: the ambient host may set LOCAL_GATEWAY_STATUS_URL / LOCAL_GATEWAY_MAP_URL in
// process.env, and a no-URL or no-map test would then hit live host config. Per-test `env` overrides re-add what
// a test needs (test-ambient-gateway-env). HANGAR_LOCAL_ENDPOINTS is pinned to a path that does not exist for
// the same reason: fleet hosts carry a real ~/live|projects/hangar/etc/local-endpoints.tsv, and the hangar URL
// source would otherwise answer inside tests that assert the no-URL behaviour. Hangar-source tests override it.
const NO_HANGAR_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-noendpoints-')), 'local-endpoints.tsv');
const GW_ENV_CLEAR = { LOCAL_GATEWAY_STATUS_URL: '', LOCAL_GATEWAY_MAP_URL: '', HANGAR_LOCAL_ENDPOINTS: NO_HANGAR_FILE, LOCAL_GATEWAY_ENDPOINT: '' };

function run(args, env) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8', timeout: 30_000,
    env: Object.assign({}, process.env, GW_ENV_CLEAR, { LOCAL_BOARD_NOW: String(NOW) }, env || {}),
  });
}

// Async spawn: the gateway tests serve a stub over loopback from THIS process, and the board's gateway read is
// async — a spawnSync here would block the event loop the stub server lives on and deadlock the read. Same
// interface as run(): { status, stdout, stderr }.
function runAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: Object.assign({}, process.env, GW_ENV_CLEAR, { LOCAL_BOARD_NOW: String(NOW) }, env || {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`runAsync timed out: ${args.join(' ')}`)); }, 30_000);
    child.on('error', (e) => { clearTimeout(killer); reject(e); });
    child.on('close', (status) => { clearTimeout(killer); resolve({ status, stdout, stderr }); });
  });
}

const board = (args, env) => {
  const r = run([...args, '--json'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

// Async twin of board(): for gateway tests whose stub server lives in this process's event loop.
const boardAsync = async (args, env) => {
  const r = await runAsync([...args, '--json'], env);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const cell = (out, seat) => out.seats.find((s) => s.seat === seat);

test('two seats: running_local / handed_in_today / refills_today, and the TOTAL row', () => {
  const out = board(['--state-dir', seed()]);
  assert.strictEqual(out.schema, 'local-dispatch-board/1');
  assert.strictEqual(out.date, '2026-12-12', 'the default date is today in UTC');
  assert.deepStrictEqual(out.seats.map((s) => s.seat), ['seatA', 'seatB'], 'one row per seat, sorted');

  assert.strictEqual(cell(out, 'seatA').running_local, 1, 'a-live is inside --stale-mins; a-stale (90 min) is not');
  assert.strictEqual(cell(out, 'seatA').handed_in_today, 5, 'a-1..a-5; a-yest is yesterday and a-cloud is not local');
  assert.strictEqual(cell(out, 'seatA').refills_today, 2, 'gaps 300/80/600/60 -> only the 80 s and 60 s gaps refill');
  assert.deepStrictEqual(
    { running_local: cell(out, 'seatB').running_local, handed_in_today: cell(out, 'seatB').handed_in_today, refills_today: cell(out, 'seatB').refills_today },
    { running_local: 0, handed_in_today: 1, refills_today: 0 },
    'seatB: one committed today, no predecessor so no refill',
  );
  assert.deepStrictEqual(
    { seat: out.total.seat, running_local: out.total.running_local, handed_in_today: out.total.handed_in_today, refills_today: out.total.refills_today },
    { seat: 'TOTAL', running_local: 1, handed_in_today: 6, refills_today: 2 },
    'TOTAL sums the seat rows',
  );
});

test('refill: a 60 s gap counts and a 600 s gap does not, and --refill-secs is the flag not a constant', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('p1-in', 's', { status: 'committed', started_at: T(1500), ended_at: T(1400) }),
    row('p1-out', 's', { status: 'committed', started_at: T(1340), ended_at: T(1300) }), // gap 60 -> refill
    row('p2-in', 's', { status: 'committed', started_at: T(900), ended_at: T(800) }),
    row('p2-out', 's', { status: 'committed', started_at: T(200), ended_at: T(100) }), // gap 600 -> not a refill
  ]);
  const tight = board(['--state-dir', dir]);
  assert.strictEqual(cell(tight, 's').refills_today, 1, 'only the 60 s gap is a refill trigger');
  assert.strictEqual(cell(tight, 's').handed_in_today, 4, 'all four are committed today');
  const wide = board(['--state-dir', dir, '--refill-secs', '600']);
  // At 600 s the 60 s, 400 s and 600 s gaps all qualify; only the first run of the day has no predecessor.
  assert.strictEqual(cell(wide, 's').refills_today, 3, '--refill-secs 600 admits the 400 s and 600 s gaps too');
});

test('negative control: an overlapping run does not count as a refill', () => {
  const dir = mk();
  // The predecessor ends at T(1400); the next run STARTS at T(1600), i.e. BEFORE that end. The naive
  // `started - prevEnd <= refillSecs` test passes on a negative gap, which would call an overlap a refill.
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('o-1', 's', { status: 'committed', started_at: T(2000), ended_at: T(1400) }),
    row('o-2', 's', { status: 'committed', started_at: T(1600), ended_at: T(1000) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').refills_today, 0, 'a run overlapping its predecessor is not a refill');
  // The same pair with --refill-secs 0 must also be 0, and a strictly sequential 0 s gap must be 1.
  assert.strictEqual(cell(board(['--state-dir', dir, '--refill-secs', '0']), 's').refills_today, 0);
  const dir2 = mk();
  write(dir2, 'dispatch-usage-202612.jsonl', [
    row('z-1', 's', { status: 'committed', started_at: T(1000), ended_at: T(900) }),
    row('z-2', 's', { status: 'committed', started_at: T(900), ended_at: T(800) }),
  ]);
  assert.strictEqual(cell(board(['--state-dir', dir2, '--refill-secs', '0']), 's').refills_today, 1, 'a 0 s gap is within 0 s');
});

test('a still-running predecessor is not a refill source: it has no end', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('n-live', 's', { status: 'running', started_at: T(1200), ended_at: null }),
    row('n-after', 's', { status: 'committed', started_at: T(300), ended_at: T(200) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').refills_today, 0, 'the live run cannot end, so the later run has no predecessor');
  assert.strictEqual(cell(out, 's').running_local, 1);
});

test('last row wins per run_id: a finished row replaces its start row', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('r1', 's', { status: 'running', started_at: T(120), ended_at: null }),
    row('r1', 's', { status: 'committed', started_at: T(120), ended_at: T(60) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').running_local, 0, 'the finished row replaced the start row');
  assert.strictEqual(cell(out, 's').handed_in_today, 1);
});

test('isLocalRow: runner local, endpoint ending _local, model starting qwen; cloud is not', () => {
  const { isLocalRow } = require('./local-dispatch-board');
  assert.strictEqual(isLocalRow({ runner: 'local' }), true, 'runner local');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', endpoint: 'qwen4_35b_local' }), true, 'endpoint _local suffix');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', model: 'Qwen4-35B-A3B' }), true, 'model qwen prefix, any case');
  assert.strictEqual(isLocalRow({ runner: 'grok', model: 'grok-4.7', endpoint: 'glm' }), false, 'a cloud runner is not local');
  assert.strictEqual(isLocalRow({ runner: 'cc-shim', endpoint: 'locally' }), false, '_local is a suffix, not a substring');
  assert.strictEqual(isLocalRow(null), false, 'a null row is not local');
});

test('--state-dir and --file are both repeatable; the same run_id read twice is one run', () => {
  const a = mk(); const b = mk();
  write(a, 'dispatch-usage-202612.jsonl', [row('r1', 'ns/a', { status: 'committed', started_at: T(300), ended_at: T(200) })]);
  write(b, 'host2-bundle.jsonl', [row('r2', 'ns/b', { status: 'committed', started_at: T(250), ended_at: T(150) })]);
  const out = board(['--state-dir', a, '--state-dir', b, '--file', path.join(b, 'host2-bundle.jsonl')]);
  assert.deepStrictEqual(out.seats.map((s) => [s.seat, s.handed_in_today]), [['ns/a', 1], ['ns/b', 1]],
    'the bundle is read as a dir and as a --file, but r2 collapses to one run');
  assert.strictEqual(out.total.handed_in_today, 2);
});

test('--date picks the day: a yesterday commit does not count for today', () => {
  const dir = seed();
  assert.strictEqual(cell(board(['--state-dir', dir]), 'seatA').handed_in_today, 5);
  const yesterday = board(['--state-dir', dir, '--date', '2026-12-11']);
  assert.strictEqual(cell(yesterday, 'seatA').handed_in_today, 1, 'only a-yest ended on 2026-12-11');
});

test('a refill may cross midnight: the predecessor is any earlier local run of that seat', () => {
  const dir = mk();
  // Predecessor ends 2026-12-11T23:59:00Z; the next local run starts 60 s later, on 2026-12-12.
  const crossEnd = Date.UTC(2026, 11, 11, 23, 59, 0) / 1000;
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('x-prev', 's', { status: 'committed', started_at: crossEnd - 300, ended_at: crossEnd }),
    row('x-next', 's', { status: 'committed', started_at: crossEnd + 60, ended_at: crossEnd + 120 }),
  ]);
  const out = board(['--state-dir', dir, '--date', '2026-12-12']);
  assert.strictEqual(cell(out, 's').handed_in_today, 1, 'only x-next started and ended on 2026-12-12');
  assert.strictEqual(cell(out, 's').refills_today, 1, 'x-next refills the run that ended the day before');
});

test('--stale-mins is the flag, not a constant: 120 min makes the 90-min run live again', () => {
  const out = board(['--state-dir', seed(), '--stale-mins', '120']);
  assert.strictEqual(cell(out, 'seatA').running_local, 2, 'a-stale is inside a 120-minute window');
});

test('a run started in the future is not live; one started exactly now is', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('fut', 's', { status: 'running', started_at: NOW + 3600, ended_at: null }),
    row('atnow', 's', { status: 'running', started_at: NOW, ended_at: null }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 's').running_local, 1, 'only the run started at `now` counts');
});

test('an unreadable file prints one stderr line and is skipped; bad lines are counted, not fatal', () => {
  const dir = seed();
  fs.appendFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'not json at all\n{"schema":"skill_usage/1"}\n[1,2]\n');
  const r = run(['--state-dir', dir, '--file', path.join(mk(), 'no-such-file.jsonl'), '--json']);
  assert.strictEqual(r.status, 0, 'a missing file is a warning, not a failure');
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.skipped_lines, 3, 'three unparseable or foreign lines');
  assert.strictEqual(out.skipped_files.length, 1, 'the missing file is named');
  assert.strictEqual(r.stderr.trim().split('\n').length, 1, 'exactly one stderr line');
  assert.match(r.stderr, /local-dispatch-board: warn:/);
  assert.strictEqual(out.total.handed_in_today, 6, 'the good rows still counted');
});

test('read-only: the state dir and its ledger are byte-identical after a run', () => {
  const dir = seed();
  const before = fs.readFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'utf8');
  const namesBefore = fs.readdirSync(dir).sort();
  run(['--state-dir', dir, '--json']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'dispatch-usage-202612.jsonl'), 'utf8'), before, 'ledger unchanged');
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), namesBefore, 'no file created');
});

test('plain output is a table ending in TOTAL; --json prints exactly one parseable line', () => {
  const dir = seed();
  const plain = run(['--state-dir', dir]);
  assert.strictEqual(plain.status, 0, plain.stderr);
  const lines = plain.stdout.trimEnd().split('\n');
  // With no gateway URL the reason line is the first line, then the old layout unchanged underneath it.
  assert.match(lines[0], /^閘道讀不到：/, 'the gateway reason line is the first line');
  assert.match(lines[1], /^# \d+ seat\(s\); \d+ row\(s\) read; \d+ line\(s\) skipped$/, 'the read summary follows');
  assert.strictEqual(lines[2], '', 'a blank line separates the summary from the table');
  assert.strictEqual(lines[3], 'seat   running_local  handed_in_today  refills_today', 'header row, seat column left-aligned');
  assert.match(lines[4], /^-{5}  -+  -+  -+$/, 'rule row, one dash run per column width');
  assert.strictEqual(lines.length, 8, 'reason + summary + blank + header + rule + 2 seats + TOTAL');
  assert.strictEqual(lines[lines.length - 1], 'TOTAL              1                6              2', 'the last row is TOTAL');
  const json = run(['--state-dir', dir, '--json']);
  assert.strictEqual(json.stdout.trim().split('\n').length, 1, '--json prints exactly one line');
  assert.strictEqual(JSON.parse(json.stdout).seats.length, 2);
});

test('bad arguments exit 2 and name the flag', () => {
  for (const [args, needle] of [
    [['--bogus'], 'unknown argument'],
    [['--date', '2026-13-45'], 'not a real date'],
    [['--date', 'tomorrow'], 'YYYY-MM-DD'],
    [['--stale-mins', 'soon'], '--stale-mins'],
    [['--file'], 'needs a value'],
  ]) {
    const r = run(args);
    assert.strictEqual(r.status, 2, `${args.join(' ')} exits 2`);
    assert.ok(r.stderr.includes(needle), `${args.join(' ')} names ${needle}`);
  }
});

test('seat fallbacks: seat, else requester.member, else host:<host>, else (unknown)', () => {
  const dir = mk();
  write(dir, 'dispatch-usage-202612.jsonl', [
    row('f1', 'ns/a', { status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f2', null, { requester: { member: 'ns/b' }, status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f3', null, { host: 'box9', requester: { member: null }, status: 'committed', started_at: T(300), ended_at: T(200) }),
    row('f4', null, { host: null, requester: { member: null }, status: 'committed', started_at: T(300), ended_at: T(200) }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.deepStrictEqual(out.seats.map((s) => s.seat), ['(unknown)', 'host:box9', 'ns/a', 'ns/b']);
  assert.strictEqual(out.total.handed_in_today, 4);
});
test('a run still in flight that started within --refill-secs of the previous end counts as a refill', () => {
  const dir = seed([
    row('c-done', 'seatC', { status: 'committed', started_at: T(600), ended_at: T(500) }),
    row('c-live', 'seatC', { status: 'running', started_at: T(470), ended_at: null }),
  ]);
  const out = board(['--state-dir', dir]);
  assert.strictEqual(cell(out, 'seatC').running_local, 1);
  assert.strictEqual(cell(out, 'seatC').refills_today, 1, '30 s after the previous end, still running -> refill');
});

// ---- the local gateway read ---------------------------------------------------------------------------
// A stub gateway on 127.0.0.1 (loopback only, never a real host): serves `doc` on one fixed path, or `hang`
// (answers nothing, for the timeout path), or closes the connection unread (for the read-failure path).
function stubGateway(handler) {
  const server = http.createServer((req, res) => handler(req, res));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        url: (p) => `http://127.0.0.1:${port}${p}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const serveJson = (doc, { status = 200, type = 'application/json' } = {}) => (_req, res) => {
  res.writeHead(status, { 'content-type': type });
  res.end(JSON.stringify(doc));
};

// One identity per backend group plus one unmapped hash. seatA is a board seat with a live run; seatC is
// board-only (running_local 0) but has gateway traffic; the hash 0123abcd... is in no map and carries no label.
const GW_DOC = {
  backends: [
    { name: 'glm-4.6', in_use: 3, state: 'up' },
    { name: 'quasar-27b-a', in_use: 2, state: 'up' },
    { name: 'qwen4-a3b-pool', in_use: 10, state: 'up' },
    { name: 'odd-backend', in_use: 1, state: 'up' },
  ],
  identities: [
    {
      id: '0123456789abcdef', label: 'seatA', in_flight: 1, queued: 0,
      window_1h: { requests: 5, output_tokens: 500, http_429: 0 },
      window_24h: { requests: 99, output_tokens: 9000, http_429: 1 },
      window_15m: { requests: 2, output_tokens: 120, http_429: 0 },
    },
    {
      id: 'fedcba9876543210', label: '', in_flight: 0, queued: 1,
      window_1h: { requests: 7, output_tokens: 700, http_429: 0 },
      window_24h: { requests: 50, output_tokens: 5000, http_429: 0 },
    },
    {
      id: 'aaaaaaaabbbbbbbb', label: '', in_flight: 2, queued: 0,
      window_1h: { requests: 3, output_tokens: 300, http_429: 0 },
      window_24h: { requests: 9, output_tokens: 900, http_429: 0 },
    },
  ],
};

const GW_MAP = { 'fedcba9876543210': 'seatC' };

test('(a) gateway present: every seat carries gw_* fields, the 92-lane split and total are right', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const dir = seed();
    const mapFile = path.join(dir, 'map.json');
    fs.writeFileSync(mapFile, JSON.stringify(GW_MAP));
    const out = await boardAsync(['--state-dir', dir, '--gateway-map', mapFile], { LOCAL_GATEWAY_STATUS_URL: stub.url('/status?format=json') });
    assert.strictEqual(out.gateway.ok, true);
    assert.strictEqual(out.gateway.url_source, 'env');
    assert.strictEqual(out.gateway.cap, 92);
    assert.strictEqual(out.gateway.total_in_use, 16, '3 + 2 + 10 + 1 across the four backends');
    assert.deepStrictEqual(
      out.gateway.backends.map((b) => [b.name, b.in_use, b.state]),
      GW_DOC.backends.map((b) => [b.name, b.in_use, b.state]),
      'the backends array is relayed verbatim',
    );
    // seatA maps by label; the gw_* columns read its identity's windows.
    const a = cell(out, 'seatA');
    assert.strictEqual(a.gw_req_1h, 5);
    assert.strictEqual(a.gw_out_tok_1h, 500);
    assert.strictEqual(a.gw_in_flight, 1);
    assert.strictEqual(a.gw_req_15m, 2, 'window_15m present -> the extra column');
    // seatC maps by the map file; it has no window_15m, so no gw_req_15m.
    const c = cell(out, 'seatC');
    assert.strictEqual(c.gw_req_1h, 7);
    assert.strictEqual(c.gw_out_tok_1h, 700);
    assert.strictEqual(c.gw_in_flight, 0);
    assert.strictEqual('gw_req_15m' in c, false, 'no window_15m -> no gw_req_15m');
    // seatB is a board seat with no gateway identity at all: zeroes, never null.
    const b = cell(out, 'seatB');
    assert.deepStrictEqual({ r: b.gw_req_1h, t: b.gw_out_tok_1h, f: b.gw_in_flight }, { r: 0, t: 0, f: 0 });
    // The plain output's gateway line comes before the table, whose header still names every column.
    const plain = await runAsync(['--state-dir', dir, '--gateway-map', mapFile], { LOCAL_GATEWAY_STATUS_URL: stub.url('/status?format=json') });
    assert.strictEqual(plain.status, 0, plain.stderr);
    const lines = plain.stdout.trimEnd().split('\n');
    assert.match(lines[0], /^本機引擎在途 16 \/ 92（glm 3\/14、27b 2\/14、Qwen4 A3B 10\/64/, `gateway line first: ${lines[0]}`);
    assert.match(lines[0], /其他 1（odd-backend 1）/, 'the uncategorisable backend is listed too');
    const headerIdx = lines.findIndex((l) => l.startsWith('seat'));
    assert.ok(headerIdx > 0, 'the table header follows the gateway line');
    for (const col of ['gw_req_1h', 'gw_out_tok_1h', 'gw_in_flight', 'gw_req_15m']) {
      assert.ok(lines[headerIdx].includes(col), `header names ${col}: ${lines[headerIdx]}`);
    }
    assert.ok(lines.some((l) => /^TOTAL/.test(l)), 'the TOTAL row is still the last row');
  } finally {
    await stub.close();
  }
});

test('(a2) backend name grouping: 27b and quasar join, unclassifiable names count in the total and list separately', async () => {
  const stub = await stubGateway(serveJson({
    backends: [
      { name: 'glm-5', in_use: 1, state: 'up' },
      { name: 'Qwen4-A3B-x', in_use: 2, state: 'up' },
      { name: 'mystery', in_use: 4, state: 'degraded' },
    ],
    identities: [],
  }));
  try {
    const out = await boardAsync(['--state-dir', seed()], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    assert.strictEqual(out.gateway.total_in_use, 7, 'uncategorised lanes still count toward the total');
    const plain = await runAsync(['--state-dir', seed()], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    const first = plain.stdout.trimEnd().split('\n')[0];
    assert.match(first, /在途 7 \/ 92（glm 1\/14、27b 0\/14、Qwen4 A3B 2\/64/, 'the three groups by name');
    assert.match(first, /其他 4（mystery 4）/, `uncategorised listed: ${first}`);
  } finally {
    await stub.close();
  }
});

test('(b) a seat with board lanes but zero gateway requests is listed first as a mismatch', async () => {
  const stub = await stubGateway(serveJson({
    backends: [{ name: 'glm', in_use: 1, state: 'up' }],
    identities: [
      {
        id: 'bbbbbbbbbbbbbbbb', label: 'seatA', in_flight: 0, queued: 0,
        window_1h: { requests: 0, output_tokens: 0, http_429: 0 },
        window_24h: { requests: 1, output_tokens: 10, http_429: 0 },
        window_15m: { requests: 0, output_tokens: 0, http_429: 0 },
      },
      {
        id: 'cccccccccccccccc', label: 'seatC', in_flight: 0, queued: 0,
        window_1h: { requests: 4, output_tokens: 100, http_429: 0 },
        window_24h: { requests: 4, output_tokens: 100, http_429: 0 },
      },
    ],
  }));
  try {
    const dir = seed();
    const env = { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') };
    const out = await boardAsync(['--state-dir', dir], env);
    assert.deepStrictEqual(
      out.mismatches,
      [{ seat: 'seatA', running_local: 1, gw_requests: 0, window: '15m' }],
      'seatA has a live board run but the gateway 15m window is empty; seatC has no board lanes',
    );
    const plain = await runAsync(['--state-dir', dir], env);
    assert.strictEqual(plain.status, 0, plain.stderr);
    const lines = plain.stdout.trimEnd().split('\n');
    assert.match(lines[0], /^⚠ 不一致：seatA 看板 1 路、閘道 0 請求$/, `first line is the mismatch: ${lines[0]}`);
    // The board itself still prints underneath, unchanged.
    assert.ok(lines.some((l) => /^TOTAL/.test(l)), 'the TOTAL row still follows');
  } finally {
    await stub.close();
  }
});

test('(b2) the mismatch window falls back to 1h when the gateway reports no window_15m', async () => {
  const stub = await stubGateway(serveJson({
    backends: [],
    identities: [
      {
        id: 'dddddddddddddddd', label: 'seatA', in_flight: 1, queued: 0,
        window_1h: { requests: 0, output_tokens: 0, http_429: 0 },
        window_24h: { requests: 0, output_tokens: 0, http_429: 0 },
      },
    ],
  }));
  try {
    const dir = seed();
    const env = { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') };
    const out = await boardAsync(['--state-dir', dir], env);
    assert.deepStrictEqual(out.mismatches, [{ seat: 'seatA', running_local: 1, gw_requests: 0, window: '1h' }]);
    const plain = await runAsync(['--state-dir', dir], env);
    assert.match(plain.stdout.trimEnd().split('\n')[0], /^⚠ 不一致：seatA 看板 1 路、閘道 0 請求$/);
  } finally {
    await stub.close();
  }
});

test('(c) no gateway URL: the board prints as before with one reason line; a dead URL prints its failure and exits 0', async () => {
  const dir = seed();
  const plain = run(['--state-dir', dir]);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.match(plain.stdout.trimEnd().split('\n')[0], /^閘道讀不到：/, 'the reason line is the first line');
  assert.ok(plain.stdout.includes('TOTAL'), 'the board still prints under the reason line');
  const json = run(['--state-dir', dir, '--json']);
  assert.strictEqual(json.status, 0, json.stderr);
  const out = JSON.parse(json.stdout);
  assert.strictEqual(out.gateway.ok, false);
  assert.ok(typeof out.gateway.error === 'string' && out.gateway.error.length > 0, 'the JSON carries the reason');
  assert.strictEqual(out.total.handed_in_today, 6, 'the board is still complete');

  // A URL that answers nothing times out (5 s) and degrades the same way.
  const stub = await stubGateway((_req, _res) => { /* hang */ });
  try {
    const env = { LOCAL_GATEWAY_STATUS_URL: stub.url('/hang') };
    const r = await runAsync(['--state-dir', dir], env);
    assert.strictEqual(r.status, 0, 'a gateway failure is never a board failure');
    assert.match(r.stdout.trimEnd().split('\n')[0], /^閘道讀不到：/);
    const j = JSON.parse((await runAsync(['--state-dir', dir, '--json'], env)).stdout);
    assert.strictEqual(j.gateway.ok, false);
    assert.match(j.gateway.error, /timeout|timed out|逾時/i, `the error names the timeout: ${j.gateway.error}`);
  } finally {
    await stub.close();
  }

  // A malformed JSON body degrades too.
  const bad = await stubGateway((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{not json'); });
  try {
    const env = { LOCAL_GATEWAY_STATUS_URL: bad.url('/bad') };
    const j = JSON.parse((await runAsync(['--state-dir', dir, '--json'], env)).stdout);
    assert.strictEqual(j.gateway.ok, false);
    assert.match(j.gateway.error, /JSON|json/, `the error names the broken JSON: ${j.gateway.error}`);
  } finally {
    await bad.close();
  }
});

test('(d) an unmapped hash is listed separately', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const dir = seed();
    const mapFile = path.join(dir, 'map.json');
    fs.writeFileSync(mapFile, JSON.stringify({ '0123456789abcdef': 'seatZ' }));
    const out = await boardAsync(['--state-dir', dir, '--gateway-map', mapFile], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    const ghost = out.unregistered.find((s) => s.label === '未登記身分 aaaaaaaa');
    assert.deepStrictEqual(ghost, { label: '未登記身分 aaaaaaaa', gw_req_1h: 3, gw_out_tok_1h: 300, gw_in_flight: 2 });
    assert.strictEqual(out.seats.some((s) => s.seat === 'aaaaaaaabbbbbbbb'), false);
    // The mapped one is no longer named by its hash.
    assert.strictEqual(cell(out, 'seatZ').gw_req_1h, 5, 'the mapped hash rides on its seat row');
    assert.strictEqual(out.seats.some((s) => s.seat === '0123456789abcdef'), false);
  } finally {
    await stub.close();
  }
});

test('(e) --json keeps every old field with the gateway read on', () => {
  const out = board(['--state-dir', seed()], {});
  for (const k of ['schema', 'date', 'generated_at', 'now', 'stale_mins', 'refill_secs', 'sources', 'seats', 'total', 'skipped_lines', 'skipped_files']) {
    assert.ok(k in out, `old field ${k} still present`);
  }
  for (const s of out.seats) {
    for (const k of ['seat', 'running_local', 'handed_in_today', 'refills_today']) {
      assert.ok(k in s, `old seat field ${k} still present`);
    }
  }
  assert.strictEqual(out.schema, 'local-dispatch-board/1');
  assert.strictEqual(out.total.seat, 'TOTAL');
  assert.deepStrictEqual(out.unregistered, []);
});

// ---- round 2: the gateway identity id formula, seat-name resolution and remote map sources ----------------
// The gateway hashes an identity's user_id: SHA256("local-llm-gateway/status/v1" + one \0 byte + UTF8(user_id)),
// first 8 bytes lowercase hex (src/status.rs:268,357-362). X-Lane identities carry "lane:<seat name>", Bearer
// identities the account name. Three real vectors pin the formula.
const LANE_HASHES = {
  'lane:fleet--claude': '3790e9e147ab5005',
  'lane:autopilot--claude': 'f34762a19251cbe2',
  'lane:updater--claude': '1a66d003b1655ae1',
};

test('(f) the identity id formula: the three real vectors hash correctly', () => {
  const { gatewayIdentityId } = require('./local-dispatch-board');
  for (const [user, want] of Object.entries(LANE_HASHES)) {
    assert.strictEqual(gatewayIdentityId(user), want, `${user} -> ${want}`);
  }
});

test('(g) no map anywhere: board seat fleet--claude still matches gateway id 3790e9e147ab5005 by seat name', async () => {
  const stub = await stubGateway(serveJson({
    backends: [{ name: 'glm-4.6', in_use: 2, state: 'up' }],
    identities: [
      {
        id: LANE_HASHES['lane:fleet--claude'], label: '', in_flight: 1, queued: 0,
        window_1h: { requests: 4, output_tokens: 400, http_429: 0 },
        window_24h: { requests: 9, output_tokens: 900, http_429: 0 },
      },
      {
        id: LANE_HASHES['lane:updater--claude'], label: '', in_flight: 0, queued: 0,
        window_1h: { requests: 1, output_tokens: 100, http_429: 0 },
        window_24h: { requests: 1, output_tokens: 100, http_429: 0 },
      },
    ],
  }));
  try {
    // A throwaway state dir holds only the ledger: no local-gateway-map.json inside, no --gateway-map, no URL env.
    // LOCAL_GATEWAY_MAP_URL is cleared explicitly: runAsync inherits the parent env, and an ambient value would
    // add a map source this test asserts does not exist.
    const dir = seed([
      row('g-1', 'fleet--claude', { status: 'running', started_at: T(300), ended_at: null }),
      row('g-2', 'updater--claude', { status: 'committed', started_at: T(1200), ended_at: T(1100) }),
    ]);
    const out = await boardAsync(['--state-dir', dir], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: '' });
    assert.strictEqual(out.gateway.ok, true);
    assert.deepStrictEqual(out.gateway.map_errors, [], 'no map sources at all: no error to report');
    // fleet--claude resolved through the id formula: its row carries the identity's windows, not a hash row.
    const f = cell(out, 'fleet--claude');
    assert.ok(f, `fleet--claude row exists: ${out.seats.map((s) => s.seat).join(',')}`);
    assert.strictEqual(f.gw_req_1h, 4);
    assert.strictEqual(f.gw_out_tok_1h, 400);
    assert.strictEqual(f.gw_in_flight, 1);
    assert.strictEqual(f.running_local, 1, 'the board lane count stays on the resolved seat');
    // updater--claude likewise.
    assert.strictEqual(cell(out, 'updater--claude').gw_req_1h, 1);
    // No hash-named ghost rows: every identity resolved to a seat.
    assert.strictEqual(out.seats.some((s) => s.seat === LANE_HASHES['lane:fleet--claude']), false);
    assert.strictEqual(out.seats.some((s) => s.seat === LANE_HASHES['lane:updater--claude']), false);
  } finally {
    await stub.close();
  }
});

test('(h) LOCAL_GATEWAY_MAP_URL: a remote http map source is read and merged; an unreadable one lands in map_errors', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  const mapStub = await stubGateway(serveJson({ [GW_DOC.identities[2].id]: 'seatRemote' }));
  try {
    const dir = seed();
    // No --gateway-map, no state map file: only the URL source names aaaaaaaaabbbbbbbb.
    const env = { LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: mapStub.url('/map.json') };
    const out = await boardAsync(['--state-dir', dir], env);
    assert.strictEqual(out.gateway.ok, true);
    assert.deepStrictEqual(out.gateway.map_errors, [], 'a readable URL source reports no error');
    assert.strictEqual(cell(out, 'seatRemote').gw_req_1h, 3, 'the remote map names the identity seat');
    assert.strictEqual(out.seats.some((s) => s.seat === GW_DOC.identities[2].id), false, 'no hash-named ghost row');

    // A second URL that answers 404 is skipped with its reason in gateway.map_errors[]; the good source still merges.
    const deadUrl = await stubGateway((_req, res) => { res.writeHead(404); res.end(); });
    try {
      const out2 = await boardAsync(['--state-dir', dir], {
        LOCAL_GATEWAY_STATUS_URL: stub.url('/s'),
        LOCAL_GATEWAY_MAP_URL: `${deadUrl.url('/nope')},${mapStub.url('/map.json')}`,
      });
      assert.strictEqual(out2.gateway.ok, true, 'a broken map source never fails the board');
      assert.strictEqual(cell(out2, 'seatRemote').gw_req_1h, 3, 'the readable source still merges');
      assert.strictEqual(out2.gateway.map_errors.length, 1, `one error for the dead URL: ${JSON.stringify(out2.gateway.map_errors)}`);
      assert.match(out2.gateway.map_errors[0], new RegExp(deadUrl.url('/nope').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the error names the source');
      assert.match(out2.gateway.map_errors[0], /404/);
    } finally {
      await deadUrl.close();
    }

    // A map URL answering broken JSON is skipped with a reason too. (The status URL is set here as well: a
    // read with no status URL fails before the map sources are consulted at all.)
    const badStub = await stubGateway((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{oops'); });
    try {
      const out3 = await boardAsync(['--state-dir', dir], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: badStub.url('/bad') });
      assert.strictEqual(out3.gateway.ok, true);
      assert.strictEqual(out3.gateway.map_errors.length, 1);
      assert.match(out3.gateway.map_errors[0], /JSON|json/);
    } finally {
      await badStub.close();
    }
  } finally {
    await stub.close();
    await mapStub.close();
  }
});

test('(i) multiple map sources merge: every --gateway-map FILE, the state file and every URL, first source wins', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const dir = seed();
    // Two --gateway-map files naming the same hash differently, plus the state-dir default file.
    const mapA = path.join(mk(), 'map-a.json');
    const mapB = path.join(mk(), 'map-b.json');
    fs.writeFileSync(mapA, JSON.stringify({ [GW_DOC.identities[1].id]: 'seatFirst' }));
    fs.writeFileSync(mapB, JSON.stringify({ [GW_DOC.identities[1].id]: 'seatSecond' }));
    fs.writeFileSync(path.join(dir, 'local-gateway-map.json'), JSON.stringify({ [GW_DOC.identities[2].id]: 'seatState' }));
    const out = await boardAsync(
      ['--state-dir', dir, '--gateway-map', mapA, '--gateway-map', mapB],
      { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') },
    );
    assert.strictEqual(out.gateway.ok, true);
    assert.strictEqual(cell(out, 'seatFirst').gw_req_1h, 7, 'the first --gateway-map file wins the clash');
    assert.strictEqual(out.seats.some((s) => s.seat === 'seatSecond'), false, 'the later file loses the clash');
    assert.strictEqual(cell(out, 'seatState').gw_req_1h, 3, 'the state-dir file merges for a key no flag file names');
  } finally {
    await stub.close();
  }
});

test('(j) a broken --gateway-map FILE is reported in map_errors and the board still prints', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const dir = seed();
    const broken = path.join(mk(), 'broken.json');
    fs.writeFileSync(broken, '{not json');
    const out = await boardAsync(
      ['--state-dir', dir, '--gateway-map', broken],
      { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') },
    );
    assert.strictEqual(out.gateway.ok, true, 'map errors never fail the gateway read');
    assert.strictEqual(out.gateway.map_errors.length, 1, `the broken file is named: ${JSON.stringify(out.gateway.map_errors)}`);
    assert.match(out.gateway.map_errors[0], /broken\.json/);
    // An --gateway-map file that was explicitly asked for but is absent is reported too (the default state file
    // is the only optional source: hosts without a map file are the normal case, see test (g)).
    const missing = path.join(mk(), 'no-such-map.json');
    const out2 = await boardAsync(
      ['--state-dir', dir, '--gateway-map', missing],
      { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') },
    );
    assert.strictEqual(out2.gateway.ok, true);
    assert.strictEqual(out2.gateway.map_errors.length, 1, `the asked-for-but-absent file errors: ${JSON.stringify(out2.gateway.map_errors)}`);
    assert.match(out2.gateway.map_errors[0], /no-such-map\.json/);
    // Plain output: the map problem lands as one stderr warn line, stdout keeps its layout contract.
    const plain = await runAsync(['--state-dir', dir, '--gateway-map', missing], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.ok(!/^local-dispatch-board: warn:/m.test(plain.stdout), 'no warn line on stdout');
    assert.match(plain.stderr, /^local-dispatch-board: warn: gateway map source\(s\) unreadable: .*no-such-map\.json/m, `the warn names the source on stderr: ${plain.stderr}`);
    assert.ok(plain.stdout.includes('TOTAL'), 'the table still prints');
  } finally {
    await stub.close();
  }
});

test('(k) a label still beats the id formula; a Bearer-style bare-account id matches no seat and is listed separately', async () => {
  const gw = require('./local-dispatch-board');
  const bareId = gw.gatewayIdentityId('seatB'); // the Bearer account shape: user_id is the bare account name
  const stub = await stubGateway(serveJson({
    backends: [],
    identities: [
      {
        id: bareId, label: '', in_flight: 0, queued: 0,
        window_1h: { requests: 2, output_tokens: 200, http_429: 0 },
        window_24h: { requests: 2, output_tokens: 200, http_429: 0 },
      },
      {
        // Label wins over the formula: the id is lane:fleet--claude's hash but the label says seatA.
        id: LANE_HASHES['lane:fleet--claude'], label: 'seatA', in_flight: 1, queued: 0,
        window_1h: { requests: 5, output_tokens: 500, http_429: 0 },
        window_24h: { requests: 5, output_tokens: 500, http_429: 0 },
      },
    ],
  }));
  try {
    const dir = seed([
      row('k-1', 'seatB', { status: 'running', started_at: T(300), ended_at: null }),
      row('k-2', 'fleet--claude', { status: 'running', started_at: T(240), ended_at: null }),
    ]);
    const out = await boardAsync(['--state-dir', dir], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: '' });
    assert.strictEqual(out.gateway.ok, true);
    assert.strictEqual(cell(out, 'seatA').gw_req_1h, 5, 'the label beat the id formula');
    // The id-formula fallback is the lane form only: a Bearer id (bare account name) matches no board seat, so it
    // is listed separately like any unmapped identity — seatB's own row keeps zeroes.
    assert.strictEqual(cell(out, 'seatB').gw_req_1h, 0, 'a Bearer identity does not attach by bare account name');
    assert.strictEqual(out.seats.some((s) => s.seat === bareId), false);
    assert.strictEqual(out.unregistered.find((s) => s.label === `未登記身分 ${bareId.slice(0, 8)}`).gw_req_1h, 2);
    // fleet--claude's own row exists (board lane) but the identity went to seatA by label, so no gateway numbers.
    assert.strictEqual(cell(out, 'fleet--claude').gw_req_1h, 0);
    assert.strictEqual(out.seats.some((s) => s.seat === LANE_HASHES['lane:fleet--claude']), false);
  } finally {
    await stub.close();
  }
});

test('(l) an unmapped hash that matches no board seat is listed separately', async () => {
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const dir = seed();
    // aaaaaaaaabbbbbbbb is in no map and no board seat hashes to it: it is listed separately.
    const out = await boardAsync(['--state-dir', dir], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    assert.strictEqual(out.seats.some((s) => s.seat === 'aaaaaaaabbbbbbbb'), false);
    assert.strictEqual(out.unregistered.find((s) => s.label === '未登記身分 aaaaaaaa').gw_req_1h, 3);
  } finally {
    await stub.close();
  }
});

// ---- round 3: fleet-gateway merge order and totals, stream settling, same-seat identity accumulation -------

// A fake `fleet metrics fleet` binary: logs argv, answers 404 on the old `metrics current` query, and prints
// rowsJson only for `metrics fleet seat.local_dispatch`. The board's readFleet resolves the binary through
// AUTOPILOT_FLEET_BIN / FLEET_BIN, so no real fleet is touched.
function fakeFleet(rowsJson, extra) {
  const dir = mk();
  const bin = path.join(dir, 'fleet');
  const log = path.join(dir, 'argv.log');
  const notConfigured = extra && extra.notConfigured;
  const script = notConfigured
    ? '#!/usr/bin/env bash\n'
      + 'printf \'%s\\n\' "$*" >> ' + JSON.stringify(log) + '\n'
      + 'echo "fleet metrics: metrics not configured: add a [metrics] table (read_url, pinned_fingerprint_sha256) to hub.toml" >&2\n'
      + 'exit 1\n'
    : '#!/usr/bin/env bash\n'
      + 'printf \'%s\\n\' "$*" >> ' + JSON.stringify(log) + '\n'
      + 'if [ "$1 $2" = "metrics current" ]; then echo "404 unknown_query" >&2; exit 1; fi\n'
      + 'if [ "$1" != "metrics" ] || [ "$2" != "fleet" ] || [ "$3" != "seat.local_dispatch" ]; then echo "unexpected fleet argv: $*" >&2; exit 1; fi\n'
      + 'cat <<\'EOF\'\n' + rowsJson + '\nEOF\n';
  fs.writeFileSync(bin, script);
  fs.chmodSync(bin, 0o755);
  return bin;
}

const fleetArgv = (bin) => fs.readFileSync(path.join(path.dirname(bin), 'argv.log'), 'utf8');

test('(m) --fleet + gateway: fleet merges first, remote counts survive, gw totals reach merged.total', async () => {
  // remote-seat is the remote fleet seat whose X-Lane identity the gateway reports by lane hash; local-seat has
  // real fleet numbers too. Under the old order (gateway merge first) remote-seat was inserted with zero counts
  // and mergeFleet dropped its real ones; the identity also orphaned onto a hash row and every gw_* total was
  // missing from the merged TOTAL (fleet-gateway-merge-order, fleet-gateway-total-missing).
  const { gatewayIdentityId } = require('./local-dispatch-board');
  const laneHash = gatewayIdentityId('lane:remote-seat'); // the identity the gateway reports for this seat
  const stub = await stubGateway(serveJson({
    backends: [{ name: 'glm-4.6', in_use: 2, state: 'up' }],
    identities: [{
      id: laneHash, label: '', in_flight: 1, queued: 0,
      window_1h: { requests: 6, output_tokens: 600, http_429: 0 },
      window_24h: { requests: 6, output_tokens: 600, http_429: 0 },
      window_15m: { requests: 6, output_tokens: 600, http_429: 0 },
    }],
  }));
  // Adopted `metrics fleet --json` shape: an array of `metrics get` rows
  // {seat, name, values, window_s, at_ms, age_s, stale}. Parser also accepts {rows:[...]}.
  const bin = fakeFleet(JSON.stringify([
    { seat: 'local-seat', name: 'seat.local_dispatch', values: { running: 1, done_today: 2, refills_today: 1 }, window_s: 600, at_ms: 1, age_s: 1, stale: false },
    { seat: 'remote-seat', name: 'seat.local_dispatch', values: { running: 4, done_today: 9, refills_today: 2 }, window_s: 600, at_ms: 1, age_s: 1, stale: false },
  ]));
  try {
    const dir = seed([
      row('m-1', 'local-seat', { status: 'running', started_at: T(300), ended_at: null }),
    ]);
    const env = {
      LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: '',
      AUTOPILOT_FLEET_BIN: bin,
    };
    const out = await boardAsync(['--state-dir', dir, '--fleet'], env);
    assert.strictEqual(out.gateway.ok, true);
    // The remote seat keeps its real fleet counts (not the zeroed gateway-insert copy) AND the gateway numbers.
    const r = cell(out, 'remote-seat');
    assert.ok(r, `remote-seat row exists: ${out.seats.map((s) => s.seat).join(',')}`);
    assert.strictEqual(r.running_local, 4, 'the fleet merge kept the remote running count');
    assert.strictEqual(r.handed_in_today, 9);
    assert.strictEqual(r.refills_today, 2);
    assert.strictEqual(r.gw_req_1h, 6, 'the lane identity resolved onto the fleet seat');
    assert.strictEqual(r.gw_in_flight, 1);
    assert.strictEqual(r.gw_req_15m, 6);
    assert.strictEqual(r.source, 'remote');
    // No orphaned hash row for the lane identity.
    assert.strictEqual(out.seats.some((s) => s.seat === laneHash), false, 'the identity rides on the seat, not its hash');
    // local-seat: gateway saw nothing -> zeroes, fleet counts intact.
    assert.strictEqual(cell(out, 'local-seat').running_local, 1);
    assert.strictEqual(cell(out, 'local-seat').gw_req_1h, 0);
    // The merged TOTAL carries BOTH the merged sums and the gw_* sums. Local wins on a both-present seat, so
    // local-seat keeps its local handed_in/refills (0) and remote-seat brings 9 / 2.
    assert.deepStrictEqual(
      { running_local: out.total.running_local, handed_in_today: out.total.handed_in_today, refills_today: out.total.refills_today },
      { running_local: 5, handed_in_today: 9, refills_today: 2 },
    );
    assert.strictEqual(out.total.gw_req_1h, 6, 'gw totals are on merged.total, not only on the pre-merge total');
    assert.strictEqual(out.total.gw_out_tok_1h, 600);
    assert.strictEqual(out.total.gw_in_flight, 1);
    assert.strictEqual(out.total.gw_req_15m, 6);
    // Plain output: the LAST line is still the fleet-used line over the merged (unundercounted) sum.
    const plain = await runAsync(['--state-dir', dir, '--fleet'], env);
    assert.strictEqual(plain.status, 0, plain.stderr);
    const lines = plain.stdout.trimEnd().split('\n');
    assert.strictEqual(lines[lines.length - 1], '本機路數 已用 5 / 92', `merged fleet sum: ${lines[lines.length - 1]}`);
    const totalLine = lines.find((l) => l.startsWith('TOTAL'));
    assert.ok(/\b6\b/.test(totalLine), `the TOTAL row shows the gw totals: ${totalLine}`);
    const argv = fleetArgv(bin);
    assert.match(argv, /^metrics fleet seat\.local_dispatch --json$/m, `the board reads seat metrics via metrics fleet: ${argv}`);
    assert.doesNotMatch(argv, /metrics current/, 'the old current query is no longer called');
    assert.doesNotMatch(plain.stderr, /unknown_query|404/, `404/unknown_query must not appear: ${plain.stderr}`);
    assert.strictEqual(r.gw_in_flight, 1, 'each merged seat still carries gateway in-flight');
  } finally {
    await stub.close();
  }
});

test('--fleet parses live {name, seats:[...]} from metrics fleet and lists remote seats', async () => {
  // Live CLI shape (courier/crates/cli/src/seat_metrics.rs execute_fleet): {"name", "seats":[get-row...]}.
  // Each seats[] row is {seat, name, values, window_s, at_ms, age_s, stale, namespace, courier}. The short
  // seat + namespace + courier key as the full address (01MA91JM51PJ51RS3W2TGGZ36E): the row the board lists
  // is `ns/c1/remote-seat`, NOT the bare `remote-seat`.
  const bin = fakeFleet(JSON.stringify({
    name: 'seat.local_dispatch',
    seats: [{
      seat: 'remote-seat', name: 'seat.local_dispatch',
      values: { running: 4, done_today: 9, refills_today: 2 },
      window_s: 600, at_ms: 1, age_s: 1, stale: false, namespace: 'ns', courier: 'c1',
    }],
  }));
  const dir = seed([row('seats-1', 'local-seat', { status: 'running', started_at: T(300), ended_at: null })]);
  const env = { AUTOPILOT_FLEET_BIN: bin };
  const out = await boardAsync(['--state-dir', dir, '--fleet'], env);
  const remote = cell(out, 'ns/c1/remote-seat');
  assert.ok(remote, `the full-address row exists: ${out.seats.map((s) => s.seat).join(',')}`);
  assert.strictEqual(remote.running_local, 4, 'the live seats[] row merged as a remote seat');
  assert.strictEqual(remote.handed_in_today, 9);
  assert.strictEqual(remote.refills_today, 2);
  assert.strictEqual(remote.source, 'remote');
  assert.strictEqual(out.seats.some((s) => s.seat === 'remote-seat'), false, 'the bare short name never joins as a separate row');
  assert.strictEqual(out.fleet_local_used, 5);
  const argv = fleetArgv(bin);
  assert.match(argv, /^metrics fleet seat\.local_dispatch --json$/m);
});

test('--fleet empty live seats prints the no-publish hint, not unexpected shape', async () => {
  const bin = fakeFleet(JSON.stringify({ name: 'seat.local_dispatch', seats: [] }));
  const dir = seed([row('empty-1', 'local-seat', { status: 'running', started_at: T(300), ended_at: null })]);
  const env = { AUTOPILOT_FLEET_BIN: bin };
  const plain = await runAsync(['--state-dir', dir, '--fleet'], env);
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.match(plain.stderr, /^fleet 上尚無席位發佈 seat\.local_dispatch$/m, `empty seats hint: ${plain.stderr}`);
  assert.doesNotMatch(plain.stderr, /unexpected JSON shape/, 'empty seats is a successful read, not a shape error');
  assert.ok(plain.stdout.includes('local-seat'), 'the local board still prints');
  const out = await boardAsync(['--state-dir', dir, '--fleet'], env);
  assert.strictEqual(cell(out, 'local-seat').running_local, 1);
  assert.strictEqual(out.seats.some((s) => s.source === 'remote'), false);
});

test('--fleet parses {rows:[...]} from metrics fleet and does not call metrics current', async () => {
  const bin = fakeFleet(JSON.stringify({
    rows: [{ seat: 'remote-seat', name: 'seat.local_dispatch', values: { running: 3, done_today: 1, refills_today: 0 }, window_s: 600, at_ms: 1, age_s: 1, stale: false }],
  }));
  const dir = seed([row('rows-1', 'local-seat', { status: 'running', started_at: T(300), ended_at: null })]);
  const env = { AUTOPILOT_FLEET_BIN: bin };
  const out = await boardAsync(['--state-dir', dir, '--fleet'], env);
  assert.strictEqual(cell(out, 'remote-seat').running_local, 3);
  assert.strictEqual(cell(out, 'remote-seat').source, 'remote');
  assert.strictEqual(out.fleet_local_used, 4);
  const argv = fleetArgv(bin);
  assert.match(argv, /^metrics fleet seat\.local_dispatch --json$/m);
  assert.doesNotMatch(argv, /metrics current/, 'the old current query is no longer called');
});

test('--fleet relays metrics not configured verbatim and exits 3', () => {
  const bin = fakeFleet('[]', { notConfigured: true });
  const dir = seed();
  const r = run(['--state-dir', dir, '--fleet'], { AUTOPILOT_FLEET_BIN: bin });
  assert.strictEqual(r.status, 3, r.stderr);
  assert.strictEqual(r.stdout, '');
  assert.match(r.stderr, /^fleet metrics: metrics not configured: add a \[metrics\] table \(read_url, pinned_fingerprint_sha256\) to hub\.toml\n$/);
  const argv = fleetArgv(bin);
  assert.match(argv, /^metrics fleet seat\.local_dispatch --json$/m);
  assert.doesNotMatch(argv, /metrics current/, 'the old current query is no longer called');
});

test('(n) gateway body over 1 MiB degrades to the reason line; a mid-body reset does not crash the read', async () => {
  const dir = seed();
  // Over 1 MiB: the read rejects immediately and the board prints 閘道讀不到： — it must not hang with empty
  // stdout (a bare res.destroy() suppressed 'end' and the promise never settled).
  const big = await stubGateway((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"a":"');
    res.write('x'.repeat(1024 * 1024 + 64));
    res.end('"}`;'); // never reached if the overflow path rejects and pauses
  });
  try {
    const env = { LOCAL_GATEWAY_STATUS_URL: big.url('/big') };
    const r = await runAsync(['--state-dir', dir], env);
    assert.strictEqual(r.status, 0, 'an oversized body is never a board failure');
    assert.ok(r.stdout.length > 0, 'the board still prints (not a silent empty stdout)');
    assert.match(r.stdout.trimEnd().split('\n')[0], /^閘道讀不到：/);
    const j = JSON.parse((await runAsync(['--state-dir', dir, '--json'], env)).stdout);
    assert.strictEqual(j.gateway.ok, false);
    assert.match(j.gateway.error, /1 MiB|exceeded/i, `the error names the overflow: ${j.gateway.error}`);
  } finally {
    await big.close();
  }
  // Mid-body reset: destroy the socket after a partial body — the child must fail soft (exit 0, reason line),
  // not die on an unhandled 'error' (exit 1).
  const reset = await stubGateway((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
    setTimeout(() => { try { res.socket.destroy(); } catch (_) { /* already gone */ } }, 50);
  });
  try {
    const env = { LOCAL_GATEWAY_STATUS_URL: reset.url('/reset') };
    const r = await runAsync(['--state-dir', dir], env);
    assert.strictEqual(r.status, 0, 'a mid-body reset is a gateway failure, not an unhandled crash');
    assert.match(r.stdout.trimEnd().split('\n')[0], /^閘道讀不到：/);
    assert.ok(!/unhandled|ERR_/i.test(r.stderr), `no unhandled error text: ${r.stderr}`);
  } finally {
    await reset.close();
  }
});

test('(o) two gateway identities resolving to one seat accumulate instead of overwriting', async () => {
  // The X-Lane identity resolves by the id formula; the mapped Bearer key (a second identity) resolves onto the
  // SAME seat. The old code's second gw.set() dropped the first identity's counts (and could fabricate a 不一致).
  const { gatewayIdentityId } = require('./local-dispatch-board');
  const laneHash = gatewayIdentityId('lane:seatA'); // the identity the gateway reports for this seat
  const bareId = gatewayIdentityId('acct-bearer');
  const stub = await stubGateway(serveJson({
    backends: [],
    identities: [
      {
        id: laneHash, label: '', in_flight: 1, queued: 0,
        window_1h: { requests: 4, output_tokens: 400, http_429: 0 },
        window_24h: { requests: 4, output_tokens: 400, http_429: 0 },
      },
      {
        id: bareId, label: '', in_flight: 2, queued: 0,
        window_1h: { requests: 3, output_tokens: 300, http_429: 0 },
        window_24h: { requests: 3, output_tokens: 300, http_429: 0 },
      },
    ],
  }));
  try {
    const dir = seed([
      row('o-1', 'seatA', { status: 'running', started_at: T(300), ended_at: null }),
    ]);
    // One map file mapping the Bearer hash onto seatA; no LOCAL_GATEWAY_MAP_URL (cleared by default in run()).
    const mapFile = path.join(mk(), 'map.json');
    fs.writeFileSync(mapFile, JSON.stringify({ [bareId]: 'seatA' }));
    const out = await boardAsync(['--state-dir', dir, '--gateway-map', mapFile], { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') });
    const a = cell(out, 'seatA');
    assert.ok(a, `seatA row exists: ${out.seats.map((s) => s.seat).join(',')}`);
    assert.strictEqual(a.gw_req_1h, 7, '4 + 3: both identities accumulate onto the seat');
    assert.strictEqual(a.gw_out_tok_1h, 700);
    assert.strictEqual(a.gw_in_flight, 3, '1 + 2');
    assert.deepStrictEqual(out.mismatches, [], 'accumulated 15m/1h traffic contradicts nothing');
    assert.strictEqual(out.seats.some((s) => s.seat === bareId), false, 'the mapped Bearer key rides on seatA');
  } finally {
    await stub.close();
  }
});

test('(p) run()/runAsync() do not inherit an ambient LOCAL_GATEWAY_*_URL from process.env', () => {
  // test-ambient-gateway-env: point the PARENT env at URLs that fail instantly and run the plain board with no
  // per-test override. The child must behave as if no URL were set at all (reason: "no status URL"), not fetch
  // the ambient URL (reason: a connection failure). Under the old helpers the child inherited process.env and
  // hit the ambient URLs; live-host values would break the no-URL and map-error tests the same way.
  const prevStatus = process.env.LOCAL_GATEWAY_STATUS_URL;
  const prevMap = process.env.LOCAL_GATEWAY_MAP_URL;
  process.env.LOCAL_GATEWAY_STATUS_URL = 'http://127.0.0.1:1/ambient-status';
  process.env.LOCAL_GATEWAY_MAP_URL = 'http://127.0.0.1:1/ambient-map';
  try {
    const dir = seed();
    const plain = run(['--state-dir', dir]);
    assert.strictEqual(plain.status, 0, plain.stderr);
    const first = plain.stdout.trimEnd().split('\n')[0];
    assert.match(first, /^閘道讀不到：no status URL/, `the child saw no ambient URL: ${first}`);
    const j = run(['--state-dir', dir, '--json']);
    assert.strictEqual(j.status, 0, j.stderr);
    const out = JSON.parse(j.stdout);
    assert.strictEqual(out.gateway.ok, false);
    assert.ok(!/ECONNREFUSED|ambient/.test(out.gateway.error), `no ambient fetch happened: ${out.gateway.error}`);
  } finally {
    if (prevStatus === undefined) delete process.env.LOCAL_GATEWAY_STATUS_URL; else process.env.LOCAL_GATEWAY_STATUS_URL = prevStatus;
    if (prevMap === undefined) delete process.env.LOCAL_GATEWAY_MAP_URL; else process.env.LOCAL_GATEWAY_MAP_URL = prevMap;
  }
});

test('(m) live gateway shape: backends carry id and model, not name; all three groups classify', () => {
  const { groupBackends, gatewayLine } = require('./local-dispatch-board');
  const g = groupBackends([
    { id: 'flashnext', model: 'flashnext', in_use: 0 },
    { id: 'host-b-local', model: 'qwen-local', in_use: 2 },
    { id: 'glm-hostb', model: 'GLM-5.3-Flash', in_use: 3 },
    { id: 'qwen4-35-a3b_A', model: 'qwen4-a3b', in_use: 1 },
    { id: 'qwen4-35-a3b_B', model: 'qwen4-a3b', in_use: 1 },
  ]);
  assert.deepStrictEqual(g.groups.map((x) => x.used), [3, 2, 2]);
  assert.deepStrictEqual(g.other, [{ name: 'flashnext', used: 0 }]);
  assert.match(gatewayLine(g), /^本機引擎在途 7 \/ 92（glm 3\/14、27b 2\/14、Qwen4 A3B 2\/64、其他 0（flashnext 0））/);
});

test('(n) a mapped lane:<member> label joins the board seat with that member and can flag a mismatch', () => {
  const { mergeGateway } = require('./local-dispatch-board');
  const board = [{ seat: 'ns/buildhost-seats/autopilot--claude', running_local: 1, handed_in_today: 0, refills_today: 0 }];
  const ids = [{ id: 'abcdabcdabcdabcd', label: 'lane:autopilot--claude', in_flight: 0, window_1h: { requests: 0, output_tokens: 0 } }];
  const r = mergeGateway(board, ids, {}, new Map());
  assert.strictEqual(r.seats.length, 1);
  assert.strictEqual(r.mismatches.length, 1);
  assert.strictEqual(r.mismatches[0].seat, 'ns/buildhost-seats/autopilot--claude');
});


test('unregistered identities follow the table and do not enter seats or totals', async () => {
  const stub = await stubGateway(serveJson({ backends: [], identities: [
    { id: 'aaaaaaaa11111111', in_flight: 1, window_1h: { requests: 3, output_tokens: 30 } },
    { id: 'bbbbbbbb22222222', in_flight: 2, window_1h: { requests: 4, output_tokens: 40 } },
    { id: 'cccccccc33333333', label: 'seatA', in_flight: 1, window_1h: { requests: 2, output_tokens: 20 } },
    { id: 'aaaaaaaa99999999', in_flight: 1, window_1h: { requests: 1, output_tokens: 10 } },
  ] }));
  try {
    const dir = seed([row('only', 'seatA', { status: 'running', started_at: T(300), ended_at: null })]);
    const env = { LOCAL_GATEWAY_STATUS_URL: stub.url('/s') };
    const out = await boardAsync(['--state-dir', dir], env);
    assert.deepStrictEqual(out.seats.map((s) => s.seat), ['seatA']);
    assert.deepStrictEqual(out.unregistered, [
      { label: '未登記身分 aaaaaaaa', gw_req_1h: 4, gw_out_tok_1h: 40, gw_in_flight: 2 },
      { label: '未登記身分 bbbbbbbb', gw_req_1h: 4, gw_out_tok_1h: 40, gw_in_flight: 2 },
    ]);
    assert.strictEqual(out.total.gw_req_1h, 2);
    assert.deepStrictEqual(out.mismatches, []);
    const plain = await runAsync(['--state-dir', dir], env);
    assert.strictEqual(plain.status, 0, plain.stderr);
    assert.match(plain.stdout, /未登記身分 2 列（對照表缺列）：\n  未登記身分 aaaaaaaa  gw_req_1h 4  gw_out_tok_1h 40  gw_in_flight 2\n  未登記身分 bbbbbbbb  gw_req_1h 4  gw_out_tok_1h 40  gw_in_flight 2/);
    assert.ok(plain.stdout.indexOf('TOTAL') < plain.stdout.indexOf('未登記身分 2 列'));
    assert.strictEqual(plain.stdout.split('未登記身分 2 列')[0].includes('aaaaaaaa'), false);
  } finally { await stub.close(); }
});


test('a gateway identity without an id is unregistered', () => {
  const { mergeGateway } = require('./local-dispatch-board');
  const out = mergeGateway([], [{ in_flight: 2, window_1h: { requests: 3, output_tokens: 4 } }], {}, new Map());
  assert.deepStrictEqual(out.seats, []);
  assert.deepStrictEqual(out.mismatches, []);
  assert.deepStrictEqual(out.unregistered, [{ label: '未登記身分 (無 id)', gw_req_1h: 3, gw_out_tok_1h: 4, gw_in_flight: 2 }]);
});

// ---- the hangar local-endpoints.tsv URL source ------------------------------------------------------------
// The third URL source, after LOCAL_GATEWAY_STATUS_URL and <state>/local-gateway.json. Data rows are
// tab-separated scope/endpoint/field/value/needs/source, scope the host's short hostname or `*`, the
// endpoint name qwen_local by default with a qwen4_35b_local fallback. Fixture URLs use ..invalid (RFC 2606
// reserved) so no real host is ever contacted; the one reachable URL in the e2e test is the same 127.0.0.1
// loopback stub every other gateway test here uses.
const HOST = os.hostname().split('.')[0];
const tsvRow = (...cells) => cells.join('\t');

function writeEndpoints(name, lines) {
  const dir = mk();
  const file = path.join(dir, name);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

test('(ha) hangarGatewayUrl: comment/blank rows skipped, selected endpoint searched in both scopes before fallback, host beats * within each endpoint', () => {
  const { hangarGatewayUrl, parseEndpointRow, HANGAR_ENDPOINTS_ENV, GATEWAY_ENDPOINT_ENV } = require('./local-dispatch-board');
  // Parser contract: tabs split, cells trim (incl. a trailing \r), a too-short row is null.
  assert.deepStrictEqual(parseEndpointRow('  *\tqwen_local\tURL\thttp://gw.test.invalid:8780\t-\ttest\r'),
    { scope: '*', endpoint: 'qwen_local', field: 'URL', value: 'http://gw.test.invalid:8780' });
  assert.strictEqual(parseEndpointRow('*\tqwen_local\tURL'), null);

  // Default endpoint qwen_local: the host's own row answers, not the * row.
  const both = writeEndpoints('local-endpoints.tsv', [
    '# 開頭為註解',
    '',
    tsvRow('*', 'qwen_local', 'URL', 'http://gw-star.test.invalid:8780', '-', 'test'),
    tsvRow(HOST, 'qwen_local', 'URL', 'http://gw-host.test.invalid:8780', 'token', 'test'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: both }), 'http://gw-host.test.invalid:8780/status?format=json');

  // The PM's real case: no host row and no qwen_local row anywhere — the * qwen4_35b_local fallback answers.
  const star4 = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen4_35b_local', 'URL', 'http://gw-star4.test.invalid:8780', '-', 'test')]);
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: star4 }), 'http://gw-star4.test.invalid:8780/status?format=json');
  // The fallback name itself is not tried twice.
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: star4, [GATEWAY_ENDPOINT_ENV]: 'qwen4_35b_local' }), 'http://gw-star4.test.invalid:8780/status?format=json');

  // Selected endpoint is searched in both scopes first: a * qwen_local row beats a host qwen4_35b_local row.
  const hostShadow = writeEndpoints('local-endpoints.tsv', [
    tsvRow('*', 'qwen_local', 'URL', 'http://gw-star.test.invalid:8780', '-', 'test'),
    tsvRow(HOST, 'qwen4_35b_local', 'URL', 'http://gw-host4.test.invalid:8780', '-', 'test'),
    tsvRow('other-host', 'qwen_local', 'URL', 'http://gw-other.test.invalid:8780', '-', 'test'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: hostShadow }), 'http://gw-star.test.invalid:8780/status?format=json');

  // LOCAL_GATEWAY_ENDPOINT override picks its own row; a name with no row falls back to qwen4_35b_local.
  const star = writeEndpoints('local-endpoints.tsv', [
    tsvRow('*', 'custom', 'URL', 'http://gw-custom.test.invalid:8780', '-', 'test'),
    tsvRow('*', 'qwen4_35b_local', 'URL', 'http://gw-star4.test.invalid:8780', '-', 'test'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: star, [GATEWAY_ENDPOINT_ENV]: 'custom' }), 'http://gw-custom.test.invalid:8780/status?format=json');
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: star, [GATEWAY_ENDPOINT_ENV]: 'missing' }), 'http://gw-star4.test.invalid:8780/status?format=json');

  // Only field=URL rows with an http(s) value count; everything else is skipped until nothing answers.
  const junk = writeEndpoints('local-endpoints.tsv', [
    tsvRow('*', 'qwen_local', 'MODEL', 'qwen4-35b', '-', 'test'),
    tsvRow(HOST, 'qwen_local'),
    tsvRow('*', 'qwen_local', 'URL', 'not a url', '-', 'test'),
    tsvRow('other-host', 'qwen_local', 'URL', 'http://gw-other.test.invalid:8780', '-', 'test'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: junk }), null, 'no usable row: this source contributes no URL');
});

test('(hb) resolveGatewayUrl: env beats config beats hangar; an explicit hangar path that is missing yields no URL', () => {
  const { resolveGatewayUrl, HANGAR_ENDPOINTS_ENV } = require('./local-dispatch-board');
  const state = mk();
  const hangar = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen_local', 'URL', 'http://gw-hangar.test.invalid:8780', '-', 'test')]);
  const env = { [HANGAR_ENDPOINTS_ENV]: hangar };
  assert.deepStrictEqual(
    resolveGatewayUrl({ dirs: [state] }, { ...env, LOCAL_GATEWAY_STATUS_URL: 'http://gw-env.test.invalid:8780/status?format=json' }),
    { url: 'http://gw-env.test.invalid:8780/status?format=json', source: 'env' },
  );
  fs.writeFileSync(path.join(state, 'local-gateway.json'), JSON.stringify({ status_url: 'http://gw-cfg.test.invalid:8780/status?format=json' }));
  assert.strictEqual(resolveGatewayUrl({ dirs: [state] }, env).source, 'config', 'the state config beats the hangar inventory');
  assert.deepStrictEqual(
    resolveGatewayUrl({ dirs: [mk()] }, env),
    { url: 'http://gw-hangar.test.invalid:8780/status?format=json', source: 'hangar_endpoints' },
  );
  // An explicit HANGAR_LOCAL_ENDPOINTS pointing nowhere contributes nothing — it is not silently rerouted
  // to the $HOME defaults.
  assert.deepStrictEqual(resolveGatewayUrl({ dirs: [mk()] }, { [HANGAR_ENDPOINTS_ENV]: path.join(mk(), 'absent.tsv') }),
    { url: null, source: null });
});

test('(hc) without HANGAR_LOCAL_ENDPOINTS the $HOME defaults are tried in order: live/ then projects/, else no URL', () => {
  const { hangarGatewayUrl, HANGAR_ENDPOINTS_ENV } = require('./local-dispatch-board');
  const row = tsvRow('*', 'qwen_local', 'URL', 'http://gw-home.test.invalid:8780', '-', 'test');
  const home = mk();
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: '', HOME: home }), null, 'an empty $HOME has no inventory');
  fs.mkdirSync(path.join(home, 'live', 'hangar', 'etc'), { recursive: true });
  fs.writeFileSync(path.join(home, 'live', 'hangar', 'etc', 'local-endpoints.tsv'), row + '\n');
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: '', HOME: home }), 'http://gw-home.test.invalid:8780/status?format=json', 'live/ wins when present');
  const home2 = mk();
  fs.mkdirSync(path.join(home2, 'projects', 'hangar', 'etc'), { recursive: true });
  fs.writeFileSync(path.join(home2, 'projects', 'hangar', 'etc', 'local-endpoints.tsv'), row + '\n');
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: '', HOME: home2 }), 'http://gw-home.test.invalid:8780/status?format=json', 'projects/ is the second default');
  // A checkout under live/ AND projects/: the first default wins.
  fs.mkdirSync(path.join(home2, 'live', 'hangar', 'etc'), { recursive: true });
  fs.writeFileSync(path.join(home2, 'live', 'hangar', 'etc', 'local-endpoints.tsv'), tsvRow('*', 'qwen_local', 'URL', 'http://gw-live.test.invalid:8780', '-', 'test') + '\n');
  assert.strictEqual(hangarGatewayUrl({ [HANGAR_ENDPOINTS_ENV]: '', HOME: home2 }), 'http://gw-live.test.invalid:8780/status?format=json', 'live/ is searched before projects/');
});

test('(hd) hangar models table wins: default endpoint, LOCAL_GATEWAY_ENDPOINT override, header row located by name', () => {
  const { hangarGatewayUrl, resolveGatewayUrl, HANGAR_ENDPOINTS_ENV, GATEWAY_ENDPOINT_ENV } = require('./local-dispatch-board');
  const header = tsvRow('short', 'endpoint', 'family', 'model', 'also_models', 'url', 'transport', 'needs', 'context_max', 'compact_window', 'status', 'standin');
  const models = writeEndpoints('local-models.tsv', [
    '# hangar local models',
    header,
    tsvRow('q1', 'qwen_local', 'qwen', 'qwen4-35b', '-', 'http://models-qwen.test.invalid:8780/', 'plaintext-private', '-', '-', '-', 'open', '-'),
    tsvRow('a3b', 'qwen4_35b_local', 'qwen', 'qwen4-a3b', '-', 'http://models-35b.test.invalid:8780', 'plaintext-private', '-', '-', '-', 'open', '-'),
    tsvRow('c1', 'custom', 'qwen', 'custom-model', '-', 'http://models-custom.test.invalid:8780', 'plaintext-private', '-', '-', '-', 'open', '-'),
  ]);
  const old = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen_local', 'URL', 'http://old.test.invalid:8780', '-', 'test')]);
  const env = { HANGAR_LOCAL_MODELS: models, [HANGAR_ENDPOINTS_ENV]: old };
  assert.strictEqual(hangarGatewayUrl(env), 'http://models-qwen.test.invalid:8780/status?format=json', 'default qwen_local from models table, trailing slash stripped');
  assert.strictEqual(hangarGatewayUrl({ ...env, [GATEWAY_ENDPOINT_ENV]: 'custom' }), 'http://models-custom.test.invalid:8780/status?format=json');
  assert.strictEqual(hangarGatewayUrl({ ...env, [GATEWAY_ENDPOINT_ENV]: 'missing' }), 'http://models-35b.test.invalid:8780/status?format=json', 'fallback endpoint also from models table');
  assert.deepStrictEqual(resolveGatewayUrl({ dirs: [mk()] }, env),
    { url: 'http://models-qwen.test.invalid:8780/status?format=json', source: 'hangar_models' });
});

test('(he) missing models file falls back to the old endpoints table', () => {
  const { hangarGatewayUrl, resolveGatewayUrl, HANGAR_ENDPOINTS_ENV } = require('./local-dispatch-board');
  const old = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen_local', 'URL', 'http://old.test.invalid:8780', '-', 'test')]);
  const env = { HANGAR_LOCAL_MODELS: path.join(mk(), 'absent-local-models.tsv'), [HANGAR_ENDPOINTS_ENV]: old };
  assert.strictEqual(hangarGatewayUrl(env), 'http://old.test.invalid:8780/status?format=json');
  assert.deepStrictEqual(resolveGatewayUrl({ dirs: [mk()] }, env),
    { url: 'http://old.test.invalid:8780/status?format=json', source: 'hangar_endpoints' });
});

test('(hf) models file present but no usable row falls back to the old endpoints table', () => {
  const { hangarGatewayUrl, HANGAR_ENDPOINTS_ENV } = require('./local-dispatch-board');
  const old = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen_local', 'URL', 'http://old.test.invalid:8780', '-', 'test')]);
  // Endpoint not in the table at all.
  const onlyOther = writeEndpoints('local-models.tsv', [
    tsvRow('x1', 'some_other', 'qwen', 'm', '-', 'http://models-other.test.invalid:8780', 'plaintext-private', '-', '-', '-', 'open', '-'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ HANGAR_LOCAL_MODELS: onlyOther, [HANGAR_ENDPOINTS_ENV]: old }),
    'http://old.test.invalid:8780/status?format=json');
  // qwen_local has url '-', qwen4_35b_local is closed: neither counts.
  const unusable = writeEndpoints('local-models.tsv', [
    tsvRow('d1', 'qwen_local', 'ds', 'ds-model', '-', '-', 'plaintext-private', '-', '-', '-', 'open', '-'),
    tsvRow('a3b', 'qwen4_35b_local', 'qwen', 'qwen4-a3b', '-', 'http://models-closed.test.invalid:8780', 'plaintext-private', '-', '-', '-', 'closed', '-'),
  ]);
  assert.strictEqual(hangarGatewayUrl({ HANGAR_LOCAL_MODELS: unusable, [HANGAR_ENDPOINTS_ENV]: old }),
    'http://old.test.invalid:8780/status?format=json');
});

test('(hd) end to end: the board resolves the gateway URL from hangar local-endpoints.tsv when no env/config URL is set', async () => {
  const { HANGAR_ENDPOINTS_ENV } = require('./local-dispatch-board');
  const dir = seed();
  // Resolution alone: the reserved-domain URL is picked up (url_source names the hangar source) but cannot answer.
  const hangar = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen4_35b_local', 'URL', 'http://gw.test.invalid:8780', '-', 'test')]);
  const j = JSON.parse((await runAsync(['--state-dir', dir, '--json'], { [HANGAR_ENDPOINTS_ENV]: hangar })).stdout);
  assert.strictEqual(j.gateway.ok, false);
  assert.strictEqual(j.gateway.url_source, 'hangar_endpoints', 'the URL came from the hangar inventory, not env or state config');

  // Full read: the row's value is the loopback stub base URL and the board appends /status?format=json itself.
  const stub = await stubGateway(serveJson(GW_DOC));
  try {
    const live = writeEndpoints('local-endpoints.tsv', [tsvRow('*', 'qwen4_35b_local', 'URL', `http://127.0.0.1:${stub.port}`, '-', 'test')]);
    const out = await boardAsync(['--state-dir', dir, '--json'], { [HANGAR_ENDPOINTS_ENV]: live });
    assert.strictEqual(out.gateway.ok, true);
    assert.strictEqual(out.gateway.url_source, 'hangar_endpoints');
    assert.strictEqual(out.gateway.total_in_use, 16, 'the read is the ordinary gateway read, only the URL source differs');
  } finally {
    await stub.close();
  }
});

// ---- fleet rows carry a SHORT seat name: the merge key is the full address -------------------------------------------------
// `fleet metrics fleet` answers each published seat with its SHORT name plus separate namespace/courier fields
// ({seat, namespace, courier, ...}). The local board keys its rows by the full address namespace/courier/seat, so
// before this fix the same seat printed as TWO rows — the short-name remote row and the full-address local row
// (01MA91JM51PJ51RS3W2TGGZ36E). The fix builds the fleet row's key as namespace/courier/seat whenever all three
// fields are present; a seat already carrying `/` stays as-is, a missing field keeps the bare name. The gw_*
// merge then resolves the seat's lane:<member> identity once, so the seat's nonzero gateway counts stay on the
// single merged row (never a second row carrying 0).
const NS = 'cookys';
const COUR = 'hosta-seats';
const SEAT = 'autopilot--claude';
const ADDR = `${NS}/${COUR}/${SEAT}`;

test('(q) a short-name fleet row keys as namespace/courier/seat: same-seat local and fleet rows merge into ONE row', () => {
  const { decodeFleetRow, mergeFleet } = require('./local-dispatch-board');
  // The decode: short seat + both fields -> the full address; a seat already carrying `/` is left alone; a
  // missing namespace/courier field keeps the bare seat name.
  assert.strictEqual(
    decodeFleetRow({ seat: SEAT, namespace: NS, courier: COUR, values: { running: 3, done_today: 75, refills_today: 3 } }).seat,
    ADDR, 'all three fields present -> the full address');
  assert.strictEqual(
    decodeFleetRow({ seat: `${NS}/${COUR}/${SEAT}`, namespace: NS, courier: COUR }).seat,
    ADDR, 'a seat that already carries `/` stays as-is');
  assert.strictEqual(
    decodeFleetRow({ seat: SEAT, namespace: NS, values: { running: 3 } }).seat,
    SEAT, 'no courier field -> the bare name');
  assert.strictEqual(
    decodeFleetRow({ seat: SEAT, courier: COUR, values: { running: 3 } }).seat,
    SEAT, 'no namespace field -> the bare name');
  // The merge: the local row and the decoded fleet row land on the SAME key. Local counts win (this host just
  // counted them); the merged row keeps the full address and source "local", and no short-name row remains.
  const local = [{ seat: ADDR, running_local: 3, handed_in_today: 75, refills_today: 3 }];
  const fleetRow = decodeFleetRow({ seat: SEAT, namespace: NS, courier: COUR, values: { running: 3, done_today: 75, refills_today: 3 } });
  const merged = mergeFleet(local, [fleetRow]);
  assert.strictEqual(merged.seats.length, 1, 'one row for the seat, not two');
  assert.strictEqual(merged.seats[0].seat, ADDR, 'the merged row keeps the full address');
  assert.strictEqual(merged.seats[0].source, 'local', 'local wins on a seat present in both');
  assert.deepStrictEqual(
    { running_local: merged.seats[0].running_local, handed_in_today: merged.seats[0].handed_in_today, refills_today: merged.seats[0].refills_today },
    { running_local: 3, handed_in_today: 75, refills_today: 3 }, 'the local counts stay on the merged row');
  assert.strictEqual(merged.fleetUsed, 3, 'the fleet-used sum counts the seat once');
  assert.strictEqual(merged.total.running_local, 3, 'the TOTAL re-sums the merged seats');
});

test('(q2) end to end: same-seat fleet row + local row + gateway lane identity -> one row keeping the nonzero gw counts', async () => {
  const { gatewayIdentityId } = require('./local-dispatch-board');
  // The live `metrics fleet --json` shape: seats[] rows are {seat(short), name, values, window_s, at_ms, age_s,
  // stale, namespace, courier}. The local ledger carries the same seat by its full address, and the gateway
  // reports the seat's X-Lane identity (lane:<member>, member = the seat's last `/` segment) with nonzero 1h
  // traffic — the shape that printed 兩列 before the fix (the short row's gw_req_1h read 0).
  const bin = fakeFleet(JSON.stringify({
    name: 'seat.local_dispatch',
    seats: [{
      seat: SEAT, name: 'seat.local_dispatch',
      values: { running: 3, done_today: 75, refills_today: 3 },
      window_s: 600, at_ms: 1, age_s: 1, stale: false, namespace: NS, courier: COUR,
    }],
  }));
  const laneHash = gatewayIdentityId(`lane:${SEAT}`);
  const stub = await stubGateway(serveJson({
    backends: [{ name: 'glm-4.6', in_use: 1, state: 'up' }],
    identities: [{
      id: laneHash, label: '', in_flight: 1, queued: 0,
      window_1h: { requests: 578, output_tokens: 57800, http_429: 0 },
      window_24h: { requests: 578, output_tokens: 57800, http_429: 0 },
    }],
  }));
  try {
    const dir = seed([
      row('q2-live', ADDR, { status: 'running', started_at: T(300), ended_at: null }),
      row('q2-done-1', ADDR, { status: 'committed', started_at: T(1200), ended_at: T(1100) }),
      row('q2-done-2', ADDR, { status: 'committed', started_at: T(900), ended_at: T(800) }),
      row('q2-done-3', ADDR, { status: 'committed', started_at: T(600), ended_at: T(500) }),
    ]);
    const env = {
      LOCAL_GATEWAY_STATUS_URL: stub.url('/s'), LOCAL_GATEWAY_MAP_URL: '',
      AUTOPILOT_FLEET_BIN: bin,
    };
    const out = await boardAsync(['--state-dir', dir, '--fleet'], env);
    // ONE row for the seat: the full address, local counts, and the gateway's nonzero 1h requests — never a
    // second short-name row, and never a 0 overwriting the 578.
    assert.strictEqual(out.seats.length, 1, `one row per seat, got: ${out.seats.map((s) => s.seat).join(',')}`);
    const s = cell(out, ADDR);
    assert.ok(s, `the full-address row exists: ${out.seats.map((x) => x.seat).join(',')}`);
    assert.strictEqual(s.running_local, 1, 'the local ledger\'s own live run');
    assert.strictEqual(s.handed_in_today, 3);
    assert.strictEqual(s.refills_today, 0, 'the fixture runs are 300/300 s apart — outside the 180 s window');
    assert.strictEqual(s.source, 'local');
    assert.strictEqual(s.gw_req_1h, 578, 'the lane identity resolved onto the single merged row, not a 0 twin');
    assert.strictEqual(s.gw_out_tok_1h, 57800);
    assert.strictEqual(s.gw_in_flight, 1);
    assert.strictEqual(out.seats.some((x) => x.seat === SEAT), false, 'no short-name twin row');
    assert.strictEqual(out.seats.some((x) => x.seat === laneHash), false, 'the identity rides on the seat, not its hash');
    assert.deepStrictEqual(out.mismatches, [], 'the seat has traffic on both sides; nothing is inconsistent');
    // The totals and the fleet-used line agree with the single merged row.
    assert.strictEqual(out.total.gw_req_1h, 578);
    assert.strictEqual(out.fleet_local_used, 1, 'fleetUsed is the sum of the merged seats\' running');
    // Plain output: one row for the seat, the seat column carrying the full address, last line the fleet-used sum.
    const plain = await runAsync(['--state-dir', dir, '--fleet'], env);
    assert.strictEqual(plain.status, 0, plain.stderr);
    const lines = plain.stdout.trimEnd().split('\n');
    assert.strictEqual(lines[lines.length - 1], '本機路數 已用 1 / 92', `merged fleet sum: ${lines[lines.length - 1]}`);
    const seatLines = lines.filter((l) => l.includes(SEAT));
    assert.strictEqual(seatLines.length, 1, `exactly one seat row on screen: ${JSON.stringify(seatLines)}`);
    assert.ok(seatLines[0].startsWith(ADDR), `the row carries the full address: ${seatLines[0]}`);
    assert.ok(seatLines[0].includes('578'), `the nonzero gateway count prints: ${seatLines[0]}`);
  } finally {
    await stub.close();
  }
});
