#!/usr/bin/env node
'use strict';
// fallback-chain.test.js — loadFallbackChain() load order and failure behaviour.
// Fixtures only: every case gets a fresh mktemp dir standing in for HOME; the builtin
// chains are the seat chains of scripts/lib/routing-table.json pace (verbatim), so the
// builtin case doubles as a no-drift check against the table the loader falls back to.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LIB_DIR = __dirname;
const RT = require('./routing-table').load();
const { loadFallbackChain } = require('./fallback-chain.js');
const { mkTestTmp } = require('./test-tmp');

// A writable temp root: the verify command runs under `env -u TMPDIR` on hosts where
// /tmp is read-only, so probe and fall back (same shape as dispatch-ticket.test.sh).
const mk = () => {
  const candidates = [process.env.TMPDIR, '/tmp', path.join(LIB_DIR, '..', '..')];
  for (const root of candidates) {
    if (!root) continue;
    try {
      return mkTestTmp('fbchain-', root);
    } catch (_err) {
      // try the next root
    }
  }
  throw new Error('no writable temp root for the fallback-chain test sandbox');
};
const write = (file, doc) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
  return file;
};
// One-row-modified file: implementer chain agy -> grok -> glm becomes agy -> glm.
const modifiedDoc = () => ({
  chains: {
    reviewer: RT.pace.fallback.reviewer,
    implementer: ['agy', 'glm'],
  },
  pools: RT.pace.pools,
});

test('(a) no file anywhere: builtin chains, source builtin', () => {
  const home = mk();
  const result = loadFallbackChain({ home, env: { HOME: home } });
  assert.strictEqual(result.source, 'builtin');
  assert.strictEqual(result.found, false);
  assert.strictEqual(result.warnings.length, 0);
  assert.deepStrictEqual(result.chains.reviewer, RT.pace.fallback.reviewer);
  assert.deepStrictEqual(result.chains.implementer, RT.pace.priority.implementer);
  assert.deepStrictEqual(result.chains.implementation, ['glm', 'sonnet', 'astra']);
  assert.deepStrictEqual(result.chains.tests, ['glm', 'sonnet', 'astra']);
  assert.deepStrictEqual(result.chains.summary, ['local', 'sonnet']);
  assert.deepStrictEqual(result.chains.research, ['neon', 'sonnet']);
});

test('(b) a file in the sandbox HOME with one row changed wins; source is file:<path>', () => {
  const home = mk();
  const file = write(path.join(home, '.autopilot', 'fallback-chain.json'), modifiedDoc());
  const result = loadFallbackChain({ home, env: { HOME: home } });
  assert.strictEqual(result.source, `file:${file}`);
  assert.strictEqual(result.found, true);
  assert.ok(result.warnings.length > 0, 'missing parts warn while retaining builtins');
  // The changed row is adopted verbatim; the untouched row keeps the builtin value.
  assert.deepStrictEqual(result.chains.implementer, ['agy', 'glm']);
  assert.deepStrictEqual(result.chains.reviewer, RT.pace.fallback.reviewer);
});

// Run loadFallbackChain in a CHILD process (the module CLI prints JSON on stdout, warns
// on stderr): the in-process stderr is buffered, so capturing one warn line needs a real
// process boundary — which is also how the dispatch rails see it.
const loadInChild = (env, home) => {
  const res = spawnSync(process.execPath, [path.join(LIB_DIR, 'fallback-chain.js')], {
    encoding: 'utf8',
    env: { ...env, HOME: home },
  });
  assert.strictEqual(res.status, 0, 'the loader never blocks on a bad file');
  return { out: JSON.parse(res.stdout), err: res.stderr };
};

test('(c) bad JSON in the file: falls back to builtin with one stderr warn, non-blocking', () => {
  const home = mk();
  write(path.join(home, '.autopilot', 'fallback-chain.json'), '{ this is not json');
  const { out, err } = loadInChild({ HOME: home }, home);
  assert.strictEqual(out.source, 'builtin');
  assert.strictEqual(out.warnings.length, 1, 'exactly one warn line');
  assert.match(err, /fallback-chain/);
  // Builtin chains intact despite the broken file.
  assert.deepStrictEqual(out.chains.reviewer, RT.pace.fallback.reviewer);
  assert.deepStrictEqual(out.chains.implementer, RT.pace.priority.implementer);
});

test('(c2) bad JSON in the env file: same fallback, source stays builtin', () => {
  const home = mk();
  const envFile = write(path.join(mk(), 'env-chain.json'), '{ not json either');
  const { out, err } = loadInChild({ HOME: home, AUTOPILOT_FALLBACK_CHAIN_FILE: envFile }, home);
  assert.strictEqual(out.source, 'builtin');
  assert.strictEqual(out.warnings.length, 1);
  assert.match(err, /fallback-chain/);
});

test('(d) the env-specified file wins over the sandbox HOME file', () => {
  const home = mk();
  write(path.join(home, '.autopilot', 'fallback-chain.json'), { chains: { implementer: ['agy'] } });
  const envFile = write(path.join(mk(), 'env-chain.json'), { chains: { implementer: ['glm', 'sonnet'] } });
  const result = loadFallbackChain({ home, env: { HOME: home, AUTOPILOT_FALLBACK_CHAIN_FILE: envFile } });
  assert.strictEqual(result.source, `file:${envFile}`);
  assert.deepStrictEqual(result.chains.implementer, ['glm', 'sonnet']);
  // The HOME file is not consulted when the env file loads.
  assert.deepStrictEqual(result.chains.reviewer, RT.pace.fallback.reviewer);
});

test('(e) builtin implementer chain is the routing-table order and retains the opencode pool', () => {
  const home = mk();
  const result = loadFallbackChain({ home, env: { HOME: home } });
  assert.deepStrictEqual(result.chains.implementer, RT.pace.priority.implementer);
  assert.ok(!result.chains.implementer.includes('deepseek-flash'), 'deepseek-flash is outside the default implementer chain');
  const pool = RT.pace.pools['deepseek-flash'] || result.pools['deepseek-flash'];
  assert.ok(pool, 'deepseek-flash pool row exists');
  assert.strictEqual(pool.runner, 'opencode');
  assert.strictEqual(pool.model, 'opencode-go/deepseek-v4.1-flash');
});

test('(f) rewriting the data-file implementer order changes the loaded chain; removing the file restores builtin', () => {
  const home = mk();
  const envFile = write(path.join(mk(), 'order-chain.json'), { chains: { implementer: ['deepseek-flash', 'agy', 'grok', 'glm'] } });
  const moved = loadFallbackChain({ home, env: { HOME: home, AUTOPILOT_FALLBACK_CHAIN_FILE: envFile } });
  assert.deepStrictEqual(moved.chains.implementer, ['deepseek-flash', 'agy', 'grok', 'glm']);
  const restored = loadFallbackChain({ home, env: { HOME: home } });
  assert.deepStrictEqual(restored.chains.implementer, RT.pace.priority.implementer);
  assert.notDeepStrictEqual(moved.chains.implementer, restored.chains.implementer);
});
