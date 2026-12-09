'use strict';
// Where large, short-lived test and dispatch scratch goes (git worktrees, strace logs).
// The root partition on the build hosts is small and once filled to 100% under parallel suite runs
// (fleet 01M97NTZ8X), so the default is the per-account directory on the fast scratch disk.
// Resolution, first that passes (absolute path; a real directory, not a symlink, owned by this uid, not group- or
// world-writable):
//   1. $AUTOPILOT_BIG_TMP (created 0700 with any missing parents; made absolute)
//   2. /fast/<user>/autopilot-tmp, only when /fast/<user> passes the same checks
//   3. os.tmpdir(), made absolute
// Callers allocate with mkdtemp under the root and remove what they made (trap / finally). This module deletes
// nothing: a SIGKILLed run's leftover stays on the big disk for the host's daily cleanup timer (hangar).
// Not for unix sockets: the per-entry TMPDIR that affected-suites hands a suite stays short under /tmp.
// Known limits (hetero review g2 recheck, PM ruling 01M9BB5TF9, fleet 01M9B7K6HT): only the root itself is checked,
// not its ancestors (another fleet account replacing a parent is not a threat on these hosts); a run killed
// before its trap leaves its mkdtemp dir behind, unmarked, on the /fast root or on os.tmpdir(). Clearing those
// leftovers belongs to hangar's daily host clean timer (removes only what no live process holds), not here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const uid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

function privateDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return false; // a symlink is not a directory under lstat
    if (uid() !== null && st.uid !== uid()) return false;
    if (st.mode & 0o022) return false;
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK); // must be able to create entries in it
    return true;
  } catch { return false; }
}

function tryDir(dir, recursive = false) {
  try { fs.mkdirSync(dir, { mode: 0o700, recursive }); } catch (e) { if (e.code !== 'EEXIST') return null; }
  return privateDir(dir) ? dir : null;
}

function bigTmpRoot(env = process.env) {
  if (env.AUTOPILOT_BIG_TMP) {
    const d = tryDir(path.resolve(env.AUTOPILOT_BIG_TMP), true); // missing parents are created; the leaf is checked
    if (d) return d;
  }
  let user = '';
  try { user = os.userInfo().username; } catch { /* no passwd entry */ }
  if (user) {
    const home = path.resolve(env.AUTOPILOT_BIG_TMP_FAST_BASE || '/fast', user);
    if (privateDir(home)) {
      const d = tryDir(path.join(home, 'autopilot-tmp'));
      if (d) return d;
    }
  }
  // An absolute TMPDIR is kept verbatim (no '..' collapsing across symlinks); a relative one gets the cwd prefix,
  // as post-merge-suite.sh does, so it never reaches git worktree add relative.
  const t = os.tmpdir();
  return path.isAbsolute(t) ? t : `${process.cwd()}${path.sep}${t}`;
}

module.exports = { bigTmpRoot };

if (require.main === module) process.stdout.write(`${bigTmpRoot()}\n`);
