'use strict';
// isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
require('../hooks/tests/isolate-self.js');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/dispatch-hetero-env-allowlist.test.js
//
// Chain protection A: dispatch-hetero.sh worker subprocesses (cc-shim and other runners)
// must receive ONLY the centralized environment allowlist (+ runner-required endpoint/token
// vars and rail-constructed session/git-boundary vars). Arbitrary caller env vars (e.g.
// SECRET_X, unrelated AUTOPILOT_ENDPOINT_*_TOKEN, cross-runner API keys) must never leak.
//
// Negative control: a farm copy of dispatch-hetero.sh mutated back to pre-fix inherited `env`
// proves SECRET_X DOES reach the stub runner before the fix and does NOT after the fix.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const REPO_ROOT = path.resolve(SCRIPTS, '..');
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Detect whether nested bwrap works in this environment (outer userns sandboxes cannot nest bwrap).
const BWRAP_WORKS = (() => {
  const r = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  return !r.error && r.status === 0;
})();

// Exact allowlist sets mirroring the centralized WORKER_ENV_ALLOWLIST_* in dispatch-hetero.sh,
// plus rail-constructed variables (HANDS_GIT_ENV, session vars) and POSIX shell builtins created
// fresh by `bash -c` (`PWD`, `OLDPWD`, `SHLVL`, `_`).
const BASE_ALLOW = new Set([
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TMPDIR',
  'TZ',
  'TERM',
  'AUTOPILOT_EVIDENCE_NOTES',
  'AUTOPILOT_HOT_HOSTS',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CEILING_DIRECTORIES',
  // Product-set, not caller env: dispatch-hetero.sh exports DISABLE_AUTOUPDATER=1 before any
  // child spawn and WORKER_ENV_ALLOWLIST_BASE (dispatch-hetero.sh:18127) forwards it, so the
  // pinned claude CLI cannot self-update mid-dispatch (Fleet-Task 01MAD3WH9H4FGKWFCME0H944AR;
  // asserted by hooks/tests/dispatch-no-autoupdate.test.sh). Added to this mirror when the
  // product gained it — the leak checks below still reject every caller-planted var.
  'DISABLE_AUTOUPDATER',
]);

const RAIL_AND_SHELL_ALLOW = new Set([
  'AUTOPILOT_PARENT_SESSION_ID',
  'GIT_ALLOW_PROTOCOL',
  'GIT_CONFIG_COUNT',
  'PWD',
  'OLDPWD',
  'SHLVL',
  '_',
]);

function isAllowedKey(key, runnerExtras) {
  if (BASE_ALLOW.has(key) || RAIL_AND_SHELL_ALLOW.has(key) || runnerExtras.has(key)) return true;
  if (/^GIT_CONFIG_(KEY|VALUE)_[0-9]+$/.test(key)) return true;
  return false;
}

function initRepo(dir, env) {
  const git = (args) => {
    const res = cp.spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: env.PATH,
        HOME: env.HOME,
        LANG: 'C',
        TMPDIR: env.TMPDIR,
        AUTOPILOT_ACCOUNTS_DIR: env.AUTOPILOT_ACCOUNTS_DIR,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'allowlist-test',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 'allowlist-test',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
    assert.strictEqual(res.status, 0, `${args.join(' ')}\n${res.stderr || ''}`);
  };
  git(['init', '-q', '-b', 'develop']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
}

function makeWorld(prefix, extraEnv = {}) {
  const root = mk(prefix);
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  const cap = path.join(root, 'cap');
  const prompt = path.join(root, 'prompt.txt');
  for (const d of [repo, home, tmp, bin, runs, cap, path.join(home, '.codex')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // Minimal codex auth fixture so prepare_managed_codex_home succeeds cleanly.
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"fixture"}\n', { mode: 0o600 });
  fs.writeFileSync(prompt, 'Inspect environment only. Do not edit files.\n');

  const env = {
    PATH: bin + path.delimiter + (process.env.PATH || '/usr/bin:/bin'),
    HOME: home,
    LANG: 'C.UTF-8',
    TMPDIR: tmp,
    TERM: 'dumb',
    // Rail / test harness control knobs (parent-only; must NOT leak to worker):
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
    AUTOPILOT_DATA_CLASS_LANE_MODE: 'off',
    AUTOPILOT_DISPATCH_ROLE: 'probe-env-allowlist-fixture',
    AUTOPILOT_DISPATCH_RUNS_DIR: runs,
    AUTOPILOT_DISPATCH_USAGE: 'off',
    AUTOPILOT_RUNNER_HOME_FALLBACK: 'off',
    AUTOPILOT_GROK_EFFORT_PROBE: '0',
    AUTOPILOT_ENDPOINT_PREPROBE: 'off',
    // Sandbox HOME under TMPDIR (often /tmp or /fast/*/tmp) makes resolve-repo-placement
    // refuse the default /fast/<user> worktree parent; "off" keeps placement inside the
    // fixture repo (same pin as dispatch-hetero-resume-on-timeout.test.js).
    AUTOPILOT_FAST_ROOT: 'off',
    FLEET_ADDRESS: 'testns/build/lane--claude',
    AUTOPILOT_SESSION_MODE_DIR: path.join(root, 'session-mode'),
    ENGINE_CAPABILITY_DIR: path.join(root, 'cap-store'),
    DISPATCH_QUIET: '1',
    DISPATCH_DETACH: '0',
    AUTOPILOT_SETTLE_MS: '0',
    AUTOPILOT_EMPTY_GRACE_MS: '0',
    AUTOPILOT_STABLE_POLLS: '1',
    // Match hooks/tests/lib.sh: disk-guard refuses below 20% free; results must not depend on host /tmp fullness.
    AUTOPILOT_DISK_GUARD_FAKE_STATFS: (() => { const f = path.join(root, 'disk-guard-fake-statfs.json'); fs.writeFileSync(f, '{"free_pct":50}\n'); return f; })(),
    GIT_CONFIG_NOSYSTEM: '1',
    // Planted secrets & ambient noise (must NEVER reach any worker):
    SECRET_X: 'fake-secret-x-sentinel-value',
    AUTOPILOT_ENDPOINT_OTHER_TOKEN: 'fake-other-endpoint-token',
    AUTOPILOT_ENDPOINT_OTHER_URL: 'https://other.invalid/anthropic',
    CLAUDE_CODE_MESSAGING_TOKEN: 'fake-messaging-token',
    AWS_SECRET_ACCESS_KEY: 'fake-aws-secret',
    RANDOM_AMBIENT_VAR: 'should-never-leak',
    ...extraEnv,
  };
  fs.mkdirSync(env.AUTOPILOT_SESSION_MODE_DIR, { recursive: true });
  fs.mkdirSync(env.ENGINE_CAPABILITY_DIR, { recursive: true });
  if (!BWRAP_WORKS) {
    env.AUTOPILOT_NONCLAUDE_HOME_DENY = '0';
  }
  initRepo(repo, env);
  return { root, repo, home, tmp, bin, cap, prompt, env };
}

function writeDumpStub(filePath, outFile, kind) {
  let body;
  if (kind === 'claude') {
    body = [
      `#!${process.execPath}`,
      "'use strict';",
      "const fs = require('fs');",
      'try { fs.readFileSync(0); } catch {}',
      `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env, null, 2));`,
      `process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }) + '\\n');`,
      '',
    ].join('\n');
  } else if (kind === 'codex') {
    // Under nonclaude-home-deny, codex runs inside `bwrap --ro-bind / /` where only $WT,
    // $MANAGED_CODEX_HOME and private $TMPDIR are writable (w.cap is read-only -> EROFS).
    // Emit the env dump on stdout so it lands in agent_log (opened outside bwrap by the rail),
    // identical whether bwrap is active or AUTOPILOT_NONCLAUDE_HOME_DENY=0.
    body = [
      `#!${process.execPath}`,
      "'use strict';",
      "const fs = require('fs');",
      "if (process.argv[2] === 'exec' && process.argv[3] === '--help') {",
      "  process.stdout.write('  --dangerously-bypass-hook-trust\\n');",
      '  process.exit(0);',
      '}',
      "if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.146.0\\n'); process.exit(0); }",
      'try { fs.readFileSync(0); } catch {}',
      "process.stdout.write('ENV_DUMP_JSON:' + JSON.stringify(process.env) + '\\n');",
      "process.stdout.write('ok\\n');",
      '',
    ].join('\n');
  } else if (kind === 'agy') {
    body = [
      `#!${process.execPath}`,
      "'use strict';",
      "const fs = require('fs');",
      "if (process.argv.includes('--version')) { process.stdout.write('agy 1.5.0\\n'); process.exit(0); }",
      'try { fs.readFileSync(0); } catch {}',
      `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env, null, 2));`,
      `process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) + '\\n');`,
      '',
    ].join('\n');
  } else {
    // grok / generic
    body = [
      `#!${process.execPath}`,
      "'use strict';",
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env, null, 2));`,
      "process.stdout.write('ok\\n');",
      '',
    ].join('\n');
  }
  fs.writeFileSync(filePath, body, { mode: 0o755 });
  return filePath;
}

function runDispatch(railPath, world, args) {
  const res = cp.spawnSync('bash', [
    railPath,
    '--no-verify-tip', '--no-verify-reason', 'test-stub-scores-own-output',
    '--no-campaign',
    '--context-window', 'off',
    '--scaffold-tier', 'off',
    '--skill-mode', 'off',
    '--timeout', '20s',
    '--prompt-file', world.prompt,
    ...args,
  ], {
    cwd: world.repo,
    env: world.env,
    encoding: 'utf8',
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    rc: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}\n${res.stderr || ''}`,
  };
}

function readEnvDumpFromAgentLog(r, label) {
  let parsed;
  try {
    parsed = JSON.parse(r.stdout.trim());
  } catch (err) {
    assert.fail(`${label}: dispatch stdout was not valid JSON (${err.message}):\n${r.out}`);
  }
  assert.equal(parsed.status, 'no_op', `${label}: expected clean no_op exit from stub:\n${r.out}`);
  assert.ok(parsed.agent_log && fs.existsSync(parsed.agent_log), `${label}: agent_log missing:\n${r.out}`);
  const logText = fs.readFileSync(parsed.agent_log, 'utf8');
  const line = logText.split('\n').find((l) => l.startsWith('ENV_DUMP_JSON:'));
  assert.ok(line, `${label} stub did not emit ENV_DUMP_JSON in agent_log (${parsed.agent_log}):\n${logText}\n---\n${r.out}`);
  return JSON.parse(line.slice('ENV_DUMP_JSON:'.length));
}

function farmMutatedRail(root, transform) {
  const farmRoot = path.join(root, 'farm-pre-fix');
  fs.mkdirSync(farmRoot, { recursive: true });
  for (const name of fs.readdirSync(REPO_ROOT)) {
    if (name === 'scripts' || name === '.git') continue;
    fs.symlinkSync(path.join(REPO_ROOT, name), path.join(farmRoot, name));
  }
  const farmScripts = path.join(farmRoot, 'scripts');
  fs.mkdirSync(farmScripts, { recursive: true });
  for (const name of fs.readdirSync(SCRIPTS)) {
    if (name === 'dispatch-hetero.sh') continue;
    fs.symlinkSync(path.join(SCRIPTS, name), path.join(farmScripts, name));
  }
  const src = fs.readFileSync(HETERO, 'utf8');
  const mutated = transform(src);
  assert.notEqual(mutated, src, 'pre-fix mutation matched nothing in dispatch-hetero.sh');
  const dst = path.join(farmScripts, 'dispatch-hetero.sh');
  fs.writeFileSync(dst, mutated, { mode: 0o755 });
  return dst;
}

test('cc-shim child receives ONLY allowlisted + cc-shim endpoint vars; SECRET_X and foreign tokens are dropped', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-ccshim-', {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'fixture-ccshim-token',
    OPENAI_API_KEY: 'fixture-openai-key',
    XAI_API_KEY: 'fixture-xai-key',
    GEMINI_API_KEY: 'fixture-gemini-key',
  });
  const dumpFile = path.join(w.cap, 'ccshim-env.json');
  writeDumpStub(path.join(w.bin, 'claude'), dumpFile, 'claude');

  const r = runDispatch(HETERO, w, [
    '--runner', 'cc-shim',
    '--pin-reason', 'test fixture',
    '--model', 'MiniMax-M3',
    '--branch', 'feat/env-ccshim',
  ]);
  assert.ok(fs.existsSync(dumpFile), `cc-shim stub did not run:\n${r.out}`);
  const got = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));

  // Required vars reached the stub with expected values.
  assert.equal(got.PATH, w.env.PATH);
  assert.equal(got.HOME, w.home);
  assert.equal(got.LANG, 'C.UTF-8');
  assert.equal(got.TMPDIR, w.tmp);
  assert.equal(got.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/anthropic');
  assert.equal(got.ANTHROPIC_AUTH_TOKEN, 'fixture-ccshim-token');
  assert.ok(got.CLAUDE_CONFIG_DIR, 'CLAUDE_CONFIG_DIR should be set for cc-shim');

  // Every single key in child env must belong to the allowlist.
  const ccshimExtras = new Set([
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CONFIG_DIR',
    'ENABLE_TOOL_SEARCH',
    'AUTOPILOT_CHILD_SESSION_ID',
    'XDG_CACHE_HOME',
  ]);
  const unexpected = Object.keys(got).filter((k) => !isAllowedKey(k, ccshimExtras));
  assert.deepEqual(unexpected, [], `unexpected env vars leaked into cc-shim child: ${unexpected.join(', ')}`);

  // Explicit negative assertions for SECRET_X and unrelated secrets.
  for (const forbidden of [
    'SECRET_X',
    'AUTOPILOT_ENDPOINT_OTHER_TOKEN',
    'AUTOPILOT_ENDPOINT_OTHER_URL',
    'CLAUDE_CODE_MESSAGING_TOKEN',
    'AWS_SECRET_ACCESS_KEY',
    'RANDOM_AMBIENT_VAR',
    'OPENAI_API_KEY',
    'XAI_API_KEY',
    'GEMINI_API_KEY',
  ]) {
    assert.equal(got[forbidden], undefined, `${forbidden} must not leak into cc-shim child`);
  }
});

test('config hot_hosts reaches the child as AUTOPILOT_HOT_HOSTS (the child HOME need not have the config)', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-hot-', { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic', ANTHROPIC_AUTH_TOKEN: '[REDACTED]' });
  delete w.env.AUTOPILOT_HOT_HOSTS;
  delete w.env.AUTOPILOT_CONFIG_FILE;
  fs.mkdirSync(path.join(w.home, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(w.home, '.autopilot', 'config.json'), JSON.stringify({ hot_hosts: ['host-e', 'host-f'] }));
  const dumpFile = path.join(w.cap, 'hot-env.json');
  writeDumpStub(path.join(w.bin, 'claude'), dumpFile, 'claude');

  const r = runDispatch(HETERO, w, ['--runner', 'cc-shim', '--pin-reason', 'test fixture', '--model', 'MiniMax-M3', '--branch', 'feat/env-hot']);
  assert.ok(fs.existsSync(dumpFile), `cc-shim stub did not run:\n${r.out}`);
  assert.equal(JSON.parse(fs.readFileSync(dumpFile, 'utf8')).AUTOPILOT_HOT_HOSTS, 'host-e,host-f');
});

test('grok child receives ONLY allowlisted + grok vars; SECRET_X and foreign tokens are dropped', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-grok-', {
    XAI_API_KEY: 'fixture-xai-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'fixture-ccshim-token',
    OPENAI_API_KEY: 'fixture-openai-key',
  });
  const dumpFile = path.join(w.cap, 'grok-env.json');
  const grokStub = writeDumpStub(path.join(w.bin, 'grok'), dumpFile, 'grok');

  const r = runDispatch(HETERO, w, [
    '--runner', 'grok',
    '--pin-reason', 'test fixture',
    '--model', 'grok-4.5',
    '--effort', 'low',
    '--grok-bin', grokStub,
    '--branch', 'feat/env-grok',
  ]);
  assert.ok(fs.existsSync(dumpFile), `grok stub did not run:\n${r.out}`);
  const got = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));

  assert.equal(got.PATH, w.env.PATH);
  assert.equal(got.HOME, w.home);
  assert.equal(got.LANG, 'C.UTF-8');
  assert.equal(got.TMPDIR, w.tmp);
  assert.equal(got.XAI_API_KEY, 'fixture-xai-key');

  const grokExtras = new Set(['XAI_API_KEY', 'GROK_API_KEY', 'XAI_BASE_URL', 'GROK_BASE_URL']);
  const unexpected = Object.keys(got).filter((k) => !isAllowedKey(k, grokExtras));
  assert.deepEqual(unexpected, [], `unexpected env vars leaked into grok child: ${unexpected.join(', ')}`);

  for (const forbidden of ['SECRET_X', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'AUTOPILOT_ENDPOINT_OTHER_TOKEN']) {
    assert.equal(got[forbidden], undefined, `${forbidden} must not leak into grok child`);
  }
});

test('codex child receives ONLY allowlisted + codex vars; SECRET_X and foreign tokens are dropped', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-codex-', {
    OPENAI_API_KEY: 'fixture-openai-key',
    XAI_API_KEY: 'fixture-xai-key',
    ANTHROPIC_AUTH_TOKEN: 'fixture-ccshim-token',
  });
  const codexStub = writeDumpStub(path.join(w.bin, 'codex'), null, 'codex');

  const r = runDispatch(HETERO, w, [
    '--runner', 'codex',
    '--pin-reason', 'test fixture',
    '--model', 'gpt-6.1-terra',
    '--effort', 'low',
    '--codex-bin', codexStub,
    '--branch', 'feat/env-codex',
  ]);
  const got = readEnvDumpFromAgentLog(r, 'codex');

  assert.equal(got.PATH, w.env.PATH);
  assert.equal(got.HOME, w.home);
  assert.equal(got.LANG, 'C.UTF-8');
  assert.ok(got.TMPDIR, 'TMPDIR should be set for codex');
  assert.equal(got.OPENAI_API_KEY, 'fixture-openai-key');
  assert.ok(got.CODEX_HOME, 'CODEX_HOME should be set for codex');

  // TMP/TEMP: the rail itself sets them on the codex arm
  // (dispatch-hetero.sh: TMPDIR="$7" TMP="$7" TEMP="$7", the private
  // NONCLAUDE_HOME_DENY_TMPDIR) — rail-constructed, not leaked caller env.
  const codexExtras = new Set(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_HOME', 'TMP', 'TEMP']);
  const unexpected = Object.keys(got).filter((k) => !isAllowedKey(k, codexExtras));
  assert.deepEqual(unexpected, [], `unexpected env vars leaked into codex child: ${unexpected.join(', ')}`);

  for (const forbidden of ['SECRET_X', 'XAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AUTOPILOT_ENDPOINT_OTHER_TOKEN']) {
    assert.equal(got[forbidden], undefined, `${forbidden} must not leak into codex child`);
  }
});

test('agy child receives ONLY allowlisted + agy vars; SECRET_X and foreign tokens are dropped', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-agy-', {
    GEMINI_API_KEY: 'fixture-gemini-key',
    XAI_API_KEY: 'fixture-xai-key',
    OPENAI_API_KEY: 'fixture-openai-key',
    ANTHROPIC_AUTH_TOKEN: 'fixture-ccshim-token',
  });
  const dumpFile = path.join(w.cap, 'agy-env.json');
  const agyStub = writeDumpStub(path.join(w.bin, 'agy'), dumpFile, 'agy');

  const r = runDispatch(HETERO, w, [
    '--runner', 'agy',
    '--pin-reason', 'test fixture',
    '--model', 'gemini-4-hydrogen-low',
    '--effort', 'low',
    '--agy-bin', agyStub,
    '--branch', 'feat/env-agy',
  ]);
  assert.ok(fs.existsSync(dumpFile), `agy stub did not run:\n${r.out}`);
  const got = JSON.parse(fs.readFileSync(dumpFile, 'utf8'));

  assert.equal(got.PATH, w.env.PATH);
  assert.equal(got.HOME, w.home);
  assert.equal(got.LANG, 'C.UTF-8');
  assert.equal(got.TMPDIR, w.tmp);
  assert.equal(got.GEMINI_API_KEY, 'fixture-gemini-key');

  const agyExtras = new Set([
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'AUTOPILOT_AGY_STDIN_MAX_BYTES',
    'AUTOPILOT_AGY_FILE_MAX_BYTES',
    'AUTOPILOT_AGY_FILE_FALLBACK',
    'AUTOPILOT_AGY_INPUT_TOKEN_CEILING',
  ]);
  const unexpected = Object.keys(got).filter((k) => !isAllowedKey(k, agyExtras));
  assert.deepEqual(unexpected, [], `unexpected env vars leaked into agy child: ${unexpected.join(', ')}`);

  for (const forbidden of ['SECRET_X', 'XAI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'AUTOPILOT_ENDPOINT_OTHER_TOKEN']) {
    assert.equal(got[forbidden], undefined, `${forbidden} must not leak into agy child`);
  }
});

test('negative control: pre-fix inherited env leaks SECRET_X; fixed allowlist blocks SECRET_X', { timeout: 60000 }, () => {
  const w = makeWorld('env-allow-neg-', {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/anthropic',
    ANTHROPIC_AUTH_TOKEN: 'fixture-ccshim-token',
  });
  const preDump = path.join(w.cap, 'pre-fix-env.json');
  const postDump = path.join(w.cap, 'post-fix-env.json');

  // Mutate the fixed dispatch-hetero.sh back to pre-fix inherited `env` (without `-i`).
  const preFixRail = farmMutatedRail(w.root, (src) =>
    src.replaceAll(
      'env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"}',
      'env ${CHILD_SESSION_UNSET[@]+"${CHILD_SESSION_UNSET[@]}"} ${CHILD_SESSION_PARENT:+"AUTOPILOT_PARENT_SESSION_ID=$CHILD_SESSION_PARENT"} ${CHILD_SESSION_CLAUDE_ENV[@]+"${CHILD_SESSION_CLAUDE_ENV[@]}"} "${HANDS_GIT_ENV[@]+"${HANDS_GIT_ENV[@]}"}"'
    )
  );

  // 1. Pre-fix control: SECRET_X MUST appear in the stub runner's env.
  writeDumpStub(path.join(w.bin, 'claude'), preDump, 'claude');
  const rPre = runDispatch(preFixRail, w, [
    '--runner', 'cc-shim',
    '--pin-reason', 'test fixture',
    '--model', 'MiniMax-M3',
    '--branch', 'feat/env-neg-pre',
  ]);
  assert.ok(fs.existsSync(preDump), `pre-fix stub did not run:\n${rPre.out}`);
  const preEnv = JSON.parse(fs.readFileSync(preDump, 'utf8'));
  assert.equal(preEnv.SECRET_X, 'fake-secret-x-sentinel-value', 'pre-fix control must observe SECRET_X leaking into child');

  // 2. Fixed rail: SECRET_X MUST NOT appear in the stub runner's env.
  writeDumpStub(path.join(w.bin, 'claude'), postDump, 'claude');
  const rPost = runDispatch(HETERO, w, [
    '--runner', 'cc-shim',
    '--pin-reason', 'test fixture',
    '--model', 'MiniMax-M3',
    '--branch', 'feat/env-neg-post',
  ]);
  assert.ok(fs.existsSync(postDump), `post-fix stub did not run:\n${rPost.out}`);
  const postEnv = JSON.parse(fs.readFileSync(postDump, 'utf8'));
  assert.equal(postEnv.SECRET_X, undefined, 'post-fix rail must NOT leak SECRET_X into child');
});

test('centralized allowlist is defined once and serialized for detached runs', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  assert.match(src, /^WORKER_ENV_ALLOWLIST_BASE=\(/m, 'WORKER_ENV_ALLOWLIST_BASE centralized array missing');
  assert.match(src, /^worker_env_build\(\) \{/m, 'worker_env_build() helper missing');
  assert.match(src, /declare -p WORKER_ENV_ALLOWLIST_BASE\b/, 'detached run must serialize WORKER_ENV_ALLOWLIST_*');
  assert.match(src, /declare -f [^\n]*worker_env_build\b/, 'detached run must serialize worker_env_build');
});
