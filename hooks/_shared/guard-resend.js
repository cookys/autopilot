'use strict';
/**
 * guard-resend — a Bash command that was just blocked and comes back unchanged is blocked again without judging it
 * (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). A command that ran into the guard's time limit would otherwise cost that limit on
 * every retry.
 *
 * One file per blocked command under <state>/autopilot/guard-resend/: the name is a hash, the content the time of the first
 * block. Nothing else is stored. The hash covers the command, where it runs, the environment the guard reads and the
 * identity (inode, size, times) of every file the command and its scripts name, so any change means a normal judgement.
 * Whatever cannot be read, written or hashed also means a normal judgement; this never lets a command through.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WINDOW_MS = 120000;
const RESEND_REASON = '這條命令剛被擋過，命令和腳本都沒變，不再重新檢查。照上次的說明改，或把命令拆短、寫明確路徑再跑';
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECT_DIR', 'XDG_RUNTIME_DIR', 'SHELLOPTS', 'BASHOPTS', 'AUTOPILOT_FLEET_BIN',
  'AUTOPILOT_CLAUDE_HOME_ROOTS', 'AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS', 'AUTOPILOT_CLAUDE_HOME_EXCEPTION',
  'AUTOPILOT_CLAUDE_HOME_SBIN_ROOT', 'AUTOPILOT_CLAUDE_HOME_ROOT_UID'];
const MAX_BASES = 8;
const MAX_PATHS = 20000;
const MAX_SCRIPTS = 64;
const MAX_DEPTH = 4;
const SCRIPT_NAME = /\.(?:sh|bash|zsh|js|mjs|cjs|py|pl|rb)$/;
// An interpreter whose operand holds a variable or a substitution: the file it runs cannot be named.
const VARIABLE_SCRIPT = /(?:^|[\s;&|(])(?:\.|source|(?:\S*\/)?(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\s+(?:-\S+\s+)*["']?[^\s;&|]*[$`]/;

function storeDir() {
  return path.join(process.env.XDG_STATE_HOME || path.join(process.env.HOME || os.homedir(), '.local', 'state'), 'autopilot', 'guard-resend');
}
const isEntry = (n) => /^[0-9a-f]{64}$/.test(n);
const fresh = (at) => { const age = Date.now() - at; return at > 0 && age >= 0 && age < WINDOW_MS; };
function savedAt(key) {
  try { return Number(fs.readFileSync(path.join(storeDir(), key), 'utf8')) || 0; } catch { return 0; }
}
// Cheap test before the hash is computed: usually nothing was blocked lately.
function anyRecent() {
  try { return fs.readdirSync(storeDir()).some((n) => isEntry(n) && fresh(savedAt(n))); } catch { return false; }
}
const isResend = (key) => fresh(savedAt(key));
// The window runs from the first block: a live entry is left as it is.
function remember(key) {
  try {
    if (isResend(key)) return;
    const dir = storeDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const n of fs.readdirSync(dir)) if (isEntry(n) && !fresh(savedAt(n))) fs.unlinkSync(path.join(dir, n));
    fs.writeFileSync(path.join(dir, key), String(Date.now()), { mode: 0o600 });
  } catch { /* the next run is judged as usual */ }
}

const wordsOf = (s) => s.split(/[\s<>|&;()'"`\\$=]+/).filter((w) => w && w.length < 1024 && !w.startsWith('-'));

/**
 * -> { key, files } or null when the command cannot be pinned down. `guard` gives expand(word, cwd), isProtected(path) and
 * readScript(path); `watched` are further files whose change must bring a normal judgement.
 */
function resendKey(payload, guard, watched) {
  const command = payload && payload.tool_name === 'Bash' && payload.tool_input && payload.tool_input.command;
  if (typeof command !== 'string' || !command || VARIABLE_SCRIPT.test(command)) return null;
  const cwd = payload.cwd || process.cwd();
  const id = (p, s) => [p, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('\0');
  const stat = (p, follow = true) => {
    try { return (follow ? fs.statSync : fs.lstatSync)(p, { bigint: true, throwIfNoEntry: false }); } catch { return undefined; }
  };
  const parts = [];
  const files = new Set();
  const top = wordsOf(command);
  const bases = new Set([cwd]);
  top.forEach((w, i) => { if (top[i - 1] === 'cd' || top[i - 1] === 'pushd') for (const b of [...bases]) bases.add(guard.expand(w, b)); });
  if (bases.size > MAX_BASES) return null;
  const tried = new Set();
  let scripts = 0;
  const queue = [[top, 0]];
  while (queue.length) {
    const [words, depth] = queue.shift();
    for (const word of new Set(words)) for (const base of bases) {
      // Of a wildcard word, the directory it starts in: a name that appears or goes away changes that directory.
      const star = word.search(/[*?[]/);
      const name = star < 0 ? word : word.slice(0, word.lastIndexOf('/', star) + 1) || '.';
      const p = name.startsWith('/') ? path.normalize(name) : path.resolve(base, name.startsWith('~') ? guard.expand(name, base) : name);
      const mark = `${star >= 0 ? 1 : 0}${p}`;
      if (tried.has(mark)) continue;
      tried.add(mark);
      if (tried.size > MAX_PATHS) return null;
      const own = stat(p, false);
      if (!own) continue;
      const target = own.isSymbolicLink() ? stat(p) : own;
      if (own !== target) parts.push(id(p, own));
      if (!target) continue;
      if (!target.isFile()) { if (star >= 0 && !/^\/proc(?:\/|$)/.test(p)) parts.push(id(p, target)); continue; }
      files.add(p);
      parts.push(id(p, target));
      // Only programs are followed. Of a protected file the identity is enough; its content is never read.
      if (depth < MAX_DEPTH && (SCRIPT_NAME.test(p) || (target.mode & 0o111n)) && !guard.isProtected(p)) {
        if (++scripts > MAX_SCRIPTS) return null;
        const body = guard.readScript(p);
        if (body !== null) queue.push([wordsOf(body), depth + 1]);
      }
    }
  }
  for (const p of watched) { const s = stat(p); parts.push(s ? id(p, s) : `${p}\0none`); }
  const env = ENV_KEYS.map((k) => process.env[k] ?? null);
  const seat = process.env.FLEET_SEAT || payload.session_id || '';
  const hash = crypto.createHash('sha256').update(JSON.stringify([seat, cwd, command, env, parts.sort()]));
  return { key: hash.digest('hex'), files };
}

module.exports = { WINDOW_MS, RESEND_REASON, storeDir, anyRecent, isResend, remember, resendKey };
