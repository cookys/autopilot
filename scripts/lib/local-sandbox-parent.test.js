'use strict';

// local-sandbox-parent selection rules (2026-12-22): config key/env, then the
// fast-disk root, then the passed temp dir, then /tmp, then /var/tmp as the
// last resort (fleet 01MB30XNN891MBFXA979TJMBB3). A candidate must resolve, have no
// .git ancestor, not be tmpfs/ramfs (statfs injection keeps this host-independent)
// and not sit under /run/user or /dev/shm. A configured-but-unusable value is a
// hard error, never a silent fallback.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MOD = require('./local-sandbox-parent.js');
const UID = process.getuid();
const EXT_TYPE = 0xef53;
const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;
const PARENT_NAME = `autopilot-local-sbx-${UID}`;
const REPO = path.resolve(__dirname, '..', '..');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

function homeWithConfig(cfg) {
  const home = mkTmp('lsb-home-');
  const dir = path.join(home, '.autopilot');
  fs.mkdirSync(dir, { recursive: true });
  if (cfg !== undefined) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  return home;
}

function cleanup(...dirs) {
  for (const d of dirs) {
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
}

function envWithoutConfig(extra = {}) {
  const env = { ...process.env };
  delete env.AUTOPILOT_LOCAL_SANDBOX_PARENT;
  delete env.AUTOPILOT_CONFIG_FILE;
  delete env.XDG_RUNTIME_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

test('temp dir on tmpfs: falls through to the next usable candidate (/tmp)', () => {
  const base = mkTmp('lsb-tmpfs-');
  const home = homeWithConfig({});
  try {
    const realBase = fs.realpathSync(base);
    const statfs = (p) => ({ type: p === realBase ? TMPFS_MAGIC : EXT_TYPE });
    const got = MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs, fastRoot: null });
    assert.equal(got, path.join(fs.realpathSync('/tmp'), PARENT_NAME));
  } finally {
    cleanup(base, home);
  }
});

test('temp dir on ramfs is also rejected', () => {
  const base = mkTmp('lsb-ramfs-');
  const home = homeWithConfig({});
  try {
    const realBase = fs.realpathSync(base);
    const statfs = (p) => ({ type: p === realBase ? RAMFS_MAGIC : EXT_TYPE });
    const got = MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs, fastRoot: null });
    assert.equal(got, path.join(fs.realpathSync('/tmp'), PARENT_NAME));
  } finally {
    cleanup(base, home);
  }
});

test('config key local_sandbox_parent qualifies and is adopted before the temp dir', () => {
  const good = mkTmp('lsb-cfg-good-');
  const base = mkTmp('lsb-cfg-temp-');
  const home = homeWithConfig({ local_sandbox_parent: good });
  try {
    const realBase = fs.realpathSync(base);
    const statfs = (p) => ({ type: p === realBase ? TMPFS_MAGIC : EXT_TYPE });
    const got = MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs });
    assert.equal(got, path.join(fs.realpathSync(good), PARENT_NAME));
  } finally {
    cleanup(good, base, home);
  }
});

test('env AUTOPILOT_LOCAL_SANDBOX_PARENT overrides the config key', () => {
  const fromCfg = mkTmp('lsb-cfg-a-');
  const fromEnv = mkTmp('lsb-cfg-b-');
  const home = homeWithConfig({ local_sandbox_parent: fromCfg });
  try {
    const got = MOD.localSandboxWorktreeParent('/tmp', {
      env: { AUTOPILOT_LOCAL_SANDBOX_PARENT: fromEnv },
      home,
      statfs: () => ({ type: EXT_TYPE }),
    });
    assert.equal(got, path.join(fs.realpathSync(fromEnv), PARENT_NAME));
  } finally {
    cleanup(fromCfg, fromEnv, home);
  }
});

test('config key on tmpfs throws and does not fall back to the temp dir', () => {
  const bad = mkTmp('lsb-cfg-tmpfs-');
  const goodTemp = mkTmp('lsb-cfg-temp-good-');
  const home = homeWithConfig({ local_sandbox_parent: bad });
  try {
    const realBad = fs.realpathSync(bad);
    const statfs = (p) => ({ type: p === realBad ? TMPFS_MAGIC : EXT_TYPE });
    let err;
    try {
      MOD.localSandboxWorktreeParent(goodTemp, { env: {}, home, statfs });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected the configured tmpfs path to throw');
    assert.match(err.message, /local_sandbox_parent/);
    assert.match(err.message, /AUTOPILOT_LOCAL_SANDBOX_PARENT/);
    assert.match(err.message, /tmpfs/i);
  } finally {
    cleanup(bad, goodTemp, home);
  }
});

test('config key under /run/user throws and does not fall back', () => {
  const goodTemp = mkTmp('lsb-cfg-masked-temp-');
  const home = homeWithConfig({ local_sandbox_parent: '/run/user/some-seat' });
  try {
    let err;
    try {
      MOD.localSandboxWorktreeParent(goodTemp, { env: {}, home, statfs: () => ({ type: EXT_TYPE }) });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected a /run/user config value to throw');
    assert.match(err.message, /local_sandbox_parent/);
    assert.match(err.message, /\/run\/user/);
  } finally {
    cleanup(goodTemp, home);
  }
});

test('all candidates fail: error names every candidate, each reason, and the key to set', () => {
  const base = mkTmp('lsb-allbad-');
  const home = homeWithConfig({});
  try {
    let err;
    try {
      MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs: () => ({ type: TMPFS_MAGIC }), fastRoot: null });
    } catch (e) {
      err = e;
    }
    assert.ok(err, 'expected all-candidates failure to throw');
    const msg = err.message;
    assert.ok(msg.includes(base), `message names temp dir: ${msg}`);
    assert.ok(msg.includes('/tmp'), `message names /tmp: ${msg}`);
    assert.ok(msg.includes('/var/tmp'), `message names the /var/tmp last resort: ${msg}`);
    assert.ok(msg.includes('local_sandbox_parent'), `message names the config key: ${msg}`);
    assert.ok(msg.includes('AUTOPILOT_LOCAL_SANDBOX_PARENT'), `message names the env key: ${msg}`);
    assert.ok(/tmpfs/i.test(msg), `message includes the tmpfs reason: ${msg}`);
  } finally {
    cleanup(base, home);
  }
});

test('a qualified temp dir returns the same parent path as before', () => {
  const base = mkTmp('lsb-good-temp-');
  const home = homeWithConfig({});
  try {
    const got = MOD.localSandboxWorktreeParent(base, {
      env: {},
      home,
      fastRoot: null,
      statfs: () => ({ type: EXT_TYPE }),
    });
    const expected = path.join(fs.realpathSync(base), PARENT_NAME);
    assert.equal(got, expected);
    assert.equal(fs.statSync(got).mode & 0o777, 0o700);
  } finally {
    cleanup(base, home);
  }
});

test('no fast root, tmpfs temp dir and /tmp: /var/tmp is the last resort', (t) => {
  if (!fs.existsSync('/var/tmp')) {
    t.skip('/var/tmp does not exist on this host');
    return;
  }
  const base = mkTmp('lsb-vartmp-');
  const home = homeWithConfig({});
  try {
    const realBase = fs.realpathSync(base);
    const realTmp = fs.realpathSync('/tmp');
    const statfs = (p) => ({ type: p === realBase || p === realTmp ? TMPFS_MAGIC : EXT_TYPE });
    const got = MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs, fastRoot: null });
    assert.equal(got, path.join(fs.realpathSync('/var/tmp'), PARENT_NAME));
  } finally {
    cleanup(base, home);
  }
});

test('engine and shell resolve the same local sandbox parent', (t) => {
  const base = mkTmp('lsb-parity-');
  const home = homeWithConfig({});
  const prompt = path.join(base, 'prompt.md');
  fs.writeFileSync(prompt, 'x\n');
  const env = envWithoutConfig({
    HOME: home,
    TMPDIR: base,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'),
  });
  try {
    // Host guard: the parity answer must be a real directory this host can use.
    // A host with no fast root, a tmpfs temp dir and no /var/tmp has no default
    // candidate at all (both sides exit 1); there is nothing to parity-check
    // (fleet 01MB30XNN891MBFXA979TJMBB3 review environment).
    try {
      MOD.sandboxBase(base, { env, home, statfs: fs.statfsSync });
    } catch (_e) {
      t.skip('host has no usable default candidate disk (no fast root, tmpfs /tmp, no /var/tmp)');
      return;
    }
    const source = path.join(REPO, 'scripts', 'lib', 'local-sandbox-endpoint.sh');
    const shell = spawnSync(
      'timeout',
      ['10', 'bash', '-c', `source ${JSON.stringify(source)}; local_sandbox_worktree_parent`],
      { cwd: base, env, encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(shell.status, 0, shell.stderr);
    const shellParent = shell.stdout.trim();

    const code = [
      'const { buildImplementationArgs } = require(process.argv[1]);',
      'const args = buildImplementationArgs({',
      '  roster: {',
      '    implementer_engine: "Qwen3.8-27B-QUASAR-NVFP4",',
      '    implementer_effort: "high",',
      '    implementer_runner: "auto",',
      '    implementer_endpoint: "qwen_local",',
      '  },',
      '  promptFile: process.argv[2],',
      '  branch: "feat/x",',
      '  base: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",',
      '  cwd: process.cwd(),',
      '});',
      'const i = args.indexOf("--worktree-parent");',
      'if (i < 0) process.exit(2);',
      'process.stdout.write(args[i + 1]);',
    ].join('\n');
    const engine = spawnSync(
      'timeout',
      ['10', process.execPath, '-e', code, path.join(REPO, 'src', 'engine', 'autopilot-engine.js'), prompt],
      { cwd: base, env, encoding: 'utf8', timeout: 15000 },
    );
    assert.equal(engine.status, 0, engine.stderr);
    const engineParent = engine.stdout.trim();
    assert.equal(path.basename(shellParent), PARENT_NAME);
    assert.equal(engineParent, shellParent);
  } finally {
    cleanup(base, home);
  }
});

test('negative control: removing the tmpfs check makes the tmpfs temp-dir case red', () => {
  const srcPath = path.join(__dirname, 'local-sandbox-parent.js');
  const cfgPath = path.join(__dirname, 'config-path.js');
  const src = fs.readFileSync(srcPath, 'utf8');
  let mutant = src.replace(
    "require('./config-path.js')",
    `require(${JSON.stringify(cfgPath)})`,
  );
  const re = /if\s*\(\s*type\s*===\s*TMPFS_MAGIC\s*\|\|\s*type\s*===\s*RAMFS_MAGIC\s*\)/;
  assert.ok(re.test(mutant), 'tmpfs check line was not found to mutate');
  mutant = mutant.replace(re, 'if (false)');

  const mutantDir = mkTmp('lsb-mutant-');
  mutant = mutant.replace(
    "require('./runtime-paths.js')",
    `require(${JSON.stringify(path.join(__dirname, 'runtime-paths.js'))})`,
  );
  const base = mkTmp('lsb-mutant-tmpfs-');
  const home = homeWithConfig({});
  try {
    const mutantFile = path.join(mutantDir, 'local-sandbox-parent.js');
    fs.writeFileSync(mutantFile, mutant);
    const realBase = fs.realpathSync(base);
    const statfs = (p) => ({ type: p === realBase ? TMPFS_MAGIC : EXT_TYPE });

    const green = MOD.localSandboxWorktreeParent(base, { env: {}, home, statfs, fastRoot: null });
    assert.equal(green, path.join(fs.realpathSync('/tmp'), PARENT_NAME));

    const mutantMod = require(mutantFile);
    const red = mutantMod.localSandboxWorktreeParent(base, { env: {}, home, statfs, fastRoot: null });
    assert.equal(red, path.join(realBase, PARENT_NAME));
    assert.notEqual(red, green);
  } finally {
    cleanup(mutantDir, base, home);
  }
});

test('unset config: fast root (AUTOPILOT_FAST_ROOT) wins over the temp dir', () => {
  const fast = mkTmp('lsb-fastroot-');
  const base = mkTmp('lsb-fastroot-temp-');
  const home = homeWithConfig({});
  try {
    const got = MOD.localSandboxWorktreeParent(base, {
      env: { AUTOPILOT_FAST_ROOT: fast },
      home,
      statfs: () => ({ type: EXT_TYPE }),
    });
    assert.equal(got, path.join(fs.realpathSync(fast), PARENT_NAME));
  } finally {
    cleanup(fast, base, home);
  }
});

test('unset config: fast root on tmpfs falls through to the temp dir', () => {
  const fast = mkTmp('lsb-fast-tmpfs-');
  const base = mkTmp('lsb-fast-tmpfs-temp-');
  const home = homeWithConfig({});
  try {
    const realFast = fs.realpathSync(fast);
    const statfs = (p) => ({ type: p === realFast ? TMPFS_MAGIC : EXT_TYPE });
    const got = MOD.localSandboxWorktreeParent(base, {
      env: { AUTOPILOT_FAST_ROOT: fast },
      home,
      statfs,
    });
    assert.equal(got, path.join(fs.realpathSync(base), PARENT_NAME));
  } finally {
    cleanup(fast, base, home);
  }
});

test('unset config: AUTOPILOT_FAST_ROOT=off keeps the temp dir default', () => {
  const base = mkTmp('lsb-fast-off-');
  const home = homeWithConfig({});
  try {
    const got = MOD.localSandboxWorktreeParent(base, {
      env: { AUTOPILOT_FAST_ROOT: 'off' },
      home,
      statfs: () => ({ type: EXT_TYPE }),
    });
    assert.equal(got, path.join(fs.realpathSync(base), PARENT_NAME));
  } finally {
    cleanup(base, home);
  }
});

test('unset config: fast-root file under HOME is used before the temp dir', () => {
  const fast = mkTmp('lsb-fast-file-');
  const base = mkTmp('lsb-fast-file-temp-');
  const home = homeWithConfig({});
  const cfgDir = path.join(home, '.config', 'autopilot');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'fast-root'), `${fast}\n`);
  try {
    const got = MOD.localSandboxWorktreeParent(base, {
      env: {},
      home,
      statfs: () => ({ type: EXT_TYPE }),
    });
    assert.equal(got, path.join(fs.realpathSync(fast), PARENT_NAME));
  } finally {
    cleanup(fast, base, home);
  }
});
