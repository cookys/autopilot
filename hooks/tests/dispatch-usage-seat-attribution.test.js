#!/usr/bin/env node
'use strict';
// dispatch-usage seat attribution (01M9DWW1Q36JCQ6TQKVRPDHSE2): the dispatch_usage/1 row a dispatch-model-guard
// Agent/Task allow writes must carry the seat even without FLEET_ADDRESS/FLEET_MEMBER env — the per-session
// identity cache (fleet-identity-cache file format, read only, sandboxed via XDG_RUNTIME_DIR) answers it — and
// host/os_user are stamped so usage-count seatOf never collapses to (unknown). usage-daily-report labels the
// pre-fix rows that carry no attribution at all as (舊紀錄未歸戶).
// node:test, sandbox HOME + temp state dir, no network, no fleet CLI.
process.env.AUTOPILOT_GATE_ASSUME_BLOCK = '1';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const GUARD = path.resolve(__dirname, '..', 'dispatch-model-guard.js');
const REPORT = path.resolve(__dirname, '..', '..', 'scripts', 'usage-daily-report.js');
const SESSION = 'sess-seat-attribution-0001';
const ADDRESS = 'acme/courier1/claude-x';

// Run the guard as a child process with a sandbox env: fresh HOME, XDG_RUNTIME_DIR (identity cache lives under
// <XDG_RUNTIME_DIR>/autopilot/fleet-identity-cache — fleet-hub-breaker.js stateBase), AUTOPILOT_STATE_DIR for the
// usage ledger. Same spawn style as dispatch-model-guard.test.js. The caller owns `home` (it may seed the identity
// cache there before calling) and removes it.
function sandboxHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'duse-home-'));
}

function runGuard(home, hook = GUARD, event = 'PreToolUse') {
  // No courier call: a fleet stub that always fails, so an identity-cache miss stays a miss.
  const stub = path.join(home, 'fleet-stub');
  fs.writeFileSync(stub, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const e = {
    FLEET_BIN: stub,
    AUTOPILOT_FLEET_BIN: stub,
    PATH: process.env.PATH,
    HOME: home,
    XDG_RUNTIME_DIR: path.join(home, 'rt'),
    AUTOPILOT_STATE_DIR: path.join(home, 'state'),
    AUTOPILOT_GATE_MODE_CLAUDE_WORKER_AGENT_BLOCK: 'off',
  };
  for (const k of ['FLEET_ADDRESS', 'FLEET_MEMBER', 'AUTOPILOT_FLEET_ADDRESS', 'FLEET_SEAT']) delete e[k];
  const input = {
    tool_name: 'Agent', session_id: SESSION, cwd: home,
    tool_input: { subagent_type: 'general-purpose', prompt: 'Engine: sonnet\nDo work.' },
    hook_event_name: event, tool_use_id: 'toolu_close_1', tool_response: { status: 'completed' },
  };
  const r = spawnSync('node', [hook], { input: JSON.stringify(input), env: e, encoding: 'utf8', timeout: 60000 });
  return r;
}

// The one dispatch_usage row the guard wrote, or null.
function usageRow(stateDir) {
  let names;
  try { names = fs.readdirSync(stateDir).filter((n) => /^dispatch-usage-\d{6}\.jsonl$/.test(n)); } catch (_) { return null; }
  for (const n of names.sort().reverse()) {
    const lines = fs.readFileSync(path.join(stateDir, n), 'utf8').split('\n').filter((l) => l.trim());
    for (const line of lines) {
      try {
        const r = JSON.parse(line);
        if (r && r.schema === 'dispatch_usage/1') return r;
      } catch (_) { /* torn */ }
    }
  }
  return null;
}

// Write one identity-cache entry in fleet-identity-cache's own file format: sha256(sid \u0001 uid).slice(0,32).json
// holding {at, sid, fleet_address, address}, under <stateBase>/fleet-identity-cache. The entry is bound to the
// FLEET_ADDRESS the process had when written ("" here), which the read side re-checks.
function seedIdentityCache(stateBaseDir, sid, address) {
  const dir = path.join(stateBaseDir, 'fleet-identity-cache');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.createHash('sha256').update([sid, String(process.getuid ? process.getuid() : 'u')].join('\u0001')).digest('hex').slice(0, 32);
  fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ at: Date.now(), sid, fleet_address: '', address }), { mode: 0o600 });
}

test('(a) no fleet env, identity cache has the session: row carries seat and host', (t) => {
  // Seed the cache under the sandbox's XDG_RUNTIME_DIR first, then run the guard once with no fleet env.
  const home = sandboxHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  seedIdentityCache(path.join(home, 'rt', 'autopilot'), SESSION, ADDRESS);
  const r = runGuard(home);
  assert.strictEqual(r.status, 0, r.stderr);
  const row = usageRow(path.join(home, 'state'));
  assert.ok(row, 'no dispatch_usage row written');
  assert.strictEqual(row.seat, ADDRESS);
  assert.ok(row.host && row.host.length > 0, `host empty: ${JSON.stringify(row.host)}`);
  assert.ok(row.os_user && row.os_user.length > 0, `os_user empty: ${JSON.stringify(row.os_user)}`);
});

test('(b) negative control: no fleet env and no cache entry: seat is null but host is still set', (t) => {
  // No identity-cache entry seeded: usage-count seatOf falls back to host:<名>, never (unknown).
  const home = sandboxHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const r = runGuard(home);
  assert.strictEqual(r.status, 0, r.stderr);
  const row = usageRow(path.join(home, 'state'));
  assert.ok(row, 'no dispatch_usage row written');
  assert.strictEqual(row.seat, null);
  assert.ok(row.host && row.host.length > 0, `host empty: ${JSON.stringify(row.host)}`);
  assert.strictEqual(row.requester.session_id, SESSION);
});

test('(c) usage-daily-report labels an all-attribution-empty legacy row (舊紀錄未歸戶), not (unknown)', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duse-rpt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  fs.mkdirSync(state, { recursive: true });
  const now = Date.now();
  const ym = `${new Date(now).getUTCFullYear()}${String(new Date(now).getUTCMonth() + 1).padStart(2, '0')}`;
  // A pre-fix dispatch row: no seat, no requester.member, no courier, no host — every attribution field empty.
  const legacy = {
    schema: 'dispatch_usage/1', run_id: 'legacy-run-1', role: 'other', subagent_type: 'general-purpose',
    runner: 'claude-native', model: 'sonnet', status: 'done', started_at: Math.floor(now / 1000) - 60, ended_at: Math.floor(now / 1000),
    seat: null, courier: null, os_user: null, host: null, requester: { member: null, session_id: null, lane: null },
    usage: { input_tokens: null, output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null }, usage_source: 'none',
  };
  fs.writeFileSync(path.join(state, `dispatch-usage-${ym}.jsonl`), `${JSON.stringify(legacy)}\n`);
  const r = spawnSync('node', [REPORT, '--dir', state], {
    env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, 'xdg-state'), USAGE_REPORT_NOW: String(now) },
    encoding: 'utf8', timeout: 60000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('(舊紀錄未歸戶)'), `legacy label missing:\n${r.stdout}`);
  assert.ok(!r.stdout.includes('(unknown)'), `(unknown) leaked:\n${r.stdout}`);
});
test('(d) close row (agent-usage-close.js) carries the cache seat, host and os_user too', (t) => {
  const home = sandboxHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  seedIdentityCache(path.join(home, 'rt', 'autopilot'), SESSION, ADDRESS);
  const r = runGuard(home, path.join(__dirname, '..', 'agent-usage-close.js'), 'PostToolUse');
  assert.strictEqual(r.status, 0, r.stderr);
  const row = usageRow(path.join(home, 'state'));
  assert.ok(row, 'no closing dispatch_usage row written');
  assert.strictEqual(row.seat, ADDRESS);
  assert.ok(row.host && row.host.length > 0, `host empty: ${JSON.stringify(row.host)}`);
  assert.ok(row.os_user && row.os_user.length > 0, `os_user empty: ${JSON.stringify(row.os_user)}`);
});
