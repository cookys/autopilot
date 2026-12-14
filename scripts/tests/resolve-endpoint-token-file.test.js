'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'token-file-'));
const home = path.join(tmp, 'home');
const tokenFile = path.join(tmp, 'token');
const secret = 'fixture-secret-unique-9217';
try {
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(home, '.autopilot/endpoints.env'), `AUTOPILOT_ENDPOINT_TEST_URL=https://example.invalid\nAUTOPILOT_ENDPOINT_TEST_TOKEN_FILE=${tokenFile}\n`, { mode: 0o600 });
  function check(expected, extra = {}) {
    const env = { PATH: process.env.PATH, HOME: home, ...extra };
    const result = spawnSync('bash', [path.join(root, 'scripts/resolve-endpoint.sh'), 'test'], { env, encoding: 'utf8' });
    assert(!result.stdout.includes(secret) && !result.stderr.includes(secret), 'secret leaked');
    const data = JSON.parse(result.stdout);
    for (const [key, value] of Object.entries(expected)) assert.strictEqual(data[key], value, key);
  }
  fs.writeFileSync(tokenFile, secret + '\n', { mode: 0o600 });
  check({ token_present: true, token_source: 'file' });
  fs.unlinkSync(tokenFile);
  check({ token_present: false, token_file_error: 'missing' });
  fs.writeFileSync(tokenFile, secret, { mode: 0o644 });
  fs.chmodSync(tokenFile, 0o644);
  check({ token_present: false, token_file_error: 'mode_too_open' });
  check({ token_present: true, token_source: 'env' }, { AUTOPILOT_ENDPOINT_TEST_TOKEN: secret });
  fs.chmodSync(tokenFile, 0o000);
  check({ token_present: false, token_file_error: 'unreadable' });
  const loader = require('../lib/load-endpoints-env');
  assert.strictEqual(loader.keyAllowed('AUTOPILOT_ENDPOINT_TEST_TOKEN_FILE'), true);
  const shell = spawnSync('bash', ['-c', 'source scripts/load-endpoints-env.sh; _autopilot_endpoints_key_allowed AUTOPILOT_ENDPOINT_TEST_TOKEN_FILE'], { cwd: root, env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
  assert.strictEqual(shell.status, 0);
  console.log('resolve-endpoint token file: PASS');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
