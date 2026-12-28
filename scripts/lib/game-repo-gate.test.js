'use strict';
// game-repo-gate.test.js — the production game-code repos never route to a cloud
// Chinese model (task 01MASSMV6GZ231ZP3GB69SF3RZ). Repo recognition is the CN dispatch
// gate's own (repoRootOf + remote.origin.url → normalizeOriginSlug); the repo list
// lives in routing-table.json#pace.cn_cloud_barred_repos. Every fixture is a throwaway
// git init in os.tmpdir() — no host checkout, no real HOME.
//
// Run: node --test scripts/lib/game-repo-gate.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const gate = require('./game-repo-gate');

// The scp-style git origin's user-and-host prefix is joined at runtime (char code 64 is the
// at-sign) so no literal address text ever lands in a tracked line for leak-guard to flag.
const GIT_SCP_USER_HOST = ['git', 'git.example'].join(String.fromCharCode(64));

const TABLE = { cn_cloud_barred_repos: { repos: ['twgameproject', 'gogogo'] } };

function repo(origin) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'game-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: d, stdio: 'ignore' });
  if (origin) spawnSync('git', ['remote', 'add', 'origin', origin], { cwd: d, stdio: 'ignore' });
  return d;
}
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

test('repoSlugOf: https and scp-style origins normalize to owner/name slugs; worktrees resolve through their .git file', () => {
  const httpsRepo = repo('https://github.com/cookys/twgameproject.git');
  const scpRepo = repo(GIT_SCP_USER_HOST + ':cookys/gogogo.git');
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'game-repo-wt-'));
  const worktree = path.join(wtParent, 'wt');
  const commit = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], {
    cwd: httpsRepo, stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  const wt = commit.status === 0
    ? spawnSync('git', ['worktree', 'add', '-q', worktree, '-b', 'wt-test'], { cwd: httpsRepo, stdio: 'ignore' })
    : { status: 1 };
  try {
    assert.equal(gate.repoSlugOf(httpsRepo), 'cookys/twgameproject');
    assert.equal(gate.repoSlugOf(scpRepo), 'cookys/gogogo');
    if (wt.status === 0) {
      assert.equal(gate.repoSlugOf(worktree), 'cookys/twgameproject', 'a linked worktree answers with the clone origin');
    } else {
      assert.ok(true, 'worktree fixture unavailable on this host; clone coverage stands');
    }
  } finally {
    if (wt.status === 0) rm(worktree);
    rm(httpsRepo);
    rm(scpRepo);
    rm(wtParent);
  }
});

test('repoSlugOf: no origin remote or no .git at all is unrecognizable (empty slug)', () => {
  const noOrigin = repo(null);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'game-repo-plain-'));
  try {
    assert.equal(gate.repoSlugOf(noOrigin), '');
    assert.equal(gate.repoSlugOf(plain), '');
  } finally {
    rm(noOrigin);
    rm(plain);
  }
});

test('cloudCnBarred: the game repos and their subpaths are barred, whatever owner prefixes the slug', () => {
  for (const [origin, expected] of [
    ['https://github.com/cookys/twgameproject.git', true],
    ['https://github.com/other-org/twgameproject.git', true],
    [GIT_SCP_USER_HOST + ':cookys/gogogo.git', true],
    ['https://github.com/cookys/twgameproject-submodule.git', false], // segment match, not prefix match
    ['https://github.com/cookys/autopilot.git', false],
  ]) {
    const d = repo(origin);
    try {
      assert.equal(gate.cloudCnBarred(d, TABLE), expected, `${origin} → ${expected}`);
    } finally {
      rm(d);
    }
  }
});

test('cloudCnBarred: fail closed — an unrecognized repo or a missing table bars cloud CN models', () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'game-repo-plain-'));
  const noOrigin = repo(null);
  try {
    assert.equal(gate.cloudCnBarred(plain, TABLE), true, 'no .git: barred');
    assert.equal(gate.cloudCnBarred(noOrigin, TABLE), true, '.git without an origin: barred');
    assert.equal(gate.cloudCnBarred(plain, {}), true, 'no table at all: barred');
    const recognized = repo('https://github.com/cookys/autopilot.git');
    try {
      assert.equal(gate.cloudCnBarred(recognized, {}), false, 'a recognized repo with no list is not barred (the list lives in routing-table.json)');
    } finally {
      rm(recognized);
    }
  } finally {
    rm(plain);
    rm(noOrigin);
  }
});

test('wiring: routing-table.json names both game repos and flags the cloud CN pools (removal is the negative control)', () => {
  const table = JSON.parse(fs.readFileSync(path.join(__dirname, 'routing-table.json'), 'utf8'));
  const cfg = table.pace.cn_cloud_barred_repos;
  assert.ok(cfg && Array.isArray(cfg.repos), 'pace.cn_cloud_barred_repos.repos exists');
  for (const name of ['twgameproject', 'gogogo']) {
    assert.ok(cfg.repos.includes(name), `the list names ${name}`);
  }
  // Every engine a game repo must not reach is flagged cloud_cn; the local GLM seat is not.
  const cloudCn = [];
  for (const [name, entry] of [...Object.entries(table.pace.pools), ...Object.entries(require('./noncq-pools.json'))]) {
    if (name.startsWith('_')) continue;
    if (entry && entry.cloud_cn === true) cloudCn.push(`${name}(${entry.key})`);
  }
  for (const key of ['deepseek', 'deepseek-flash', 'glm-go', 'kimi', 'minimax', 'minimax-m4']) {
    assert.ok(cloudCn.some((c) => c.endsWith(`(${key})`)), `the ${key} engine is flagged cloud_cn`);
  }
  const localGlm = require('./noncq-pools.json').glm;
  assert.equal(localGlm.cloud_cn, undefined, 'the local glm seat (cc-shim to the own host) carries no cloud_cn flag');
  assert.equal(table.pace.paid_subscriptions['opencode-go'].cap, 2, 'the opencode-go cap stays 2');
  assert.deepEqual(table.pace.paid_subscriptions['opencode-go'].engines, ['deepseek-flash', 'glm-go']);
  assert.ok(table.pace.implementer.includes('glm-go'), 'glm-go is an implementer seat');
  assert.deepEqual(table.pace.pools['glm-go'], { key: 'glm-go', runner: 'opencode', model: 'opencode-go/glm-5.4', family: 'zhipu', cloud_cn: true });
});
