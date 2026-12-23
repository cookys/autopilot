/**
 * dispatch-status --reap: the kept-worktree audit calls processUsesDir with
 * the shared ctx so unreadable processes share one root-query batch.
 * Negative control: dropping the ctx argument makes each unreadable process
 * re-run the root query, so the ask count goes red.
 * Run: node --test scripts/dispatch-status-reap-query.test.js
 */
'use strict';
require('./lib/test-git-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { cleanGitEnv } = require('../src/status/git-env');

const SCRIPT = path.join(__dirname, 'dispatch-status.js');
const ROOT = path.join(__dirname, '..');

function git(cwd, args, opts = {}) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-C', cwd, ...args], {
    encoding: 'utf8',
    env: cleanGitEnv({
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file', ...(opts.env || {}),
    }),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return (r.stdout || '').trim();
}

function scratchDir() {
  const base = path.join(ROOT, '.scratch');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'dispatch-status-reap-query-'));
}

function writeCountingQuery(tmp) {
  const asks = path.join(tmp, 'asks.txt');
  const script = path.join(tmp, 'counting-query.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('node:fs');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  const dirs = input.split('\\0').filter(Boolean);
  fs.appendFileSync(${JSON.stringify(asks)}, 'ask\\n');
  for (const d of dirs) {
    process.stdout.write(JSON.stringify({ v: 1, path: d, state: 'clear', users: [], reason: '' }) + '\\n');
  }
});
`);
  const config = path.join(tmp, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    safe_delete: { root_query_command: `${process.execPath} ${JSON.stringify(script)}` },
  }));
  return { asks, config };
}

function fakeProc(tmp, uid) {
  const dir = path.join(tmp, 'proc');
  for (const pid of ['4201', '4202']) {
    const d = path.join(dir, pid);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n`);
    fs.writeFileSync(path.join(d, 'status'), `Name:\tfake\nState:\tS (sleeping)\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\nGid:\t1000\t1000\t1000\t1000\n\n`);
    fs.writeFileSync(path.join(d, 'cwd.err'), 'EACCES\n');
    fs.writeFileSync(path.join(d, 'cmdline'), 'node\0test\0');
  }
  return dir;
}

test('reap kept-worktree audit asks the root query once for two unreadable processes', () => {
  const tmp = scratchDir();
  try {
    const origin = path.join(tmp, 'origin.git');
    const repo = path.join(tmp, 'repo');
    git(tmp, ['init', '-q', '--bare', origin]);
    git(origin, ['symbolic-ref', 'HEAD', 'refs/heads/develop']);
    git(tmp, ['init', '-q', '-b', 'develop', repo]);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'base']);
    git(repo, ['remote', 'add', 'origin', origin]);
    git(repo, ['push', '-q', '-u', 'origin', 'develop']);
    const wt = path.join(tmp, 'wt-keep');
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/keep', wt, 'develop']);
    fs.writeFileSync(path.join(wt, '.autopilot-worktree'), 'marker\n');
    fs.writeFileSync(path.join(wt, '.autopilot-worktree.lock'), '');
    // The worktree must have a genuine reason to survive the reap: an
    // untracked file makes the safe-delete judgment dirty, so the audit
    // keeps it and runs the process check under test. Without it the
    // clean, merged worktree is correctly deleted and the ask-count
    // assertion below has nothing left to observe.
    fs.writeFileSync(path.join(wt, 'keep-reason.txt'), 'untracked\n');

    const runs = path.join(tmp, 'runs');
    fs.mkdirSync(runs);
    const oldEpoch = Math.floor(Date.now() / 1000) - 30 * 86400;
    fs.writeFileSync(path.join(runs, 'old-keep.manifest.json'), JSON.stringify({
      schema: 1, run_id: 'old-keep', role: 'implementer', runner: 'kimi', model: 'm',
      started_at: '2026-11-01T00:00:00Z', ended_at: '2026-11-01T01:00:00Z',
      ended_epoch: oldEpoch, started_epoch: oldEpoch - 3600,
      worktree: wt, branch: 'feat/keep', lock_path: null, log_path: null,
      pid: null, scope_unit: null, ledger: null, stage: null, commit: null,
    }));

    const { asks, config } = writeCountingQuery(tmp);
    const proc = fakeProc(tmp, process.getuid ? process.getuid() : 1002);
    const r = spawnSync(process.execPath, [
      SCRIPT, '--reap', '--days', '1', '--dir', runs, '--test-proc-root', proc,
    ], {
      encoding: 'utf8',
      env: cleanGitEnv({ ...process.env, AUTOPILOT_CONFIG_FILE: config, XDG_RUNTIME_DIR: path.join(tmp, 'xdg') }),
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.kept_worktrees.length, 1, JSON.stringify(out));
    assert.equal(out.kept_worktrees[0].path, wt);
    assert.equal(fs.existsSync(wt), true, 'kept worktree stays');
    assert.equal(
      fs.readFileSync(asks, 'utf8').trim().split('\n').length, 1,
      'two unreadable processes on one directory must share one root-query batch',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
