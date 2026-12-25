'use strict';
// Tombstones for hooks deleted in the last 14 days: unreloaded seats still exec the
// old hooks.json command, so the path must load, drain stdin, exit 0, and print nothing.
require('../scripts/lib/test-git-env'); // drop ambient GIT_DIR so fixture git cannot write the launching repo
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const HOOKS_JSON = path.join(ROOT, 'hooks', 'hooks.json');
const TOMBSTONES = [
  'foreman-guard',
  'subagent-self-cap',
  'promise-needs-id-guard',
  'fleet-quota-wait-guard',
  'waiting-typed-guard',
  'fleet-dispatch-class',
  'lead-judge-prefilter',
  'pm-waive-receipt',
  'close-dangling-guard',
  'bash-test-timeout-guard',
  'residue-auto-reap',
  'mcp-health',
  'config-protection',
  'fleet-stop',
  'fleet-send-work-order-guard',
];
const extra = fs.readFileSync(path.join(__dirname, 'tests', 'pm-seat-gate-tombstones.txt'), 'utf8')
  .split('\n').map((l) => l.trim()).filter(Boolean);
TOMBSTONES.push(...extra);
const MARK = '已刪 hook 的墓碑';
const PAYLOAD = JSON.stringify({
  session_id: 'old-seat',
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command: 'true' },
});

test('tombstones stay off hooks.json and exit 0 with empty stdout/stderr', () => {
  const manifest = fs.readFileSync(HOOKS_JSON, 'utf8');
  for (const stem of TOMBSTONES) {
    assert.equal(manifest.includes(stem), false, `${stem} must not be re-registered`);
    const file = path.join(ROOT, 'hooks', `${stem}.js`);
    const src = fs.readFileSync(file, 'utf8');
    assert.equal(src.includes(MARK), true, `${stem} must carry the tombstone mark`);
    const r = spawnSync(process.execPath, [file], { input: PAYLOAD, encoding: 'utf8' });
    assert.equal(r.status, 0, `${stem} rc`);
    assert.equal(r.stdout, '', `${stem} stdout`);
    assert.equal(r.stderr, '', `${stem} stderr`);
  }
});

test('old registration on new files: the wrapper drops the removed name and the other member still runs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-tombstone-old-reg-'));
  try {
    // A PM program console with the retired opt-in on: the removed guard denied a dispatch without Size here.
    fs.mkdirSync(path.join(dir, '.git'));
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/develop\n');
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'console.json'),
      JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));
    const env = {
      ...process.env, HOME: dir, CLAUDE_PLUGIN_ROOT: ROOT, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_HOOK_LOG: 'off',
      AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD: '1',
    };
    const input = JSON.stringify({
      session_id: 'old-seat', hook_event_name: 'PreToolUse', tool_name: 'mcp__fleet__dispatch', cwd: dir,
      tool_input: { to: 'a/b/c', task: '操作員說：今天就做' },
    });
    const old = spawnSync('sh', [path.join(ROOT, 'hooks', 'fleet-hook-run.sh'), 'fleet-send-work-order-guard'],
      { input, env, encoding: 'utf8' });
    assert.equal(old.status, 0, old.stderr);
    assert.equal(old.stdout, '');
    assert.equal(old.stderr, '');
    const kept = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'operator-quote-source-guard.js')],
      { input, env, encoding: 'utf8' });
    assert.equal(kept.status, 0, kept.stderr);
    assert.match(kept.stdout, /additionalContext/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative control: missing tombstone reproduces Cannot find module', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-tombstone-'));
  try {
    const missing = path.join(dir, 'subagent-self-cap.js');
    const r = spawnSync(process.execPath, [missing], { input: PAYLOAD, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Cannot find module/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inventory --check is green with tombstones present and excluded from the tally', () => {
  const script = path.join(ROOT, 'scripts', 'check-hook-inventory.js');
  const green = spawnSync(process.execPath, [script, '--check'], { encoding: 'utf8', cwd: ROOT });
  assert.equal(green.status, 0, green.stderr || green.stdout);
  assert.match(green.stdout, /0 disabled/);
});

const TOMBSTONE_MISS = /hooks\/stale-hook\.js: unregistered in the last 14 days but the file is missing/;

function git(cwd, args, extraEnv) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=<email>', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r;
}

function writeKeepAndStaleManifest(dir, includeStale) {
  const hooks = [
    { type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/keep-hook.js' },
  ];
  if (includeStale) {
    hooks.push({ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/stale-hook.js' });
  }
  fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), `${JSON.stringify({
    hooks: { PreToolUse: [{ matcher: '*', hooks }] },
  }, null, 2)}\n`);
}

// A hook registered 20 days ago, with hooks.json untouched until today, then
// dropped from hooks.json and deleted from disk. The 14-day union must still
// see the window-start manifest, otherwise --check stays silent.
function plantStaleDeletionRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-tombstone-stale-'));
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts', 'check-hook-inventory.js'), path.join(dir, 'scripts', 'check-hook-inventory.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'lib', 'chain-command.js'), path.join(dir, 'scripts', 'lib', 'chain-command.js'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'lib', 'repo-layout.js'), path.join(dir, 'scripts', 'lib', 'repo-layout.js'));
  fs.writeFileSync(path.join(dir, 'hooks', 'opt-in-manifest.json'), '{"opt_in":[]}\n');
  fs.writeFileSync(path.join(dir, 'hooks', 'keep-hook.js'), 'process.exit(0)\n');
  fs.writeFileSync(path.join(dir, 'hooks', 'stale-hook.js'), 'process.exit(0)\n');
  writeKeepAndStaleManifest(dir, true);
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
  const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
  git(dir, ['commit', '-q', '-m', 'register stale-hook 20 days ago'], {
    GIT_AUTHOR_DATE: twentyDaysAgo,
    GIT_COMMITTER_DATE: twentyDaysAgo,
  });
  writeKeepAndStaleManifest(dir, false);
  fs.unlinkSync(path.join(dir, 'hooks', 'stale-hook.js'));
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'unregister and delete stale-hook today']);
  return dir;
}

function runInventoryCheck(dir) {
  return spawnSync(process.execPath, [path.join(dir, 'scripts', 'check-hook-inventory.js'), '--check'], {
    encoding: 'utf8',
    cwd: dir,
  });
}

test('inventory --check is red when a 20-day-old registration is deleted today', () => {
  const dir = plantStaleDeletionRepo();
  try {
    const r = runInventoryCheck(dir);
    assert.notEqual(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stderr, TOMBSTONE_MISS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('negative control: old 14-day union misses a 20-day-old registration deleted today', () => {
  const dir = plantStaleDeletionRepo();
  try {
    const script = path.join(dir, 'scripts', 'check-hook-inventory.js');
    const src = fs.readFileSync(script, 'utf8');
    const stripped = src.replace(
      /\n  \/\/ Include the manifest[\s\S]*?catch \(e\) \{ \/\* no hooks\.json history before the window \*\/ \}\n/,
      '\n',
    );
    assert.notEqual(stripped, src, 'window-start union must be present to strip');
    fs.writeFileSync(script, stripped);
    const r = runInventoryCheck(dir);
    assert.doesNotMatch(r.stderr, TOMBSTONE_MISS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
