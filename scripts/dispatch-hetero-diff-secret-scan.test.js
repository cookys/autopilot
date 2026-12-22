'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-diff-secret-scan.test.js
//
// [鏈上保護 B] Before dispatch-hetero.sh's wrapper commits implementer edits,
// it runs scripts/secret-scan-diff.js --staged. Any hit (or scanner failure)
// refuses the round without committing and reports status=secret_in_diff +
// matched filenames without printing any secret value.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPTS = __dirname;
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const OUTBOUND_SCAN = path.join(SCRIPTS, 'lib', 'outbound-secret-scan.js');

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Tokens are assembled at runtime so this test file itself stays clean under secret/leak scanners.
function fakeGhToken() {
  return 'gh' + 'p_' + 'x'.repeat(36);
}
function fakeAwsKey() {
  return 'AK' + 'IA' + '9'.repeat(16);
}
function fakeOpenAiKey() {
  return 'sk' + '-' + 'Z'.repeat(24);
}

function git(cwd, args, env) {
  const res = cp.spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...env,
      GIT_AUTHOR_NAME: 'diff-secret-scan-test',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 'diff-secret-scan-test',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed:\n${res.stderr || ''}`);
  return (res.stdout || '').trim();
}

function initRepo(dir, env) {
  git(dir, ['init', '-q', '-b', 'develop'], env);
  git(dir, ['config', 'user.name', 'diff-secret-scan-test'], env);
  git(dir, ['config', 'user.email', 't@t'], env);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  git(dir, ['add', 'README.md'], env);
  git(dir, ['commit', '-q', '-m', 'base'], env);
  return git(dir, ['rev-parse', 'HEAD'], env);
}

function railEnv(dir) {
  const env = { ...process.env };
  env.AUTOPILOT_TEST_CN_GATE_OFF = '1';
  env.FLEET_ADDRESS = 'testns/build/lane--claude';
  env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  env.DISPATCH_QUIET = '1';
  env.AUTOPILOT_DISPATCH_ROLE = 'probe-diff-secret-scan-fixture';
  env.DISPATCH_DETACH = '0';
  env.AUTOPILOT_GROK_EFFORT_PROBE = '0';
  env.AUTOPILOT_DISPATCH_USAGE = 'off';
  env.AUTOPILOT_RUNNER_HOME_FALLBACK = 'off';
  env.AUTOPILOT_EMPTY_GRACE_MS = '200';
  env.AUTOPILOT_SETTLE_MS = '200';
  env.AUTOPILOT_STABLE_POLLS = '1';
  env.TMPDIR = dir;
  env.AUTOPILOT_DISPATCH_RUNS_DIR = path.join(dir, 'runs');
  env.AUTOPILOT_OUTBOUND_SCAN_ALLOW = path.join(dir, 'no-allow');
  fs.mkdirSync(env.AUTOPILOT_DISPATCH_RUNS_DIR, { recursive: true });
  // Match hooks/tests/lib.sh: dispatch-hetero's disk-guard refuses below 20% free on the worktree
  // filesystem; suite results must not depend on how full the host disk (e.g. /tmp) is.
  if (!env.AUTOPILOT_DISK_GUARD_FAKE_STATFS) {
    const fakeStatfs = path.join(dir, 'disk-guard-fake-statfs.json');
    fs.writeFileSync(fakeStatfs, '{"free_pct":50}\n');
    env.AUTOPILOT_DISK_GUARD_FAKE_STATFS = fakeStatfs;
  }
  for (const key of [
    'AUTOPILOT_PARENT_RUN_ID',
    'AUTOPILOT_ROOT_RUN_ID',
    'AUTOPILOT_WORKTREE_ROOT_RUN_ID',
    'AUTOPILOT_PARENT_SESSION_ID',
    'AUTOPILOT_DISPATCH_DEPTH',
    'AUTOPILOT_MISSION_ROOT_RUN_ID',
    'ENGINE_CAPABILITY_FILE',
  ]) delete env[key];
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  env.PATH = bin + path.delimiter + (env.PATH || '');
  return { env, bin };
}

/** Write a grok stub that creates the given relative files inside its cwd ($WT) and exits 0. */
function writeStub(bin, filesToWrite) {
  const stub = path.join(bin, 'grok');
  const payloadJson = JSON.stringify(filesToWrite);
  fs.writeFileSync(stub, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const files = ${payloadJson};
for (const [rel, content] of Object.entries(files)) {
  const dst = path.join(process.cwd(), rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, content, 'utf8');
}
process.exit(0);
`, { mode: 0o755 });
  return stub;
}

/**
 * Write a grok stub that creates the given relative files inside its cwd ($WT), commits
 * them itself (HEAD moves → the implementer's own commit, not the wrapper capture) and
 * exits 0. The worker runs under `env -i` with a scrubbed GIT_* env, so the stub passes
 * the fixture identity through -c flags, never ambient config.
 */
function writeSelfCommitStub(bin, filesToWrite, branch) {
  const stub = path.join(bin, 'grok');
  const payloadJson = JSON.stringify(filesToWrite);
  fs.writeFileSync(stub, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const files = ${payloadJson};
for (const [rel, content] of Object.entries(files)) {
  const dst = path.join(process.cwd(), rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, content, 'utf8');
}
const rel = ${JSON.stringify(branch)};
const gitArgs = ['-c', 'user.name=diff-secret-scan-test', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
const run = (args) => cp.spawnSync('git', [...gitArgs, ...args], { cwd: process.cwd(), encoding: 'utf8' });
const added = run(['add', '--', ...Object.keys(files)]);
if (added.status !== 0) { process.stderr.write(added.stderr || ''); process.exit(1); }
const committed = run(['commit', '-q', '-m', 'worker self-commit']);
if (committed.status !== 0) { process.stderr.write(committed.stderr || ''); process.exit(1); }
process.exit(0);
`, { mode: 0o755 });
  return stub;
}

function dispatch(dir, env, branch, railPath = HETERO, runner = 'grok') {
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'Make a small update. No secrets in this prompt.\n');
  const res = cp.spawnSync('bash', [
    railPath,
    '--runner', runner, '--pin-reason', 'test fixture',
    '--model', runner === 'codex' ? 'gpt-6.1-terra' : 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', branch,
    '--base', 'HEAD',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 90000,
    env,
  });
  let parsed = null;
  const stdoutLines = (res.stdout || '').trim().split('\n').filter(Boolean);
  for (let i = stdoutLines.length - 1; i >= 0; i--) {
    try { parsed = JSON.parse(stdoutLines[i]); break; } catch { /* scan upward */ }
  }
  return { res, parsed };
}

/** Symlink farm of repo layout (outside the fixture git repo) with scripts/ entries replaced. */
function makeFarm(replacements) {
  const root = mk('dss-farm-');
  for (const name of fs.readdirSync(ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(ROOT, name), path.join(root, name));
  }
  const sdir = path.join(root, 'scripts');
  fs.mkdirSync(sdir);
  // A replacement key may name a subdirectory (e.g. 'lib/write-scope.js'): that directory
  // must be a real dir in the farm, NOT a symlink to the product tree — writing through a
  // symlinked lib/ would clobber the product file the test suite itself loads.
  const subDirs = new Set();
  for (const name of Object.keys(replacements)) {
    const head = name.split('/')[0];
    if (name.includes('/')) subDirs.add(head);
  }
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (Object.prototype.hasOwnProperty.call(replacements, name)) continue;
    if (subDirs.has(name)) continue; // built below from the replacement keys
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(sdir, name));
  }
  for (const sub of subDirs) {
    fs.mkdirSync(path.join(sdir, sub));
    for (const name of fs.readdirSync(path.join(SCRIPTS, sub))) {
      const rel = `${sub}/${name}`;
      if (Object.prototype.hasOwnProperty.call(replacements, rel)) continue;
      fs.symlinkSync(path.join(SCRIPTS, sub, name), path.join(sdir, sub, name));
    }
  }
  for (const [name, contentOrFn] of Object.entries(replacements)) {
    const srcPath = path.join(SCRIPTS, name);
    const content = typeof contentOrFn === 'function'
      ? contentOrFn(fs.readFileSync(srcPath, 'utf8'))
      : contentOrFn;
    if (typeof contentOrFn === 'function') {
      assert.notStrictEqual(content, fs.readFileSync(srcPath, 'utf8'), `farm mutation matched nothing in ${name}`);
    }
    fs.writeFileSync(path.join(sdir, name), content, { mode: 0o755 });
  }
  return path.join(sdir, 'dispatch-hetero.sh');
}

function assertNotLeaked(secret, res, parsed, runsDir) {
  assert.ok(!(res.stdout || '').includes(secret), 'secret value leaked to stdout');
  assert.ok(!(res.stderr || '').includes(secret), 'secret value leaked to stderr');
  if (parsed && parsed.agent_log && fs.existsSync(parsed.agent_log)) {
    const logText = fs.readFileSync(parsed.agent_log, 'utf8');
    assert.ok(!logText.includes(secret), 'secret value leaked to agent_log');
  }
  if (fs.existsSync(runsDir)) {
    for (const f of fs.readdirSync(runsDir)) {
      const p = path.join(runsDir, f);
      if (fs.statSync(p).isFile()) {
        assert.ok(!fs.readFileSync(p, 'utf8').includes(secret), `secret value leaked to ${f}`);
      }
    }
  }
}

test('stub runner writing a fake token is rejected as secret_in_diff without committing or leaking the secret', { timeout: 90000 }, () => {
  const dir = mk('dss-hit-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  const token = fakeGhToken();
  writeStub(bin, {
    'clean.txt': 'ordinary update\n',
    'src/leaked.txt': `API_TOKEN=${token}\n`,
  });

  const { res, parsed } = dispatch(dir, env, 'dss-hit');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected exit 1, got ${res.status}\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'secret_in_diff', `expected secret_in_diff\n${combined}`);
  assert.strictEqual(parsed.commit, null, `expected commit=null\n${combined}`);
  assert.deepStrictEqual(parsed.secret_files, ['src/leaked.txt'], `expected only hit file\n${combined}`);
  assert.ok(typeof parsed.error === 'string' && parsed.error.includes('secret_in_diff'), `error missing secret_in_diff: ${parsed.error}`);
  assert.ok(parsed.error.includes('src/leaked.txt'), `error missing hit filename: ${parsed.error}`);
  assert.ok(!parsed.error.includes('clean.txt'), `error should not blame clean.txt: ${parsed.error}`);

  // Branch HEAD must NOT have advanced past baseSha (no commit created).
  const branchSha = git(dir, ['rev-parse', 'refs/heads/dss-hit'], env);
  assert.strictEqual(branchSha, baseSha, 'branch tip moved even though secret_in_diff rejected the round');

  assertNotLeaked(token, res, parsed, env.AUTOPILOT_DISPATCH_RUNS_DIR);
});

test('multiple files with different fake tokens are all named in secret_files and never leaked', { timeout: 90000 }, () => {
  const dir = mk('dss-multi-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  const aws = fakeAwsKey();
  const openai = fakeOpenAiKey();
  writeStub(bin, {
    'a.txt': `aws=${aws}\n`,
    'nested/b.txt': `openai=${openai}\n`,
  });

  const { res, parsed } = dispatch(dir, env, 'dss-multi');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected exit 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'secret_in_diff', combined);
  assert.strictEqual(parsed.commit, null, combined);
  assert.deepStrictEqual(parsed.secret_files, ['a.txt', 'nested/b.txt']);
  assert.ok(parsed.error.includes('a.txt') && parsed.error.includes('nested/b.txt'), parsed.error);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/dss-multi'], env), baseSha);

  assertNotLeaked(aws, res, parsed, env.AUTOPILOT_DISPATCH_RUNS_DIR);
  assertNotLeaked(openai, res, parsed, env.AUTOPILOT_DISPATCH_RUNS_DIR);
});

test('clean diff commits normally as status=committed', { timeout: 90000 }, () => {
  const dir = mk('dss-clean-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'hello.txt': 'hello clean world\n',
  });

  const { res, parsed } = dispatch(dir, env, 'dss-clean');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/dss-clean'], env), parsed.commit);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:hello.txt`], env), 'hello clean world');
  assert.strictEqual('secret_files' in parsed, false, 'clean committed result should not carry secret_files');
});

test('negative control: without the diff secret scan gate, the same fake token gets committed', { timeout: 90000 }, () => {
  const dir = mk('dss-neg-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  const token = fakeGhToken();
  writeStub(bin, {
    'src/leaked.txt': `API_TOKEN=${token}\n`,
  });

  const unguardedRail = makeFarm({
    'dispatch-hetero.sh': (src) => src.replace('elif ! run_wrapper_diff_secret_scan; then', 'elif false; then'),
  });

  const { res, parsed } = dispatch(dir, env, 'dss-neg', unguardedRail);
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected unguarded rail to commit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `unguarded rail should commit\n${combined}`);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:src/leaked.txt`], env), `API_TOKEN=${token}`);
});

test('fail closed: scanner exit 2 refuses the commit as secret_in_diff', { timeout: 90000 }, () => {
  const dir = mk('dss-failclosed-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'ok.txt': 'clean edit\n',
  });

  const brokenScannerRail = makeFarm({
    'secret-scan-diff.js': '#!/usr/bin/env node\nprocess.stderr.write("boom\\n");\nprocess.exit(2);\n',
  });

  const { res, parsed } = dispatch(dir, env, 'dss-failclosed', brokenScannerRail);
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected fail-closed exit 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'secret_in_diff', combined);
  assert.strictEqual(parsed.commit, null, combined);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/dss-failclosed'], env), baseSha);
});

// ------------------------------------------------------------ write scope (scope_violation)

function dispatchWithScope(dir, env, branch, railPath, scopeArg) {
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'Make a small update. No secrets in this prompt.\n');
  const args = [
    railPath,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', branch,
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ];
  if (scopeArg !== undefined) args.push('--write-scope', scopeArg);
  const res = cp.spawnSync('bash', args, {
    encoding: 'utf8',
    cwd: dir,
    timeout: 90000,
    env,
  });
  let parsed = null;
  const stdoutLines = (res.stdout || '').trim().split('\n').filter(Boolean);
  for (let i = stdoutLines.length - 1; i >= 0; i--) {
    try { parsed = JSON.parse(stdoutLines[i]); break; } catch { /* scan upward */ }
  }
  return { res, parsed };
}

test('write scope: a stub edit outside --write-scope is rejected as scope_violation without committing', { timeout: 90000 }, () => {
  const dir = mk('ws-out-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'in/ok.txt': 'allowed edit\n',
    'out/bad.txt': 'forbidden edit\n',
  });

  const { res, parsed } = dispatchWithScope(dir, env, 'ws-out', HETERO, 'in/ok.txt');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected exit 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'scope_violation', `expected scope_violation\n${combined}`);
  assert.strictEqual(parsed.commit, null, `expected commit=null\n${combined}`);
  assert.ok(typeof parsed.error === 'string' && parsed.error.includes('scope_violation'), `error missing scope_violation: ${parsed.error}`);
  assert.ok(parsed.error.includes('changes outside write scope'), `error missing reason: ${parsed.error}`);
  assert.ok(parsed.error.includes('out/bad.txt'), `error missing offending path: ${parsed.error}`);
  assert.ok(!parsed.error.includes('in/ok.txt'), `error should not blame the in-scope path: ${parsed.error}`);
  // Branch tip must NOT have moved: the commit was refused before it happened.
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/ws-out'], env), baseSha, 'branch tip moved even though scope_violation rejected the round');
});

test('write scope: edits inside the scope commit normally as status=committed', { timeout: 90000 }, () => {
  const dir = mk('ws-in-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'in/ok.txt': 'allowed edit\n',
    'nested/deep/also-ok.txt': 'also allowed\n',
  });

  const { res, parsed } = dispatchWithScope(dir, env, 'ws-in', HETERO, 'in/ok.txt,nested/deep/also-ok.txt');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.match(String(parsed.commit || ''), /^[0-9a-f]{40}$/, combined);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/ws-in'], env), parsed.commit);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:in/ok.txt`], env), 'allowed edit');
});

test('write scope: the scope is derived from the brief SCOPE line when --write-scope is absent', { timeout: 90000 }, () => {
  const dir = mk('ws-brief-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'src/app.js': 'allowed edit\n',
    'src/other.js': 'forbidden edit\n',
  });
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, [
    '# Implementation task',
    '',
    'GOAL: small update',
    '',
    'SCOPE: You may create or modify ONLY these paths: src/app.js.',
    'Never modify test files.',
    '',
  ].join('\n'));
  const res = cp.spawnSync('bash', [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', 'ws-brief',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], { encoding: 'utf8', cwd: dir, timeout: 90000, env });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  let parsed = null;
  for (const line of (res.stdout || '').trim().split('\n').filter(Boolean).reverse()) {
    try { parsed = JSON.parse(line); break; } catch { /* scan upward */ }
  }
  assert.strictEqual(res.status, 1, `expected exit 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'scope_violation', combined);
  assert.strictEqual(parsed.commit, null, combined);
  assert.ok(parsed.error.includes('src/other.js'), `error missing offending path: ${parsed.error}`);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/ws-brief'], env), baseSha);
});

test('write scope: a brief without a SCOPE line keeps the existing commit behavior', { timeout: 90000 }, () => {
  const dir = mk('ws-noscope-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'whatever.txt': 'any edit\n',
  });

  const { res, parsed } = dispatch(dir, env, 'ws-noscope');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 (no scope = no check)\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.notStrictEqual(parsed.commit, baseSha);
});

test('write scope: negative control — with the check removed, the same out-of-scope edit commits', { timeout: 90000 }, () => {
  const dir = mk('ws-neg-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'out/bad.txt': 'forbidden edit\n',
  });

  // Mutated rail copy: the write-scope check is disabled (the elif never runs). The farm
  // mutation asserts it matched — if the product code ever renames the call site, this
  // test goes red instead of silently passing without a negative control.
  const unguardedRail = makeFarm({
    'dispatch-hetero.sh': (src) => src.replace(
      'elif ! run_wrapper_write_scope_check; then',
      'elif false; then',
    ),
  });

  const { res, parsed } = dispatchWithScope(dir, env, 'ws-neg', unguardedRail, 'in/ok.txt');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected unguarded rail to commit\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `unguarded rail should commit\n${combined}`);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:out/bad.txt`], env), 'forbidden edit');
});

test('write scope: fail closed — a broken checker (exit 2) refuses the commit even for in-scope edits', { timeout: 90000 }, () => {
  const dir = mk('ws-failclosed-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeStub(bin, {
    'in/ok.txt': 'allowed edit\n',
  });

  // Mutated farm: write-scope.js always exits 2 (cannot verify). The rail must refuse the
  // commit as scope_violation (fail closed), never let an unverifiable check pass.
  const brokenCheckerRail = makeFarm({
    'lib/write-scope.js': '#!/usr/bin/env node\nprocess.stderr.write("boom\\n");\nprocess.exit(2);\n',
  });

  const { res, parsed } = dispatchWithScope(dir, env, 'ws-fc', brokenCheckerRail, 'in/ok.txt');
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected fail-closed exit 1\n${combined}`);
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'scope_violation', combined);
  assert.strictEqual(parsed.commit, null, combined);
  assert.ok(parsed.error.includes('could not verify'), `error missing fail-closed reason: ${parsed.error}`);
  assert.strictEqual(git(dir, ['rev-parse', 'refs/heads/ws-fc'], env), baseSha, 'branch tip moved even though the check failed closed');
});

// ------------------------------------------------------------ self-commit write scope
// Fleet 01MA4CKV1SKE1M9S2FGT6AP5FG: the implementer's OWN commit (HEAD moved) is checked
// over the full base..HEAD range too — previously only the wrapper-capture staged path ran.

test('write scope: an implementer self-commit outside the scope is rejected as scope_violation', { timeout: 90000 }, () => {
  const dir = mk('ws-self-out-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  // The brief allows ONLY allowed.txt; the worker commits ok.txt outside it.
  writeSelfCommitStub(bin, { 'ok.txt': 'worker committed this\n' }, 'ws-self-out');
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, [
    '# Implementation task',
    '',
    'GOAL: small update',
    '',
    'SCOPE: You may create or modify ONLY these paths: allowed.txt.',
    '',
  ].join('\n'));
  const res = cp.spawnSync('bash', [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', 'ws-self-out',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], { encoding: 'utf8', cwd: dir, timeout: 90000, env });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 1, `expected exit 1\n${combined}`);
  let parsed = null;
  for (const line of (res.stdout || '').trim().split('\n').filter(Boolean).reverse()) {
    try { parsed = JSON.parse(line); break; } catch { /* scan upward */ }
  }
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'scope_violation', combined);
  assert.ok(typeof parsed.error === 'string' && parsed.error.includes('scope_violation'), `error missing scope_violation: ${parsed.error}`);
  assert.ok(parsed.error.includes('ok.txt'), `error missing offending path: ${parsed.error}`);
  assert.ok(!parsed.error.includes('allowed.txt'), `error should not blame the in-scope path: ${parsed.error}`);
  assert.ok(parsed.commit && parsed.commit !== baseSha, `the kept commit should be reported: ${parsed.commit}`);
});

test('write scope: an implementer self-commit inside the scope commits as status=committed', { timeout: 90000 }, () => {
  const dir = mk('ws-self-in-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeSelfCommitStub(bin, { 'allowed.txt': 'in-scope worker edit\n', 'nested/deep/ok.txt': 'also in scope\n' }, 'ws-self-in');
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, [
    'GOAL: small update',
    '',
    'Scope: allowed.txt, nested/deep/ok.txt',
    '',
  ].join('\n'));
  const res = cp.spawnSync('bash', [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', 'ws-self-in',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], { encoding: 'utf8', cwd: dir, timeout: 90000, env });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0\n${combined}`);
  let parsed = null;
  for (const line of (res.stdout || '').trim().split('\n').filter(Boolean).reverse()) {
    try { parsed = JSON.parse(line); break; } catch { /* scan upward */ }
  }
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:allowed.txt`], env), 'in-scope worker edit');
});

test('write scope: a brief without any Scope line logs scope=absent and never blocks', { timeout: 90000 }, () => {
  const dir = mk('ws-absent-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeSelfCommitStub(bin, { 'whatever.txt': 'any edit\n' }, 'ws-absent');
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, 'GOAL: small update. No scope declared anywhere.\n');
  const res = cp.spawnSync('bash', [
    HETERO,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', 'ws-absent',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], { encoding: 'utf8', cwd: dir, timeout: 90000, env });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected exit 0 (scope absent never blocks)\n${combined}`);
  let parsed = null;
  for (const line of (res.stdout || '').trim().split('\n').filter(Boolean).reverse()) {
    try { parsed = JSON.parse(line); break; } catch { /* scan upward */ }
  }
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', combined);
  assert.notStrictEqual(parsed.commit, baseSha);
  // The scope=absent verdict is recorded in the run log.
  const logText = parsed.agent_log && fs.existsSync(parsed.agent_log) ? fs.readFileSync(parsed.agent_log, 'utf8') : '';
  assert.ok(logText.includes('scope=absent'), `log missing scope=absent line\n${logText.slice(0, 400)}`);
});

test('write scope: negative control — with the self-commit range check removed, the same out-of-scope self-commit passes', { timeout: 90000 }, () => {
  const dir = mk('ws-self-neg-');
  const { env, bin } = railEnv(dir);
  const baseSha = initRepo(dir, env);
  writeSelfCommitStub(bin, { 'ok.txt': 'worker committed this\n' }, 'ws-self-neg');
  const prompt = path.join(dir, 'prompt.txt');
  fs.writeFileSync(prompt, [
    'GOAL: small update',
    '',
    'SCOPE: You may create or modify ONLY these paths: allowed.txt.',
    '',
  ].join('\n'));

  // Mutated farm: the classify_outcome range check is disabled (the elif never runs). The
  // farm mutation asserts it matched — a rename at the call site goes red here instead of
  // silently passing without a negative control.
  const unguardedRail = makeFarm({
    'dispatch-hetero.sh': (src) => src.replace(
      "&& [ \"${WRAPPER_SCOPE_REJECTED:-0}\" -eq 0 ] \\\n       && ! run_wrapper_write_scope_check range; then",
      '&& false; then',
    ),
  });

  const res = cp.spawnSync('bash', [
    unguardedRail,
    '--runner', 'grok', '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--prompt-file', prompt,
    '--branch', 'ws-self-neg',
    '--effort', 'low',
    '--timeout', '15s',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
  ], { encoding: 'utf8', cwd: dir, timeout: 90000, env });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.strictEqual(res.status, 0, `expected unguarded rail to commit\n${combined}`);
  let parsed = null;
  for (const line of (res.stdout || '').trim().split('\n').filter(Boolean).reverse()) {
    try { parsed = JSON.parse(line); break; } catch { /* scan upward */ }
  }
  assert.ok(parsed, `expected JSON stdout\n${combined}`);
  assert.strictEqual(parsed.status, 'committed', `unguarded rail should commit\n${combined}`);
  assert.notStrictEqual(parsed.commit, baseSha);
  assert.strictEqual(git(dir, ['show', `${parsed.commit}:ok.txt`], env), 'worker committed this');
});

test('this test file itself has no outbound-secret-scan hits', () => {
  const self = path.join(SCRIPTS, 'dispatch-hetero-diff-secret-scan.test.js');
  const res = cp.spawnSync(process.execPath, [OUTBOUND_SCAN, '--categories', self], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, `${res.stdout || ''}\n${res.stderr || ''}`);
});


test('codex scratch is outside the worktree and wrapper excludes .tmp-run (with negative control)', () => {
  for (const broken of [false, true]) {
    const dir = mk('codex-scratch-');
    const { env, bin } = railEnv(dir);
    env.CODEX_HOME = path.join(dir, 'empty-codex-home');
    env.HOME = path.join(dir, 'home');
    env.AUTOPILOT_FLEET_TASK = '01M9NK9PHCWBHRG5M50PKFYYE2';
    fs.mkdirSync(env.CODEX_HOME); fs.mkdirSync(env.HOME);
    initRepo(dir, env);
    fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/bash
if [ "$1" = "exec" ] && [ "\${2:-}" = "--help" ]; then echo --dangerously-bypass-hook-trust; exit 0; fi
if [ "$1" = "--version" ]; then echo fake; exit 0; fi
printf '%s\n' "$TMPDIR" > tmpdir-observed
[ "$TMPDIR" = "$TMP" ] && [ "$TMPDIR" = "$TEMP" ] && [ -w "$TMPDIR" ] || exit 9
case "$TMPDIR/" in "$PWD/"*) exit 10;; esac
mkdir -p .tmp-run/g/.git
printf scratch > .tmp-run/x
printf changed > README.md
`, { mode: 0o755 });
    const rail = broken ? makeFarm({ 'dispatch-hetero.sh': src => src.replace('    _wt_git rm -r --cached --ignore-unmatch -- .tmp-run >/dev/null', '    :') }) : HETERO;
    const { res, parsed } = dispatch(dir, env, 'fix/codex-scratch', rail, 'codex');
    assert.ok(parsed, `${res.status} ${res.stdout} ${res.stderr}`);
    if (broken) {
      const files = git(dir, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'fix/codex-scratch'], env);
      assert.ok(files.includes('.tmp-run') || parsed.status === 'boundary_rejected', JSON.stringify(parsed));
    } else {
      assert.ok(parsed.commit, JSON.stringify(parsed));
      const files = git(dir, ['diff-tree', '--no-commit-id', '--name-only', '-r', parsed.commit], env);
      assert.match(files, /README\.md/);
      assert.doesNotMatch(files, /\.tmp-run/);
      const tmp = git(dir, ['show', `${parsed.commit}:tmpdir-observed`], env);
      assert.ok(path.basename(tmp).includes('.autopilot-nonclaude-deny-tmp-'), tmp);
      assert.ok(!fs.existsSync(tmp), 'scratch should be cleaned');
    }
  }
});

test('codex scratch-only run converges to no_op, not boundary_rejected', () => {
  const dir = mk('codex-scratch-only-');
  const { env, bin } = railEnv(dir);
  env.CODEX_HOME = path.join(dir, 'empty-codex-home');
  env.HOME = path.join(dir, 'home');
  env.AUTOPILOT_FLEET_TASK = '01M9NK9PHCWBHRG5M50PKFYYE2';
  fs.mkdirSync(env.CODEX_HOME); fs.mkdirSync(env.HOME);
  initRepo(dir, env);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/bash
if [ "$1" = "exec" ] && [ "\${2:-}" = "--help" ]; then echo --dangerously-bypass-hook-trust; exit 0; fi
if [ "$1" = "--version" ]; then echo fake; exit 0; fi
mkdir -p .tmp-run/g/.git
printf scratch > .tmp-run/x
`, { mode: 0o755 });
  const { res, parsed } = dispatch(dir, env, 'fix/codex-scratch-only', HETERO, 'codex');
  assert.ok(parsed, `${res.status} ${res.stdout} ${res.stderr}`);
  assert.strictEqual(parsed.status, 'no_op', JSON.stringify(parsed));
});
