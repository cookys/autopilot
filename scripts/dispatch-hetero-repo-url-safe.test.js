'use strict';
// dispatch-hetero-repo-url-safe.test.js — offload_repo_url_safe must strip the
// WHOLE userinfo (up to the LAST '@' in the authority), never just to the first
// '@': a password containing '@' would otherwise leave a credential fragment
// in the sanitized URL that travels in the offload payload. Over http(s) the
// strip applies to ANY userinfo — a token in the account slot (bare user@, no
// colon) is a credential too; ssh and scp-style user@ are plain usernames and
// travel unchanged.
//   node --test scripts/dispatch-hetero-repo-url-safe.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const HETERO = path.join(__dirname, 'dispatch-hetero.sh');

function extractFunction(src, name) {
  const start = src.indexOf(`${name}() {`);
  assert.notEqual(start, -1, `${name} not found`);
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail(`${name} has no closing brace`);
}

const fn = extractFunction(fs.readFileSync(HETERO, 'utf8'), 'offload_repo_url_safe');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-url-safe-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

function safe(url) {
  const file = path.join(scratch, 'case.sh');
  fs.writeFileSync(file, `${fn}\noffload_repo_url_safe "$1"\n`);
  const r = cp.spawnSync('bash', [file, url], { encoding: 'utf8' });
  assert.equal(r.status, 0, `offload_repo_url_safe failed for ${url}: ${r.stderr}`);
  return r.stdout;
}

test('userinfo with a second @ drops the whole userinfo, host only', () => {
  assert.equal(
    safe('https://user:pass@word@example.com/org/repo.git'),
    'https://example.com/org/repo.git');
  assert.equal(
    safe('https://user:pa@ss@word@example.com:8443/org/repo.git'),
    'https://example.com:8443/org/repo.git');
});

test('single @ user:password and bare user@ over https drop userinfo; plain urls unchanged', () => {
  assert.equal(
    safe('https://user:secret@example.com/org/repo.git'),
    'https://example.com/org/repo.git');
  assert.equal(
    safe('https://user@example.com/org/repo.git'),
    'https://example.com/org/repo.git');
  assert.equal(
    safe('https://example.com/org/repo.git'),
    'https://example.com/org/repo.git');
  assert.equal(safe('git@example.com:org/repo.git'), 'git@example.com:org/repo.git');
  assert.equal(safe(''), '');
});

test('http(s) with a token in the account slot (no colon) drops the userinfo', () => {
  assert.equal(
    safe('https://ghp_fictitious0000@example.com/org/repo.git'),
    'https://example.com/org/repo.git');
  assert.equal(
    safe('http://x-oauth-fictitious@example.com:8080/org/repo.git'),
    'http://example.com:8080/org/repo.git');
});

test('ssh:// and scp-style user@ are plain usernames and travel unchanged', () => {
  assert.equal(
    safe('ssh://git@example.com/org/repo.git'),
    'ssh://git@example.com/org/repo.git');
});
