'use strict';
// A card opened under a non-default CLAUDE_CONFIG_DIR (profile seat, real HOME) must reach the watcher start, not be refused as
// "isolated". Only a HOME that is not the real home stays isolated. The watcher launcher and live pointer are stubbed: no real watcher,
// no write to the real live dir or the real claude home (the guard's concern; every path here is a stubbed env string).
require('./lib/test-git-env.js');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'status');
const realHome = os.userInfo().homedir;

function stubbed(env) {
  const calls = [];
  const rw = require(path.join(SRC, 'runs-watch'));
  const lp = require(path.join(SRC, 'live-pointer'));
  const saved = [rw.startWatcherDetached, lp.writeLivePointer];
  rw.startWatcherDetached = (opts) => { calls.push(opts); return { status: 'started' }; };
  lp.writeLivePointer = () => {};
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-repo-'));
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);
  try {
    const r = require(path.join(SRC, 'card-visibility')).ensureCardVisible({ cwd: repo, env: { ...env, TMPDIR: os.tmpdir() } });
    return { r, calls };
  } finally {
    [rw.startWatcherDetached, lp.writeLivePointer] = saved;
    fs.rmSync(repo, { recursive: true, force: true });
  }
}
const base = { PATH: process.env.PATH };

test('real HOME + foreign CLAUDE_CONFIG_DIR: card visibility is not refused as isolated', () => {
  const { r, calls } = stubbed({ ...base, HOME: realHome, CLAUDE_CONFIG_DIR: path.join(realHome, '.claude-profiles', 'x') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.length, 1);
});

test('negative control: HOME that is not the real home stays isolated, no watcher start', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-home-'));
  try {
    const { r, calls } = stubbed({ ...base, HOME: fake, CLAUDE_CONFIG_DIR: path.join(fake, '.claude') });
    assert.equal(r.ok, false);
    assert.match(r.reason, /isolated/);
    assert.equal(calls.length, 0);
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('isolatedEnv homeOnly ignores CLAUDE_CONFIG_DIR; the publisher form still honours it', () => {
  const { isolatedEnv } = require(path.join(SRC, 'load-source'));
  const env = { HOME: realHome, CLAUDE_CONFIG_DIR: '/somewhere/else' };
  assert.equal(isolatedEnv(env, { homeOnly: true }).reason, null);
  assert.match(isolatedEnv(env).reason, /CLAUDE_CONFIG_DIR/);
});

// 01M8V347W (PM directive): a seat profile declared by a live session-mode marker is a trusted environment for
// load-source publishing; an undeclared one is still refused. The marker dir is injected (tmp), never the real one.
function publisherFixture({ marker, sessionId = 'sess-1', env = { HOME: realHome, CLAUDE_CONFIG_DIR: path.join(realHome, '.claude-profiles', 'x') } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-markers-'));
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-live-'));
  const lines = [];
  if (marker !== undefined) fs.writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify(marker));
  const publisher = require(path.join(SRC, 'load-source')).createLoadSourcePublisher({
    live,
    env,
    sessionId,
    markerDirOf: () => dir,
    writeAtomic: (f, t) => fs.writeFileSync(f, t),
    log: (m) => lines.push(m),
    detect: () => ({ plugin_version: '9.9.9-test', source: 'dev' }),
  });
  return { publisher, live, lines, cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(live, { recursive: true, force: true }); } };
}
const HOUR = 3600 * 1000;

test('declared seat profile: a live session-mode marker for the watcher session publishes load-source', () => {
  const f = publisherFixture({ marker: { session_id: 'sess-1', repo_root: '/srv/repo', expires_at: new Date(Date.now() + HOUR).toISOString() } });
  try {
    assert.equal(f.publisher.publish({ nowMs: Date.now() }), true);
    const fact = JSON.parse(fs.readFileSync(path.join(f.live, 'load-source.json'), 'utf8'));
    assert.equal(fact.plugin_version, '9.9.9-test');
  } finally { f.cleanup(); }
});

test('negative control: an undeclared profile (no marker) is still refused', () => {
  const f = publisherFixture({});
  try {
    assert.equal(f.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(f.live, 'load-source.json')), false);
    assert.ok(f.lines.some((m) => m.includes('isolated environment')), JSON.stringify(f.lines));
  } finally { f.cleanup(); }
});

// B1 (autopilot review of e02b0955a): a fake-HOME sandbox inherits the real session's id in env; even with a live
// marker available it must not publish — the HOME branch of the isolation guard has to pass before the marker counts.
test('negative control: a fake-HOME sandbox cannot borrow a live seat marker', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-home-'));
  const f = publisherFixture({
    marker: { session_id: 'sess-1', repo_root: '/srv/repo', expires_at: new Date(Date.now() + HOUR).toISOString() },
    env: { HOME: fake, CLAUDE_CONFIG_DIR: path.join(fake, '.claude') },
  });
  try {
    assert.equal(f.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(f.live, 'load-source.json')), false);
    assert.ok(f.lines.some((m) => m.includes('isolated environment')), JSON.stringify(f.lines));
  } finally { f.cleanup(); fs.rmSync(fake, { recursive: true, force: true }); }
});

// B2 (autopilot review of e02b0955a): expiry is required and bounded — a marker without a parseable future expires_at
// never declares the profile.
test('negative control: a marker without a parseable future expires_at does not declare the profile', () => {
  const missing = publisherFixture({ marker: { session_id: 'sess-1', repo_root: '/srv/repo' } });
  const unparseable = publisherFixture({ marker: { session_id: 'sess-1', repo_root: '/srv/repo', expires_at: 'not-a-date' } });
  try {
    assert.equal(missing.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(missing.live, 'load-source.json')), false);
    assert.equal(unparseable.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(unparseable.live, 'load-source.json')), false);
  } finally { missing.cleanup(); unparseable.cleanup(); }
});

test('an expired marker does not declare the profile', () => {
  const f = publisherFixture({ marker: { session_id: 'sess-1', repo_root: '/srv/repo', expires_at: new Date(Date.now() - HOUR).toISOString() } });
  try {
    assert.equal(f.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(f.live, 'load-source.json')), false);
  } finally { f.cleanup(); }
});

test('a marker without repo_root does not declare the profile', () => {
  const f = publisherFixture({ marker: { session_id: 'sess-1', level: 'l3', expires_at: new Date(Date.now() + HOUR).toISOString() } });
  try {
    assert.equal(f.publisher.publish({ nowMs: Date.now() }), false);
    assert.equal(fs.existsSync(path.join(f.live, 'load-source.json')), false);
  } finally { f.cleanup(); }
});

test('liveSeatMarker: no session id, unparseable marker, non-object marker => not declared', () => {
  const { liveSeatMarker } = require(path.join(SRC, 'load-source'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cvc-markers-'));
  try {
    fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'arr.json'), '[1,2]');
    assert.equal(liveSeatMarker(() => dir, null, Date.now()), false, 'no session id');
    assert.equal(liveSeatMarker(() => dir, 'missing', Date.now()), false, 'no marker file');
    assert.equal(liveSeatMarker(() => dir, 'bad', Date.now()), false, 'unparseable');
    assert.equal(liveSeatMarker(() => dir, 'arr', Date.now()), false, 'array marker');
    assert.equal(liveSeatMarker(null, 'x', Date.now()), false, 'injected null dir falls back to the real home dir, where sess x has no marker');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
