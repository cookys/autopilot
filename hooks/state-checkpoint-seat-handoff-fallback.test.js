'use strict';

require('../scripts/lib/test-git-env');
/**
 * Seat-handoff writes when the seat cannot be resolved (Fleet-Task 01MA7D5RH9MZN9HA8NSZ238XRC).
 *
 * Live symptom (ctl, pm--claude): `fleet whoami --session` answers `session_unknown` (exit 2), the handoff store
 * gets nothing for days. The PreCompact writer (hooks/state-checkpoint.js writeSeatHandoff) must therefore
 *   1. fall back to the env seat names the repo already honours (FLEET_SEAT / FLEET_MEMBER, same chain as
 *      hooks/redo-on-reject.js and scripts/lib/event-attribution.js) BEFORE the whoami, and
 *   2. when even the fallback is empty, write the handoff into an IDENTIFIABLE fallback seat dir under the
 *      handoff root (not a member dir that would masquerade as a real seat) and say the reason on stderr —
 *      never drop the write silently.
 * A fake fleet shim (never the real fleet) answers `whoami --session <sid>` with session_unknown exit 2; its
 * other commands call the real binary through the absolute path FLEET_REAL_BIN. Sandbox HOME / handoff root /
 * live dir only; nothing touches a live store.
 * Run: node --test hooks/state-checkpoint-seat-handoff-fallback.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const store = require('../scripts/lib/handoff-store.js');

const CHECKPOINT = path.join(__dirname, 'state-checkpoint.js');
const SEAT = 'sbx--claude';
const ADDR = `ns/crt/${SEAT}`;
const WHOAMI_LOG = 'whoami-calls.log';

function sandbox(seatEnv) {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seatck-fb-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  // The shim: `fleet whoami --session <sid>` always answers session_unknown exit 2 (the ctl symptom); every
  // other command is delegated to the real fleet binary by absolute path (FLEET_REAL_BIN), so the handoff
  // writer's own `fleet tasks` / resume reads behave normally.
  const realBin = process.env.FLEET_REAL_BIN || '/usr/bin/true';
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/sh
if [ "$1" = whoami ]; then echo "$*" >> ${JSON.stringify(path.join(home, WHOAMI_LOG))}; echo "session_unknown: $3" >&2; exit 2; fi
exec ${JSON.stringify(realBin)} "$@"
`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home,
    AUTOPILOT_HANDOFF_ROOT: path.join(home, 'handoff'),
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS: '1000',
    FLEET_BIN: path.join(bin, 'fleet'), FLEET_REAL_BIN: realBin,
  };
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { recursive: true, mode: 0o700 });
  Object.assign(env, seatEnv || {});
  return { home, env, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function runPrecompact(sb, extra) {
  return spawnSync(process.execPath, [CHECKPOINT], {
    env: sb.env, cwd: sb.home, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sbx-1', cwd: sb.home, trigger: 'auto', ...extra }),
  });
}

function latestIn(seat, env) {
  return store.readPointer(store.seatDir(seat, env), 'LATEST');
}

test('FLEET_SEAT alone (whoami says session_unknown) still writes the seat handoff', () => {
  const sb = sandbox({ FLEET_SEAT: SEAT });
  try {
    const r = runPrecompact(sb);
    assert.strictEqual(r.status, 0, r.stderr);
    const latest = latestIn(SEAT, sb.env);
    assert.match(latest, /^000001-.*-precompact\.md$/);
    assert.match(fs.readFileSync(path.join(store.seatDir(SEAT, sb.env), latest), 'utf8'), /## 機械段/);
    assert.ok(!/seat handoff not written/.test(r.stderr), `no stderr line on the recovered path: ${r.stderr}`);
    assert.ok(!fs.existsSync(store.seatDir('unknown-seat', sb.env)), 'the fallback dir is not created');
  } finally { sb.cleanup(); }
});

test('a full FLEET_SEAT address and FLEET_MEMBER are honoured the same way', () => {
  for (const seatEnv of [{ FLEET_SEAT: `ns/crt/${SEAT}` }, { FLEET_MEMBER: SEAT }]) {
    const sb = sandbox(seatEnv);
    try {
      const r = runPrecompact(sb);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.match(latestIn(SEAT, sb.env), /^000001-.*-precompact\.md$/);
    } finally { sb.cleanup(); }
  }
});

test('negative control: no seat name and whoami session_unknown still writes a fallback handoff + one stderr reason', () => {
  const sb = sandbox({});
  try {
    const r = runPrecompact(sb);
    assert.strictEqual(r.status, 0, r.stderr);
    // Identifiable fallback: a dir that is not a member name (no seat could masquerade as a real seat).
    const latest = latestIn('unknown-seat', sb.env);
    assert.match(latest, /^000001-.*-precompact\.md$/);
    const text = fs.readFileSync(path.join(store.seatDir('unknown-seat', sb.env), latest), 'utf8');
    assert.match(text, /## 機械段/);
    // One stderr line, carrying the whoami failure verbatim (the ctl original).
    const lines = r.stderr.split('\n').map((l) => l.trim()).filter((l) => l.includes('seat handoff'));
    assert.strictEqual(lines.length, 1, `expected one seat-handoff stderr line, got: ${r.stderr}`);
    assert.match(lines[0], /session_unknown/);
    // The whoami really was tried (the fallback env names come first, so it is consulted, not skipped).
    // The shim logs argv verbatim; `fleet whoami --session <sid>` appears as `whoami --session sbx-1`.
    const log = fs.readFileSync(path.join(sb.home, WHOAMI_LOG), 'utf8');
    assert.match(log, /^whoami --session sbx-1$/m);
    // Nothing was written under a real member dir.
    assert.strictEqual(latestIn(SEAT, sb.env), null);
  } finally { sb.cleanup(); }
});

test('a real address env beats everything: no whoami call, no fallback dir (normal path unchanged)', () => {
  const sb = sandbox({ FLEET_ADDRESS: ADDR, FLEET_SEAT: SEAT });
  try {
    const r = runPrecompact(sb);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(latestIn(SEAT, sb.env), /^000001-.*-precompact\.md$/);
    assert.ok(!fs.existsSync(store.seatDir('unknown-seat', sb.env)));
    assert.ok(!fs.existsSync(path.join(sb.home, WHOAMI_LOG)), 'the env address is answered without whoami');
    assert.ok(!/seat handoff not written/.test(r.stderr), r.stderr);
  } finally { sb.cleanup(); }
});

test('whoami child env receives FLEET_COURIER_SOCKET when the parent has it', () => {
  // Courier socket off the default path: `fleet whoami` needs FLEET_COURIER_SOCKET in the child env.
  // fleetHookEnv() is the only env the PreCompact whoami spawn sees, so the stub records that value.
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'seatck-sock-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const sockLog = path.join(home, 'whoami-courier-socket.log');
  const sock = path.join(home, 'courier.sock');
  fs.writeFileSync(path.join(bin, 'fleet'), `#!/bin/sh
if [ "$1" = whoami ]; then
  printf '%s\\n' "\${FLEET_COURIER_SOCKET-UNSET}" >> ${JSON.stringify(sockLog)}
  if [ -z "\${FLEET_COURIER_SOCKET:-}" ]; then echo "session_unknown: missing courier socket" >&2; exit 2; fi
  echo ${JSON.stringify(ADDR)}
  exit 0
fi
if [ "$1" = recent ]; then echo '{"member":"${SEAT}","messages":[]}'; exit 0; fi
exit 0
`, { mode: 0o755 });
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home,
    AUTOPILOT_HANDOFF_ROOT: path.join(home, 'handoff'),
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS: '1000',
    AUTOPILOT_IDENTITY_CACHE: '0',
    FLEET_BIN: path.join(bin, 'fleet'),
    FLEET_COURIER_SOCKET: sock,
    CLAUDE_CODE_SESSION_ID: 'sbx-sock-1',
  };
  fs.mkdirSync(env.AUTOPILOT_LIVE_DIR, { recursive: true, mode: 0o700 });
  try {
    const r = spawnSync(process.execPath, [CHECKPOINT], {
      env, cwd: home, encoding: 'utf8', timeout: 60000,
      input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: 'sbx-sock-1', cwd: home, trigger: 'auto' }),
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(sockLog), `whoami stub never ran: ${r.stderr}`);
    const dumps = fs.readFileSync(sockLog, 'utf8').trim().split('\n');
    assert.ok(dumps.length >= 1, 'expected at least one whoami env dump');
    assert.strictEqual(dumps[0], sock, `first whoami child env FLEET_COURIER_SOCKET: ${dumps[0]}`);
    assert.match(latestIn(SEAT, env), /^000001-.*-precompact\.md$/);
    assert.ok(!fs.existsSync(store.seatDir('unknown-seat', env)), 'resolved seat must not fall back to unknown-seat');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
