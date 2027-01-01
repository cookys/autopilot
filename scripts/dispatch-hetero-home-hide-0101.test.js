'use strict';
// Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K — the four remote engines (codex/grok/agy/cursor)
// of the DAILY dispatch entry ride --sandbox bwrap on the rail's host-root arm, and that
// arm masks $HOME for them: a tmpfs over the resolved $HOME (home contents — .ssh, other
// repos, .claude* — unreadable), ONLY PATH dirs under HOME re-bound read-only, and each
// engine's login dir entering as a COPY under $SANDBOX_TMP/home (never the real dir; the
// real login dir is never bound writable). codex needs no copy (its managed home already
// lives in $SANDBOX_TMP). The rail gate accepts --sandbox bwrap for these four (and keeps
// refusing every other non-cc-shim runner); the exam arm is untouched.
// Extraction pattern: dispatch-hetero-fleet-readonly-sealed.test.js. All fixtures are
// fake HOME + fake files — never real credentials or real config dirs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPTS = path.resolve(__dirname);
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const SOURCE = fs.readFileSync(HETERO, 'utf8');

// One scratch root for every SANDBOX_TMP the harness creates (mktemp -d -t under TMPDIR).
const SCRATCH = fs.realpathSync(mkTestTmp('home-hide-scratch-'));

function extract(name) {
  const start = SOURCE.indexOf(`${name}() {`);
  assert.ok(start >= 0, `${name} found`);
  const end = SOURCE.indexOf('\n}\n', start);
  assert.ok(end > start, `${name} body found`);
  return SOURCE.slice(start, end + 2);
}
const CURRENT_RUNNER_FN = extract('current_runner_name');
const SANDBOX_SETUP_FN = extract('sandbox_setup');
const SET_RUNNER_FN = extract('set_runner_flags');

const sq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function runBash(script, extraEnv = {}) {
  return cp.spawnSync('bash', ['-c', script], {
    encoding: 'utf8', timeout: 120000,
    env: { PATH: process.env.PATH, TMPDIR: SCRATCH, AUTOPILOT_ACCOUNTS_DIR: '/nonexistent-accounts', ...extraEnv },
  });
}

// bwrap availability is a host kernel/namespace policy: when it cannot start the live
// probe sub-test skips (the argv assertions never depend on it).
const BWRAP_OK = (() => {
  try {
    const r = cp.spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { encoding: 'utf8', timeout: 20000 });
    return r.status === 0;
  } catch { return false; }
})();

// ---------------------------------------------------------------------------
// fixtures: a fake HOME with probe files, plus the runner's login dir shape
// ---------------------------------------------------------------------------
function fakeHome(root, shape) {
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, 'probe-home.txt'), 'probe-home\n');
  fs.writeFileSync(path.join(home, '.ssh', 'probe'), 'probe-ssh\n', { mode: 0o600 });
  fs.mkdirSync(path.join(home, 'other-repo'), { recursive: true });
  fs.writeFileSync(path.join(home, 'other-repo', 'probe'), 'probe-repo\n');
  fs.mkdirSync(path.join(home, 'bin-probe'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin-probe', 'probe-tool'), '#!/bin/sh\necho probe-tool-ran\n', { mode: 0o755 });
  const gemini = path.join(home, '.gemini');
  const cursorCfg = path.join(home, '.config', 'cursor');
  const grokDir = path.join(home, '.grok');
  switch (shape) {
    case 'agy':
      fs.mkdirSync(gemini, { recursive: true });
      fs.writeFileSync(path.join(gemini, 'probe-gemini.txt'), 'probe-gemini\n');
      break;
    case 'agy-missing': break; // no .gemini at all: empty copy dir + bind, real dir never created
    case 'agy-file': fs.writeFileSync(gemini, 'not-a-dir\n'); break; // fail closed
    case 'agy-symlink-escape': {
      const outside = path.join(root, 'outside-gemini');
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, gemini); // resolves outside $HOME: fail closed
      break;
    }
    case 'cursor':
      fs.mkdirSync(cursorCfg, { recursive: true });
      fs.writeFileSync(path.join(cursorCfg, 'probe-cursor.txt'), 'probe-cursor\n');
      break;
    case 'cursor-missing': break;
    case 'cursor-file': fs.mkdirSync(path.join(home, '.config'), { recursive: true }); fs.writeFileSync(cursorCfg, 'not-a-dir\n'); break;
    case 'grok':
      fs.mkdirSync(path.join(grokDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(grokDir, 'auth.json'), '{"fake":"grok-auth-probe"}\n');
      fs.writeFileSync(path.join(grokDir, 'config.toml'), 'fake = true\n');
      fs.writeFileSync(path.join(grokDir, 'models_cache.json'), '[]\n');
      fs.writeFileSync(path.join(grokDir, 'junk-not-copied.txt'), 'junk\n');
      fs.writeFileSync(path.join(grokDir, 'bin', 'probe-bin'), '#!/bin/sh\necho probe-bin-ran\n', { mode: 0o755 });
      break;
    case 'codex':
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"fake":"codex-auth-probe"}\n');
      break;
    default: throw Error(`unknown shape ${shape}`);
  }
  return home;
}

const RUNNER_FLAGS = { codex: 'IS_CODEX=1', grok: 'IS_GROK=1', agy: '', cursor: 'IS_CURSOR=1', 'cc-shim': 'IS_CCSHIM=1' };

// buildCase runs the extracted sandbox_setup against a fake HOME and returns the
// produced SANDBOX_ARGV plus every path the assertions need.
function buildCase(shape, runnerName, extraEnv = '') {
  const root = fs.realpathSync(mkTestTmp('home-hide-'));
  const home = fakeHome(root, shape);
  const wt = path.join(root, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'probe-wt.txt'), 'probe-wt\n');
  const argvFile = path.join(root, 'argv');
  const flagVar = RUNNER_FLAGS[runnerName] ?? '';
  // PATH carries: a dir under HOME (must be re-bound ro), HOME itself (must NOT be —
  // re-binding it would unmask the tmpfs), a duplicate (dedup), and system dirs.
  const homeBin = path.join(home, 'bin-probe');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
unset TMUX TMUX_PANE TMUX_TMPDIR SANDBOX_OUTBOX BASE NONCLAUDE_HOME_DENY_ACTIVE NONCLAUDE_HOME_DENY_TMPDIR FLEET_READONLY AUTOPILOT_SANDBOX_HIDE_PATHS HETERO_TEST_EXTRA_BIND AUTOPILOT_TEST_ALLOW_HETERO_SEAMS _AP_HOST_TMUX_TMPDIR AUTOPILOT_GATEWAY_TOKEN_DIR AUTOPILOT_ENDPOINTS_ENV CLAUDE_CONFIG_DIR 2>/dev/null || true
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(homeBin)}:${sq(home)}:${sq(homeBin)}:/usr/bin:/bin
${flagVar}
${extraEnv}
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
printf 'SANDBOX_TMP=%s\\n' "$SANDBOX_TMP"
`;
  const r = runBash(script);
  if (r.status !== 0) return { r, root, home, wt, homeBin, argv: null, sandboxTmp: null, argvFile };
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  const sandboxTmp = /^SANDBOX_TMP=(.+)$/m.exec(r.stdout)[1].trim();
  return { r, root, home, wt, homeBin, argv, sandboxTmp, argvFile };
}

function pairs(argv, kind) {
  const out = [];
  for (let i = 0; i < argv.length - 2; i++) if (argv[i] === kind) out.push({ src: argv[i + 1], dst: argv[i + 2] });
  return out;
}
function hasTmpfs(argv, dir) {
  for (let i = 0; i < argv.length - 1; i++) if (argv[i] === '--tmpfs' && argv[i + 1] === dir) return true;
  return false;
}
// Every bind whose SOURCE sits under the fake HOME must be one of the two allowed
// re-binds (a PATH dir ro, the grok bin ro); anything else leaks home contents back in.
function homeSourceBinds(argv, home, allowedSrcs) {
  const all = [...pairs(argv, '--bind'), ...pairs(argv, '--ro-bind')];
  return all.filter(p => p.src.startsWith(`${home}/`) && !allowedSrcs.includes(p.src));
}

// ---------------------------------------------------------------------------
// 1. the four engines: --tmpfs $HOME, no real login-dir bind, login COPY binds
// ---------------------------------------------------------------------------
test('codex: HOME masked, no ~/.codex bind at all (managed home lives in SANDBOX_TMP)', () => {
  const c = buildCase('codex', 'codex');
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(hasTmpfs(c.argv, c.home), '--tmpfs <resolved HOME> present');
  assert.deepEqual(homeSourceBinds(c.argv, c.home, [c.homeBin]), [], 'no bind sourced under HOME beyond the PATH dir');
  assert.ok(!c.argv.some((v, i) => v.includes('.codex') && i > 0 && ['--bind', '--ro-bind'].includes(c.argv[i - 1])), 'no bind touches .codex');
  assert.ok(!c.argv.some(v => v.includes('.codex')), 'argv never names .codex (no copy either)');
});

test('grok: HOME masked, .grok enters as a copy (3 named files, mode 600) + bin ro-bind', () => {
  const c = buildCase('grok', 'grok');
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(hasTmpfs(c.argv, c.home), '--tmpfs <resolved HOME> present');
  const copyDir = path.join(c.sandboxTmp, 'home', '.grok');
  assert.ok(c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === copyDir && c.argv[i + 2] === path.join(c.home, '.grok')), 'copy dir bound to $HOME/.grok');
  assert.ok(c.argv.some((v, i) => v === '--ro-bind' && c.argv[i + 1] === path.join(c.home, '.grok', 'bin') && c.argv[i + 2] === path.join(c.home, '.grok', 'bin')), 'real .grok/bin ro-bound on top');
  assert.deepEqual(homeSourceBinds(c.argv, c.home, [c.homeBin, path.join(c.home, '.grok', 'bin')]), [], 'no other bind sourced under HOME');
  // the copy holds exactly the three named regular files, each chmod 600
  const copied = fs.readdirSync(copyDir).sort();
  assert.deepEqual(copied, ['auth.json', 'config.toml', 'models_cache.json'], 'only the named files copied (junk excluded)');
  for (const f of copied) {
    const mode = fs.statSync(path.join(copyDir, f)).mode & 0o777;
    assert.equal(mode, 0o600, `${f} copied at mode 600`);
  }
  assert.equal(fs.readFileSync(path.join(copyDir, 'auth.json'), 'utf8'), '{"fake":"grok-auth-probe"}\n', 'copy carries the fake login content');
  // the real dir is never bound writable and never modified
  assert.ok(!c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === path.join(c.home, '.grok')), 'real .grok never the bind source');
});

test('agy: HOME masked, existing .gemini enters as a cp -a copy bound writable', () => {
  const c = buildCase('agy', 'agy');
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(hasTmpfs(c.argv, c.home), '--tmpfs <resolved HOME> present');
  const copyDir = path.join(c.sandboxTmp, 'home', '.gemini');
  assert.ok(c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === copyDir && c.argv[i + 2] === path.join(c.home, '.gemini')), 'copy dir bound to $HOME/.gemini');
  assert.equal(fs.readFileSync(path.join(copyDir, 'probe-gemini.txt'), 'utf8'), 'probe-gemini\n', 'cp -a carried the fake state');
  assert.deepEqual(homeSourceBinds(c.argv, c.home, [c.homeBin]), [], 'no bind sourced under HOME beyond the PATH dir');
  assert.ok(!c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === path.join(c.home, '.gemini')), 'real .gemini never the bind source');
});

test('agy: missing .gemini gets an empty copy dir bound; the real dir is NOT created', () => {
  const c = buildCase('agy-missing', 'agy');
  assert.equal(c.r.status, 0, c.r.stderr);
  const copyDir = path.join(c.sandboxTmp, 'home', '.gemini');
  assert.ok(fs.existsSync(copyDir) && fs.readdirSync(copyDir).length === 0, 'empty copy dir created under SANDBOX_TMP/home');
  assert.ok(c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === copyDir && c.argv[i + 2] === path.join(c.home, '.gemini')), 'empty copy bound to $HOME/.gemini');
  assert.ok(!fs.existsSync(path.join(c.home, '.gemini')), 'setup never mkdir-ed the real home dir (old writing deleted)');
});

test('agy: .gemini that is a file, or a symlink escaping HOME, fails closed', () => {
  for (const shape of ['agy-file', 'agy-symlink-escape']) {
    const c = buildCase(shape, 'agy');
    assert.notEqual(c.r.status, 0, `${shape}: sandbox_setup must fail closed`);
    assert.match(c.r.stderr + c.r.stdout, /SETUP_FAILED|gemini/i, `${shape}: visible failure`);
  }
});

test('cursor: HOME masked, existing .config/cursor enters as a copy bound writable', () => {
  const c = buildCase('cursor', 'cursor');
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(hasTmpfs(c.argv, c.home), '--tmpfs <resolved HOME> present');
  const copyDir = path.join(c.sandboxTmp, 'home', '.config', 'cursor');
  assert.ok(c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === copyDir && c.argv[i + 2] === path.join(c.home, '.config', 'cursor')), 'copy dir bound to $HOME/.config/cursor');
  assert.equal(fs.readFileSync(path.join(copyDir, 'probe-cursor.txt'), 'utf8'), 'probe-cursor\n', 'cp -a carried the fake state');
  assert.deepEqual(homeSourceBinds(c.argv, c.home, [c.homeBin]), [], 'no bind sourced under HOME beyond the PATH dir');
  assert.ok(!fs.existsSync(path.join(c.home, '.config', 'cursor', 'probe-cursor.txt.bak')), 'real dir untouched');
});

test('cursor: missing .config/cursor gets an empty copy dir bound; a file source fails closed', () => {
  const c = buildCase('cursor-missing', 'cursor');
  assert.equal(c.r.status, 0, c.r.stderr);
  const copyDir = path.join(c.sandboxTmp, 'home', '.config', 'cursor');
  assert.ok(fs.existsSync(copyDir) && fs.readdirSync(copyDir).length === 0, 'empty copy dir created');
  assert.ok(c.argv.some((v, i) => v === '--bind' && c.argv[i + 1] === copyDir && c.argv[i + 2] === path.join(c.home, '.config', 'cursor')), 'empty copy bound');
  assert.ok(!fs.existsSync(path.join(c.home, '.config')), 'setup never created the real .config');
  const f = buildCase('cursor-file', 'cursor');
  assert.notEqual(f.r.status, 0, 'file source fails closed');
});

test('PATH dirs under HOME are re-bound read-only, deduped; HOME itself is never re-bound', () => {
  for (const [shape, runner] of [['codex', 'codex'], ['grok', 'grok'], ['agy', 'agy'], ['cursor', 'cursor']]) {
    const c = buildCase(shape, runner);
    assert.equal(c.r.status, 0, c.r.stderr);
    const roBin = pairs(c.argv, '--ro-bind').filter(p => p.src === c.homeBin);
    assert.equal(roBin.length, 1, `${runner}: PATH dir re-bound exactly once (dedup), got ${roBin.length}`);
    assert.equal(roBin[0].dst, c.homeBin, `${runner}: re-bind target is the dir itself`);
    const anyHomeItself = [...pairs(c.argv, '--bind'), ...pairs(c.argv, '--ro-bind')].filter(p => p.src === c.home || p.dst === c.home);
    assert.deepEqual(anyHomeItself, [], `${runner}: HOME itself never a bind source or target (tmpfs stays masked)`);
  }
});

// ---------------------------------------------------------------------------
// 2b. symlink escapes: login copies never follow a symlink out of $HOME
// ---------------------------------------------------------------------------
test('symlink escapes fail closed: grok named-file symlink, agy symlink inside .gemini', () => {
  // grok: auth.json is a symlink to a file outside $HOME — it must be skipped,
  // not copied (the resolved target must never enter the worker-visible copy).
  const root = fs.realpathSync(mkTestTmp('home-hide-grok-link-'));
  const home = fakeHome(root, 'grok');
  const secret = path.join(root, 'secret.txt');
  fs.writeFileSync(secret, 'secret\n');
  fs.rmSync(path.join(home, '.grok', 'auth.json'));
  fs.symlinkSync(secret, path.join(home, '.grok', 'auth.json'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1 IS_GROK=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
printf 'SANDBOX_TMP=%s\\n' "$SANDBOX_TMP"
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const st = /^SANDBOX_TMP=(.+)$/m.exec(r.stdout)[1].trim();
  assert.ok(!fs.existsSync(path.join(st, 'home', '.grok', 'auth.json')), 'symlinked auth.json is skipped, not copied');
  assert.ok(fs.existsSync(path.join(st, 'home', '.grok', 'config.toml')), 'regular named files still copy');
  // agy: a symlink inside .gemini pointing outside $HOME fails setup closed.
  const root2 = fs.realpathSync(mkTestTmp('home-hide-agy-link-'));
  const home2 = fakeHome(root2, 'agy');
  fs.symlinkSync(secret, path.join(home2, '.gemini', 'escape'));
  const wt2 = path.join(root2, 'wt'); fs.mkdirSync(wt2);
  const script2 = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home2)} WT=${sq(wt2)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home2, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup
`;
  const r2 = runBash(script2);
  assert.notEqual(r2.status, 0, 'agy copy containing a symlink must fail closed');
  assert.match(r2.stderr, /symlink/);
});

test('PATH symlink alias under $HOME is re-bound at the alias, not only at the target', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-path-alias-'));
  const home = fakeHome(root, 'agy');
  const alias = path.join(home, 'tools');
  fs.symlinkSync(path.join(home, 'bin-probe'), alias);
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(alias)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  const ro = pairs(argv, '--ro-bind');
  assert.ok(ro.some(p => p.src === path.join(home, 'bin-probe') && p.dst === alias), 'alias path re-bound to the resolved dir');
});

test('PATH alias still bound when the canonical dir appears first in PATH', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-path-alias2-'));
  const home = fakeHome(root, 'agy');
  const alias = path.join(home, 'tools');
  fs.symlinkSync(path.join(home, 'bin-probe'), alias);
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home, 'bin-probe'))}:${sq(alias)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  assert.ok(pairs(argv, '--ro-bind').some(p => p.src === path.join(home, 'bin-probe') && p.dst === alias), 'alias re-bound even after canonical dedup');
});

test('agy internal relative symlink inside the copy is allowed; absolute escape is not', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-agy-internal-'));
  const home = fakeHome(root, 'agy');
  fs.writeFileSync(path.join(home, '.gemini', 'real.txt'), 'real\n');
  fs.symlinkSync('real.txt', path.join(home, '.gemini', 'alias.txt'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup
`;
  assert.equal(runBash(script).status, 0, 'internal relative symlink must not fail setup');
});

test('PATH alias whose target is inside the worktree is still bound at the alias', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-path-wt-alias-'));
  const home = fakeHome(root, 'agy');
  const wt = path.join(home, 'worktree'); fs.mkdirSync(path.join(wt, 'bin'), { recursive: true });
  const alias = path.join(home, 'tools');
  fs.symlinkSync(path.join(wt, 'bin'), alias);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(alias)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  assert.ok(pairs(argv, '--ro-bind').some(p => p.src === path.join(wt, 'bin') && p.dst === alias), 'worktree-target alias re-bound');
});

test('agy symlink to the copy root itself is allowed', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-agy-rootlink-'));
  const home = fakeHome(root, 'agy');
  fs.symlinkSync('.', path.join(home, '.gemini', 'self'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup
`;
  assert.equal(runBash(script).status, 0, 'symlink resolving to the copy root must not fail setup');
});

test('PATH alias to a target outside $HOME is still bound at the alias', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-path-outside-'));
  const home = fakeHome(root, 'agy');
  const outside = path.join(root, 'opt-tools'); fs.mkdirSync(outside);
  const alias = path.join(home, 'tools');
  fs.symlinkSync(outside, alias);
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(alias)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  assert.ok(pairs(argv, '--ro-bind').some(p => p.src === outside && p.dst === alias), 'outside-target alias re-bound');
});

test('PATH ancestor of the worktree: ro-bind does not cover the writable WT bind', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-path-ancestor-'));
  const home = fakeHome(root, 'agy');
  const wt = path.join(home, 'tools', 'project'); fs.mkdirSync(wt, { recursive: true });
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home, 'tools'))}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  const binds = pairs(argv, '--bind').filter(p => p.src === wt && p.dst === wt);
  assert.ok(binds.length >= 2, 'WT bound again after the ancestor ro-bind');
  assert.ok(argv.lastIndexOf(wt) > argv.indexOf('--ro-bind', argv.indexOf(path.join(home, 'tools'))), 'final WT bind comes after the ancestor ro-bind');
});

test('agy absolute symlink into the original login dir is allowed (bind covers it)', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-agy-abslink-'));
  const home = fakeHome(root, 'agy');
  fs.writeFileSync(path.join(home, '.gemini', 'state'), 'state\n');
  fs.symlinkSync(path.join(home, '.gemini', 'state'), path.join(home, '.gemini', 'current'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup
`;
  assert.equal(runBash(script).status, 0, 'absolute link into the original login dir must not fail setup');
});

test('PATH alias pointing at $HOME or its ancestor is never bound (would unmask home)', () => {
  for (const target of ['home', 'parent']) {
    const root = fs.realpathSync(mkTestTmp('home-hide-path-leak-'));
    const home = fakeHome(root, 'agy');
    const alias = path.join(home, 'tools');
    fs.symlinkSync(target === 'home' ? home : path.dirname(home), alias);
    const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
    const argvFile = path.join(root, 'argv');
    const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(alias)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
    const r = runBash(script);
    assert.equal(r.status, 0, r.stderr);
    const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
    assert.ok(!pairs(argv, '--ro-bind').some(p => p.dst === alias), `${target}: alias must not be bound`);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('grok .grok/bin symlink to an outside dir is re-bound at its target', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-grok-binlink-'));
  const home = fakeHome(root, 'grok');
  const outside = path.join(root, 'opt-grok-bin'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'probe-bin'), '#!/bin/sh\necho probe-bin-ran\n', { mode: 0o755 });
  fs.rmSync(path.join(home, '.grok', 'bin'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, '.grok', 'bin'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1 IS_GROK=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  assert.ok(pairs(argv, '--ro-bind').some(p => p.src === outside && p.dst === path.join(home, '.grok', 'bin')), 'symlinked .grok/bin re-bound at resolved target');
});

test('non-canonical PATH spellings of the worktree get no read-only alias bind', () => {
  for (const spelling of ['slash', 'dot']) {
    const root = fs.realpathSync(mkTestTmp('home-hide-wt-spelling-'));
    const home = fakeHome(root, 'agy');
    const wt = path.join(home, 'worktree'); fs.mkdirSync(wt, { recursive: true });
    const pathEntry = spelling === 'slash' ? `${wt}/` : `${wt}/.`;
    const argvFile = path.join(root, 'argv');
    const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1
export PATH=${sq(pathEntry)}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
`;
    const r = runBash(script);
    assert.equal(r.status, 0, r.stderr);
    const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
    assert.ok(!pairs(argv, '--ro-bind').some(p => p.src === wt), `${spelling}: no ro-bind over the writable WT bind`);
    assert.ok(pairs(argv, '--bind').some(p => p.src === wt && p.dst === wt), `${spelling}: WT still writable-bound`);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('grok .grok parent symlink: no named files copied from outside $HOME', () => {
  const root = fs.realpathSync(mkTestTmp('home-hide-grok-parent-'));
  const home = fakeHome(root, 'grok');
  const outside = path.join(root, 'outside-grok');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'auth.json'), '{"outside":true}\n');
  fs.rmSync(path.join(home, '.grok'), { recursive: true });
  fs.symlinkSync(outside, path.join(home, '.grok'));
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt);
  const argvFile = path.join(root, 'argv');
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=${sq(home)} WT=${sq(wt)} RUNNER_RESOLVED=1 IS_GROK=1
export PATH=${sq(path.join(home, 'bin-probe'))}:/usr/bin:/bin
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${sq(argvFile)}
printf 'SANDBOX_TMP=%s\\n' "$SANDBOX_TMP"
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const st = /^SANDBOX_TMP=(.+)$/m.exec(r.stdout)[1].trim();
  assert.ok(!fs.existsSync(path.join(st, 'home', '.grok', 'auth.json')), 'parent-symlink files never copied');
});

// ---------------------------------------------------------------------------
// 2. masks skipped under HOME masking; the trailing unsetenvs stay
// ---------------------------------------------------------------------------
test('HOME masking skips the .claude/.claude.json masks and the deny-args merge; TMUX unsetenvs stay', () => {
  const extra = `
mkdir -p "$HOME/.claude"
printf 'fake\\n' > "$HOME/.claude.json"
NONCLAUDE_HOME_DENY_ACTIVE=1
NONCLAUDE_HOME_DENY_BWRAP_ARGS=(--ro-bind /nonexistent-fake-deny-src /nonexistent-fake-deny-dst)
`;
  const c = buildCase('agy', 'agy', extra);
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(hasTmpfs(c.argv, c.home), '--tmpfs <resolved HOME> present');
  assert.ok(!c.argv.includes('/nonexistent-fake-deny-src'), 'deny-args merge skipped (HOME tmpfs covers its targets)');
  assert.ok(!c.argv.some((v, i) => (v === path.join(c.home, '.claude') || v === path.join(c.home, '.claude.json')) && ['--ro-bind'].includes(c.argv[i - 1])), '.claude/.claude.json masks skipped');
  for (const v of ['TMUX', 'TMUX_PANE', 'TMUX_TMPDIR']) {
    assert.ok(c.argv.some((x, i) => x === '--unsetenv' && c.argv[i + 1] === v), `trailing --unsetenv ${v} still kept`);
  }
});

// ---------------------------------------------------------------------------
// 3. negative control: masking OFF for the other runners and for HOME=/
// ---------------------------------------------------------------------------
test('negative control: cc-shim gets no --tmpfs HOME; HOME=/ is never masked', () => {
  const c = buildCase('agy', 'cc-shim');
  assert.equal(c.r.status, 0, c.r.stderr);
  assert.ok(!hasTmpfs(c.argv, c.home), 'cc-shim: no --tmpfs HOME (masking is for the four engines only)');
  assert.deepEqual(homeSourceBinds(c.argv, c.home, []), [], 'cc-shim: nothing under HOME re-bound as a source');
  assert.ok(pairs(c.argv, '--ro-bind').some(p => p.dst === path.join(c.home, '.ssh')), 'cc-shim: the old ~/.ssh mask still runs (masking off = old behavior)');
  const root = fs.realpathSync(mkTestTmp('home-hide-slash-'));
  const script = `
${CURRENT_RUNNER_FN}
${SANDBOX_SETUP_FN}
export HOME=/ WT=${sq(path.join(root, 'wt'))} RUNNER_RESOLVED=1 IS_CCSHIM=1
mkdir -p "$WT"
sandbox_setup || { echo SETUP_FAILED >&2; exit 3; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}"
`;
  const r = runBash(script);
  assert.equal(r.status, 0, r.stderr);
  const argv = r.stdout.split('\0').filter(Boolean);
  assert.ok(!hasTmpfs(argv, '/'), 'HOME=/ is never tmpfs-masked');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 4. the rail gate: --sandbox bwrap for the four on the host root, refusal kept
// ---------------------------------------------------------------------------
function gateCase(envAssignments) {
  const script = `
die_precondition() { echo "DIE: $*" >&2; exit 42; }
cursor_is_enabled_id() { return 1; }
_local_sealed_root_default() { :; }
sandbox_preflight() { echo PREFLIGHT_OK; }
require_local_implementer_sandbox() { :; }
${CURRENT_RUNNER_FN}
${SET_RUNNER_FN}
SANDBOX=bwrap SANDBOX_ROOT=host FLEET_READONLY=0 MODEL_IS_DEFAULT=0
${envAssignments}
set_runner_flags
printf 'NAME=%s\\n' "$(current_runner_name)"
`;
  return runBash(script);
}

test('gate: the four engines pass the host-root bwrap gate; every other runner still dies', () => {
  for (const [runner, model, name] of [
    ['codex', 'gpt-5.2-codex', 'codex'],
    ['grok', 'grok-4.5', 'grok'],
    ['agy', 'gemini-3.7-flash-high', 'agy'],
    ['cursor', 'cursor-grok-4.5-high', 'cursor'],
    ['auto', 'grok-4.5', 'grok'],
    ['auto', 'some-unmatched-model', 'agy'],
  ]) {
    const r = gateCase(`RUNNER=${sq(runner)} MODEL=${sq(model)}`);
    assert.equal(r.status, 0, `${runner}:${model} must pass the gate: ${r.stderr}`);
    assert.match(r.stdout, /PREFLIGHT_OK/, `${runner}:${model} reaches sandbox_preflight`);
    assert.ok(r.stdout.includes(`NAME=${name}`), `${runner}:${model} resolves to ${name}`);
  }
  for (const runner of ['pi', 'kimi', 'qoderclicn', 'claude-native']) {
    const r = gateCase(`RUNNER=${sq(runner)} MODEL=some-model`);
    assert.equal(r.status, 42, `${runner} must still be refused`);
    assert.match(r.stderr, /DIE:/, `${runner}: refusal names the reason`);
  }
  // regressions: cc-shim and the one cloud-fallback re-exec keep their pass
  const shim = gateCase('RUNNER=cc-shim MODEL=some-model');
  assert.equal(shim.status, 0, shim.stderr);
  assert.match(shim.stdout, /PREFLIGHT_OK/);
  const fb = gateCase('RUNNER=pi MODEL=some-model\nAUTOPILOT_HETERO_FELL_BACK=1');
  assert.equal(fb.status, 0, fb.stderr);
  assert.match(fb.stdout, /PREFLIGHT_OK/);
  // the exam arm is untouched: a login-bound engine is still refused there
  const exam = gateCase('RUNNER=codex MODEL=gpt-5.2-codex\nSANDBOX_ROOT=exam');
  assert.equal(exam.status, 42);
  assert.match(exam.stderr, /這個引擎目前不能在隔離下考/);
});

// ---------------------------------------------------------------------------
// 5. live probe under bwrap (skipped when the host cannot start one)
// ---------------------------------------------------------------------------
test('live: masked home hides probes, login copies and PATH dir work, real login dir untouched', { skip: BWRAP_OK ? false : 'bwrap cannot start on this host (kernel namespace policy); argv assertions above still ran' }, () => {
  const probes = {
    codex: { shape: 'codex', mustNot: ['LEAK_HOME', 'LEAK_SSH', 'LEAK_REPO', 'LEAK_CODEX'], must: ['WT_OK', 'PATHTOOL_OK'] },
    grok: { shape: 'grok', mustNot: ['LEAK_HOME', 'LEAK_SSH', 'LEAK_REPO', 'LEAK_GROK_JUNK'], must: ['WT_OK', 'PATHTOOL_OK', 'GROK_AUTH_OK', 'GROK_BIN_OK', 'GROK_WRITE_OK'] },
    agy: { shape: 'agy', mustNot: ['LEAK_HOME', 'LEAK_SSH', 'LEAK_REPO'], must: ['WT_OK', 'PATHTOOL_OK', 'AGY_GEMINI_OK', 'AGY_WRITE_OK'] },
    cursor: { shape: 'cursor', mustNot: ['LEAK_HOME', 'LEAK_SSH', 'LEAK_REPO'], must: ['WT_OK', 'PATHTOOL_OK', 'CURSOR_OK', 'CURSOR_WRITE_OK'] },
  };
  for (const [runner, p] of Object.entries(probes)) {
    const c = buildCase(p.shape, runner);
    assert.equal(c.r.status, 0, `${runner}: setup: ${c.r.stderr}`);
    const probeCmd = [
      'out=""',
      'cat "$WT/probe-wt.txt" >/dev/null 2>&1 && out="$out WT_OK"',
      'cat "$HOME/probe-home.txt" >/dev/null 2>&1 && out="$out LEAK_HOME"',
      'cat "$HOME/.ssh/probe" >/dev/null 2>&1 && out="$out LEAK_SSH"',
      'cat "$HOME/other-repo/probe" >/dev/null 2>&1 && out="$out LEAK_REPO"',
      'probe-tool >/dev/null 2>&1 && out="$out PATHTOOL_OK"',
    ];
    if (runner === 'grok') {
      probeCmd.push(
        'grep -q grok-auth-probe "$HOME/.grok/auth.json" 2>/dev/null && out="$out GROK_AUTH_OK"',
        'cat "$HOME/.grok/junk-not-copied.txt" >/dev/null 2>&1 && out="$out LEAK_GROK_JUNK"',
        '"$HOME/.grok/bin/probe-bin" 2>/dev/null | grep -q probe-bin-ran && out="$out GROK_BIN_OK"',
        'echo w > "$HOME/.grok/session-new" 2>/dev/null && out="$out GROK_WRITE_OK"',
      );
    } else if (runner === 'agy') {
      probeCmd.push(
        'cat "$HOME/.gemini/probe-gemini.txt" >/dev/null 2>&1 && out="$out AGY_GEMINI_OK"',
        'echo w > "$HOME/.gemini/was-live" 2>/dev/null && out="$out AGY_WRITE_OK"',
      );
    } else if (runner === 'cursor') {
      probeCmd.push(
        'cat "$HOME/.config/cursor/probe-cursor.txt" >/dev/null 2>&1 && out="$out CURSOR_OK"',
        'echo w > "$HOME/.config/cursor/token-refresh" 2>/dev/null && out="$out CURSOR_WRITE_OK"',
      );
    } else if (runner === 'codex') {
      probeCmd.push('cat "$HOME/.codex/auth.json" >/dev/null 2>&1 && out="$out LEAK_CODEX"');
    }
    probeCmd.push('printf "MARKS:%s\\n" "$out"');
    const script = `
mapfile -d '' -t A < ${sq(c.argvFile)}
"\${A[@]}" sh -c ${sq(probeCmd.join('\n'))}
`;
    // The bwrap argv carries --setenv PATH from the setup PATH; pass the same
    // fixture PATH to the outer process too so the probe does not depend on
    // which variable the harness happens to read.
    const r = runBash(script, { WT: c.wt, HOME: c.home, PATH: `${c.homeBin}:${process.env.PATH}` });
    assert.equal(r.status, 0, `${runner}: live probe failed: ${r.stderr}`);
    const marks = (/MARKS:(.*)/.exec(r.stdout) || [, ''])[1];
    for (const m of p.must) assert.ok(marks.includes(m), `${runner}: missing ${m} (marks:${marks})`);
    for (const m of p.mustNot) assert.ok(!marks.includes(m), `${runner}: ${m} (marks:${marks})`);
    // writes landed in the COPY, never in the real login dir
    if (runner === 'agy') assert.ok(!fs.existsSync(path.join(c.home, '.gemini', 'was-live')), 'agy write hit the copy, not the real .gemini');
    if (runner === 'grok') assert.ok(!fs.existsSync(path.join(c.home, '.grok', 'session-new')), 'grok write hit the copy, not the real .grok');
    if (runner === 'cursor') assert.ok(!fs.existsSync(path.join(c.home, '.config', 'cursor', 'token-refresh')), 'cursor write hit the copy, not the real dir');
  }
});