'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { logDecision, recordStat } = require('../_shared/hook-log');
const HOOKS = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-log-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function run(hook, payload, logFile, home = fs.mkdtempSync(path.join(tmp, 'home-'))) {
  const env = { ...process.env, HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live') };
  delete env.AUTOPILOT_SESSION_ID;
  delete env.XDG_STATE_HOME;
  if (logFile) env.AUTOPILOT_HOOK_LOG = logFile; else delete env.AUTOPILOT_HOOK_LOG;
  return spawnSync('node', [path.join(HOOKS, hook)], { input: JSON.stringify(payload), env, encoding: 'utf8' });
}
// Blocking vehicle for the log infra: a ~/.claude read request still denies
// after the work-order send/reply rules were deleted (2026-12-19).
const claudeHomeRequest = { tool_name: 'mcp__fleet__send', tool_input: { to: 'a/b/c', content: '請讀 ~/.claude/settings.json' } };
const fact = { tool_name: 'mcp__fleet__send', tool_input: { to: 'a/b/c', content: 'fyi 純資訊', fyi: true } };
const lines = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('logDecision writes one line with hook, rule, decision, intercepted, at', () => {
  const f = path.join(tmp, 'a.jsonl');
  logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'warn', intercepted: false }, { path: f });
  const [row] = lines(f);
  assert.deepStrictEqual(Object.keys(row).sort(), ['at', 'decision', 'hook', 'intercepted', 'rule']);
  assert.strictEqual(row.intercepted, false);
  assert.ok(!Number.isNaN(Date.parse(row.at)));
});

test('rejects unregistered hook and bad decision', () => {
  const f = path.join(tmp, 'b.jsonl');
  assert.throws(() => logDecision({ hook: 'nope', rule: 'r', decision: 'allow', intercepted: false }, { path: f }), /not registered/);
  assert.throws(() => logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'maybe', intercepted: false }, { path: f }), /decision/);
});

test('outcome is written when valid, omitted when absent, and a bad value fails loudly', () => {
  const f = path.join(tmp, 'outcome.jsonl');
  logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'warn', intercepted: false, outcome: 'warn' }, { path: f });
  logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'allow', intercepted: false }, { path: f });
  logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'allow', intercepted: false, outcome: '' }, { path: f });
  const rows = lines(f);
  assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['at', 'decision', 'hook', 'intercepted', 'outcome', 'rule']);
  assert.strictEqual(rows[0].outcome, 'warn');
  assert.ok(!('outcome' in rows[1]), 'absent outcome keeps the base key shape');
  assert.ok(!('outcome' in rows[2]), 'empty outcome is omitted, not a row with an empty field');
  // Negative control: a value outside the vocabulary must throw, never silently vanish.
  assert.throws(() => logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'block', intercepted: true, outcome: 'maybe' }, { path: f }), /outcome/);
});

test('negative control: unwritable path makes logDecision throw', () => {
  assert.throws(() => logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'allow', intercepted: false },
    { path: path.join(tmp, 'no-such-dir', 'x.jsonl') }));
});

test('fleet-send-work-order-guard logs block with intercepted=true', () => {
  const f = path.join(tmp, 'fleet.jsonl');
  const r = run('fleet-send-work-order-guard.js', claudeHomeRequest, f);
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /deny/);
  const [row] = lines(f);
  assert.strictEqual(row.hook, 'fleet-send-work-order-guard');
  assert.strictEqual(row.rule, 'claude-home-path');
  assert.strictEqual(row.decision, 'block');
  assert.strictEqual(row.intercepted, true);
});

test('fleet-send-work-order-guard logs allow with intercepted=false', () => {
  const f = path.join(tmp, 'fleet-allow.jsonl');
  const r = run('fleet-send-work-order-guard.js', fact, f);
  assert.strictEqual(r.status, 0);
  const [row] = lines(f);
  assert.strictEqual(row.decision, 'allow');
  assert.strictEqual(row.intercepted, false);
});

test('fleet guard exits non-zero when the log path is unwritable (never silent)', () => {
  const r = run('fleet-send-work-order-guard.js', claudeHomeRequest, path.join(tmp, 'missing', 'x.jsonl'));
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /hook-log: cannot record/);
});

test('default-on: no env at all appends one line under the sandbox HOME state dir', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-default-'));
  const file = path.join(home, '.local', 'state', 'autopilot', 'hook-log.jsonl');
  assert.ok(!fs.existsSync(file));
  const r = run('fleet-send-work-order-guard.js', claudeHomeRequest, null, home);
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /deny/);
  assert.strictEqual(lines(file).length, 1);
  run('fleet-send-work-order-guard.js', fact, null, home);
  assert.strictEqual(lines(file).length, 2);
});

test('default path honours XDG_STATE_HOME', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-xdg-'));
  const xdg = path.join(home, 'xdg');
  const r = spawnSync('node', [path.join(HOOKS, 'fleet-send-work-order-guard.js')], {
    input: JSON.stringify(fact), encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_STATE_HOME: xdg, AUTOPILOT_HOOK_LOG: '' },
  });
  assert.strictEqual(r.status, 0);
  assert.strictEqual(lines(path.join(xdg, 'autopilot', 'hook-log.jsonl')).length, 1);
});

test('AUTOPILOT_HOOK_LOG=off writes nothing', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-off-'));
  const r = run('fleet-send-work-order-guard.js', claudeHomeRequest, 'off', home);
  assert.strictEqual(r.status, 0);
  assert.ok(!fs.existsSync(path.join(home, '.local', 'state', 'autopilot', 'hook-log.jsonl'))); // guard-stats may still create .local
});

test('negative control: default path that cannot be created exits non-zero', () => {
  const home = fs.mkdtempSync(path.join(tmp, 'home-ro-'));
  fs.writeFileSync(path.join(home, '.local'), 'a file, so .local/state cannot be created');
  const r = run('fleet-send-work-order-guard.js', claudeHomeRequest, null, home);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /hook-log: cannot record/);
});

test('depth0 gate logs decisions, and fails loudly on unwritable path', () => {
  const payload = { tool_name: 'Bash', tool_input: { command: 'while true; do :; done' } };
  const f = path.join(tmp, 'd0.jsonl');
  const r = run('depth0-delegate-gate.js', payload, f);
  assert.strictEqual(r.status, 0);
  const rows = lines(f);
  assert.ok(rows.length >= 1);
  assert.ok(rows.every((x) => x.hook === 'depth0-delegate-gate' && ['warn', 'block', 'allow'].includes(x.decision)));
  // Ticket 01M9SR08N7NMYB1CH2H962ZBD8: every depth0 row carries an outcome in the tally vocabulary.
  const OUTCOMES = new Set(['hit', 'warn', 'block', 'override', 'appeal']);
  assert.ok(rows.every((x) => OUTCOMES.has(x.outcome)), `rows without outcome: ${JSON.stringify(rows)}`);
  const bad = run('depth0-delegate-gate.js', payload, path.join(tmp, 'missing', 'x.jsonl'));
  assert.notStrictEqual(bad.status, 0);
});

test('tool and recipient are logged for a fleet send; absent or non-string values are omitted', () => {
  const f = path.join(tmp, 'fields.jsonl');
  run('fleet-send-work-order-guard.js', claudeHomeRequest, f);
  run('fleet-send-work-order-guard.js', fact, f);
  for (const row of lines(f)) {
    assert.strictEqual(row.tool, 'mcp__fleet__send');
    assert.strictEqual(row.recipient, 'a/b/c');
    assert.ok(!JSON.stringify(row).includes('純資訊'), 'message content is never logged');
  }
  const g = path.join(tmp, 'fields-omit.jsonl');
  logDecision({ hook: 'depth0-delegate-gate', rule: 'r', decision: 'warn', intercepted: false, tool: 7, recipient: '' }, { path: g });
  assert.deepStrictEqual(Object.keys(lines(g)[0]).sort(), ['at', 'decision', 'hook', 'intercepted', 'rule']);
});

test('hook-log.jsonl and guard-stats.jsonl automatically include session, tool, and content-free stable digest', () => {
  const sentinel = 'CANARY_RAW_SECRET_PAYLOAD_XYZZY_42';
  const payloadA = {
    session_id: 'sess-fields-001',
    tool_name: 'mcp__fleet__send',
    tool_input: {
      z_meta: { b: 2, a: [1, { d: sentinel, c: true }] },
      to: 'a/b/c',
      content: `fyi 純資訊 ${sentinel}`,
      fyi: true,
    },
  };
  const payloadB = {
    session_id: 'sess-fields-001',
    tool_name: 'mcp__fleet__send',
    tool_input: {
      fyi: true,
      content: `fyi 純資訊 ${sentinel}`,
      to: 'a/b/c',
      z_meta: { a: [1, { c: true, d: sentinel }], b: 2 },
    },
  };

  const logFile = path.join(tmp, 'three-fields-log.jsonl');
  const statsFile = path.join(tmp, 'three-fields-stats.jsonl');
  const home = fs.mkdtempSync(path.join(tmp, 'home-three-'));
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_HOOK_LOG: logFile,
    AUTOPILOT_GUARD_STATS: statsFile,
  };
  delete env.AUTOPILOT_SESSION_ID;
  delete env.XDG_STATE_HOME;

  const rA = spawnSync('node', [path.join(HOOKS, 'fleet-send-work-order-guard.js')], { input: JSON.stringify(payloadA), env, encoding: 'utf8' });
  const rB = spawnSync('node', [path.join(HOOKS, 'fleet-send-work-order-guard.js')], { input: JSON.stringify(payloadB), env, encoding: 'utf8' });
  assert.strictEqual(rA.status, 0, rA.stderr);
  assert.strictEqual(rB.status, 0, rB.stderr);

  const logRaw = fs.readFileSync(logFile, 'utf8');
  const statsRaw = fs.readFileSync(statsFile, 'utf8');
  assert.ok(!logRaw.includes(sentinel), 'hook-log.jsonl must never contain raw tool_input text');
  assert.ok(!statsRaw.includes(sentinel), 'guard-stats.jsonl must never contain raw tool_input text');

  const logRows = lines(logFile);
  const statsRows = lines(statsFile);
  assert.strictEqual(logRows.length, 2);
  assert.strictEqual(statsRows.length, 2);

  for (const row of [...logRows, ...statsRows]) {
    assert.strictEqual(row.session, 'sess-fields-001');
    assert.strictEqual(row.tool, 'mcp__fleet__send');
    assert.ok(row.digest && typeof row.digest === 'object', 'digest object present');
    assert.deepStrictEqual(Object.keys(row.digest).sort(), ['len', 'sha16']);
    assert.match(row.digest.sha16, /^[0-9a-f]{16}$/);
    assert.ok(Number.isSafeInteger(row.digest.len) && row.digest.len > 0);
  }
  // Stable JSON serialization: reordered keys yield identical sha16 and len across both logs
  assert.deepStrictEqual(logRows[0].digest, logRows[1].digest);
  assert.deepStrictEqual(statsRows[0].digest, statsRows[1].digest);
  assert.deepStrictEqual(logRows[0].digest, statsRows[0].digest);
});

test('armStats-only guard (pii-read-guard) automatically records session, tool, digest without member edits', () => {
  const sentinel = 'PII_CANARY_PATH_MARKER_778899';
  const statsFile = path.join(tmp, 'arm-only-stats.jsonl');
  const home = fs.mkdtempSync(path.join(tmp, 'home-arm-only-'));
  const env = {
    ...process.env,
    HOME: home,
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_GUARD_STATS: statsFile,
  };
  delete env.XDG_STATE_HOME;
  const payload = {
    hook_event_name: 'PreToolUse',
    session_id: 'sess-arm-only',
    tool_name: 'Read',
    tool_input: { file_path: path.join(home, `${sentinel}.txt`) },
  };
  const r = spawnSync('node', [path.join(HOOKS, 'pii-read-guard.js')], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const raw = fs.readFileSync(statsFile, 'utf8');
  assert.ok(!raw.includes(sentinel), 'guard-stats.jsonl must never leak file_path text');
  const [row] = lines(statsFile);
  assert.strictEqual(row.hook, 'pii-read-guard');
  assert.strictEqual(row.session, 'sess-arm-only');
  assert.strictEqual(row.tool, 'Read');
  assert.deepStrictEqual(Object.keys(row.digest).sort(), ['len', 'sha16']);
  assert.match(row.digest.sha16, /^[0-9a-f]{16}$/);
  assert.ok(row.digest.len > 0);
});

test('negative control: malformed or extra-key digest never leaks content in logDecision', () => {
  const f = path.join(tmp, 'digest-sanitize.jsonl');
  logDecision({
    hook: 'depth0-delegate-gate',
    rule: 'r',
    decision: 'allow',
    intercepted: false,
    session: 's-neg',
    tool: 'Bash',
    digest: { sha16: '0123456789abcdef', len: 12, raw: 'SHOULD_NOT_APPEAR' },
  }, { path: f });
  logDecision({
    hook: 'depth0-delegate-gate',
    rule: 'r',
    decision: 'allow',
    intercepted: false,
    digest: { sha16: 'not-a-hex-digest!', len: 12 },
  }, { path: f });
  const raw = fs.readFileSync(f, 'utf8');
  assert.ok(!raw.includes('SHOULD_NOT_APPEAR'));
  const rows = lines(f);
  assert.deepStrictEqual(rows[0].digest, { sha16: '0123456789abcdef', len: 12 });
  assert.strictEqual(rows[1].digest, undefined);
});

test('recordStat rotates guard-stats.jsonl to .1 when size exceeds AUTOPILOT_GUARD_STATS_MAX_BYTES', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'rotate-'));
  const file = path.join(dir, 'guard-stats.jsonl');
  const oldContent = `${'x'.repeat(199)}\n`;
  assert.strictEqual(Buffer.byteLength(oldContent, 'utf8'), 200);
  fs.writeFileSync(file, oldContent);

  recordStat('depth0-delegate-gate', 'allow', 0.01, {
    AUTOPILOT_GUARD_STATS: file,
    AUTOPILOT_GUARD_STATS_MAX_BYTES: '100',
  });

  assert.strictEqual(fs.readFileSync(`${file}.1`, 'utf8'), oldContent);
  const fresh = fs.readFileSync(file, 'utf8');
  assert.ok(fresh.length > 0 && fresh.length < 200, `expected fresh small file, got ${fresh.length} bytes`);
  const parsed = JSON.parse(fresh.trim());
  assert.strictEqual(parsed.hook, 'depth0-delegate-gate');
  assert.strictEqual(parsed.result, 'allow');
});
