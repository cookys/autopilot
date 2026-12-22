'use strict';
// login-copy.test.js — the one place a disposable login copy is made.
// All fixtures are FAKE-*-NOT-REAL strings; no real login file is ever read.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeLoginCopy, parseExpiry, KINDS, MARGIN_MS } = require('./login-copy');

const NOW = 1766400000000; // fixed clock for every gate decision
const HOUR = 3600 * 1000;

function scratch() {
  const root = process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'login-copy-test-'));
}
function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
// A fake three-segment JWT built at runtime (header.payload.signature);
// payload carries only `exp` (Unix seconds). Never a hardcoded token string.
function fakeJwt(expSeconds) {
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ exp: expSeconds })}.FAKE-SIGNATURE-NOT-REAL`;
}
function codexFixture(expiresInMs, extra = {}) {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    last_refresh: new Date(NOW - HOUR).toISOString(),
    tokens: {
      id_token: 'FAKE-ID-NOT-REAL',
      access_token: fakeJwt(Math.floor((NOW + expiresInMs) / 1000)),
      refresh_token: 'FAKE-REFRESH-NOT-REAL',
      account_id: 'FAKE-ACCOUNT-NOT-REAL',
    },
    ...extra,
  });
}
function claudeFixture(expiresInMs) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: 'FAKE-ACCESS-NOT-REAL',
      refreshToken: 'FAKE-REFRESH-NOT-REAL',
      expiresAt: NOW + expiresInMs,
      scopes: ['user:inference'],
    },
  });
}
function write(root, name, text) {
  const p = path.join(root, name);
  fs.writeFileSync(p, text, { mode: 0o600 });
  return p;
}

test('codex copy with enough lifetime blanks the refresh field and keeps the rest', () => {
  const root = scratch();
  try {
    const src = write(root, 'auth.json', codexFixture(8 * HOUR));
    const before = sha(src);
    const dst = path.join(root, 'copy', 'auth.json');
    fs.mkdirSync(path.dirname(dst));
    const r = makeLoginCopy({ kind: 'codex', src, dst, hardSeconds: 3600, nowMs: NOW });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.statSync(dst).mode & 0o777, 0o600);
    const copy = JSON.parse(fs.readFileSync(dst, 'utf8'));
    assert.equal(copy.tokens.refresh_token, '', 'refresh field kept, value blanked');
    assert.equal(typeof copy.tokens.access_token, 'string');
    assert.equal(copy.tokens.access_token.split('.').length, 3, 'access_token kept as a JWT');
    assert.equal(sha(src), before, 'original untouched');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claude copy blanks claudeAiOauth.refreshToken and keeps the other fields', () => {
  const root = scratch();
  try {
    const src = write(root, '.credentials.json', claudeFixture(8 * HOUR));
    const before = sha(src);
    const dst = path.join(root, 'seed', '.credentials.json');
    fs.mkdirSync(path.dirname(dst));
    const r = makeLoginCopy({ kind: 'claude', src, dst, hardSeconds: 3600, nowMs: NOW });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(fs.statSync(dst).mode & 0o777, 0o600);
    const copy = JSON.parse(fs.readFileSync(dst, 'utf8'));
    assert.equal(copy.claudeAiOauth.refreshToken, '');
    assert.deepEqual(copy.claudeAiOauth.scopes, ['user:inference']);
    assert.equal(sha(src), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remaining lifetime under hard deadline + 10 minutes is refused, no copy written', () => {
  const root = scratch();
  try {
    // 1 h remaining, hard deadline 1 h: only 0 min of margin left.
    const src = write(root, 'auth.json', codexFixture(1 * HOUR));
    const before = sha(src);
    const dst = path.join(root, 'copy.json');
    const r = makeLoginCopy({ kind: 'codex', src, dst, hardSeconds: 3600, nowMs: NOW });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'insufficient_lifetime');
    assert.equal(r.expiresAt, new Date(NOW + HOUR).toISOString());
    assert.equal(fs.existsSync(dst), false);
    assert.equal(sha(src), before);
    // Exactly hard + margin passes; one millisecond under fails.
    const edge = write(root, 'edge.json', codexFixture(3600 * 1000 + MARGIN_MS));
    assert.equal(makeLoginCopy({ kind: 'codex', src: edge, dst: path.join(root, 'e1.json'), hardSeconds: 3600, nowMs: NOW }).ok, true);
    const under = write(root, 'under.json', codexFixture(3600 * 1000 + MARGIN_MS - 1));
    assert.equal(makeLoginCopy({ kind: 'codex', src: under, dst: path.join(root, 'e2.json'), hardSeconds: 3600, nowMs: NOW }).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing or unparsable expiry, broken JSON, and missing file are refused', () => {
  const root = scratch();
  try {
    // A decodable JWT whose payload has no exp is unreadable.
    const noExpFile = write(root, 'noexp.json', JSON.stringify({
      auth_mode: 'chatgpt', OPENAI_API_KEY: null,
      tokens: {
        id_token: 'FAKE-ID-NOT-REAL',
        access_token: `${b64url({ alg: 'none' })}.${b64url({ sub: 'FAKE-SUB-NOT-REAL' })}.FAKE-SIGNATURE-NOT-REAL`,
        refresh_token: 'FAKE-REFRESH-NOT-REAL', account_id: 'FAKE-ACCOUNT-NOT-REAL',
      },
    }));
    assert.deepEqual(makeLoginCopy({ kind: 'codex', src: noExpFile, dst: path.join(root, 'o1'), hardSeconds: 60, nowMs: NOW }), { ok: false, reason: 'no_expiry', field: 'tokens.access_token' });
    // Negative control: a stale tokens.expires_at field must NOT be read —
    // a file carrying only that (access_token without exp) still refuses.
    const staleExpiresAt = write(root, 'stale.json', JSON.stringify({
      auth_mode: 'chatgpt', OPENAI_API_KEY: null,
      tokens: {
        id_token: 'FAKE-ID-NOT-REAL',
        access_token: `${b64url({ alg: 'none' })}.${b64url({ sub: 'FAKE-SUB-NOT-REAL' })}.FAKE-SIGNATURE-NOT-REAL`,
        refresh_token: 'FAKE-REFRESH-NOT-REAL', account_id: 'FAKE-ACCOUNT-NOT-REAL',
        expires_at: new Date(NOW + 8 * HOUR).toISOString(),
      },
    }));
    assert.deepEqual(makeLoginCopy({ kind: 'codex', src: staleExpiresAt, dst: path.join(root, 'o1b'), hardSeconds: 60, nowMs: NOW }), { ok: false, reason: 'no_expiry', field: 'tokens.access_token' });
    assert.equal(fs.existsSync(path.join(root, 'o1b')), false);
    // Non-numeric exp and an opaque (non-JWT) access_token are also unreadable.
    const strExp = write(root, 'strexp.json', JSON.stringify({
      tokens: { access_token: `${b64url({ alg: 'none' })}.${b64url({ exp: 'soon' })}.sig`, refresh_token: 'FAKE-REFRESH-NOT-REAL' },
    }));
    assert.equal(makeLoginCopy({ kind: 'codex', src: strExp, dst: path.join(root, 'o1c'), hardSeconds: 60, nowMs: NOW }).reason, 'no_expiry');
    const opaque = write(root, 'opaque.json', JSON.stringify({
      tokens: { access_token: 'FAKE-ACCESS-NOT-REAL', refresh_token: 'FAKE-REFRESH-NOT-REAL' },
    }));
    assert.equal(makeLoginCopy({ kind: 'codex', src: opaque, dst: path.join(root, 'o1d'), hardSeconds: 60, nowMs: NOW }).reason, 'no_expiry');
    const bad = write(root, 'bad.json', '{not json');
    assert.equal(makeLoginCopy({ kind: 'codex', src: bad, dst: path.join(root, 'o2'), hardSeconds: 60, nowMs: NOW }).reason, 'unparseable');
    assert.equal(makeLoginCopy({ kind: 'codex', src: path.join(root, 'gone.json'), dst: path.join(root, 'o3'), hardSeconds: 60, nowMs: NOW }).reason, 'unreadable');
    const claudeNoExp = write(root, 'c.json', JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-ACCESS-NOT-REAL', refreshToken: 'FAKE-REFRESH-NOT-REAL' } }));
    assert.deepEqual(makeLoginCopy({ kind: 'claude', src: claudeNoExp, dst: path.join(root, 'o4'), hardSeconds: 60, nowMs: NOW }), { ok: false, reason: 'no_expiry', field: 'claudeAiOauth.expiresAt' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('API-key-only login files are copied verbatim', () => {
  const root = scratch();
  try {
    const src = write(root, 'apikey.json', '{"OPENAI_API_KEY":"FAKE-APIKEY-NOT-REAL"}');
    const dst = path.join(root, 'copy.json');
    const r = makeLoginCopy({ kind: 'codex', src, dst, hardSeconds: 3600, nowMs: NOW });
    assert.equal(r.ok, true);
    assert.equal(r.apiKeyOnly, true);
    assert.equal(fs.readFileSync(dst, 'utf8'), fs.readFileSync(src, 'utf8'));
    assert.equal(fs.statSync(dst).mode & 0o777, 0o600);
    // tokens: null is still API-key-only; a tokens object alongside a key is not.
    const nullTokens = write(root, 'apikey-null.json', '{"OPENAI_API_KEY":"FAKE-APIKEY-NOT-REAL","tokens":null}');
    assert.equal(makeLoginCopy({ kind: 'codex', src: nullTokens, dst: path.join(root, 'copy-null.json'), hardSeconds: 3600, nowMs: NOW }).apiKeyOnly, true);
    const both = write(root, 'both.json', JSON.stringify({
      OPENAI_API_KEY: 'FAKE-APIKEY-NOT-REAL',
      tokens: { access_token: fakeJwt(Math.floor((NOW + 8 * HOUR) / 1000)), refresh_token: 'FAKE-REFRESH-NOT-REAL' },
    }));
    const rb = makeLoginCopy({ kind: 'codex', src: both, dst: path.join(root, 'copy-both.json'), hardSeconds: 3600, nowMs: NOW });
    assert.equal(rb.ok, true);
    assert.equal(rb.apiKeyOnly, undefined, 'both key and tokens -> expiring-credential path');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'copy-both.json'), 'utf8')).tokens.refresh_token, '');
    const claudeBare = write(root, 'bare.json', '{"apiKey":"FAKE-APIKEY-NOT-REAL"}');
    const r2 = makeLoginCopy({ kind: 'claude', src: claudeBare, dst: path.join(root, 'bare-copy.json'), hardSeconds: 3600, nowMs: NOW });
    assert.equal(r2.ok, true);
    assert.equal(r2.apiKeyOnly, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dryRun gates without writing anything', () => {
  const root = scratch();
  try {
    const src = write(root, 'auth.json', codexFixture(8 * HOUR));
    const r = makeLoginCopy({ kind: 'codex', src, hardSeconds: 3600, nowMs: NOW, dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    const soon = write(root, 'soon.json', codexFixture(60 * 1000));
    assert.equal(makeLoginCopy({ kind: 'codex', src: soon, hardSeconds: 3600, nowMs: NOW, dryRun: true }).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI refusal names the expiry time and the remedy, never a credential byte', () => {
  const root = scratch();
  try {
    const src = write(root, 'auth.json', codexFixture(60 * 1000));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'login-copy.js'), '--kind', 'codex', '--src', src, '--dst', path.join(root, 'o.json'), '--hard-seconds', '3600', '--now-ms', String(NOW)], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /到期/);
    assert.match(r.stderr, new RegExp(new Date(NOW + 60 * 1000).toISOString()));
    assert.match(r.stderr, /補救/);
    assert.ok(!r.stderr.includes('FAKE-REFRESH') && !r.stderr.includes('FAKE-ACCESS'), 'no credential bytes on stderr');
    assert.equal(r.stdout, '');
    assert.equal(fs.existsSync(path.join(root, 'o.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseExpiry accepts epoch ms (and seconds) and ISO strings only', () => {
  assert.equal(parseExpiry(NOW), NOW);
  assert.equal(parseExpiry(Math.floor(NOW / 1000)), NOW);
  assert.equal(parseExpiry(new Date(NOW).toISOString()), NOW);
  assert.equal(parseExpiry('not-a-date'), null);
  assert.equal(parseExpiry(undefined), null);
  assert.equal(parseExpiry(''), null);
});

test('refresh field constants match the task contract', () => {
  assert.equal(KINDS.codex.refreshField, 'tokens.refresh_token');
  assert.equal(typeof KINDS.codex.expiryFrom, 'function');
  assert.equal(KINDS.codex.expiryFrom({ tokens: { access_token: fakeJwt(Math.floor(NOW / 1000)) } }), NOW);
  assert.equal(KINDS.codex.expiryFrom({ tokens: { access_token: 'not-a-jwt' } }), null);
  assert.equal(KINDS.codex.expiryFrom({}), null);
  assert.equal(KINDS.claude.refreshField, 'claudeAiOauth.refreshToken');
  assert.equal(KINDS.claude.expiryField, 'claudeAiOauth.expiresAt');
});
