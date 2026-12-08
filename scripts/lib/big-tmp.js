'use strict';
// Where large, short-lived test and dispatch scratch goes (git worktrees, strace logs).
// The root partition on the build hosts is small and once filled to 100% under parallel suite runs
// (fleet 01M97NTZ8X), so the default is the per-account directory on the fast scratch disk.
// Resolution, first that passes safeDir() (a real directory, not a symlink, owned by this uid, not group- or
// world-writable):
//   1. $AUTOPILOT_BIG_TMP (created 0700 if missing)
//   2. /fast/<user>/autopilot-tmp, only when /fast/<user> is a real directory owned by this uid
//   3. os.tmpdir()
// Not for unix sockets: the per-entry TMPDIR that affected-suites hands a suite stays short under /tmp.
//
// Stale pruning (a SIGKILLed run fires no trap): an entry is removed only when ALL hold —
//   its name is <prefix> followed by exactly 6 mktemp characters, it is a real directory owned by this uid,
//   it holds the owner marker claim() wrote, the marker's process is gone (pid absent, or pid reused with
//   another start time), and the directory is older than the age limit. No marker, no removal.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MARKER = '.big-tmp-owner';
const uid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

function safeDir(dir) {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return false; // a symlink is not a directory under lstat
    if (uid() !== null && st.uid !== uid()) return false;
    if (st.mode & 0o022) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch { return false; }
}

function tryDir(dir) {
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') return null; }
  return safeDir(dir) ? dir : null;
}

function bigTmpRoot(env = process.env) {
  if (env.AUTOPILOT_BIG_TMP) {
    try { fs.mkdirSync(path.dirname(env.AUTOPILOT_BIG_TMP), { recursive: true, mode: 0o700 }); } catch { /* checked below */ }
    const d = tryDir(env.AUTOPILOT_BIG_TMP);
    if (d) return d;
  }
  let user = '';
  try { user = os.userInfo().username; } catch { /* no passwd entry */ }
  const fastBase = env.AUTOPILOT_BIG_TMP_FAST_BASE || '/fast';
  if (user) {
    const home = path.join(fastBase, user);
    try {
      const st = fs.lstatSync(home);
      if (st.isDirectory() && (uid() === null || st.uid === uid())) {
        const d = tryDir(path.join(home, 'autopilot-tmp'));
        if (d) return d;
      }
    } catch { /* no fast disk for this account */ }
  }
  return os.tmpdir();
}

// Process start time (clock ticks since boot, /proc/<pid>/stat field 22); '' when unreadable.
function startTime(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return s.slice(s.lastIndexOf(')') + 2).split(' ')[19] || '';
  } catch { return ''; }
}

// Mark dir as owned by pid (default: this process) for as long as that process lives.
function claim(dir, pid = process.pid) {
  fs.writeFileSync(path.join(dir, MARKER), `${pid} ${startTime(pid)}\n`, { mode: 0o600 });
}

function ownerAlive(dir) {
  let txt;
  try { txt = fs.readFileSync(path.join(dir, MARKER), 'utf8'); } catch { return null; } // no marker
  const [pid, st] = txt.trim().split(/\s+/);
  if (!/^[1-9][0-9]*$/.test(pid || '')) return null;
  try { process.kill(Number(pid), 0); } catch (e) { if (e.code === 'ESRCH') return false; }
  const now = startTime(pid);
  if (!now) return false; // gone between the two reads
  return !st || now === st; // a different start time = the pid was reused
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Remove stale entries under root (see header). Returns the removed paths.
function pruneStale(root, prefixes, maxAgeMs, now = Date.now()) {
  const removed = [];
  if (!safeDir(root)) return removed;
  const shape = new RegExp(`^(?:${prefixes.map(escapeRe).join('|')})[A-Za-z0-9]{6}$`);
  let names = [];
  try { names = fs.readdirSync(root); } catch { return removed; }
  for (const n of names) {
    if (!shape.test(n)) continue;
    const p = path.join(root, n);
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory() || (uid() !== null && st.uid !== uid())) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      if (ownerAlive(p) !== false) continue; // alive, or no marker: never ours to judge
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch { /* raced or not ours */ }
  }
  return removed;
}

module.exports = { bigTmpRoot, pruneStale, claim, safeDir, MARKER };

// CLI: prints the root. `--prune <prefix>` (repeatable) first prunes stale entries with those prefixes (one day).
// `--claim <dir> --pid <pid>` writes the owner marker into dir instead.
if (require.main === module) {
  const a = process.argv.slice(2);
  const get = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  if (get('--claim')) {
    claim(get('--claim'), Number(get('--pid')) || process.ppid);
  } else {
    const root = bigTmpRoot();
    const prefixes = [];
    for (let i = 0; i < a.length; i++) if (a[i] === '--prune' && a[i + 1]) prefixes.push(a[++i]);
    if (prefixes.length) pruneStale(root, prefixes, 24 * 3600 * 1000);
    process.stdout.write(`${root}\n`);
  }
}
