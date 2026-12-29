'use strict';

// scripts/lib/live-state-dir.js — Node twin of codeforge's src/live.rs (P1). Resolves the
// RAM-backed base directory the statusline live files live under, sanitises session ids the
// same way the writer does, reads a live file with schema/freshness checks, and classifies a
// model id into a "family" for guarded-model comparisons.
//
// Contract (plan §2.5, project/plans/_archive/2026/09/2026-09-05-statusline-live-context-feed.md):
//   - resolveLiveDir() has two modes.
//     (1) NO override ($AUTOPILOT_LIVE_DIR unset/empty): it tries, in order: $XDG_RUNTIME_DIR/autopilot
//     (xdg, only if XDG_RUNTIME_DIR is set) → <runUserRoot>/<uid>/autopilot (xdg-inferred, only if
//     XDG_RUNTIME_DIR is unset/empty AND <runUserRoot>/<uid> already exists; runUserRoot defaults
//     to /run/user, injectable via opts.runUserRoot) → /dev/shm/autopilot-<uid> (shm) →
//     /tmp/autopilot-<uid> (tmp). A candidate is accepted ONLY if `findmnt -T <dir> -o FSTYPE -n`
//     prints tmpfs or ramfs; if findmnt is not on PATH, fall back to a longest-prefix match
//     against /proc/mounts; if neither settles it the candidate is rejected. findmnt is given
//     2000 ms (`timeout: 2000`) — a hung probe must not hold a PreToolUse hook; on timeout the
//     candidate is rejected like any other failure and only ENOENT (findmnt not on PATH) opens
//     the /proc/mounts fallback. A ram-backed candidate is created with mkdirSync(dir, {mode:0o700})
//     when absent; a pre-existing candidate is rejected (fall through) if lstat shows a symlink,
//     foreign uid, or mode & 0o077, except the parent-private tightening in dirRefusal
//     (any group/other bits on the candidate; only a private parent gates chmod-and-accept —
//     see that function). If every candidate is rejected, the base is ~/.autopilot (SSD) and
//     exactly one warning line is printed.
//     (2) An explicit override ($AUTOPILOT_LIVE_DIR set) is an isolation request and is NEVER
//     replaced by another directory (a rejected override used to fall through to the real
//     /run/user/<uid>/autopilot — the 2026-10-05 probe leak). Each rejection reason is classified:
//       - PERFORMANCE (the override is used anyway; one stderr warning per process per path naming
//         the path and the filesystem type): not tmpfs/ramfs, or the mount cannot be resolved
//         (findmnt/proc-mounts give no answer). RAM-backing is a speed preference, not a safety
//         property.
//       - SAFETY (FAIL CLOSED: resolveLiveDir throws LiveDirRefusedError, code LIVE_DIR_REFUSED,
//         message names the path and the reason; nothing is written anywhere): the entry is a
//         symlink (dangling or not), is not a directory, is owned by another uid, cannot be
//         stat'ed/created, or has group/other bits that cannot be tightened (parent not private).
//         The parent-private chmod-0700 tightening still applies to an owned directory. A missing
//         override (and its missing parents) is created, the leaf with mode 0700.
//     Callers own the failure: hooks catch it and do nothing (fail-open), writers that would
//     otherwise pick another dir do not start (the watcher), session-mode `set` still writes its
//     marker and skips the watcher with one message. resolveLiveDir() returns a BASE
//     only — every consumer appends its own purpose segment (`context/`, `context-budget/`, …).
//     Rust twin (codeforge src/live.rs): no path-resolution change (statusline-writer always has
//     XDG_RUNTIME_DIR); file a backlog item that codeforge should mkdir the runtime dir as 0700.
//   - sanitizeSessionId(s): replace every Unicode scalar not in [A-Za-z0-9_-] with one `_` (per
//     scalar — a multi-byte character yields exactly one `_`), keep the first 64 scalars, empty
//     input ⇒ 'unknown'. This is the writer/reader contract for the live-file name.
//   - readLive(base, sid, {kind, nowMs, maxAgeMs}): returns the parsed live file (main or tasks)
//     iff it exists, parses as JSON, carries integer schema_version 1, and its `written_at` is no
//     older than maxAgeMs (default 120000ms). Anything else ⇒ null (treated as absent — silence
//     is never a gate pass).
//   - modelFamily(id): lowercase id must match ^claude-([a-z]+)-[0-9]+(-[0-9]+)*(\[[a-z0-9]+\])?$;
//     group 1 is the family, else 'unknown' (unknown never blocks a guarded-model check).
//
// Exit semantics: this module never calls process.exit — it is a pure library. Callers (hooks)
// own fail-open behaviour; every function here either returns a value or returns null/'unknown'
// on any malformed input, never throws on expected-bad input (a thrown error means a caller bug).
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync: nodeExecFileSync } = require('child_process');

const RAM_FSTYPES = new Set(['tmpfs', 'ramfs']);
const DEFAULT_MAX_AGE_MS = 120000;
const MODEL_ID_RE = /^claude-([a-z]+)-[0-9]+(?:-[0-9]+)*(?:\[[a-z0-9]+\])?$/;

function uid() {
  try {
    if (typeof process.getuid === 'function') return process.getuid();
  } catch { /* platform without getuid (e.g. Windows) */ }
  return 0;
}

// Walk up to the nearest existing ancestor — `findmnt -T` needs a real path to stat, but the
// purpose-suffixed candidate directory (e.g. /dev/shm/autopilot-1000) may not exist yet.
function nearestExistingAncestor(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(d)) return d;
    const parent = path.dirname(d);
    if (parent === d) return d;
    d = parent;
  }
}

// Runs `findmnt -T <target> -o FSTYPE -n` via argv (no shell), so a target path containing
// shell metacharacters (`$(...)`, backticks, `;`, …) is passed to findmnt literally and can
// never be interpreted as a command. Returns { fstype, notFound } — notFound distinguishes
// "findmnt is not on PATH" (ENOENT ⇒ caller falls back to /proc/mounts) from "findmnt ran but
// the candidate is not a resolvable mount point" (fstype: null ⇒ reject the candidate).
function fstypeViaFindmnt(dir, execFileFn) {
  const target = nearestExistingAncestor(dir);
  try {
    const out = execFileFn('findmnt', ['-T', target, '-o', 'FSTYPE', '-n'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000,
    });
    // findmnt -T can emit multiple FSTYPE rows (bind/overlay stacks). Prefer any
    // RAM fstype in the table; otherwise keep the first non-empty row.
    const lines = String(out).split('\n').map((l) => l.trim()).filter(Boolean);
    const ram = lines.find((l) => RAM_FSTYPES.has(l));
    const line = ram || lines[0] || '';
    return { fstype: line || null, notFound: false };
  } catch (err) {
    return { fstype: null, notFound: !!(err && err.code === 'ENOENT') };
  }
}

// /proc/mounts fallback: longest-prefix match of the candidate path against every mountpoint.
// Text-based on purpose (a synthetic fixture in tests need not exist on real disk).
function fstypeViaProcMounts(dir, procMountsPath) {
  let content;
  try {
    content = fs.readFileSync(procMountsPath || '/proc/mounts', 'utf8');
  } catch {
    return null;
  }
  const target = path.resolve(dir);
  let best = null;
  let bestLen = -1;
  for (const line of content.split('\n')) {
    const parts = line.split(' ');
    if (parts.length < 3) continue;
    // /proc/mounts octal escapes: space, tab, newline, backslash. Single-pass so
    // \134 is not later re-interpreted as the start of another escape.
    const mp = parts[1].replace(/\\(040|011|012|134)/g, (_, code) => ({
      '040': ' ',
      '011': '\t',
      '012': '\n',
      '134': '\\',
    }[code]));
    const isPrefix = mp === '/' || target === mp || target.startsWith(mp.endsWith('/') ? mp : `${mp}/`);
    if (isPrefix && mp.length > bestLen) {
      bestLen = mp.length;
      best = parts[2];
    }
  }
  return best;
}

// The filesystem type of dir (findmnt, else /proc/mounts when findmnt is not on PATH), or null.
// The answer for a given mountpoint is process-stable, and every live-dir read used to pay a
// findmnt spawn for it (a per-dispatch cost on hot paths like pace-select). Cache the
// default-exec lookups per nearest-existing ancestor; contexts that inject fakes (tests) or
// a /proc/mounts override bypass the cache entirely.
const fstypeCache = new Map();

function fstypeOf(dir, ctx) {
  const stockExec = (!ctx.execFile || ctx.execFile === nodeExecFileSync) && !ctx.procMountsPath;
  if (!stockExec) {
    const { fstype, notFound } = fstypeViaFindmnt(dir, ctx.execFile);
    return notFound ? fstypeViaProcMounts(dir, ctx.procMountsPath) : fstype;
  }
  const target = nearestExistingAncestor(dir);
  if (fstypeCache.has(target)) return fstypeCache.get(target);
  const { fstype, notFound } = fstypeViaFindmnt(dir, ctx.execFile);
  const answer = notFound ? fstypeViaProcMounts(dir, ctx.procMountsPath) : fstype;
  fstypeCache.set(target, answer);
  return answer;
}

function isRamBacked(dir, ctx) {
  const fstype = fstypeOf(dir, ctx);
  return !!fstype && RAM_FSTYPES.has(fstype);
}

// Reader-side ownership/mode check: a hostile local user can pre-create the
// world-writable tmpfs candidate. Reject rather than consume it.
// dirRefusal returns null when the directory is acceptable (created 0700 when absent) or a short
// reason string; `mkdirOpts` lets the explicit-override path create missing parents too.
function dirRefusal(dir, mkdirOpts) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return 'cannot stat it';
    try {
      fs.mkdirSync(dir, { mode: 0o700, ...(mkdirOpts || {}) });
    } catch (mkdirErr) {
      if (!mkdirErr || mkdirErr.code !== 'EEXIST') return 'cannot create it';
    }
    try {
      st = fs.lstatSync(dir);
    } catch {
      return 'cannot stat it after creating it';
    }
  }
  if (st.isSymbolicLink()) return 'it is a symlink';
  if (!st.isDirectory()) return 'it is not a directory';
  try {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return 'it is owned by another user';
  } catch { /* platform without getuid */ }
  if ((st.mode & 0o077) !== 0) {
    // With a private parent (mode & 0o077 === 0, owned by the current uid), no
    // other user could ever have traversed into the parent to plant or tamper
    // with the candidate, regardless of what permission bits the candidate
    // itself carries. The candidate's own mode therefore carries no information
    // once the parent is known to be private, so chmod 0700 and accept for any
    // group/other leftover (0775, 0777, 0750, 0705, 0755, …).
    try {
      const parent = path.dirname(path.resolve(dir));
      const pst = fs.lstatSync(parent);
      let parentUidOk = true;
      try {
        if (typeof process.getuid === 'function' && pst.uid !== process.getuid()) parentUidOk = false;
      } catch { /* platform without getuid */ }
      if (parentUidOk && !pst.isSymbolicLink() && pst.isDirectory() && (pst.mode & 0o077) === 0) {
        fs.chmodSync(dir, 0o700);
        st = fs.lstatSync(dir);
        if (!st.isSymbolicLink() && st.isDirectory() && (st.mode & 0o077) === 0) return null;
      }
    } catch {
      return 'unsafe permissions (group/other bits, parent not private)';
    }
    // When the parent is NOT private, a same-uid-or-foreign-group plant is still
    // possible and chmod-and-accept must not happen.
    return 'unsafe permissions (group/other bits, parent not private)';
  }
  return null;
}

function isOwnedMode700Dir(dir) {
  return dirRefusal(dir) === null;
}

// Thrown when an explicit AUTOPILOT_LIVE_DIR fails a SAFETY check. The resolver never answers
// with a different directory in that case (the caller asked to be isolated).
class LiveDirRefusedError extends Error {
  constructor(dir, reason) {
    super(`autopilot: AUTOPILOT_LIVE_DIR=${dir} refused: ${reason}; not falling back to another live directory`);
    this.name = 'LiveDirRefusedError';
    this.code = 'LIVE_DIR_REFUSED';
    this.dir = dir;
    this.reason = reason;
  }
}

const warnedOverrides = new Set(); // once per process per override path
let warnedSsdFallback = false; // once per process for the no-RAM SSD fallback

/**
 * Resolve the live-state base directory. Returns {base, source} where source is one of
 * 'override' | 'xdg' | 'xdg-inferred' | 'shm' | 'tmp' | 'ssd-fallback'. Throws LiveDirRefusedError
 * when an explicit override fails a safety check (see the header).
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env] — defaults to process.env
 * @param {Function} [opts.execFile] — (file, args, options) => stdout string; defaults to
 *   child_process.execFileSync (injectable for tests). Argv-based, never shell-interpolated.
 * @param {string} [opts.procMountsPath] — defaults to /proc/mounts (injectable for tests)
 * @param {string} [opts.runUserRoot] — defaults to /run/user (injectable for tests)
 * @param {Function} [opts.warn] — defaults to a single process.stderr.write call
 */
// The RAM-backed candidate directories, in the order resolveLiveDir tries them. Pure: it only lstat's the
// inferred /run/user/<uid> parent and creates nothing.
function ramCandidates(env, runUserRoot) {
  const candidates = [];
  if (env.XDG_RUNTIME_DIR) {
    candidates.push({ dir: path.join(env.XDG_RUNTIME_DIR, 'autopilot'), source: 'xdg' });
  } else {
    const inferredParent = path.join(runUserRoot, String(uid()));
    try {
      if (fs.lstatSync(inferredParent).isDirectory()) {
        candidates.push({ dir: path.join(inferredParent, 'autopilot'), source: 'xdg-inferred' });
      }
    } catch { /* parent missing — skip; never mkdir <runUserRoot>/<uid> */ }
  }
  candidates.push({ dir: `/dev/shm/autopilot-${uid()}`, source: 'shm' });
  candidates.push({ dir: `/tmp/autopilot-${uid()}`, source: 'tmp' });
  return candidates;
}

// Every directory resolveLiveDir() could return as `base`, without creating, probing or warning about any:
// the override alone when AUTOPILOT_LIVE_DIR is set, else the RAM candidates plus the ~/.autopilot fallback.
function liveDirCandidates(opts = {}) {
  const env = opts.env || process.env;
  if (env.AUTOPILOT_LIVE_DIR) return [env.AUTOPILOT_LIVE_DIR];
  return ramCandidates(env, opts.runUserRoot || '/run/user').map((c) => c.dir).concat(path.join(os.homedir(), '.autopilot'));
}

function resolveLiveDir(opts = {}) {
  const env = opts.env || process.env;
  const execFile = opts.execFile || nodeExecFileSync;
  const procMountsPath = opts.procMountsPath;
  const runUserRoot = opts.runUserRoot || '/run/user';
  const warn = typeof opts.warn === 'function'
    ? opts.warn
    : (msg) => { try { process.stderr.write(`${msg}\n`); } catch { /* ignore */ } };

  const ctx = { execFile, procMountsPath };

  // An explicit override is an isolation request: it is honoured or refused, never replaced by
  // another directory (a silent fall-through wrote the REAL store, 2026-10-05).
  //   performance rejection (not RAM-backed / mount unresolvable) -> use it anyway + one warning;
  //   safety rejection (symlink, not a directory, foreign owner, unsafe perms) -> throw.
  if (env.AUTOPILOT_LIVE_DIR) {
    const dir = env.AUTOPILOT_LIVE_DIR;
    const refusal = dirRefusal(dir, { recursive: true });
    if (refusal !== null) throw new LiveDirRefusedError(dir, refusal);
    const fstype = fstypeOf(dir, ctx);
    if (!(fstype && RAM_FSTYPES.has(fstype)) && !warnedOverrides.has(dir)) {
      warnedOverrides.add(dir);
      warn(`autopilot: AUTOPILOT_LIVE_DIR=${dir} is not RAM-backed (${fstype || 'filesystem type unresolved'}); `
        + 'using it as asked (slower, survives reboot).');
    }
    return { base: dir, source: 'override' };
  }

  const candidates = ramCandidates(env, runUserRoot);

  for (const c of candidates) {
    if (isRamBacked(c.dir, ctx) && isOwnedMode700Dir(c.dir)) {
      return { base: c.dir, source: c.source };
    }
  }

  // Every candidate rejected. Never assume a path is RAM. Warn once per process, same
  // latch as warnedOverrides (the message has no path key, so a boolean is enough).
  if (!warnedSsdFallback) {
    warnedSsdFallback = true;
    warn('autopilot: no RAM-backed live-state directory found (findmnt/proc-mounts rejected every '
      + 'candidate); falling back to ~/.autopilot (SSD). Set AUTOPILOT_LIVE_DIR to override.');
  }
  return { base: path.join(os.homedir(), '.autopilot'), source: 'ssd-fallback' };
}

// Tests in this process share the latch. Call this before a case that must observe the first emission.
function resetSsdFallbackWarningForTests() {
  warnedSsdFallback = false;
}

/**
 * Sanitise a raw session id the same way the writer (codeforge src/live.rs) does: replace
 * every Unicode scalar value not in [A-Za-z0-9_-] with one '_', keep the first 64 scalars,
 * empty input ⇒ 'unknown'.
 */
function sanitizeSessionId(raw) {
  const str = typeof raw === 'string' ? raw : '';
  if (str.length === 0) return 'unknown';
  const scalars = Array.from(str); // one element per Unicode code point (handles surrogate pairs)
  const kept = scalars.slice(0, 64).map((ch) => (/^[A-Za-z0-9_-]$/.test(ch) ? ch : '_')).join('');
  return kept.length > 0 ? kept : 'unknown';
}

/**
 * Read one live file (main or tasks) for a session, honouring the schema-version and
 * freshness contract. Returns the parsed object, or null if absent/stale/malformed/wrong
 * schema — callers treat null as "no live signal", falling back to their own inference path.
 *
 * @param {string} base — the resolved live-state BASE (from resolveLiveDir().base)
 * @param {string} sid — sanitised session id
 * @param {object} [opts]
 * @param {'main'|'tasks'} [opts.kind='main']
 * @param {number} [opts.nowMs] — defaults to Date.now()
 * @param {number} [opts.maxAgeMs=120000]
 */
function readLive(base, sid, opts = {}) {
  const kind = opts.kind === 'tasks' ? 'tasks' : 'main';
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : DEFAULT_MAX_AGE_MS;
  const fileName = kind === 'tasks' ? `${sid}.tasks.json` : `${sid}.json`;
  const file = path.join(base, 'context', fileName);

  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null; // absent
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null; // malformed
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!Number.isInteger(obj.schema_version) || obj.schema_version !== 1) return null;
  const writtenMs = typeof obj.written_at === 'string' ? Date.parse(obj.written_at) : NaN;
  if (!Number.isFinite(writtenMs)) return null;
  if (nowMs - writtenMs > maxAgeMs) return null; // stale ⇒ absent, silence is never a gate pass
  return obj;
}

/**
 * Classify a model id into its family for guarded_models comparisons. Lowercases first;
 * anything not matching the grammar ⇒ 'unknown' (never blocks).
 */
function modelFamily(id) {
  if (typeof id !== 'string' || id.length === 0) return 'unknown';
  const m = MODEL_ID_RE.exec(id.toLowerCase());
  return m ? m[1] : 'unknown';
}

module.exports = {
  resolveLiveDir,
  liveDirCandidates,
  LiveDirRefusedError,
  sanitizeSessionId,
  readLive,
  modelFamily,
  DEFAULT_MAX_AGE_MS,
  resetSsdFallbackWarningForTests,
};
