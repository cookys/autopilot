'use strict';
require('../hooks/tests/isolate-self.js');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, 'engine-quota.js');

function sandboxHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eq-home-'));
}

function run(args, extraEnv) {
  const home = sandboxHome();
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      AUTOPILOT_FLEET_QUOTA_JSON_FILE: '',
      AUTOPILOT_FLEET_QUOTA_CMD: '',
      ...extraEnv,
    },
    timeout: 20000,
  });
}

function writeManifest(dir, name, obj) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
}

test('running counts only live implementer processes; GONE is excluded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-ledger-'));
  const dead = spawnSync('bash', ['-c', 'sleep 30 & echo $!; kill $! ; wait $! 2>/dev/null || true'], { encoding: 'utf8' });
  const deadPid = Number(String(dead.stdout).trim().split('\n').pop());
  assert.ok(deadPid > 0);
  try { process.kill(deadPid, 0); assert.fail('dead pid still alive'); } catch { /* expected */ }

  writeManifest(dir, 'glm-live.manifest.json', {
    role: 'implementer', runner: 'local', endpoint: 'glm_local', pid: process.pid,
  });
  writeManifest(dir, 'glm-gone-ended.manifest.json', {
    role: 'implementer', runner: 'local', endpoint: 'glm_local', pid: process.pid, ended_at: '2026-12-09T00:00:00Z',
  });
  writeManifest(dir, 'glm-dead-pid.manifest.json', {
    role: 'implementer', runner: 'local', endpoint: 'glm_local', pid: deadPid,
  });
  writeManifest(dir, 'qwen-live.manifest.json', {
    role: 'implementer', runner: 'local', endpoint: 'qwen27b_local', pid: process.pid,
  });
  writeManifest(dir, 'qwen-other-endpoint.manifest.json', {
    role: 'implementer', runner: 'local', endpoint: 'qwen_local', pid: process.pid,
  });
  writeManifest(dir, 'reviewer.manifest.json', {
    role: 'reviewer', runner: 'local', endpoint: 'glm_local', pid: process.pid,
  });
  writeManifest(dir, 'unknown.manifest.json', {
    role: 'implementer', runner: 'grok',
  });
  writeManifest(dir, 'grok-live.manifest.json', {
    role: 'implementer', runner: 'grok', pid: process.pid,
  });
  writeManifest(dir, 'kimi-gone.manifest.json', {
    role: 'implementer', runner: 'kimi', pid: deadPid,
  });
  writeManifest(dir, 'pi-live.manifest.json', {
    role: 'implementer', runner: 'pi', pid: process.pid,
  });

  const fleet = path.join(dir, 'fleet.json');
  fs.writeFileSync(fleet, JSON.stringify({
    grok: { used_7d: 11, used_5h: 2, reset_at: '2026-12-10T00:00:00Z' },
    kimi: { used_7d: 4, used_5h: null, reset_at: null },
  }));

  const r = run(['--json', '--dir', dir, '--fleet-json', fleet]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const by = Object.fromEntries(rows.map((row) => [row.engine, row]));
  assert.equal(by.glm_local.running, 1);
  assert.equal(by.qwen_local.running, 2);
  assert.equal(by.qwen27b_local, undefined);
  assert.equal(by.glm_local.cap, 14);
  assert.equal(by.qwen_local.cap, 14);
  assert.match(by.glm_local.note, /01M9D5B5/);
  assert.equal(by.grok.running, 1);
  assert.equal(by.grok.used_7d, 11);
  assert.equal(by.grok.used_5h, 2);
  assert.equal(by.grok.reset_at, '2026-12-10T00:00:00Z');
  assert.equal(by.kimi.running, 0);
  assert.equal(by.kimi.used_5h, null);
  assert.equal(by.minimax.running, 1);
  assert.equal(by.minimax.used_7d, null);
  assert.equal(by.minimax.used_5h, null);
  assert.equal(by.minimax.reset_at, null);
  assert.equal(by.minimax.cap, null);
  assert.equal(by.minimax.note, 'no quota source (fleet has none)');
});

test('live fleet seats --quota --json: seven_day_pct, window resets_at_ms, five_hour_na', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-live-'));
  const fleet = path.join(dir, 'fleet.json');
  const resetsAtMs = 1796874138000;
  fs.writeFileSync(fleet, JSON.stringify({
    grok: {
      five_hour_pct: 10,
      seven_day_pct: 82,
      five_hour_na: true,
      windows: [{ used_pct: 82, resets_at_ms: resetsAtMs }],
    },
  }));
  const r = run(['--json', '--dir', dir, '--fleet-json', fleet]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const grok = rows.find((row) => row.engine === 'grok');
  assert.equal(grok.used_7d, 82);
  assert.equal(grok.used_5h, null);
  assert.equal(grok.reset_at, new Date(resetsAtMs).toISOString());
});

test('explicit null seven_day_pct and reset_at fall back to the 7d window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-null-'));
  const fleet = path.join(dir, 'fleet.json');
  const resetsAtMs = 1796874138000;
  fs.writeFileSync(fleet, JSON.stringify({
    grok: {
      used_7d: null,
      seven_day_pct: null,
      used_5h: null,
      five_hour_pct: 6,
      reset_at: null,
      windows: [
        { name: null, kind: null, window: '', used_pct: 10, resets_at_ms: resetsAtMs - 1000 },
        { name: null, kind: null, window: null, used_pct: 44, resets_at_ms: resetsAtMs },
      ],
    },
    kimi: {
      used_7d: 0,
      seven_day_pct: null,
      reset_at: null,
      windows: [{ used_pct: 90, resets_at_ms: resetsAtMs }],
    },
  }));
  const r = run(['--json', '--dir', dir, '--fleet-json', fleet]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const grok = rows.find((row) => row.engine === 'grok');
  const kimi = rows.find((row) => row.engine === 'kimi');
  assert.equal(grok.used_7d, 44);
  assert.equal(grok.used_5h, 6);
  assert.equal(grok.reset_at, new Date(resetsAtMs).toISOString());
  assert.equal(kimi.used_7d, 0);
  assert.equal(kimi.reset_at, new Date(resetsAtMs).toISOString());
});

test('fleet failure leaves quota fields null, not 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-fail-'));
  const cmd = path.join(dir, 'fleet-fail');
  fs.writeFileSync(cmd, '#!/bin/sh\necho boom >&2\nexit 7\n');
  fs.chmodSync(cmd, 0o755);
  writeManifest(dir, 'grok.manifest.json', {
    role: 'implementer', runner: 'grok', pid: process.pid,
  });
  const r = run(['--json', '--dir', dir, '--fleet-cmd', cmd]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const grok = rows.find((row) => row.engine === 'grok');
  const kimi = rows.find((row) => row.engine === 'kimi');
  assert.equal(grok.running, 1);
  for (const row of [grok, kimi]) {
    assert.equal(row.used_7d, null);
    assert.equal(row.used_5h, null);
    assert.equal(row.reset_at, null);
    assert.equal(row.cap, null);
    assert.notEqual(row.used_7d, 0);
    assert.match(row.note, /exit 7/);
    assert.match(row.note, /boom/);
  }
});

test('fleet seen_at_ms becomes observed_at ISO; missing seen_at_ms is null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-seen-'));
  const fleet = path.join(dir, 'fleet.json');
  const seenAtMs = 1796874138000;
  fs.writeFileSync(fleet, JSON.stringify({
    grok: { used_7d: 3, used_5h: 1, reset_at: null, seen_at_ms: seenAtMs },
    kimi: { used_7d: 1, used_5h: 0, reset_at: null },
  }));
  const r = run(['--json', '--dir', dir, '--fleet-json', fleet]);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  const grok = rows.find((row) => row.engine === 'grok');
  const kimi = rows.find((row) => row.engine === 'kimi');
  const local = rows.find((row) => row.engine === 'glm_local');
  assert.equal(grok.observed_at, new Date(seenAtMs).toISOString());
  assert.equal(grok.source, 'fleet seats --quota --json');
  assert.equal(kimi.observed_at, null);
  assert.equal(local.observed_at, null);
});

test('default output is a human table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eq-text-'));
  const fleet = path.join(dir, 'empty.json');
  fs.writeFileSync(fleet, '{}');
  const r = run(['--dir', dir, '--fleet-json', fleet]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^engine\s+running\s+cap\s+used_7d/);
  assert.match(r.stdout, /glm_local/);
  assert.match(r.stdout, /minimax/);
  assert.doesNotMatch(r.stdout, /^\[/);
});

test('harness rows: the reading is the row that carries the number, not the first row', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-quota-h-'));
  const now = Date.now();
  const row = (harness, extra) => Object.assign({ kind: 'harness', harness, alias: `${harness}-x`, stale: false, windows: [] }, extra);
  const file = path.join(dir, 'fleet.json');
  fs.writeFileSync(file, JSON.stringify([
    row('grok', { last_read_ms: now }),
    row('grok', { last_read_ms: now - 1000, seven_day_pct: 41 }),
    row('kimi', { last_read_ms: now }),
    row('kimi', {
      last_read_ms: now - 1000,
      five_hour_pct: 36,
      windows: [{ kind: 'five_hour', used_pct: 36, resets_at_ms: now + 3600e3 }],
    }),
  ]));
  const r = spawnSync(process.execPath, [path.join(__dirname, 'engine-quota.js'), '--json', '--dir', dir, '--fleet-json', file], {
    encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const by = Object.fromEntries(JSON.parse(r.stdout).map((x) => [x.engine, x]));
  assert.equal(by.grok.used_7d, 41);
  assert.equal(by.kimi.used_5h, 36);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('without --dir the running counts come from the dispatch-runs directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-quota-d-'));
  const file = path.join(dir, 'fleet.json');
  fs.writeFileSync(file, '[]');
  const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: dir });
  const r = spawnSync(process.execPath, [path.join(__dirname, 'engine-quota.js'), '--json', '--fleet-json', file], {
    env, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  const grok = JSON.parse(r.stdout).find((x) => x.engine === 'grok');
  assert.equal(grok.running, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
