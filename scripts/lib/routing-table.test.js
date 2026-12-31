'use strict';
// routing-table.test.js — pending_serve rows stay unselectable even when the
// caller names the engine explicitly (CLI implementer-engine / resolve-dispatch
// --engine). Fleet-Task 01MAC3914AHBHSPDR3QZWADZG0.
// Run: node --test scripts/lib/routing-table.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB_DIR = __dirname;
const RT_JS = path.join(LIB_DIR, 'routing-table.js');
const { implementerEngine, localRouteForModel } = require('./routing-table.js');

const URL_ENV = 'AUTOPILOT_ENDPOINT_LLMGW_URL';
const SET_URL = 'http://127.0.0.1:8080/v1';

// The published model pool is read through the caller's env (AUTOPILOT_FLEET_BIN,
// AUTOPILOT_HOME/HOME for the cache). Without isolation, a host that publishes a
// real manifest changes these results (a pool row's base_url overrides the env
// URL). Every env here points at its own throwaway state dir and a fleet bin
// that cannot answer, so the pool contributes nothing (Fleet 01MAEC9WN3 round 4).
function poolIsolatedEnv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-pool-iso-'));
  return {
    ...process.env,
    AUTOPILOT_FLEET_BIN: path.join(home, 'no-such-fleet'),
    AUTOPILOT_HOME: home,
    ...extra,
  };
}

function envWithUrl() {
  return poolIsolatedEnv({ [URL_ENV]: SET_URL });
}

function withPendingFixture(fn) {
  const root = process.env.TMPDIR || path.join(LIB_DIR, '..', '..', '.scratch');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, 'rt-pending-fixture-'));
  const tablePath = path.join(dir, 'routing-table.json');
  const table = JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'routing-table.json'), 'utf8'));
  table.implementer_engines = {
    'pending-fixture': { key: 'pending-fixture', role: 'implementer', runner: 'local', model: 'pending-fixture', status: 'pending_serve', url_env: URL_ENV },
  };
  fs.writeFileSync(tablePath, JSON.stringify(table));
  const previous = process.env.AUTOPILOT_ROUTING_TABLE_PATH;
  process.env.AUTOPILOT_ROUTING_TABLE_PATH = tablePath;
  try { return fn(tablePath); } finally {
    if (previous === undefined) delete process.env.AUTOPILOT_ROUTING_TABLE_PATH;
    else process.env.AUTOPILOT_ROUTING_TABLE_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('explicit pending fixture with URL set is not ready', () => withPendingFixture(() => {
  const got = implementerEngine('pending-fixture', { role: 'implementer', explicit: true, env: envWithUrl() });
  assert.ok(got);
  assert.equal(got.ready, false);
  assert.equal(got.status, 'not ready');
  assert.equal(got.reason, 'pending_serve');
  assert.equal(got.engine, 'pending-fixture');
}));

test('CLI pending fixture with URL set reports not ready', () => withPendingFixture((tablePath) => {
  const res = spawnSync(process.execPath, [RT_JS, 'implementer-engine', 'pending-fixture', '--role', 'implementer'], {
    encoding: 'utf8', env: { ...envWithUrl(), AUTOPILOT_ROUTING_TABLE_PATH: tablePath },
  });
  assert.equal(res.status, 0, res.stderr);
  const got = JSON.parse(res.stdout.trim());
  assert.equal(got.ready, false);
  assert.equal(got.status, 'not ready');
  assert.equal(got.reason, 'pending_serve');
}));

test('non-explicit pending fixture stays unselected', () => withPendingFixture(() => {
  assert.equal(implementerEngine('pending-fixture', { role: 'implementer', env: envWithUrl() }), null);
}));

test('glimmer-1.5 with url_env unset is endpoint_unset only when explicit', () => {
  const env = poolIsolatedEnv();
  delete env.AUTOPILOT_ENDPOINT_LLMGW_URL;
  const explicit = implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env });
  assert.ok(explicit);
  assert.equal(explicit.ready, false);
  assert.equal(explicit.reason, 'endpoint_unset');
  assert.equal(implementerEngine('glimmer-1.5', { role: 'implementer', env }), null);
});

// inkling2 is switched off in the live table (hangar 01MB5HPG3T49RKKM4G5E8TYT9W). Its cap and
// override rules are still checked, on a copy of the table with the off status removed.
function withInklingOn(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-inkling-on-'));
  const tablePath = path.join(dir, 'routing-table.json');
  const table = JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'routing-table.json'), 'utf8'));
  delete table.implementer_engines.inkling2.status;
  fs.writeFileSync(tablePath, JSON.stringify(table));
  const previous = process.env.AUTOPILOT_ROUTING_TABLE_PATH;
  process.env.AUTOPILOT_ROUTING_TABLE_PATH = tablePath;
  try { return fn(); } finally {
    if (previous === undefined) delete process.env.AUTOPILOT_ROUTING_TABLE_PATH;
    else process.env.AUTOPILOT_ROUTING_TABLE_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('inkling2 is off: named asks say so, nothing else picks or routes to it', () => {
  const named = implementerEngine('inkling2', { role: 'implementer', explicit: true, env: envWithUrl() });
  assert.equal(named.ready, false);
  assert.equal(named.reason, 'long_term_off');
  assert.equal(implementerEngine('inkling2', { role: 'implementer', env: envWithUrl() }), null);
  assert.throws(() => localRouteForModel('inkling2'), /is off \(long_term_off\)/);
  assert.equal(localRouteForModel('glimmer-1.5').endpoint, 'llmgw');
});

test('inkling2 resolves on llmgw capped at 1, family meta, and is not the default implementer', () => withInklingOn(() => {
  const got = implementerEngine('inkling2', { role: 'implementer', explicit: true, env: envWithUrl() });
  assert.ok(got);
  assert.equal(got.engine, 'inkling2');
  assert.equal(got.endpoint, 'llmgw');
  assert.equal(got.family, 'meta');
  assert.equal(got.local, true);
  assert.equal(got.max_running, 1);
  assert.equal(implementerEngine('inkling2', { role: 'implementer', env: envWithUrl() }).max_running, 1);
  assert.equal(require('./routing-table.js').role('implementer').model, 'glimmer-1.5');
  const glimmer = implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env: envWithUrl() });
  assert.equal(glimmer.max_running, 39);
}));

test('explicit inkling2 is not substituted by the shared llmgw model override', () => withInklingOn(() => {
  // Review MUST-FIX (head f6edf17624f): AUTOPILOT_ENDPOINT_LLMGW_MODEL=glimmer-1.5
  // must not turn an explicitly named inkling2 into glimmer-1.5.
  const shared = poolIsolatedEnv({ [URL_ENV]: SET_URL, AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'glimmer-1.5' });
  const got = implementerEngine('inkling2', { role: 'implementer', explicit: true, env: shared });
  assert.ok(got);
  assert.equal(got.engine, 'inkling2');
  assert.equal(got.model, 'inkling2');
  assert.equal(got.max_running, 1);
  // glimmer-1.5 behaviour unchanged: its own override still applies, and a
  // mismatched override does not substitute inkling2 for an explicit glimmer.
  assert.equal(implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env: shared }).model, 'glimmer-1.5');
  const flipped = poolIsolatedEnv({ [URL_ENV]: SET_URL, AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'inkling2' });
  assert.equal(implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env: flipped }).model, 'glimmer-1.5');
  // A gateway-served variant name (not another engine) is kept: the gateway
  // may serve glimmer-1.5-q4 while the row names glimmer-1.5.
  const variant = poolIsolatedEnv({ [URL_ENV]: SET_URL, AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'glimmer-1.5-q4' });
  assert.equal(implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env: variant }).model, 'glimmer-1.5-q4');
  const variant2 = poolIsolatedEnv({ [URL_ENV]: SET_URL, AUTOPILOT_ENDPOINT_INKLING2_MODEL: 'inkling2-kv4' });
  assert.equal(implementerEngine('inkling2', { role: 'implementer', explicit: true, env: variant2 }).model, 'inkling2-kv4');
  // inkling2 has its own override, independent of the shared llmgw one.
  const own = poolIsolatedEnv({ [URL_ENV]: SET_URL, AUTOPILOT_ENDPOINT_INKLING2_MODEL: 'inkling2', AUTOPILOT_ENDPOINT_LLMGW_MODEL: 'glimmer-1.5' });
  assert.equal(implementerEngine('inkling2', { role: 'implementer', explicit: true, env: own }).model, 'inkling2');
}));

test('glimmer-1.5 with URL set resolves ready', () => {
  const got = implementerEngine('glimmer-1.5', { role: 'implementer', explicit: true, env: envWithUrl() });
  assert.ok(got);
  assert.notEqual(got.ready, false);
  assert.equal(got.engine, 'glimmer-1.5');
  assert.equal(got.base_url, SET_URL);
});

test('negative control: restoring the explicit status bypass makes pending_serve resolve ready', () => withPendingFixture((tablePath) => {
  const src = fs.readFileSync(RT_JS, 'utf8');
  const fixed = `if (!engineSelectable(matched)) {
    return opts.explicit ? notReadyResult(matched, engineStatus(matched)) : null;
  }`;
  const bypass = `if (!opts.explicit && !engineSelectable(matched)) {
    return null;
  }`;
  assert.ok(src.includes(fixed), 'live routing-table.js must keep the pending_serve status check');
  const reverted = src.replace(fixed, bypass);
  assert.notEqual(reverted, src, 'negative control must actually remove the status check');

  const tmpRoot = (() => {
    const candidates = [process.env.TMPDIR, path.join(LIB_DIR, '..', '..', '.scratch'), os.tmpdir()];
    for (const root of candidates) {
      if (!root) continue;
      try {
        fs.mkdirSync(root, { recursive: true });
        return fs.mkdtempSync(path.join(root, 'rt-pending-serve-neg-'));
      } catch (_err) {
        // try the next writable root
      }
    }
    throw new Error('no writable temp root for the pending_serve negative control');
  })();
  const dir = tmpRoot;
  try {
    for (const name of ['routing-table.json', 'local-sandbox-endpoints.json', 'local-sandbox-roster.js']) {
      fs.copyFileSync(path.join(LIB_DIR, name), path.join(dir, name));
    }
    fs.copyFileSync(tablePath, path.join(dir, 'routing-table.json'));
    const patched = path.join(dir, 'routing-table.js');
    fs.writeFileSync(patched, reverted);
    const probe = spawnSync(process.execPath, ['-e', `
      const table = require(${JSON.stringify(patched)});
      const got = table.implementerEngine('pending-fixture', {
        role: 'implementer',
        explicit: true,
        env: { ${JSON.stringify(URL_ENV)}: ${JSON.stringify(SET_URL)} },
      });
      process.stdout.write(JSON.stringify(got));
    `], { encoding: 'utf8', env: poolIsolatedEnv() });
    assert.equal(probe.status, 0, probe.stderr);
    const got = JSON.parse(probe.stdout);
    assert.notEqual(got && got.ready, false, 'without the fix, explicit pending_serve must not report not ready');
    assert.equal(got.engine, 'pending-fixture');
    assert.equal(got.base_url, SET_URL);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));
