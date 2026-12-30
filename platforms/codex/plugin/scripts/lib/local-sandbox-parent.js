'use strict';

// One per-uid local-implementer worktree parent. The shell
// (scripts/lib/local-sandbox-endpoint.sh) and src/engine/autopilot-engine.js
// both call localSandboxWorktreeParent. Node built-ins only.
//
// Candidate order (first qualified base wins):
//   a. config key local_sandbox_parent (env AUTOPILOT_LOCAL_SANDBOX_PARENT wins);
//      an absolute path is required. A configured but unusable value throws;
//      it never silently falls back to another candidate.
//   b. the host fast-disk root (AUTOPILOT_FAST_ROOT, else ~/.config/autopilot/
//      fast-root, else /fast/<user> when writable; "off" disables). fleet
//      01MB30XNN891MBFXA979TJMBB3: the unset default lands on the fast root,
//      not on /tmp. A fast root that does not qualify falls
//      through like any other default candidate.
//   c. the passed temp directory (${TMPDIR:-/tmp} from the shell, os.tmpdir()
//      from the engine).
//   d. /tmp.
//   e. /var/tmp, the last resort: a non-tmpfs disk for a host with no fast
//      root and a tmpfs temp dir (re-added by the fleet
//      01MB30XNN891MBFXA979TJMBB3 review after the fast-root default dropped
//      it and left such hosts without a non-tmpfs candidate).
// A candidate is qualified when realpath resolves, it has no .git ancestor,
// its filesystem is not tmpfs or ramfs (fs.statfsSync type; injectable through
// the second argument's statfs property), and it is not under /run/user or
// /dev/shm (paths the bwrap sandbox masks). When every candidate fails the
// error lists each candidate with its reason and names the key to set. The
// candidate is <base>/autopilot-local-sbx-<uid>. mkdir mode 0700 (EEXIST is
// fine), then one lstat: a real directory, this uid, mode 0700. Anything else
// throws. The caller refuses the dispatch.
//
// CLI: node scripts/lib/local-sandbox-parent.js <temp-dir>
//   prints the parent path and exits 0, or exits 1.

const fs = require('fs');
const path = require('path');
const { configPath } = require('./config-path.js');
const { fastRootRaw } = require('./runtime-paths.js');

const CONFIG_KEY = 'local_sandbox_parent';
const ENV_KEY = 'AUTOPILOT_LOCAL_SANDBOX_PARENT';
const TMPFS_MAGIC = 0x01021994;
const RAMFS_MAGIC = 0x858458f6;
const MASKED_PATHS = ['/run/user', '/dev/shm'];

function tempBaseHasGitAncestor(start) {
  if (typeof start !== 'string' || !path.isAbsolute(start)) {
    throw new Error('tempBaseHasGitAncestor requires an absolute path');
  }
  let dir = start;
  for (;;) {
    try {
      fs.lstatSync(path.join(dir, '.git'));
      return true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function ensureMode0700Owned(dir) {
  if (typeof process.getuid !== 'function') {
    throw new Error('local sandbox worktree parent requires process.getuid()');
  }
  const uid = process.getuid();
  const prev = process.umask(0o077);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error;
  } finally {
    process.umask(prev);
  }
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`local sandbox worktree parent is not a real directory: ${dir}`);
  }
  if (st.uid !== uid) {
    throw new Error(`local sandbox worktree parent owner is not uid ${uid}: ${dir}`);
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new Error(`local sandbox worktree parent mode is not 0700: ${dir}`);
  }
  return dir;
}

function hasValue(raw) {
  return raw !== undefined && raw !== null && !(typeof raw === 'string' && raw.trim() === '');
}

function isUnderPath(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function isSandboxMaskedPath(target) {
  const abs = path.resolve(target);
  return MASKED_PATHS.some((masked) => isUnderPath(path.resolve(masked), abs));
}

function configuredLocalSandboxParent(env, home) {
  if (hasValue(env[ENV_KEY])) {
    return { source: `environment ${ENV_KEY}`, value: env[ENV_KEY] };
  }
  let file;
  let cfg;
  try {
    file = configPath({ env, home });
    cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_error) {
    return null;
  }
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && hasValue(cfg.local_sandbox_parent)) {
    return { source: `config key ${CONFIG_KEY} in ${file}`, value: cfg.local_sandbox_parent };
  }
  return null;
}

function evaluateCandidate(raw, opts) {
  const o = opts || {};
  if (typeof raw !== 'string' || raw === '') {
    return { ok: false, reason: 'not set' };
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, reason: `not an absolute path: ${JSON.stringify(raw)}` };
  }
  if (isSandboxMaskedPath(raw)) {
    return { ok: false, reason: `under a sandbox-masked path (/run/user or /dev/shm): ${raw}` };
  }
  let real;
  try {
    real = fs.realpathSync(raw);
  } catch (error) {
    const why = error && (error.code || error.message) ? (error.code || error.message) : error;
    return { ok: false, reason: `realpath failed (${why}): ${raw}` };
  }
  if (typeof real !== 'string' || !path.isAbsolute(real)) {
    return { ok: false, reason: `realpath is not an absolute path: ${raw}` };
  }
  if (isSandboxMaskedPath(real)) {
    return { ok: false, reason: `under a sandbox-masked path (/run/user or /dev/shm): ${real}` };
  }
  let hasGit;
  try {
    hasGit = tempBaseHasGitAncestor(real);
  } catch (error) {
    return { ok: false, reason: `cannot inspect ancestors: ${error && error.message ? error.message : error}` };
  }
  if (hasGit) {
    return { ok: false, reason: `has a .git ancestor: ${real}` };
  }
  const statfs = typeof o.statfs === 'function' ? o.statfs : fs.statfsSync;
  let st;
  try {
    st = statfs(real);
  } catch (error) {
    const why = error && (error.code || error.message) ? (error.code || error.message) : error;
    return { ok: false, reason: `statfs failed (${why}): ${real}` };
  }
  if (!st || st.type === undefined || st.type === null) {
    return { ok: false, reason: `statfs returned no filesystem type: ${real}` };
  }
  const type = typeof st.type === 'bigint' ? Number(st.type) : st.type;
  if (type === TMPFS_MAGIC || type === RAMFS_MAGIC) {
    const label = type === TMPFS_MAGIC ? 'tmpfs' : 'ramfs';
    return { ok: false, reason: `filesystem is ${label}: ${real}` };
  }
  return { ok: true, base: real };
}

function sandboxBase(raw, opts) {
  const o = typeof opts === 'function' ? { statfs: opts } : (opts || {});
  const env = o.env || process.env;
  const home = o.home;
  const configured = configuredLocalSandboxParent(env, home);
  if (configured) {
    const verdict = evaluateCandidate(configured.value, o);
    if (!verdict.ok) {
      throw new Error(
        `local sandbox parent from ${configured.source} is not usable: ${verdict.reason}; `
        + `set ${CONFIG_KEY} (or ${ENV_KEY}) to an absolute path whose realpath resolves, `
        + 'with no .git ancestor, not on tmpfs or ramfs, and not under /run/user or /dev/shm',
      );
    }
    return verdict.base;
  }
  const reasons = [`${CONFIG_KEY} (${ENV_KEY}) not set`];
  const candidates = [];
  // Fast root first (fleet 01MB30XNN891MBFXA979TJMBB3). Test seam: opts.fastRoot
  // pins the value (null = no fast root), so a fixture never depends on the
  // host's real fast root. Without the seam it is resolved from env + home.
  const fastRoot = 'fastRoot' in o
    ? o.fastRoot
    : (() => { try { return fastRootRaw({ ...env, HOME: home || env.HOME }); } catch (_e) { return null; } })();
  if (fastRoot) candidates.push({ label: `fast root ${JSON.stringify(fastRoot)}`, value: fastRoot });
  candidates.push(
    { label: `temp directory ${JSON.stringify(raw)}`, value: raw },
    { label: '/tmp', value: '/tmp' },
    { label: '/var/tmp', value: '/var/tmp' },
  );
  for (const candidate of candidates) {
    const verdict = evaluateCandidate(candidate.value, o);
    if (verdict.ok) return verdict.base;
    reasons.push(`${candidate.label}: ${verdict.reason}`);
  }
  let where = '';
  try {
    where = ` in ${configPath({ env, home })}`;
  } catch (_error) {
    where = '';
  }
  throw new Error(
    `no usable local sandbox parent: ${reasons.join('; ')}; `
    + `set ${CONFIG_KEY}${where} (or ${ENV_KEY}) to an absolute path whose realpath resolves, `
    + 'with no .git ancestor, not on tmpfs or ramfs, and not under /run/user or /dev/shm',
  );
}

function localSandboxWorktreeParent(raw, opts) {
  if (typeof process.getuid !== 'function') {
    throw new Error('local sandbox worktree parent requires process.getuid()');
  }
  const parent = path.join(sandboxBase(raw, opts), 'autopilot-local-sbx-' + process.getuid());
  return ensureMode0700Owned(parent);
}

function main() {
  const raw = process.argv[2];
  if (typeof raw !== 'string') {
    process.stderr.write('local-sandbox-parent.js: missing temp directory\n');
    process.exit(1);
  }
  try {
    process.stdout.write(`${localSandboxWorktreeParent(raw)}\n`);
  } catch (error) {
    process.stderr.write(`${error && error.message ? error.message : error}\n`);
    process.exit(1);
  }
}

module.exports = {
  CONFIG_KEY,
  ENV_KEY,
  TMPFS_MAGIC,
  RAMFS_MAGIC,
  tempBaseHasGitAncestor,
  ensureMode0700Owned,
  evaluateCandidate,
  sandboxBase,
  localSandboxWorktreeParent,
};

if (require.main === module) main();
