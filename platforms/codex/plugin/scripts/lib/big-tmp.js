'use strict';
// Where large, short-lived test and dispatch scratch goes (git worktrees, strace logs).
// The root partition on the build hosts is small and once filled to 100% under parallel suite runs
// (fleet 01M97NTZ8X), so the default is the per-account directory on the fast scratch disk.
// Resolution, first that works:
//   1. $AUTOPILOT_BIG_TMP (created 0700 if missing)
//   2. /fast/<user>/autopilot-tmp, only when /fast/<user> is a directory owned by this uid and writable
//   3. os.tmpdir()
// Not for unix sockets: the per-entry TMPDIR that affected-suites hands a suite stays short under /tmp.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function tryDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.statSync(dir);
    if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return null;
    fs.accessSync(dir, fs.constants.W_OK);
    return dir;
  } catch { return null; }
}

function bigTmpRoot(env = process.env) {
  if (env.AUTOPILOT_BIG_TMP) {
    const d = tryDir(env.AUTOPILOT_BIG_TMP);
    if (d) return d;
  }
  let user = '';
  try { user = os.userInfo().username; } catch { /* no passwd entry */ }
  const fastHome = env.AUTOPILOT_BIG_TMP_FAST_BASE || '/fast';
  if (user) {
    const home = path.join(fastHome, user);
    try {
      const st = fs.statSync(home);
      if (st.isDirectory() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) {
        const d = tryDir(path.join(home, 'autopilot-tmp'));
        if (d) return d;
      }
    } catch { /* no fast disk for this account */ }
  }
  return os.tmpdir();
}

// Remove this uid's entries under root whose name starts with one of prefixes and that are older
// than maxAgeMs: what a SIGKILLed run (no trap fires) left behind. Returns the removed paths.
function pruneStale(root, prefixes, maxAgeMs, now = Date.now()) {
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(root); } catch { return removed; }
  for (const n of names) {
    if (!prefixes.some((p) => n.startsWith(p))) continue;
    const p = path.join(root, n);
    try {
      const st = fs.lstatSync(p);
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch { /* raced or not ours */ }
  }
  return removed;
}

module.exports = { bigTmpRoot, pruneStale };

// CLI: prints the root. `--prune <prefix> [--prune <prefix>...]` first removes this uid's entries with those
// prefixes older than a day (a SIGKILLed run's leftovers; no trap fires on KILL).
if (require.main === module) {
  const root = bigTmpRoot();
  const prefixes = [];
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) if (a[i] === '--prune' && a[i + 1]) prefixes.push(a[++i]);
  if (prefixes.length) pruneStale(root, prefixes, 24 * 3600 * 1000);
  process.stdout.write(`${root}\n`);
}
