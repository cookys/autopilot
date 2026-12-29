#!/usr/bin/env node
'use strict';
// worktree-removal-log.js — shared live-process cwd check and audit logger for automatic worktree removals.
//
// Contract:
//   - Log file: ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl
//   - Rotates to .1 before appending when the file would exceed 2 MB (2097152 bytes).
//   - Creates parent directories automatically; never throws or writes to stdout/stderr on log.
//   - JSONL fields: ts (ISO), host, remover, path, branch, reason, lock (held_by_us|free|unavailable),
//     live_pids (integer[]), outcome (pending|removed|skipped|failed|remove_failed), and — on every
//     row written by this file — head (the 40-hex commit the worktree at path pointed at when the row
//     was written, or null) and head_on_remote_trunk (true|false|null, see head provenance below).
//   - Decision/result phases (plan 2026-12-17 worktree-lifecycle, Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ):
//     a remover that DELETES appends the decision line with outcome "pending" and phase "decision"
//     and fsyncs it BEFORE the delete (a crash then leaves a pending record); the delete must carry
//     the non-null proof fields (task/develop/lock); after the delete the result line (outcome
//     removed|remove_failed, phase "result") is appended, and a failed result write makes the
//     caller stop later removes. `logWorktreeRemovalDurable` is that append+fsync, and returns
//     false on any failure so the caller can refuse to delete. Lines WITHOUT phase keep the legacy
//     key set plus the two head-provenance fields (every caller that only skips or logs a legacy
//     decision is unchanged in behaviour, output and exit codes).
//   - Proof-row provenance (Fleet-Task 01MAEJZPS12MXH8TMRRM0ZJSE2, PM 01MAEKBCP6): decision and
//     result rows additionally carry `mainline`/`mainline_sha` (the matched remote mainline and
//     its sha at judgement time), `basis` (the verdict reason), `runner` ({seat, pid,
//     parent_command} — who ran the removal) and `program` ({script, repo_commit} — which code
//     did it). Missing values are null, never omitted; legacy rows are unchanged.
//   - Head provenance (rmlog1-1225, Fleet-Task 01MAKP6EEE8W67TBQF5F5C1QWC): EVERY row carries
//     `head` (the 40-hex commit the worktree at path pointed at when the row is written) and
//     `head_on_remote_trunk` — true when head is an ancestor of a LOCAL remote trunk
//     (refs/remotes/origin/develop or refs/remotes/origin/main), false when a trunk ref exists
//     locally but carries no such commit, null when no remote trunk ref exists, head is
//     unreadable, or a git call times out (a doubt is never true or false). The read runs at row
//     build time — for the fsynced decision row that is BEFORE the delete. A result row written
//     after the delete finds the path gone and reuses this process's last non-null read of the
//     same absolute path (normally the decision row's pre-delete read), so both rows of one
//     removal carry the SAME head; with no earlier read in the process the fields stay null.
//     A path that still exists is ALWAYS re-read — the same path can be deleted and recreated
//     at a different commit — and the memory is overwritten with the fresh read. A path that
//     still exists but is no longer a worktree (rmlog3-1225: a half-finished removal that lost
//     .git first, or the same path rebuilt as an empty directory) reads as BOTH NULL, never the
//     enclosing repo's HEAD: the first git call asks `git rev-parse --show-toplevel HEAD` (one
//     spawn, two lines) and the worktree root's real path must equal the queried path's real
//     path (symlinks resolved on both sides); such a read is not remembered, so the memory
//     keeps the path's last correctly read provenance. At most 256
//     paths are remembered; past that the oldest entry is dropped. Budget: at most TWO git spawns per
//     row, 2 s each, clean env (no ambient GIT_* can steer the reads; neither command fetches or
//     touches the network). When the trunk verdict comes back empty, "refs exist but miss"
//     (false) vs "no refs at all" (null) is settled without git by reading the shared ref store
//     (loose refs + packed-refs) of the worktree's common dir. The read is best-effort: it never
//     changes a removal decision, output or exit code; a failed read only nulls the two fields.
//     Rows written before this change lack both fields and stay readable by line-based readers.
//   - Live-process discovery reads ONLY /proc/<pid>/cwd via readlinkSync (never environ or cmdline).
//
// CLI:
//   node scripts/lib/worktree-removal-log.js check-live --path <wt> [--proc-root <dir>]
//     [--log-skip --remover <name> [--branch <br>] [--reason <why>] [--lock <held_by_us|free|unavailable>]]
//     -> prints JSON array of live PIDs on stdout; exits 1 when non-empty (live), 0 when empty.
//   node scripts/lib/worktree-removal-log.js log --remover <name> --path <wt> [--branch <br>]
//     --reason <why> [--lock <held_by_us|free|unavailable>] --outcome <removed|skipped|failed>
//     [--live-pids <csv-or-json>]

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { cleanGitEnv } = require('../../src/status/git-env');

const GONE_CODES = new Set(['ENOENT', 'ESRCH']);
const PF_KTHREAD = 0x00200000;

const MAX_LOG_BYTES = 2 * 1024 * 1024;
const VALID_LOCKS = new Set(['held_by_us', 'free', 'unavailable']);
const VALID_OUTCOMES = new Set(['removed', 'skipped', 'failed', 'pending', 'remove_failed', 'kept', 'intent']);
const VALID_PHASES = new Set(['decision', 'result']);
const VALID_DECISIONS = new Set(['remove', 'skip', 'error', 'would_remove']);

// Full-spec decision/result row (plan 2026-12-17 worktree-lifecycle §audit-record). Every field is
// present; missing values are null (never dropped), so a reader can tell "no merge evidence" from
// "field omitted". Legacy rows (no phase) keep the legacy key set plus the two head-provenance
// fields (rmlog1-1225); prov carries them, null-safe when the caller could not read them.
function buildProofRow(entry, lock, outcome, decision, phase, prov) {
  const str = (v) => (typeof v === 'string' && v ? v : null);
  // Provenance sub-objects: every field present, null when the caller could not know it.
  const sub = (v, keys) => {
    const o = v && typeof v === 'object' ? v : {};
    return keys.reduce((acc, k) => { acc[k] = typeof o[k] === 'number' && Number.isFinite(o[k]) ? o[k] : str(o[k]); return acc; }, {});
  };
  return {
    ts: typeof entry.ts === 'string' && entry.ts ? entry.ts : new Date().toISOString(),
    host: typeof entry.host === 'string' && entry.host ? entry.host : os.hostname(),
    run_id: str(entry.run_id),
    repo: str(entry.repo),
    path: typeof entry.path === 'string' ? entry.path : null,
    branch: normalizeBranch(entry.branch),
    tip: str(entry.tip),
    head: prov && typeof prov.head === 'string' ? prov.head : null,
    head_on_remote_trunk: prov && (prov.head_on_remote_trunk === true || prov.head_on_remote_trunk === false) ? prov.head_on_remote_trunk : null,
    task: str(entry.task),
    task_source: str(entry.task_source),
    merge_source: str(entry.merge_source),
    merge_sha: str(entry.merge_sha),
    develop_sha: str(entry.develop_sha),
    mainline: str(entry.mainline),
    mainline_sha: str(entry.mainline_sha),
    basis: str(entry.basis),
    runner: sub(entry.runner, ['seat', 'pid', 'parent_command']),
    program: sub(entry.program, ['script', 'repo_commit']),
    lock,
    pids: normalizePids(entry.pids),
    decision,
    phase,
    outcome,
    reason: typeof entry.reason === 'string' ? entry.reason : '',
    preservation: str(entry.preservation),
  };
}

const LOCK_STALE_MS = 10000;
const LOCK_TIMEOUT_MS = 1000;
const LOCK_RETRY_MS = 10;

function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* Atomics.wait unavailable: busy-wait the retry interval */ }
  }
}

// Field 22 (starttime) of a /proc/<pid>/stat line. Field 2 (comm) may contain
// spaces and parentheses, so fields are counted only after the LAST ')'.
function procStatStart(text) {
  if (typeof text !== 'string') return null;
  const close = text.lastIndexOf(')');
  if (close < 0) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  // fields[0] is field 3 (state); field 22 is therefore fields[19].
  const v = fields[19];
  return v && /^[0-9]+$/.test(v) ? v : null;
}

function ownProcStart() {
  try {
    return procStatStart(fs.readFileSync('/proc/self/stat', 'utf8'));
  } catch {
    return null;
  }
}

function parseLockOwner(lockPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8').trim());
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (parsed.start === null || parsed.start === undefined || parsed.start === '') return null;
    const start = String(parsed.start);
    if (!/^[0-9]+$/.test(start)) return null;
    return { pid: parsed.pid, start };
  } catch {
    return null; // empty / legacy / unreadable lock: fall back to the mtime rule
  }
}

// True only when the owner demonstrably still exists with the same starttime
// (same pid, same boot-time start). A recycled pid has a different starttime.
function lockOwnerAlive(owner) {
  if (!owner) return false;
  try {
    fs.statSync('/proc');
  } catch {
    // No /proc on this platform: fall back to signal 0 (EPERM still means alive).
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (e) {
      return !!(e && e.code === 'EPERM');
    }
  }
  try {
    return procStatStart(fs.readFileSync(`/proc/${owner.pid}/stat`, 'utf8')) === owner.start;
  } catch {
    return false; // process gone (or stat unreadable: not proven alive)
  }
}

function unlinkIfSameInode(lockPath, ino) {
  try {
    if (fs.statSync(lockPath).ino !== ino) return false;
  } catch {
    return false;
  }
  fs.unlinkSync(lockPath);
  return true;
}

function acquireLogLock(lockPath) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let stoleStale = false;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let st;
      try {
        st = fs.statSync(lockPath);
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
        throw statErr;
      }
      const owner = parseLockOwner(lockPath);
      if (owner) {
        if (lockOwnerAlive(owner)) {
          // Owner still alive: never steal, however old the lock is.
          if (Date.now() >= deadline) {
            const err = new Error(`worktree-removal log lock held: ${lockPath}`);
            err.code = 'ELOCKED';
            throw err;
          }
          sleepMs(LOCK_RETRY_MS);
          continue;
        }
        // Owner gone, or pid recycled (different starttime): steal immediately.
        if (unlinkIfSameInode(lockPath, st.ino)) {
          stoleStale = true;
          continue;
        }
        continue; // lock changed under us: retry from the top
      }
      if (!stoleStale && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        if (unlinkIfSameInode(lockPath, st.ino)) {
          stoleStale = true;
          continue;
        }
        continue;
      }
      if (Date.now() >= deadline) {
        const err = new Error(`worktree-removal log lock held: ${lockPath}`);
        err.code = 'ELOCKED';
        throw err;
      }
      sleepMs(LOCK_RETRY_MS);
      continue;
    }
    let ino = null;
    try { ino = fs.fstatSync(fd).ino; } catch { /* release check degrades to no-unlink */ }
    try {
      const start = ownProcStart();
      fs.writeSync(fd, `${JSON.stringify(start === null ? { pid: process.pid } : { pid: process.pid, start })}\n`);
    } catch { /* lock identity is best-effort; the fd itself is the lock */ }
    return { fd, ino };
  }
}

// Append one whole line, or leave the log byte-identical to before the call.
// Holds a same-directory `<logPath>.lock` so a truncate-back cannot cut a line
// another process just wrote. Rotation happens under the lock; a failed
// rotation is ignored unless rotateStrict (the durable caller refuses instead).
// On any failure after the fd is open (including a 0-byte write), the file is
// truncated back to its pre-write length before the error is rethrown; a
// failed truncate throws instead.
function appendWhole(logPath, line, { fsync = false, rotateStrict = false } = {}) {
  const lockPath = `${logPath}.lock`;
  const lock = acquireLogLock(lockPath);
  const lockFd = lock.fd;
  let fd = null;
  try {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    let curSize = 0;
    try {
      curSize = fs.statSync(logPath).size;
    } catch {
      curSize = 0;
    }
    if (curSize > 0 && curSize + lineBytes > MAX_LOG_BYTES) {
      try {
        fs.renameSync(logPath, `${logPath}.1`);
      } catch (e) {
        if (rotateStrict) throw e;
        // Best-effort rotation; never fail the legacy caller.
      }
    }
    fd = fs.openSync(logPath, 'a', 0o600);
    const beforeLength = fs.fstatSync(fd).size;
    // Repair a torn tail left by a writer killed mid-line (SIGKILL): a
    // non-newline-terminated tail that parses is a complete row missing only
    // its newline; one that does not is a half line and is truncated away.
    // The rollback length for the write below is the post-repair length.
    let rollbackLength = beforeLength;
    if (beforeLength > 0) {
      try {
        rollbackLength = repairTornTail(logPath, fd, beforeLength);
      } catch (e) {
        try { fs.ftruncateSync(fd, beforeLength); } catch { /* report the repair failure */ }
        throw e;
      }
    }
    const buf = Buffer.from(line, 'utf8');
    let offset = 0;
    try {
      while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (!Number.isFinite(written) || written <= 0) {
          const err = new Error(`worktree-removal log write wrote ${written} bytes`);
          err.code = 'ESHORTWRITE';
          throw err;
        }
        offset += written;
      }
      if (fsync) fs.fsyncSync(fd);
    } catch (e) {
      try {
        fs.ftruncateSync(fd, rollbackLength);
      } catch (truncErr) {
        throw truncErr;
      }
      throw e;
    }
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* the write outcome already decided */ }
    }
    try { fs.closeSync(lockFd); } catch { /* lock file already removed */ }
    // Release only OUR lock: a lock that was stolen and recreated is someone else's.
    if (lock.ino !== null && lock.ino !== undefined) {
      try { unlinkIfSameInode(lockPath, lock.ino); } catch { /* a stale lock is reclaimed after LOCK_STALE_MS */ }
    } else {
      try { fs.unlinkSync(lockPath); } catch { /* a stale lock is reclaimed after LOCK_STALE_MS */ }
    }
  }
}

// Repair a torn tail on an append-mode fd; returns the file length after repair.
// Reads only the last 64 KiB through a separate read-only fd (the write fd is 'a').
function repairTornTail(logPath, fd, size) {
  const TAIL_SCAN_BYTES = 64 * 1024;
  const readFd = fs.openSync(logPath, 'r');
  try {
    const tailLen = Math.min(TAIL_SCAN_BYTES, size);
    const buf = Buffer.alloc(tailLen);
    const read = fs.readSync(readFd, buf, 0, tailLen, size - tailLen);
    const tail = buf.subarray(0, read);
    if (tail.length === 0 || tail[tail.length - 1] === 0x0a) return size;
    const lastNl = tail.lastIndexOf(0x0a);
    const tailText = (lastNl < 0 ? tail : tail.subarray(lastNl + 1)).toString('utf8');
    try {
      JSON.parse(tailText);
      fs.writeSync(fd, '\n');
      return size + 1;
    } catch {
      if (lastNl < 0 && size > TAIL_SCAN_BYTES) {
        // No newline in the scanned window of a larger file: the tail may be
        // a very long complete row; do not truncate, just terminate it.
        fs.writeSync(fd, '\n');
        return size + 1;
      }
      const keepLen = lastNl < 0 ? 0 : size - (tail.length - lastNl - 1);
      fs.ftruncateSync(fd, keepLen);
      return keepLen;
    }
  } finally {
    try { fs.closeSync(readFd); } catch { /* ignore */ }
  }
}

function appendLine(logPath, line) {
  appendWhole(logPath, line, { fsync: false });
}

function logWorktreeRemoval(entry = {}, env = process.env) {
  try {
    const logPath = resolveRemovalLogPath(env);
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const lock = VALID_LOCKS.has(entry.lock) ? entry.lock : 'unavailable';
    const outcome = VALID_OUTCOMES.has(entry.outcome) ? entry.outcome : 'failed';
    // Head provenance for THIS row, read at row-build time (pre-delete for the decision row).
    // Best-effort: it never changes the outcome, the return value, or anything but its two fields.
    const prov = readHeadProvenance(typeof entry.path === 'string' ? entry.path : '', env);
    // An explicit 40-hex head (read by the caller BEFORE the delete) wins for the
    // row: the post-delete row in a fresh process cannot re-read a gone path, so
    // the caller carries the pre-delete head across both rows.
    const explicitHead = typeof entry.head === 'string' && HEAD_RE.test(entry.head) ? entry.head : null;
    let line;
    if (VALID_PHASES.has(entry.phase)) {
      const decision = VALID_DECISIONS.has(entry.decision) ? entry.decision : 'skip';
      line = `${JSON.stringify(buildProofRow(entry, lock, outcome, decision, entry.phase, explicitHead ? { ...prov, head: explicitHead, head_on_remote_trunk: prov.head === explicitHead ? prov.head_on_remote_trunk : null } : prov))}\n`;
    } else {
      const row = {
        ts: typeof entry.ts === 'string' && entry.ts ? entry.ts : new Date().toISOString(),
        host: typeof entry.host === 'string' && entry.host ? entry.host : os.hostname(),
        remover: typeof entry.remover === 'string' && entry.remover ? path.basename(entry.remover) : 'unknown',
        path: typeof entry.path === 'string' ? entry.path : '',
        branch: normalizeBranch(entry.branch),
        reason: typeof entry.reason === 'string' ? entry.reason : '',
        lock,
        live_pids: normalizePids(entry.live_pids),
        outcome,
        head: explicitHead || prov.head,
        head_on_remote_trunk: explicitHead ? (prov.head === explicitHead ? prov.head_on_remote_trunk : null) : prov.head_on_remote_trunk,
      };
      // registered-list mode (safe-delete.js) carries the registration id its
      // removal ran under; callers that do not set it keep byte-identical rows.
      if (typeof entry.registration === 'string' && entry.registration) row.registration = entry.registration;
      line = `${JSON.stringify(row)}\n`;
    }
    appendLine(logPath, line);
    return true;
  } catch {
    return false;
  }
}

// Durable append for the decision/result phases: the SAME line as logWorktreeRemoval with phase,
// but written through an fd and fsynced before returning. Returns false on ANY failure (mkdir,
// rotation, write, fsync) so a remover that must delete refuses when this returns false.
// Never throws.
function logWorktreeRemovalDurable(entry = {}, env = process.env) {
  try {
    if (!VALID_PHASES.has(entry.phase)) return false; // a durable line IS a decision/result line
    const logPath = resolveRemovalLogPath(env);
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const lock = VALID_LOCKS.has(entry.lock) ? entry.lock : 'unavailable';
    const outcome = VALID_OUTCOMES.has(entry.outcome) ? entry.outcome : 'failed';
    const decision = VALID_DECISIONS.has(entry.decision) ? entry.decision : 'skip';
    // For the pre-delete decision row this read happens BEFORE the delete (the row is fsynced
    // first); for a post-delete result row the path is gone and the read reuses this process's
    // last non-null read of the same path (rmlog2-1225), so decision and result rows agree.
    const prov = readHeadProvenance(typeof entry.path === 'string' ? entry.path : '', env);
    const line = `${JSON.stringify(buildProofRow(entry, lock, outcome, decision, entry.phase, prov))}\n`;
    // Mandatory rotation: a durable line that cannot rotate out of the cap is refused, not oversized.
    appendWhole(logPath, line, { fsync: true, rotateStrict: true });
    return true;
  } catch {
    return false;
  }
}

function resolveRemovalLogPath(env = process.env) {
  const xdg = env && typeof env.XDG_RUNTIME_DIR === 'string' && env.XDG_RUNTIME_DIR.trim()
    ? env.XDG_RUNTIME_DIR.trim()
    : '';
  const base = xdg || path.join((env && env.HOME) || os.homedir(), '.autopilot');
  return path.join(base, 'autopilot', 'worktree-removals.jsonl');
}

function normalizeDir(p) {
  if (typeof p !== 'string' || !p) return '';
  const trimmed = p.replace(/\/+$/, '');
  return trimmed || '/';
}

function targetPrefixes(wtPath) {
  const out = new Set();
  if (typeof wtPath !== 'string' || !wtPath) return out;
  const abs = normalizeDir(path.resolve(wtPath));
  if (abs && abs !== '/') out.add(abs);
  try {
    const real = normalizeDir(fs.realpathSync(abs));
    if (real && real !== '/') out.add(real);
  } catch {
    try {
      const parentReal = normalizeDir(fs.realpathSync(path.dirname(abs)));
      const joined = normalizeDir(path.join(parentReal, path.basename(abs)));
      if (joined && joined !== '/') out.add(joined);
    } catch {
      // Unresolvable parent; literal resolved path is still checked.
    }
  }
  return out;
}

function procErrorCode(err) {
  return (err && err.code) || 'UNKNOWN';
}

function readProcStatus(procRoot, name) {
  try {
    return { ok: true, text: fs.readFileSync(path.join(procRoot, name, 'status'), 'utf8') };
  } catch (e) {
    const code = procErrorCode(e);
    return { ok: false, code, gone: GONE_CODES.has(code) };
  }
}

// Login and session helpers that exist for every user and whose cwd is unreadable by
// design. The status Name must match exactly; a prefix (systemd-foo) is a different process.
const SYSTEM_PROC_NAMES = new Set(['systemd', '(sd-pam)', 'ssh-agent', 'sshd', 'sshd-session', 'gpg-agent']);

function parseStatus(text) {
  const uid = /^Uid:\s+(\d+)\s+(\d+)/m.exec(text || '');
  const state = /^State:\s+(\S+)/m.exec(text || '');
  // The full Name line, never a prefix: /proc comm is capped at 15 chars and can contain
  // spaces, so `\S+` would truncate "systemd worker" to "systemd" and let a same-uid
  // non-helper process match SYSTEM_PROC_NAMES (review: proc-name-space-truncation).
  // The kernel does not pad comm; trailing spaces are part of the name.
  const name = /^Name:[ \t]+([^\r\n]+)$/m.exec(text || '');
  return {
    real: uid ? Number(uid[1]) : null,
    eff: uid ? Number(uid[2]) : null,
    state: state ? state[1] : '',
    name: name ? name[1] : '',
    kthread: /^Kthread:\s+1\b/m.test(text || ''),
  };
}

// Test proc roots inject a cwd failure via <pid>/cwd.err (the same seam reap-scratch uses).
// A real /proc never carries that file; skip the extra stat on the live table.
function readCwdLink(procRoot, name) {
  if (procRoot !== '/proc') {
    const errFile = path.join(procRoot, name, 'cwd.err');
    if (fs.existsSync(errFile)) {
      const err = new Error('cwd.err');
      err.code = fs.readFileSync(errFile, 'utf8').trim() || 'UNKNOWN';
      throw err;
    }
  }
  return fs.readlinkSync(path.join(procRoot, name, 'cwd'));
}

function kernelThread(procRoot, name, parsed) {
  if (parsed && parsed.kthread) return true;
  try {
    const text = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    const close = text.lastIndexOf(')');
    if (close < 0) return false;
    const flags = Number(text.slice(close + 2).trim().split(/\s+/)[6]);
    return Number.isSafeInteger(flags) && (flags & PF_KTHREAD) !== 0;
  } catch {
    return false;
  }
}

// One pass over a /proc root. ENOENT/ESRCH, zombies, and kernel threads are not liveness.
// Any other cwd-read failure for this uid (real or effective; gid is not identity), or a
// status read that also fails, marks the table unknown. Exact system helper names are
// counted in proc_unreadable_system and skipped. Other uids are counted and skipped:
// their cwd is often unreadable and must not freeze reaping.
function classifyProc(procRoot = '/proc') {
  const meta = { unknown: false, proc_error: null, proc_unreadable_other_uid: 0, proc_unreadable_system: 0 };
  const cwds = new Map();
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch (e) {
    meta.unknown = true;
    meta.proc_error = { pid: null, code: procErrorCode(e) };
    return { cwds, meta };
  }
  const names = entries.filter((n) => /^[0-9]+$/.test(n));
  if (names.length === 0) {
    meta.unknown = true;
    meta.proc_error = { pid: null, code: 'EMPTY' };
    return { cwds, meta };
  }
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      const raw = readCwdLink(procRoot, name).replace(/ \(deleted\)$/, '');
      if (raw) cwds.set(pid, raw);
      continue;
    } catch (e) {
      const code = procErrorCode(e);
      if (GONE_CODES.has(code)) continue;
      const st = readProcStatus(procRoot, name);
      if (!st.ok) {
        if (st.gone) continue;
        meta.unknown = true;
        if (!meta.proc_error) meta.proc_error = { pid, code };
        continue;
      }
      const parsed = parseStatus(st.text);
      if (parsed.state === 'Z' || kernelThread(procRoot, name, parsed)) continue;
      const mine = myUid != null && (parsed.real === myUid || parsed.eff === myUid);
      if (mine && SYSTEM_PROC_NAMES.has(parsed.name)) {
        meta.proc_unreadable_system += 1;
        continue;
      }
      if (mine || parsed.real == null) {
        meta.unknown = true;
        if (!meta.proc_error) meta.proc_error = { pid, code };
      } else {
        meta.proc_unreadable_other_uid += 1;
      }
    }
  }
  return { cwds, meta };
}

// Read /proc/<pid>/cwd via readlinkSync only. Vanished pids are omitted; a caller that
// must fail closed uses classifyProc (unknown), not this map.
function readProcCwds(procRoot = '/proc') {
  return classifyProc(procRoot).cwds;
}

// Per-pid /proc snapshot for the process legs. ONE readdir + readlink of every pid's cwd + stat,
// shared by every worktree of one run (the per-worktree readProcCwds/findLivePids re-scanned all
// ~33k pids for each tree — pure cost on a busy host). Entries carry {cwd, stat} read at snapshot
// time; the legs below judge from the snapshot instead of re-reading /proc per worktree.
// statErr records why a stat read failed: 'ENOENT' = pid vanished (not a liveness signal),
// anything else = unreadable (fail closed), mirroring the per-pid reads the fresh path does.
function readProcSnapshot(procRoot = '/proc') {
  const classified = classifyProc(procRoot);
  const snap = new Map();
  // Callers that decide a directory is idle from this snapshot treat procUnknown as in use.
  snap.procUnknown = classified.meta.unknown === true;
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    snap.procUnknown = true;
    return snap; // unreadable proc root: the caller fails closed (busy), never reads "idle"
  }
  for (const name of entries) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const ent = { cwd: null, stat: null, statErr: null };
    try {
      const raw = readCwdLink(procRoot, name).replace(/ \(deleted\)$/, '');
      if (raw) ent.cwd = raw;
    } catch { /* vanished or unreadable pid; skip */ }
    try {
      ent.stat = fs.readFileSync(path.join(procRoot, name, 'stat'), 'utf8');
    } catch (e) {
      // ENOENT means the pid vanished between readdir and read: not a liveness signal.
      // Any other error means the table was unreadable: the caller fails closed.
      ent.statErr = (e && e.code) || 'UNKNOWN';
    }
    snap.set(pid, ent);
  }
  return snap;
}

// Live pids whose cwd stands inside wtPath, judged from a snapshot taken by readProcSnapshot.
function livePidsIn(wtPath, snapshot) {
  if (snapshot && snapshot.procUnknown) return null;
  const prefixes = targetPrefixes(wtPath);
  if (prefixes.size === 0) return [];
  const exclude = new Set([process.pid]);
  const found = [];
  for (const [pid, ent] of snapshot.entries()) {
    if (exclude.has(pid) || !ent || !ent.cwd) continue;
    const cwd = normalizeDir(ent.cwd);
    if (!cwd || cwd === '/') continue;
    for (const prefix of prefixes) {
      if (cwd === prefix || cwd.startsWith(`${prefix}/`)) {
        found.push(pid);
        break;
      }
    }
  }
  found.sort((a, b) => a - b);
  return found;
}

function loadSeatTable(env = process.env) {
  const bin = (env && (env.AUTOPILOT_FLEET_BIN || env.FLEET_BIN)) || 'fleet';
  const r = spawnSync(bin, ['peers', '--json'], { encoding: 'utf8', timeout: 20000, maxBuffer: 8 * 1024 * 1024 });
  if (r.error || r.status !== 0 || !r.stdout) return { ok: false, members: [] };
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch { return { ok: false, members: [] }; }
  if (!parsed || !Array.isArray(parsed.members)) return { ok: false, members: [] };
  const members = [];
  for (const m of parsed.members) {
    if (!m || typeof m.cwd !== 'string' || !path.isAbsolute(m.cwd)) continue;
    let real = m.cwd;
    try { real = fs.realpathSync(m.cwd); } catch { /* compare the absolute path as given */ }
    members.push({ member: typeof m.member === 'string' ? m.member : null, cwd: normalizeDir(real) });
  }
  return { ok: true, members };
}

function seatHit(dir, members) {
  const prefixes = targetPrefixes(dir);
  if (prefixes.size === 0 || !Array.isArray(members)) return null;
  for (const m of members) {
    if (!m || !m.cwd || m.cwd === '/') continue;
    for (const prefix of prefixes) {
      if (m.cwd === prefix || m.cwd.startsWith(`${prefix}/`)) return m;
    }
  }
  return null;
}

// Locked worktrees of repo, as canonicalised prefixes. null = the table could not be read
// (git failed, or GIT_DIR/GIT_WORK_TREE-style overrides pointed it elsewhere): an unknown
// must never authorize deletion, so the caller holds (review: git-lock-check-fail-open).
function lockedWorktreeSet(repo) {
  if (!repo) return new Set();
  const r = spawnSync('git', ['-C', repo, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'worktree', 'list', '--porcelain'], { encoding: 'utf8', env: cleanGitEnv() });
  if (r.error || r.status !== 0) return null;
  const locked = new Set();
  let cur = null;
  let isLocked = false;
  const flush = () => {
    if (cur && isLocked) {
      for (const p of targetPrefixes(cur)) locked.add(p);
    }
  };
  for (const line of String(r.stdout || '').split('\n')) {
    if (line.startsWith('worktree ')) {
      flush();
      cur = line.slice(9);
      isLocked = false;
    } else if (line === 'locked' || line.startsWith('locked ')) isLocked = true;
  }
  flush();
  return locked;
}

function dirIsGitLocked(dir, lockedSet) {
  const prefixes = targetPrefixes(dir);
  for (const p of prefixes) if (lockedSet.has(p)) return true;
  return false;
}

// --- Head provenance (rmlog1-1225) ---------------------------------------------
// The two per-row fields: the worktree's HEAD at row-build time and whether that commit is
// already on a local remote trunk. At most TWO git spawns per row, 2 s each, in a clean env
// (no ambient GIT_* can point the reads at another repo; neither command fetches or touches
// the network). Every doubt is null, never true or false; the read never throws.
const HEAD_PROV_TIMEOUT_MS = 2000;
const TRUNK_BRANCH_LIST = ['origin/develop', 'origin/main']; // remote-tracking display names for `git branch -r --list`
const TRUNK_REF_NAMES = ['refs/remotes/origin/develop', 'refs/remotes/origin/main'];

// In-process memory of the last non-null provenance per absolute path (rmlog2-1225, same
// Fleet-Task). One removal writes its decision row BEFORE the delete and its result row AFTER
// it, when the path no longer exists — without this the result row would null both fields.
// Written only by a successful read; consulted only when the path is GONE (a path that still
// exists is always re-read: the same path can be recreated at a different commit). Oldest
// entries are dropped past the cap.
const HEAD_PROV_CACHE_MAX = 256;
const headProvCache = new Map();

const HEAD_RE = /^[0-9a-f]{40}$/;

// True only when the path is demonstrably not there (ENOENT, or ENOTDIR for a path that runs
// through a file). Any other stat failure (EACCES ...) answers "maybe there": the git read
// decides, exactly as before this memory existed.
function pathGone(abs) {
  try {
    fs.statSync(abs);
    return false;
  } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
  }
}

// Real path of an existing filesystem entry, or null when unresolvable: the caller cannot
// compare and treats it as "not the queried directory".
function realDir(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

// Record a successful read (40-hex head) as the path's last known provenance; FIFO-evict past
// the cap. Returns the input unchanged so callers can wrap their return value with it.
function rememberHeadProv(abs, out) {
  if (out && HEAD_RE.test(out.head || '')) {
    headProvCache.delete(abs); // re-insert: a refreshed entry counts as the newest
    headProvCache.set(abs, { head: out.head, head_on_remote_trunk: out.head_on_remote_trunk });
    while (headProvCache.size > HEAD_PROV_CACHE_MAX) {
      headProvCache.delete(headProvCache.keys().next().value);
    }
  }
  return out;
}

// The ref store shared by the worktree: <wt>/.git when it is a directory, or the .git file's
// gitdir plus its commondir file for a linked worktree. null when the layout is not readable.
function resolveRefStoreDir(wtPath) {
  let gitdir;
  try {
    const dotGit = path.join(wtPath, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      gitdir = dotGit;
    } else if (st.isFile()) {
      const m = /^gitdir:[ \t]*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      gitdir = path.resolve(wtPath, m[1]);
    } else {
      return null;
    }
  } catch {
    return null;
  }
  try {
    const common = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
    if (common) return path.resolve(gitdir, common);
  } catch {
    // A plain (non-worktree) git dir is its own common dir.
  }
  return gitdir;
}

// true = at least one trunk ref exists locally, false = neither exists, null = not decidable.
function trunkRefsPresentLocally(wtPath) {
  const common = resolveRefStoreDir(wtPath);
  if (!common) return null;
  for (const name of TRUNK_REF_NAMES) {
    try {
      if (fs.statSync(path.join(common, name)).isFile()) return true;
    } catch {
      // loose ref absent
    }
  }
  try {
    const packed = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      if (!line || line[0] === '#' || line[0] === '^') continue;
      const ref = line.replace(/^[0-9a-f]+\s+/, '');
      if (ref === 'refs/remotes/origin/develop' || ref === 'refs/remotes/origin/main') return true;
    }
  } catch {
    // no packed-refs
  }
  return false;
}

// { head, head_on_remote_trunk } for the row. Never throws, never blocks past the two 2 s git
// caps, never writes to stdout/stderr. Unreadable path/commit, a path inside the repo bounds
// but no longer a worktree (rmlog3-1225), timeout or any git failure is null — never true,
// never false — except that a path no longer present answers from the in-process memory of its
// last successful read (see headProvCache, rmlog2-1225).
function readHeadProvenance(wtPath, env = process.env) {
  const out = { head: null, head_on_remote_trunk: null };
  if (typeof wtPath !== 'string' || !wtPath) return out;
  const abs = path.resolve(wtPath);
  if (pathGone(abs)) {
    // Post-delete read: the remembered pre-delete provenance (normally the decision row's)
    // stands in; a fresh read of a gone path could only ever produce nulls. A copy goes back,
    // so a caller mutating the result cannot corrupt the memory.
    const remembered = headProvCache.get(abs);
    return remembered ? { ...remembered } : out;
  }
  try {
    const flags = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', wtPath];
    const gitEnv = cleanGitEnv(env);
    // ONE spawn asks BOTH things (rmlog3-1225): the root of the worktree containing the path,
    // and its HEAD. A directory that still exists but is no longer a worktree (a half-finished
    // removal that lost .git first, or the same path rebuilt as an empty directory) would
    // otherwise make git walk UP and answer with the ENCLOSING repo's root and HEAD — the outer
    // repo's head must never be recorded for this path. So the root's real path must equal the
    // queried directory's real path (both sides realpathed: either one may carry symlinks);
    // anything else leaves both fields null and is NOT remembered (the memory keeps the path's
    // last correctly read provenance).
    const headR = spawnSync('git', [...flags, 'rev-parse', '--show-toplevel', 'HEAD'], {
      encoding: 'utf8', timeout: HEAD_PROV_TIMEOUT_MS, env: gitEnv, maxBuffer: 64 * 1024,
    });
    const lines = headR.status === 0 ? String(headR.stdout || '').trim().split('\n').map((l) => l.trim()) : [];
    const head = lines.length === 2 ? lines[1] : '';
    const rootReal = lines.length === 2 ? realDir(lines[0]) : null;
    if (!HEAD_RE.test(head) || rootReal === null || rootReal !== realDir(abs)) return out; // both null, nothing to remember
    out.head = head;
    // ONE spawn answers the OR over both trunks: it lists, among the two remote-tracking refs,
    // the ones that carry the commit (contains is inclusive, so a tip equal to the ref counts).
    const trunkR = spawnSync('git', [...flags, 'branch', '-r', '--contains', head, '--list', ...TRUNK_BRANCH_LIST], {
      encoding: 'utf8', timeout: HEAD_PROV_TIMEOUT_MS, env: gitEnv, maxBuffer: 1024 * 1024,
    });
    if (trunkR.error || trunkR.status !== 0) return rememberHeadProv(abs, out); // head known, verdict a doubt: null
    if (String(trunkR.stdout || '').trim()) {
      out.head_on_remote_trunk = true;
      return rememberHeadProv(abs, out);
    }
    // Empty verdict: false only when a trunk ref exists locally and carries no such commit;
    // no refs at all (or an unreadable ref store) is null.
    out.head_on_remote_trunk = trunkRefsPresentLocally(wtPath) === true ? false : null;
  } catch {
    // A failed read changes nothing but its own two fields: the memory keeps the last good read.
    return { head: null, head_on_remote_trunk: null };
  }
  return rememberHeadProv(abs, out);
}

// Shared keep-check for every path that deletes a worktree directory. Seat table is the
// caller's once-per-run snapshot (re-compared here). Process state and git worktree lock
// are read at call time.
function removalHold(dir, opts = {}) {
  const seats = opts.seats;
  if (!seats || seats.ok !== true) {
    if (opts.blockOnSeatTable) return { hold: true, why: 'seat_table_unavailable', member: null, proc_error: null, live_pids: [], proc_unreadable_other_uid: 0 };
  } else {
    const hit = seatHit(dir, seats.members);
    if (hit) return { hold: true, why: 'seat_cwd', member: hit.member, proc_error: null, live_pids: [], proc_unreadable_other_uid: 0 };
  }
  const procRoot = (opts && typeof opts.procRoot === 'string' && opts.procRoot) || '/proc';
  const classified = classifyProc(procRoot);
  const live = [];
  const prefixes = targetPrefixes(dir);
  const exclude = new Set([process.pid]);
  for (const [pid, cwdRaw] of classified.cwds.entries()) {
    if (exclude.has(pid)) continue;
    const cwd = normalizeDir(cwdRaw);
    if (!cwd || cwd === '/') continue;
    for (const prefix of prefixes) {
      if (cwd === prefix || cwd.startsWith(`${prefix}/`)) { live.push(pid); break; }
    }
  }
  live.sort((a, b) => a - b);
  if (classified.meta.unknown && live.length === 0) {
    return {
      hold: true, why: 'proc_unavailable', member: null, proc_error: classified.meta.proc_error,
      live_pids: [], proc_unreadable_other_uid: classified.meta.proc_unreadable_other_uid,
    };
  }
  if (live.length > 0) {
    return {
      hold: true, why: 'process_cwd_inside', member: null, proc_error: null, live_pids: live,
      proc_unreadable_other_uid: classified.meta.proc_unreadable_other_uid,
    };
  }
  if (opts.repo) {
    const lockedSet = lockedWorktreeSet(opts.repo);
    if (lockedSet === null) {
      // git could not answer (failed, or GIT_* overrides pointed it at another repo):
      // an unknown lock state must never authorize deletion (review: git-lock-check-fail-open).
      return {
        hold: true, why: 'git_lock_unavailable', member: null, proc_error: null, live_pids: [],
        proc_unreadable_other_uid: classified.meta.proc_unreadable_other_uid,
      };
    }
    if (dirIsGitLocked(dir, lockedSet)) {
      return {
        hold: true, why: 'git_locked', member: null, proc_error: null, live_pids: [],
        proc_unreadable_other_uid: classified.meta.proc_unreadable_other_uid,
      };
    }
  }
  return {
    hold: false, why: null, member: null, proc_error: null, live_pids: [],
    proc_unreadable_other_uid: classified.meta.proc_unreadable_other_uid,
  };
}

function findLivePids(wtPath, opts = {}) {
  const prefixes = targetPrefixes(wtPath);
  if (prefixes.size === 0) return [];
  const procRoot = (opts && typeof opts.procRoot === 'string' && opts.procRoot) || '/proc';
  const classified = classifyProc(procRoot);
  // null: the table is unknown, so the caller must treat the directory as in use.
  if (classified.meta.unknown) return null;
  const exclude = new Set([process.pid]);
  if (opts && Array.isArray(opts.excludePids)) {
    for (const p of opts.excludePids) {
      const n = Number(p);
      if (Number.isSafeInteger(n) && n > 0) exclude.add(n);
    }
  }
  const cwds = classified.cwds;
  const found = [];
  for (const [pid, cwdRaw] of cwds.entries()) {
    if (exclude.has(pid)) continue;
    const cwd = normalizeDir(cwdRaw);
    if (!cwd || cwd === '/') continue;
    for (const prefix of prefixes) {
      if (cwd === prefix || cwd.startsWith(`${prefix}/`)) {
        found.push(pid);
        break;
      }
    }
  }
  found.sort((a, b) => a - b);
  return found;
}

// Probe .autopilot-worktree.lock without creating the file when absent.
function probeWorktreeLock(wtPath) {
  if (typeof wtPath !== 'string' || !wtPath) return 'unavailable';
  let st;
  try {
    st = fs.lstatSync(wtPath);
  } catch {
    return 'unavailable';
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return 'unavailable';
  const lockPath = path.join(wtPath, '.autopilot-worktree.lock');
  let lockStat;
  try {
    lockStat = fs.lstatSync(lockPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return 'free';
    return 'unavailable';
  }
  if (!lockStat.isFile() || lockStat.isSymbolicLink()) return 'unavailable';
  const r = spawnSync('flock', ['-n', lockPath, 'true'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return 'unavailable';
  return 'free';
}

function normalizeBranch(branch) {
  if (typeof branch !== 'string') return null;
  const trimmed = branch.trim().replace(/^refs\/heads\//, '');
  return trimmed ? trimmed : null;
}

function normalizePids(livePids) {
  if (!Array.isArray(livePids)) return [];
  const set = new Set();
  for (const v of livePids) {
    const n = Number(v);
    if (Number.isSafeInteger(n) && n > 0) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

function parsePidArg(raw) {
  if (!raw) return [];
  const trimmed = String(raw).trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      return normalizePids(JSON.parse(trimmed));
    } catch {
      return [];
    }
  }
  return normalizePids(trimmed.split(/[,\s]+/).filter(Boolean));
}

function main(argv) {
  const cmd = argv[0] || '';
  const opts = { logSkip: false };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--path') opts.path = argv[++i];
    else if (a === '--proc-root') opts.procRoot = argv[++i];
    else if (a === '--remover') opts.remover = argv[++i];
    else if (a === '--branch') opts.branch = argv[++i];
    else if (a === '--reason') opts.reason = argv[++i];
    else if (a === '--lock') opts.lock = argv[++i];
    else if (a === '--outcome') opts.outcome = argv[++i];
    else if (a === '--live-pids') opts.livePids = argv[++i];
    else if (a === '--head') opts.head = argv[++i];
    else if (a === '--log-skip') opts.logSkip = true;
  }

  if (cmd === 'check-live') {
    const pids = findLivePids(opts.path || '', { procRoot: opts.procRoot });
    if (pids === null) {
      if (opts.logSkip) {
        logWorktreeRemoval({
          remover: opts.remover || 'unknown',
          path: opts.path || '',
          branch: opts.branch || null,
          reason: 'proc_unavailable',
          lock: VALID_LOCKS.has(opts.lock) ? opts.lock : probeWorktreeLock(opts.path || ''),
          live_pids: [],
          outcome: 'skipped',
        });
      }
      process.stdout.write('[]\n');
      return 1;
    }
    if (pids.length > 0 && opts.logSkip) {
      logWorktreeRemoval({
        remover: opts.remover || 'unknown',
        path: opts.path || '',
        branch: opts.branch || null,
        reason: opts.reason || 'live_process_cwd',
        lock: VALID_LOCKS.has(opts.lock) ? opts.lock : probeWorktreeLock(opts.path || ''),
        live_pids: pids,
        outcome: 'skipped',
      });
    }
    process.stdout.write(`${JSON.stringify(pids)}\n`);
    return pids.length > 0 ? 1 : 0;
  }

  if (cmd === 'log') {
    const ok = logWorktreeRemoval({
      remover: opts.remover || 'unknown',
      path: opts.path || '',
      branch: opts.branch || null,
      reason: opts.reason || '',
      lock: VALID_LOCKS.has(opts.lock) ? opts.lock : probeWorktreeLock(opts.path || ''),
      live_pids: parsePidArg(opts.livePids),
      outcome: opts.outcome || 'failed',
      head: opts.head || undefined,
    });
    return ok ? 0 : 1;
  }

  return 2;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  MAX_LOG_BYTES,
  resolveRemovalLogPath,
  readProcCwds,
  classifyProc,
  loadSeatTable,
  seatHit,
  removalHold,
  readProcSnapshot,
  livePidsIn,
  findLivePids,
  probeWorktreeLock,
  logWorktreeRemoval,
  logWorktreeRemovalDurable,
  appendWhole,
  readHeadProvenance,
};
