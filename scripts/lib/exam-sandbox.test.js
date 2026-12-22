#!/usr/bin/env node
'use strict';
// Unit rules for scripts/lib/exam-sandbox.js: eligibility/refusal, sealed mount
// arguments, and the host proxy's anthropic service (real key only host-side).
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const sandbox = require('./exam-sandbox');

let n = 0;
const ok = (v, m) => { n += 1; assert.ok(v, m); };
const eq = (a, b, m) => { n += 1; assert.deepStrictEqual(a, b, m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-sandbox-test-'));
  try {
    // Eligibility: only the proxy-capable engines enter the sealed sandbox.
    for (const kind of ['codex', 'grok', 'cursor', 'agy', 'kimi', 'pi', 'qoderclicn', 'claude-native']) {
      const e = sandbox.cliEligibility(kind, { env: {} });
      eq(e.eligible, false, `${kind} is refused`);
      ok(e.message.includes(sandbox.REFUSAL_MESSAGE), `${kind} names the isolation refusal`);
    }
    const claudeLogin = sandbox.cliEligibility('claude', { env: {} });
    eq(claudeLogin.eligible, false, 'login-only claude is refused');
    ok(claudeLogin.message.includes(sandbox.REFUSAL_MESSAGE), 'claude refusal names the message');
    const claudeHttp = sandbox.cliEligibility('claude', {
      env: { QRP_BASE_URL: 'https://example.invalid/anthropic', QRP_AUTH_TOKEN: 'secret-token' },
    });
    eq(claudeHttp.eligible, true, 'claude with an HTTP upstream is eligible');
    eq(claudeHttp.service, 'anthropic', 'claude uses the anthropic proxy service');
    const oc = sandbox.cliEligibility('opencode', { env: { HOME: tempRoot } });
    eq(oc.eligible, true, 'opencode is eligible');
    eq(oc.service, 'opencode', 'opencode uses the opencode proxy service');

    // Sealed bwrap arguments: no whole-host root bind, network unshared, workdir writable.
    const nodePrefix = path.dirname(path.dirname(sandbox.resolveExecutable('node')));
    const engineReal = sandbox.resolveExecutable('node');
    const engineArgs = ['run', '--dir', '/work', '--pure', '-m', 'opencode-go/x', '--format', 'json'];
    const argv = sandbox.buildSealedBwrapArgs({
      bwrapPath: '/usr/bin/bwrap',
      nodePrefix,
      engineReal,
      engineName: 'opencode',
      homeDir: path.join(tempRoot, 'home'),
      workDir: path.join(tempRoot, 'work'),
      socketDir: path.join(tempRoot, 'sock'),
      env: { PATH: '/usr/bin:/bin', HOME: '/sandbox/home' },
      cwd: path.join(tempRoot, 'work'),
      enginePath: '/opt/exam-bin/opencode',
      engineArgs,
    });
    ok(argv.includes('--unshare-net'), 'sealed sandbox unshares the network');
    ok(!argv.some((a, i) => a === '--ro-bind' && argv[i + 1] === '/' && argv[i + 2] === '/'),
      'sealed sandbox does not bind the whole host root');
    const bindAt = argv.indexOf('--bind');
    ok(bindAt >= 0, 'workdir is bound writable');
    ok(argv.lastIndexOf(path.join(tempRoot, 'work')) > 0, 'workdir appears in the bind set');
    ok(argv.includes('/opt/bridge/exam-key-proxy.js'), 'proxy bridge is mounted');
    ok(engineArgs.every((a) => argv.includes(a)), 'engine argv is preserved');
    const clearenvAt = argv.indexOf('--clearenv');
    ok(clearenvAt !== -1, 'environment is cleared');
    ok(!argv.join('\n').includes(sandbox.REFUSAL_MESSAGE), 'no refusal text in a valid argv');

    // Deny-all opencode config stays intact plus only the loopback proxy provider.
    const cfg = JSON.parse(sandbox.buildOpencodeConfig({ permission: { '*': 'deny' } }, 'fake-key'));
    eq(cfg.permission['*'], 'deny', 'deny-all permission preserved');
    eq(cfg.provider['opencode-go'].options.apiKey, 'fake-key', 'config carries the fake key');
    ok(cfg.provider['opencode-go'].options.baseURL.endsWith('/v1'), 'config points at the local bridge');

    // Host proxy anthropic service: strips the fake key, injects the real bearer host-side.
    const seen = [];
    const upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seen.push({ headers: req.headers, url: req.url, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const real = 'SENTINEL-REAL-KEY-anthropic-test';
    const root = fs.mkdtempSync(path.join(tempRoot, 'proxy-'));
    const proxy = sandbox.startHostProxy({
      rootDir: root,
      service: 'anthropic',
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      key: real,
      env: {},
    });
    const call = (key) => new Promise((resolve) => {
      const req = http.request({
        socketPath: proxy.socketPath,
        method: 'POST',
        path: '/v1/messages',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', (e) => resolve({ status: 0, error: e.message }));
      req.end('{"model":"m"}');
    });
    const good = await call(proxy.fakeKey);
    eq(good.status, 200, 'proxy accepts the fake key');
    eq(seen.length, 1, 'one upstream request');
    eq(seen[0].headers.authorization, `Bearer ${real}`, 'upstream received the real bearer');
    ok(!JSON.stringify(seen[0]).includes(proxy.fakeKey), 'fake key is not forwarded upstream');
    const bad = await call('wrong-key');
    eq(bad.status, 401, 'proxy rejects a wrong fake key');
    eq(seen.length, 1, 'wrong key never reaches upstream');
    proxy.stop();

    // No-auth tokenless upstream: fake key is required locally, no authorization upstream.
    const root2 = fs.mkdtempSync(path.join(tempRoot, 'proxy2-'));
    const proxy2 = sandbox.startHostProxy({
      rootDir: root2,
      service: 'anthropic',
      upstream: `http://127.0.0.1:${upstream.address().port}`,
      key: '',
      noAuth: true,
      env: {},
    });
    const noauth = await new Promise((resolve) => {
      const req = http.request({
        socketPath: proxy2.socketPath,
        method: 'POST',
        path: '/v1/messages',
        headers: { authorization: `Bearer ${proxy2.fakeKey}` },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', () => resolve(0));
      req.end('{}');
    });
    eq(noauth, 200, 'no-auth proxy accepts the sandbox fake key');
    const last = seen[seen.length - 1];
    eq(last.headers.authorization, undefined, 'no-auth upstream gets no bearer');
    proxy2.stop();
    upstream.close();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  process.stdout.write(`PASS exam-sandbox ${n}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exit(1);
});
