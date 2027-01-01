'use strict';
require('./lib/test-tmp').isolateTmp('odh-');
require('./lib/test-git-env.js');

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const SCRIPT = path.join(__dirname, 'open-decision.js');
const USAGE = /usage: open-decision\.js/;

function childEnv(home) {
  const env = Object.assign({}, process.env, {
    HOME: home,
    AUTOPILOT_CARD_NOTIFY: 'off',
    AUTOPILOT_RUNS_WATCH_AUTOSTART: '0',
  });
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().includes('SESSION')) delete env[key];
  }
  return env;
}

function makeTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function gitRepo() {
  const repo = makeTemp('od-repo-');
  const home = makeTemp('od-home-');
  const init = spawnSync('git', ['init', '-q'], {
    cwd: repo,
    env: childEnv(home),
    encoding: 'utf8',
  });
  assert.equal(init.status, 0, init.stderr);
  return { repo, home };
}

function run(args, cwd, home) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    env: childEnv(home),
    encoding: 'utf8',
  });
}

function decisionsDir(repo) {
  return path.join(repo, '.git', 'autopilot', 'decisions');
}

test('help flags print usage on stdout and do not open a card', () => {
  const { repo, home } = gitRepo();
  const cases = [['--help'], ['-h'], ['open', '--help'], ['close', '-h']];
  for (const args of cases) {
    const result = run(args, repo, home);
    assert.equal(result.status, 0, args.join(' ') + ' ' + result.stderr);
    assert.match(result.stdout, USAGE);
    assert.equal(fs.existsSync(decisionsDir(repo)), false);
  }
});

test('--help works outside any git repo', () => {
  const dir = makeTemp('od-nogit-');
  const home = makeTemp('od-home-');
  const result = run(['--help'], dir, home);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, USAGE);
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
});

test('usage errors stay on stderr with rc 2', () => {
  const { repo, home } = gitRepo();
  const none = run([], repo, home);
  assert.equal(none.status, 2);
  assert.match(none.stderr, USAGE);
  const bogus = run(['open', '--bogus'], repo, home);
  assert.equal(bogus.status, 2);
  assert.match(bogus.stderr, USAGE);
});
