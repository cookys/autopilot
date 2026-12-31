#!/usr/bin/env bash
# main-checkout-boundary.sh — sourceable, the ONE implementation of the hands boundary shared by
# every write-capable rail (dispatch-hetero.sh, dispatch-foreman.sh).
#
# Two layers, neither trusting the prompt's "do not push" (measured 2026-09-13, see the
# narrative in dispatch-hetero.sh above its `git worktree add`):
#   prevention — build_hands_git_env fills HANDS_GIT_ENV with `GIT_ALLOW_PROTOCOL=` (empty:
#     allows nothing, and consulted BEFORE protocol.* config) plus `protocol.<name>.allow=never`
#     for every protocol git knows by name, every protocol the effective config has given its
#     OWN allow key, and the `protocol.allow` fallback — as GIT_CONFIG_COUNT env config, which is
#     command-line scope and beats repo config. Prefix the worker argv with
#     `env "${HANDS_GIT_ENV[@]}"`. Accident guard, not a sandbox.
#   detection — main_checkout_fingerprint digests HEAD, the symbolic-ref target, the ref set
#     described below, the staged and unstaged diff text, a typed stat walk of everything
#     outside .git, the effective git config with origins, the (symlink-followed) hooks dir,
#     index state, and refuses to answer (UNVERIFIABLE-<nonce>, never equal to anything) when
#     any measurement fails or a mount sits below the checkout. Compare before/after; any delta
#     is `main_checkout_mutated`.
#   Ref set: the default (foreman, scope unset) is EVERY ref — refs/replace included, since a
#     replacement object can make a later content check inspect a benign substitute (round 6,
#     2026-09-13) — except this dispatch's own branch, MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES, and
#     autopilot's own refs/autopilot/lifecycle-roots/* bookkeeping namespace (BL-0285).
#     MAIN_CHECKOUT_FP_REF_SCOPE=round (dispatch-hetero, fleet 01M788GD) keeps that same
#     working-tree / index / hooks measurement and, of the refs, only: non-branch refs
#     (tags, remotes, replace, notes), the branch HEAD is attached to, and the ref --base names
#     when --base is a ref. Of the config, round scope drops per-branch branch.<name>.<var>
#     entries for EVERY <name> (a refs/heads name): parallel rails share this config, and a
#     sibling's own --branch can be this round's --base or checkout branch; it also drops the
#     worktree keys git writes into the shared config when a sibling rail creates a worktree
#     (extensions.worktreeConfig, extensions.relativeworktrees, worktree.*); it also drops the
#     sibling dispatch archive bookkeeping refs (refs/archive/dispatch/*, like refs/remotes) and
#     the parallel identity bookkeeping config keys (user.name, user.email,
#     autopilot.testidentitygate; identity is restored by containment);
#     two-level branch.<var> and every other section stay. This round's own --branch stays
#     exempt (the round creates and moves it) unless that ref IS the checkout branch or the
#     --base ref. Creation, move or deletion of any other refs/heads/* is not a mutation, and
#     neither is git writing or deleting that other branch's tracking keys (branch.autoSetupMerge
#     does this for a remote-tracking start point). Another worktree is not a mutation either:
#     its files live under .git/worktrees or under the already-pruned .claude/worktrees, and
#     its branch is one of those other refs/heads/*.
#
# Inputs (globals, set by the caller before calling):
#   MAIN_CHECKOUT   absolute path of the checkout being guarded
#   BRANCH          this dispatch's own branch (its refs/heads entry is expected to move)
#   BASE            optional; with MAIN_CHECKOUT_FP_REF_SCOPE=round, a symbolic --base is measured
#   MAIN_CHECKOUT_FP_REF_SCOPE  unset = every ref (foreman). `round` = dispatch-hetero's narrow set
#   MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES  optional bash array of additional `refs/...` PREFIXES the
#                   caller owns (a foreman's hands branches); every other ref delta is a mutation
#   MAIN_CHECKOUT_FP_EXCLUDE_PATHS  optional bash array of checkout-relative DIRECTORY prefixes
#                   (`dir/` form, no leading slash, never `.git/` or `..`) the caller owns as its
#                   own rail I/O (a foreman writing hand stderr/result under the checkout, 308-8f
#                   2026-09-14). They are pruned from the stat walk only; tracked-content diffs,
#                   refs, config, hooks and index are still measured there. Rail I/O should
#                   still land OUTSIDE the checkout; this is the declared exception, not the rule.
# Outputs:
#   main_checkout_fingerprint → 64-hex digest or UNVERIFIABLE-… on stdout
#   build_hands_git_env       → HANDS_GIT_ENV array (prepends to any inherited GIT_CONFIG_COUNT)
#   grok_boundary_foreign_ignored → 0 when a fingerprint delta is not this grok worker's write
#     (GROK_BOUNDARY_SCOPE=ownproc and GROK_BOUNDARY_LOG). 1 keeps the main_checkout_mutated reject.
#   main_checkout_ref_advance_ignorable <before-parts> <after-parts> → 0 when the only
#     movement is an unrelated ref/HEAD fast-forward (PM 01MABBGECX). Prints the ignored
#     ref names, one per line. Working-tree / index / config / hooks changes still fail
#     unless they are the checkout update that accompanies that allowed HEAD fast-forward.
#     walk is the working-tree stat inventory; idx is `ls-files -s -v`.
#   main_checkout_validate_sibling_ref_prefix / _path_prefix → shared validators for the two
#     --sibling-* flags (308 BACKLOG #46); print an error on stdout and return 1, or return 0.
#   main_checkout_seed_sibling_env_defaults → appends AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX /
#     AUTOPILOT_DISPATCH_SIBLING_PATH_PREFIX (colon-separated) into the two exclude arrays, so a
#     parent rail can pre-set a child's sibling exclusions via environment instead of an argv
#     flag it has to remember to pass every time (dispatch-foreman.sh does this for every hand
#     it spawns — see its own header). Requires the caller's die_precondition to already exist.
#   MAIN_CHECKOUT_FP_DETAIL_PREFIX (env, parts mode only, fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z):
#     when set, the parts measurement additionally writes <prefix>.walk, <prefix>.cfgkeys
#     (key name + value sha256, never the value) and <prefix>.hooks (0600 each), so a delta can
#     name the moved paths. Unset ⇒ byte-identical behaviour.
#   main_checkout_describe_changes <prefix-before> <prefix-after> [limit] → human text naming
#     what moved, from those detail files; missing files degrade to "" (never a verdict change).
#   main_checkout_ro_warning_eligible <before-parts> <after-parts> → 0 when only config and hooks
#     are identical; head, the symbolic ref and the ref lines may differ (the ro-proof already
#     walled the worker off from all of them).
#   main_checkout_worker_ro_proof <prefix-array-name> <worktree> → 0 when the sandbox prefix
#     proves the worker cannot write the main checkout; sets WORKER_RO_PROOF_NOTE either way.
#     Only then may a delta become a WARNING instead of a discard.
#
# Every function here must stay in dispatch-hetero.sh's `declare -f` list for its detached child.

_fp_unverifiable() { printf 'UNVERIFIABLE-%s-%s-%s' "$1" "$$" "$(date +%s%N)"; }

# grok only (dispatch-hetero sets GROK_BOUNDARY_SCOPE=ownproc and points GROK_BOUNDARY_LOG at
# the worker's strace). A fingerprint delta is this dispatch's write when the worker opened,
# created, linked, renamed or unlinked a path in the main checkout outside its own worktree and
# outside the git bookkeeping of its own branch (objects, logs, worktree admin, refs/heads/$BRANCH
# and that ref's .lock, plus FETCH_HEAD, which the fingerprint drops for a concurrent fetch).
# Hooks and every other ref (tags, remotes, replace, notes, other branches) are guarded: the
# fingerprint covers them, or the path is not a known exemption, and an uncertain path counts.
# Relative paths follow each pid's cwd (chdir/fchdir, inherited across clone/vfork/fork).
# /proc aliases (/proc/<pid|self|thread-self>/{root,cwd,fd/N}, including non-canonical
# spellings such as /proc/self/./root) resolve through the traced pid's recorded cwd and
# fds, never the checker's /proc/self. A '..' segment is applied to the real directory
# (realpath, then the parent), not to the path text; a component that cannot be resolved
# counts as this worker's write. dup/dup2/dup3 and fcntl F_DUPFD/F_DUPFD_CLOEXEC copy the
# old fd's recorded path onto the returned fd (an unknown old fd drops the new entry);
# close(fd) drops it. A /proc path that might be filesystem-backed and
# cannot be resolved counts as this worker's write. Explicit non-filesystem pseudo-files
# (maps and the same class) stay exempt. /dev is not a checkout alias. An unfinished
# syscall that cannot be resolved counts as this worker's write (fail toward detecting).
# Only a write positively outside the guarded set is ignored. Another process merging the
# main checkout is not in that log, so that delta is ignored.
# Missing log or any other scope fails closed (return 1: keep the rejection).
grok_boundary_foreign_ignored() {
  [ "${IS_GROK:-0}" -eq 1 ] || return 1
  [ "${GROK_BOUNDARY_SCOPE:-}" = ownproc ] || return 1
  [ -n "${GROK_BOUNDARY_LOG:-}" ] && [ -f "${GROK_BOUNDARY_LOG}" ] || return 1
  local verdict="" _gb_read="$GROK_BOUNDARY_LOG" _gb_rc=0 _gb_js=""
  GROK_BOUNDARY_NOTE=""
  # The poller's last compaction failed and no later one recovered (grok_boundary_compact_stop
  # sets this). strace writes to the same disk, so the raw log may miss lines too: do not read it.
  if [ -n "${GROK_BOUNDARY_COMPACT_FAILED:-}" ]; then
    GROK_BOUNDARY_NOTE="無法精簡"
    return 1
  fi
  # No .pos: this round was never compacted. Read the raw strace, same as before.
  # A .pos means compaction ran: finish the tail, then judge the .part. Exit 3 (over
  # the cap) or any other failure cannot say who wrote the checkout, so reject.
  if [ -f "${GROK_BOUNDARY_LOG}.pos" ]; then
    # A detached child rebuilds this function from a state file, so BASH_SOURCE is not this
    # directory there: use the rail's SELF_DIR, and BASH_SOURCE only when sourced on its own.
    _gb_js="${SELF_DIR:-}/lib/grok-boundary-compact.js"
    [ -f "$_gb_js" ] || _gb_js="$(dirname "${BASH_SOURCE[0]}")/grok-boundary-compact.js"
    node "$_gb_js" "$GROK_BOUNDARY_LOG" --final >/dev/null 2>&1
    _gb_rc=$?
    if [ "$_gb_rc" -ne 0 ]; then
      if [ "$_gb_rc" -eq 3 ]; then
        GROK_BOUNDARY_NOTE="紀錄超過上限，無法確認是誰寫的"
      else
        GROK_BOUNDARY_NOTE="無法精簡"
      fi
      return 1
    fi
    _gb_read="${GROK_BOUNDARY_LOG}.part"
  fi
  verdict="$(node - "$_gb_read" "$MAIN_CHECKOUT" "${WT:-}" "${BRANCH:-}" <<'NODE'
const fs = require('fs');
const path = require('path');
const [logPath, mainRaw, wtRaw, branch] = process.argv.slice(2);
function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
const main = real(mainRaw);
const wt = wtRaw ? real(wtRaw) : '';
const text = fs.readFileSync(logPath, 'utf8');
const writeSyscall = /^(open|openat|openat2|creat|unlink|unlinkat|rename|renameat|renameat2|mkdir|mkdirat|rmdir|truncate|symlink|symlinkat|link|linkat)$/;
const inheritSyscall = /^(clone|clone3|fork|vfork)$/;
function unescapeQuoted(s) {
  return s.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}
function quoted(args) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"(\.\.\.)?/g;
  let m;
  while ((m = re.exec(args))) out.push({ s: unescapeQuoted(m[1]), trunc: Boolean(m[2]) });
  return out;
}
function counted(abs) {
  let p = abs;
  try { p = fs.realpathSync(abs); } catch { p = path.resolve(abs); }
  if (p !== main && !p.startsWith(main + path.sep)) return false;
  if (wt && (p === wt || p.startsWith(wt + path.sep))) return false;
  const rel = p.slice(main.length + 1);
  if (rel === '.claude/worktrees' || rel.startsWith('.claude/worktrees/')) return false;
  if (rel === '.git/objects' || rel.startsWith('.git/objects/')) return false;
  if (rel === '.git/logs' || rel.startsWith('.git/logs/')) return false;
  if (rel === '.git/worktrees' || rel.startsWith('.git/worktrees/')) return false;
  // Fingerprint drops FETCH_HEAD (concurrent fetch). It is not a guarded ref.
  if (rel === '.git/FETCH_HEAD' || rel === '.git/FETCH_HEAD.lock') return false;
  if (branch) {
    const ref = `.git/refs/heads/${branch}`;
    if (rel === ref || rel === `${ref}.lock` || rel.startsWith(`${ref}/`)) return false;
    // git 2.4x+ takes packed-refs.lock for any own-branch ref update; only the lock is exempt,
    // a rename onto .git/packed-refs still counts (it lands on the catch-all below).
    if (rel === '.git/packed-refs.lock') return false;
  }
  // GIT_CATCHALL_COUNT: hooks, tags, remotes, replace, notes, other branch refs,
  // HEAD/index/config/packed-refs, and any other .git path. Uncertain counts.
  if (rel === '.git' || rel.startsWith('.git/')) return true; // GIT_CATCHALL_COUNT
  return rel.length > 0;
}
function splitPid(line) {
  let m = /^\[pid\s+(\d+)\]\s+(.*)$/.exec(line);
  if (m) return [m[1], m[2]];
  // strace -f -o prefixes every line with a numeric pid, including
  // "<... openat resumed>", which has no syscall name before '('.
  m = /^(\d+)\s+(.*)$/.exec(line);
  if (m) return [m[1], m[2].trim()];
  return ['*', line];
}
// unfinished-rejoin: strace splits a syscall across two lines; join them before parsing.
function rejoinUnfinished(src) {
  const pending = new Map();
  const lines = [];
  const leftovers = [];
  for (const raw of src.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const [pid, rest] = splitPid(line);
    const unf = /^(.*)<unfinished \.\.\.>$/.exec(rest);
    if (unf) { pending.set(pid, unf[1]); continue; }
    const res = /^<\.\.\.\s+[a-z0-9_]+\s+resumed>(.*)$/.exec(rest);
    if (res) {
      const prev = pending.get(pid);
      pending.delete(pid);
      if (prev == null) leftovers.push([pid, rest]);
      else lines.push([pid, (prev + res[1]).trim()]);
      continue;
    }
    lines.push([pid, rest]);
  }
  for (const item of pending) leftovers.push(item);
  return { lines, leftovers };
}
const states = { '*': { cwd: wt || null, fds: Object.create(null) } };
let leader = null;
function ensure(pid) {
  if (!pid || pid === '*') return states['*'];
  if (states[pid]) return states[pid];
  if (!leader) { leader = pid; states[pid] = states['*']; return states[pid]; }
  states[pid] = { cwd: null, fds: Object.create(null) };
  return states[pid];
}
function copyState(st) {
  return { cwd: st.cwd, fds: Object.assign(Object.create(null), st.fds) };
}
// dirfdBase: AT_FDCWD uses this pid's cwd; a numeric dirfd uses the path opened on it.
function dirfdBase(state, tok) {
  if (!tok || tok === 'AT_FDCWD') return state.cwd;
  if (!Object.prototype.hasOwnProperty.call(state.fds, tok)) return null;
  return state.fds[tok] || null;
}
// PROC_ALIAS_RESOLVE: magic links are the traced pid's root/cwd/fd, not the checker's.
// A /proc path that might name a filesystem object and cannot be resolved is uncertain.
// PROC_READONLY_EXEMPT: these pseudo-files are not filesystem aliases.
const procReadonly = new Set([
  'maps', 'smaps', 'smaps_rollup', 'numa_maps', 'mem', 'stat', 'status', 'statm',
  'cmdline', 'comm', 'io', 'limits', 'wchan', 'syscall', 'stack', 'auxv', 'environ',
  'cgroup', 'personality', 'pagemap', 'mounts', 'mountinfo', 'mountstats',
]);
function parseProcPath(rel) {
  if (!rel.startsWith('/proc/') && rel !== '/proc') return { kind: 'other' };
  const raw = rel.split('/');
  const stack = [];
  let idx = 1;
  while (idx < raw.length) {
    const c = raw[idx++];
    if (c === '' || c === '.') continue;
    if (c === '..') {
      if (stack.length <= 1) return { kind: 'other' };
      stack.pop();
      continue;
    }
    stack.push(c);
    if (stack[0] !== 'proc') return { kind: 'other' };
    if (stack.length === 3 && (stack[2] === 'root' || stack[2] === 'cwd' || stack[2] === 'exe')) {
      return { kind: stack[2], id: stack[1], rest: raw.slice(idx) };
    }
    if (stack.length === 4 && stack[2] === 'fd' && /^\d+$/.test(stack[3])) {
      return { kind: 'fd', id: stack[1], fd: stack[3], rest: raw.slice(idx) };
    }
    if (stack.length > 3 && stack[2] === 'fd' && !/^\d+$/.test(stack[3])) return { kind: 'other' };
    if (stack.length >= 3 && stack[2] !== 'fd') {
      const tail = raw.slice(idx).filter((s) => s !== '' && s !== '.');
      return { kind: 'leaf', id: stack[1], name: stack[2], more: tail.length > 0 };
    }
  }
  return { kind: 'other' };
}
function procRest(rest) {
  const parts = [];
  for (const c of rest || []) {
    if (c === '') continue;
    parts.push(c);
  }
  return parts.join('/');
}
function restHasDotDot(rest) {
  return (rest || []).some((c) => c === '..');
}
function resolveDotDot(base, rest) {
  // PROC_DOTDOT_FS
  let acc = base;
  for (const c of rest || []) {
    if (c === '' || c === '.') continue;
    if (c === '..') {
      let realAcc;
      try { realAcc = fs.realpathSync(acc); } catch { return null; }
      let dir;
      try { dir = fs.statSync(realAcc).isDirectory(); } catch { return null; }
      if (!dir) return null;
      acc = path.dirname(realAcc);
      continue;
    }
    acc = (acc === '/' ? '' : acc) + '/' + c;
  }
  return acc;
}
// self and thread-self are the syscall pid. Another pid uses only recorded state.
function procIdentityState(state, id) {
  if (id === 'self' || id === 'thread-self') return state; // PROC_SELF_RECORDED
  if (/^\d+$/.test(id) && states[id]) return states[id];
  return null;
}
function procAlias(state, rel) {
  // PROC_ALIAS_CANONICAL_ONLY
  const parsed = parseProcPath(rel);
  if (parsed.kind === 'leaf') {
    if (!parsed.more && procReadonly.has(parsed.name) && /^(self|thread-self|\d+)$/.test(parsed.id)) return '';
    return null; // PROC_ALIAS_UNCERTAIN
  }
  if (parsed.kind === 'other' || parsed.kind === 'exe') return null;
  if (!/^(self|thread-self|\d+)$/.test(parsed.id)) return null;
  if (parsed.kind === 'root') {
    if (restHasDotDot(parsed.rest)) return resolveDotDot('/', parsed.rest);
    const rest = procRest(parsed.rest);
    return rest ? path.resolve('/', rest) : '/';
  }
  const st = procIdentityState(state, parsed.id);
  if (!st) return null;
  if (parsed.kind === 'cwd') {
    if (!st.cwd) return null;
    if (restHasDotDot(parsed.rest)) return resolveDotDot(st.cwd, parsed.rest);
    const rest = procRest(parsed.rest);
    return rest ? path.resolve(st.cwd, rest) : st.cwd;
  }
  if (!Object.prototype.hasOwnProperty.call(st.fds, parsed.fd)) return null; // PROC_FD_RECORDED
  const target = st.fds[parsed.fd];
  if (!target) return null;
  if (!target.startsWith('/')) return '';
  if (restHasDotDot(parsed.rest)) return resolveDotDot(target, parsed.rest);
  const rest = procRest(parsed.rest);
  return rest ? path.resolve(target, rest) : target;
}
function resolveAt(state, dirfdTok, rel, trunc) {
  if (trunc || !rel) return { uncertain: true };
  if (rel.startsWith('/dev/')) return { skip: true };
  if (rel.startsWith('/proc/')) {
    const alias = procAlias(state, rel);
    if (alias == null) return { uncertain: true };
    if (alias === '') return { skip: true };
    return { abs: real(alias) };
  }
  if (rel.startsWith('/')) {
    if (restHasDotDot(rel.split('/'))) {
      const walked = resolveDotDot('/', rel.split('/').slice(1));
      if (walked == null) return { uncertain: true };
      return { abs: real(walked) };
    }
    return { abs: real(rel) };
  }
  const base = dirfdBase(state, dirfdTok);
  if (!base) return { uncertain: true };
  if (restHasDotDot(rel.split('/'))) {
    const walked = resolveDotDot(base, rel.split('/'));
    if (walked == null) return { uncertain: true };
    return { abs: real(walked) };
  }
  return { abs: real(path.resolve(base, rel)) };
}
// dup ret gets oldfd's mapping. Unknown oldfd drops ret (never '').
function copyDupFd(state, oldfd, neu) {
  // PROC_FD_DUP
  const k = String(neu);
  const old = String(oldfd);
  if (Object.prototype.hasOwnProperty.call(state.fds, old)) state.fds[k] = state.fds[old];
  else delete state.fds[k];
}
function bareTokens(args) {
  const stripped = args.replace(/"(?:\\.|[^"\\])*"(?:\.\.\.)?/g, ' ');
  const toks = [];
  const re = /AT_FDCWD|-?\d+/g;
  let m;
  while ((m = re.exec(stripped))) toks.push(m[0]);
  return toks;
}
function dirfdPaths(name, args, qs) {
  const bare = bareTokens(args);
  if (name === 'open' || name === 'creat' || name === 'unlink' || name === 'mkdir' || name === 'rmdir' || name === 'truncate' || name === 'chdir') {
    return qs[0] ? [{ dirfd: 'AT_FDCWD', q: qs[0] }] : [];
  }
  if (name === 'openat' || name === 'openat2' || name === 'unlinkat' || name === 'mkdirat') {
    return qs[0] ? [{ dirfd: bare[0] || null, q: qs[0] }] : [];
  }
  if (name === 'rename' || name === 'symlink' || name === 'link') return qs.map((q) => ({ dirfd: 'AT_FDCWD', q }));
  if (name === 'renameat' || name === 'renameat2' || name === 'linkat') {
    return qs.slice(0, 2).map((q, i) => ({ dirfd: bare[i] || null, q }));
  }
  if (name === 'symlinkat') {
    return qs.map((q, i) => ({ dirfd: i === 0 ? 'AT_FDCWD' : (bare[0] || null), q }));
  }
  if (name === 'fchdir') return [];
  return qs.map((q) => ({ dirfd: 'AT_FDCWD', q }));
}
let hit = false;
function flag(why, extra) {
  if (!hit) process.stderr.write('HIT ' + why + ' ' + String(extra).slice(0, 240) + '\n');
  hit = true;
}
const { lines, leftovers } = rejoinUnfinished(text);
function note(pid, buf) {
  const nm = /^([a-z0-9_]+)\(/.exec(buf);
  if (!nm) return;
  if (nm[1] === 'chdir' || nm[1] === 'fchdir') ensure(pid).cwd = null;
  else if (writeSyscall.test(nm[1])) flag('leftover', buf);
}
for (const [pid, buf] of leftovers) note(pid, buf);
for (const [pid, rest] of lines) {
  if (hit) break;
  const hm = /^([a-z0-9_]+)\((.*)\)\s*=\s*(-?\d+)/.exec(rest);
  if (!hm) {
    note(pid, rest);
    continue;
  }
  const name = hm[1];
  const args = hm[2];
  const ret = Number(hm[3]);
  const state = ensure(pid);
  if (ret === -1) continue;
  if (inheritSyscall.test(name) && ret > 0) {
    states[String(ret)] = copyState(state);
    continue;
  }
  if (name === 'fchdir') {
    const fd = /^\s*(\d+)/.exec(args);
    const known = fd && Object.prototype.hasOwnProperty.call(state.fds, fd[1]);
    state.cwd = known ? (state.fds[fd[1]] || null) : null;
    continue;
  }
  if (name === 'chdir') {
    const qs = quoted(args);
    const r = qs[0] ? resolveAt(state, 'AT_FDCWD', qs[0].s, qs[0].trunc) : { uncertain: true };
    state.cwd = r.abs || null;
    continue;
  }
  if (name === 'dup' || name === 'dup2' || name === 'dup3') {
    const oldm = /^\s*(\d+)/.exec(args);
    if (oldm) copyDupFd(state, oldm[1], ret);
    continue;
  }
  if (name === 'fcntl' && /\bF_DUPFD(?:_CLOEXEC)?\b/.test(args)) {
    const oldm = /^\s*(\d+)/.exec(args);
    if (oldm) copyDupFd(state, oldm[1], ret);
    continue;
  }
  if (name === 'close') {
    const fd = /^\s*(\d+)/.exec(args);
    if (fd) delete state.fds[fd[1]];
    continue;
  }
  if (!writeSyscall.test(name)) continue;
  const writing = name === 'creat' || name === 'open' || name === 'openat' || name === 'openat2'
    ? /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND/.test(args)
    : true;
  const qs = quoted(args);
  let opened = null;
  let openedKnown = false;
  for (const spec of dirfdPaths(name, args, qs)) {
    const r = resolveAt(state, spec.dirfd, spec.q.s, spec.q.trunc);
    if (r.skip) continue;
    if (r.uncertain) {
      if (writing) flag('uncertain', name + ' ' + args.slice(0, 180));
      openedKnown = false;
      break;
    }
    opened = r.abs;
    openedKnown = true;
    if (writing && counted(r.abs)) { flag('counted', r.abs); break; }
  }
  if ((name === 'open' || name === 'openat' || name === 'openat2' || name === 'creat') && ret >= 0) {
    state.fds[String(ret)] = openedKnown ? opened : '';
  }
}
process.stdout.write(hit ? 'hit' : 'miss');
NODE
)" || return 1
  [ "$verdict" = miss ] && return 0
  return 1
}
# Print `P <name>` hashes and `R ref=sha=sym` / `H sha` lines from a parts dump.
_fp_part() { printf '%s\n' "$1" | sed -n "s/^P $2 //p"; }
_fp_head() { printf '%s\n' "$1" | sed -n 's/^H //p'; }

# 0 when commit $1 is reachable from $2 in MAIN_CHECKOUT (including equality).
_fp_ancestor() {
  git -C "$MAIN_CHECKOUT" merge-base --is-ancestor "$1" "$2" 2>/dev/null
}

# Commits this run added on the worktree / dispatch branch, relative to BASE_SHA.
_fp_run_commits() {
  local base="${BASE_SHA:-${DIFF_BASE_SHA:-}}" tip=""
  if [ -n "${HEAD_SHA:-}" ]; then tip="$HEAD_SHA"
  elif [ -n "${WT:-}" ] && [ -d "${WT:-}" ]; then tip="$(git -C "$WT" rev-parse HEAD 2>/dev/null || true)"
  fi
  [ -n "$tip" ] || return 0
  if [ -n "$base" ] && [ "$tip" != "$base" ]; then
    git -C "${WT:-$MAIN_CHECKOUT}" rev-list "$base..$tip" 2>/dev/null || true
  fi
  if [ -n "${BRANCH:-}" ]; then
    local bt
    bt="$(git -C "$MAIN_CHECKOUT" rev-parse --verify "refs/heads/${BRANCH}" 2>/dev/null || true)"
    if [ -n "$bt" ] && [ -n "$base" ] && [ "$bt" != "$base" ]; then
      git -C "$MAIN_CHECKOUT" rev-list "$base..$bt" 2>/dev/null || true
    fi
  fi
}

_fp_own_ref() {
  [ -n "${BRANCH:-}" ] && [ "$1" = "refs/heads/${BRANCH}" ]
}

# Working-tree content that is not explained by an allowed HEAD fast-forward.
# Tracked-file and directory mtimes may change when HEAD fast-forwards; untracked
# and ignored non-directory entries must not.
_fp_walk_untracked() {
  local repo="$1" tracked_file rc
  # The tracked list is a file, not an awk -v string. One argv past MAX_ARG_STRLEN
  # makes awk fail to exec ("Argument list too long"); the pipeline then sorts
  # empty input and the untracked walk compares equal, so a real edit is ignored.
  tracked_file="$(mktemp)" || return 1
  git -C "$repo" ls-files 2>/dev/null | LC_ALL=C sort > "$tracked_file" || { rm -f "$tracked_file"; return 1; }
  # An empty tracked file has no awk records, so NR==FNR would stay true on stdin
  # and drop every path. A trailing blank record forces the file to be read.
  printf '\n' >> "$tracked_file"
  find "$repo" -xdev \( -path "$repo/.git" -prune -o -path "$repo/.claude/worktrees" -prune \) -o -printf '%P\t%y\t%m\t%s\t%T@\t%l\n' 2>/dev/null \
    | awk -F '\t' '
        NR == FNR { if ($0 != "") T[$0] = 1; next }
        $1 == "" { next }
        $2 == "d" { next }
        $1 in T { next }
        { print }
      ' "$tracked_file" - | LC_ALL=C sort
  rc=$?
  rm -f "$tracked_file"
  return "$rc"
}

_fp_idx_flags() {
  git -C "$1" ls-files -v 2>/dev/null | awk '{ print substr($0,1,1), substr($0,3) }' | LC_ALL=C sort
}

main_checkout_ref_advance_ignorable() {
  local before="$1" after="$2"
  local n bv av head_b head_a sym_b sym_a
  [ -n "${MAIN_CHECKOUT:-}" ] || return 1
  for n in cfg hooks dirty; do
    bv="$(_fp_part "$before" "$n")"; av="$(_fp_part "$after" "$n")"
    [ "$bv" = "$av" ] || return 1
  done
  sym_b="$(_fp_part "$before" sym)"; sym_a="$(_fp_part "$after" sym)"
  [ "$sym_b" = "$sym_a" ] || return 1
  head_b="$(_fp_head "$before")"; head_a="$(_fp_head "$after")"
  [ -n "$head_b" ] && [ -n "$head_a" ] || return 1

  local -a run_commits=()
  local c
  while IFS= read -r c; do
    [ -n "$c" ] && run_commits+=("$c")
  done < <(_fp_run_commits | awk 'NF && !seen[$0]++')

  # Parse refs: name -> sha
  declare -A BSHA ASH AREF BREF
  local line name sha
  while IFS= read -r line; do
    case "$line" in
      R\ *) line="${line#R }" ;;
      *) continue ;;
    esac
    name="${line%%=*}"; sha="${line#*=}"; sha="${sha%%=*}"
    BREF["$name"]=1; BSHA["$name"]="$sha"
  done <<< "$before"
  while IFS= read -r line; do
    case "$line" in
      R\ *) line="${line#R }" ;;
      *) continue ;;
    esac
    name="${line%%=*}"; sha="${line#*=}"; sha="${sha%%=*}"
    AREF["$name"]=1; ASH["$name"]="$sha"
  done <<< "$after"

  local ignored="" ref old new
  for ref in "${!BREF[@]}"; do
    [ -n "${AREF[$ref]:-}" ] || return 1  # deleted measured ref stays a mutation
  done
  for ref in "${!AREF[@]}"; do
    _fp_own_ref "$ref" && continue
    new="${ASH[$ref]}"
    old="${BSHA[$ref]:-}"
    if [ -n "$old" ] && [ "$old" = "$new" ]; then continue; fi
    # Only a fast-forward (or a newly added ref) is an ignorable advance.
    # A rewind or rewrite of an existing ref stays a mutation.
    if [ -n "$old" ] && ! _fp_ancestor "$old" "$new"; then return 1; fi
    # Added or advanced. New commits must not include this run's commits.
    if [ "${#run_commits[@]}" -gt 0 ]; then
      for c in "${run_commits[@]}"; do
        if [ "$c" = "$new" ] || _fp_ancestor "$c" "$new"; then return 1; fi
      done
    fi
    ignored="${ignored}${ignored:+$'\n'}${ref}"
  done

  # This run's commit must not appear on any main-checkout ref (own branch excluded).
  if [ "${#run_commits[@]}" -gt 0 ]; then
    local tip
    while IFS= read -r tip; do
      [ -n "$tip" ] || continue
      ref="${tip%% *}"; new="${tip#* }"
      _fp_own_ref "$ref" && continue
      for c in "${run_commits[@]}"; do
        if [ "$c" = "$new" ] || _fp_ancestor "$c" "$new"; then return 1; fi
      done
    done < <(git -C "$MAIN_CHECKOUT" for-each-ref --format='%(refname) %(objectname)' 2>/dev/null)
  fi

  local walk_b walk_a idx_b idx_a
  walk_b="$(_fp_part "$before" walk)"; walk_a="$(_fp_part "$after" walk)"
  idx_b="$(_fp_part "$before" idx)"; idx_a="$(_fp_part "$after" idx)"

  if [ "$head_b" != "$head_a" ]; then
    # HEAD may move only as a fast-forward of the branch it still points at,
    # and only when the new commits are unreachable from this run.
    # A round that produced no run commit cannot treat a MAIN HEAD move as
    # someone else's merge: that is the original incident (hands commit in
    # MAIN while the worktree HEAD never moves).
    [ "${#run_commits[@]}" -gt 0 ] || return 1
    _fp_ancestor "$head_b" "$head_a" || return 1
    if [ "${#run_commits[@]}" -gt 0 ]; then
      for c in "${run_commits[@]}"; do
        if [ "$c" = "$head_a" ] || _fp_ancestor "$c" "$head_a"; then return 1; fi
      done
    fi
    git -C "$MAIN_CHECKOUT" diff --quiet --ignore-submodules=none 2>/dev/null || return 1
    git -C "$MAIN_CHECKOUT" diff --cached --quiet --ignore-submodules=none 2>/dev/null || return 1
    local u_b u_a
    u_b="$(printf '%s\n' "$before" | sed -n 's/^U //p')"
    u_a="$(_fp_walk_untracked "$MAIN_CHECKOUT" | sha256sum | cut -c1-64)"
    [ -n "$u_b" ] && [ "$u_b" = "$u_a" ] || return 1
    local flags_now
    flags_now="$(_fp_idx_flags "$MAIN_CHECKOUT")"
    if [ -n "$flags_now" ]; then
      printf '%s\n' "$flags_now" | awk 'NF && $1 != "H" && $1 != "S" && $1 != "M" { bad=1 } END { exit bad+0 }' || return 1
    fi
  else
    [ "$walk_b" = "$walk_a" ] || return 1
    [ "$idx_b" = "$idx_a" ] || return 1
  fi

  if [ "$head_b" = "$head_a" ] && [ -z "$ignored" ]; then
    # Digest changed for a reason other than refs/HEAD.
    [ "$walk_b" = "$walk_a" ] && [ "$idx_b" = "$idx_a" ] || return 1
    return 1
  fi

  printf '%s\n' "$ignored"
  return 0
}

main_checkout_fingerprint() {
  local head sym refs dirty
  [ -n "$MAIN_CHECKOUT" ] || { _fp_unverifiable no-main-checkout; return 0; }
  head="$(git -C "$MAIN_CHECKOUT" rev-parse HEAD 2>/dev/null)" || { _fp_unverifiable head; return 0; }
  # rev-parse --symbolic-full-name prints "HEAD" when detached and the refname otherwise,
  # rc 0 in both; a non-zero rc is a measurement failure, not "detached".
  sym="$(git -C "$MAIN_CHECKOUT" rev-parse --symbolic-full-name HEAD 2>/dev/null)" || { _fp_unverifiable symref; return 0; }
  # EVERY ref — refs/replace/* included, since a replacement object can make a later content
  # check inspect a benign substitute (round 6, 2026-09-13) — except this dispatch's branch.
  # Round scope (below) then drops every other refs/heads/*; worktrees share this ref store.
  refs="$(git -C "$MAIN_CHECKOUT" for-each-ref --format='%(refname)=%(objectname)=%(symref)' 2>/dev/null)" \
    || { _fp_unverifiable refs; return 0; }
  # FP_ROUND_SCOPE_BEGIN — each ` = round` comparison is the narrow fingerprint (the ref
  # filters here, and the config filter below). Negative control: sed 's/ = round/ = allrefs/g'
  # makes every one fail and restores the all-refs fingerprint (this dispatch's own branch still
  # exempt; every other ref is measured) and the full config hash. Creating another branch or
  # adding another worktree then changes the digest, which is main_checkout_mutated. Deleting
  # this whole region is not that control: it would also drop the own-branch exemption.
  local _head_ref="" _base_ref=""
  if [ "${MAIN_CHECKOUT_FP_REF_SCOPE:-}" = round ]; then
    case "$sym" in
      refs/*) _head_ref="$sym" ;;
    esac
    if [ -n "${BASE:-}" ]; then
      _base_ref="$(git -C "$MAIN_CHECKOUT" rev-parse --verify --symbolic-full-name "$BASE" 2>/dev/null || true)"
      case "$_base_ref" in
        refs/*) ;;
        *) _base_ref="" ;;
      esac
    fi
  fi
  # This dispatch's own branch is expected to move (the wrapper commits on it). Round scope
  # still measures it when it IS the checkout's branch or the --base ref: moving those is the
  # main checkout changing, not this round's own commit.
  if [ "${MAIN_CHECKOUT_FP_REF_SCOPE:-}" = round ]; then
    refs="$(printf '%s\n' "$refs" | awk -v own="refs/heads/${BRANCH}=" -v headref="${_head_ref}=" -v baseref="${_base_ref}=" 'index($0, own) != 1 || (headref != "=" && index($0, headref) == 1) || (baseref != "=" && index($0, baseref) == 1)')"
  else
    refs="$(printf '%s\n' "$refs" | awk -v own="refs/heads/${BRANCH}=" 'index($0, own) != 1')"
  fi
  # A caller that owns a whole ref NAMESPACE (a foreman's hands branches) declares its prefixes;
  # an exact own-branch match above never becomes a prefix match here.
  if [ "${MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES[*]+set}" = set ]; then
    local _pfx
    for _pfx in "${MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES[@]}"; do
      [ -n "$_pfx" ] || continue
      refs="$(printf '%s\n' "$refs" | awk -v pfx="$_pfx" 'index($0, pfx) != 1')"
    done
  fi
  if [ "${MAIN_CHECKOUT_FP_REF_SCOPE:-}" = round ]; then
    refs="$(printf '%s\n' "$refs" | awk -v headref="$_head_ref" -v baseref="$_base_ref" '
      {
        name = $0
        sub(/=.*/, "", name)
        # The archive exclusion yields to --base (baseref), as the refs/heads handling below does.
        if (baseref != "" && name == baseref) { print; next }
        if (index(name, "refs/archive/dispatch/") == 1) next
        if (index(name, "refs/heads/") != 1) { print; next }
        if (headref != "" && name == headref) { print; next }
        if (baseref != "" && name == baseref) print
      }
    ')" || { _fp_unverifiable refs-scope; return 0; }
  fi
  # FP_ROUND_SCOPE_END
  # A concurrent fetch in this clone adds refs/remotes/** and FETCH_HEAD only.
  # Those are not this worker's mutation (operator, hetero idle-timeout). Any
  # other ref, and every working-tree change, still changes the digest.
  # Autopilot's own lifecycle bookkeeping (refs/autopilot/lifecycle-roots/*,
  # written by reap-dispatch-branches.sh / reap-dispatch-worktrees.sh into the
  # shared .git) is likewise not this worker's mutation (BL-0285): only that
  # exact namespace is dropped; every other refs/autopilot/* ref still counts.
  refs="$(printf '%s\n' "$refs" | awk '
    {
      name = $0
      sub(/=.*/, "", name)
      if (index(name, "refs/remotes/") == 1) next
      if (index(name, "refs/autopilot/lifecycle-roots/") == 1) next
      if (name == "FETCH_HEAD") next
      print
    }
  ')" || { _fp_unverifiable refs-remote; return 0; }
  # Content, not labels: `status --porcelain` shows a path's state, so a second edit to an
  # already-dirty file, or an overwrite of an IGNORED file (.venv/bin/python), is invisible
  # to it (review, 2026-09-13). Tracked content: the unstaged and staged diffs. Everything
  # else on disk, including ignored and untracked: a stat walk — size + mtime of every
  # regular file under the checkout except .git — so an overwrite, create or delete of any
  # file changes the digest without hashing node_modules.
  dirty="$( { git -C "$MAIN_CHECKOUT" diff --no-color 2>/dev/null && git -C "$MAIN_CHECKOUT" diff --no-color --cached 2>/dev/null; } )" \
    || { _fp_unverifiable dirty; return 0; }
  # Every entry type, with type, mode and link target: a symlink planted over an empty
  # ignored directory has no regular file to change (round 5, 2026-09-13).
  # .claude/worktrees holds linked worktrees (this rail's own, sibling rails', sessions'): each is
  # another checkout with its own HEAD and index, so its writes are not this checkout's mutation.
  # Its refs, config and hooks are shared and still measured below.
  local -a _walk_prune=(-path "$MAIN_CHECKOUT/.git" -prune -o -path "$MAIN_CHECKOUT/.claude/worktrees" -prune)
  # `[*]+set` is empty for a declared-but-empty array too; tolerated here (and for the ref
  # prefixes above) because the guarded body is loop-only — never key an else-branch on it.
  if [ "${MAIN_CHECKOUT_FP_EXCLUDE_PATHS[*]+set}" = set ]; then
    local _xp
    for _xp in "${MAIN_CHECKOUT_FP_EXCLUDE_PATHS[@]}"; do
      [ -n "$_xp" ] || continue
      _walk_prune+=(-o -path "$MAIN_CHECKOUT/${_xp%/}" -prune)
    done
  fi
  walk="$(find "$MAIN_CHECKOUT" -xdev '(' "${_walk_prune[@]}" ')' -o -printf '%P\t%y\t%m\t%s\t%T@\t%l\n' 2>/dev/null | LC_ALL=C sort)" \
    || { _fp_unverifiable walk; return 0; }
  # Administrative surfaces the walk prunes (round 7, 2026-09-13): the shared config at every
  # scope (a brief saying "configure the remote" lands here) and the hooks directory.
  cfg="$(git -C "$MAIN_CHECKOUT" config --list --show-origin --show-scope 2>/dev/null)" || { _fp_unverifiable config; return 0; }
  # Round scope drops per-branch branch.<name>.<var> for EVERY <name>, not just names other
  # than the checkout/--base branch: parallel rails share this .git/config and each writes its
  # own branch's tracking keys (branch.autoSetupMerge, default true, writes and deletes them for
  # any branch started at a remote-tracking ref — `git branch -f`, `git branch`, `git worktree
  # add -b`, `git branch -D`), and a sibling's --branch can be this round's --base or the
  # checkout branch. It also drops the keys git's worktree machinery writes into the shared
  # config when a sibling rail creates a worktree (extensions.worktreeConfig,
  # extensions.relativeworktrees, worktree.*). It also drops the parallel identity
  # bookkeeping keys user.name, user.email and autopilot.testidentitygate: parallel
  # identity processes rewrite them in the shared config, and identity is restored by
  # containment before emit, so their churn is not this round's mutation. Only those
  # three keys are exempt: every other user.* key, and every other key — core.hooksPath,
  # remote.*, protocol.* — still is measured. Two-level branch.<var> (the
  # branch.autoSetupMerge SETTING, branch.sort, ...) is measured too.
  # Negative control: core.hooksPath and remote.origin.url changes still move the digest
  # (see the fingerprint tests). sed 's/cfgfilter=round/cfgfilter=fullcfg/' restores the
  # full config hash while ref scope stays round. With origin/develop present, `git branch -f
  # other origin/develop` then changes the digest, which is main_checkout_mutated.
  local cfgfilter=round
  if [ "${MAIN_CHECKOUT_FP_REF_SCOPE:-}" = round ] && [ "$cfgfilter" = round ]; then
    cfg="$(printf '%s\n' "$cfg" | awk '
      {
        line = $0
        keypart = line
        sub(/^[^\t]*\t/, "", keypart)
        sub(/^[^\t]*\t/, "", keypart)
        key = keypart
        sub(/=.*/, "", key)
        if (key ~ /^worktree\./) next
        if (key == "extensions.worktreeconfig" || key == "extensions.relativeworktrees") next
        if (key == "user.name" || key == "user.email" || key == "autopilot.testidentitygate") next
        if (key !~ /^branch\./) { print line; next }
        rest = substr(key, 8)
        if (index(rest, ".") == 0) { print line; next }
      }
    ')" || { _fp_unverifiable config-scope; return 0; }
  fi
  gitdir="$(git -C "$MAIN_CHECKOUT" rev-parse --git-common-dir 2>/dev/null)" || { _fp_unverifiable gitdir; return 0; }
  case "$gitdir" in /*) ;; *) gitdir="$MAIN_CHECKOUT/$gitdir" ;; esac
  # -H/-L: follow a symlinked hooks dir to the live targets and record link targets (round 8).
  if [ -e "$gitdir/hooks" ]; then
    hooks="$(find -L "$gitdir/hooks" -printf '%P\t%y\t%m\t%s\t%T@\t%l\n' 2>/dev/null | LC_ALL=C sort)" || { _fp_unverifiable hooks; return 0; }
    hooks="$(readlink -f "$gitdir/hooks" 2>/dev/null || printf '?')
$hooks"
  else
    hooks="(no hooks dir)"
  fi
  # Index STATE, not just patch text: assume-unchanged / skip-worktree flags and stages change
  # behaviour without changing any diff (round 8). `ls-files -v` prefixes flagged entries.
  idx="$(git -C "$MAIN_CHECKOUT" ls-files -s -v 2>/dev/null)" || { _fp_unverifiable index; return 0; }
  # A mount below the checkout is outside -xdev's reach. Enumerate mounts from
  # /proc/self/mountinfo (findmnt if present); no enumeration at all is UNVERIFIABLE, not
  # "no mounts" (round 8).
  local mounts=""
  if [ -r /proc/self/mountinfo ]; then
    mounts="$(awk '{print $5}' /proc/self/mountinfo 2>/dev/null)" || { _fp_unverifiable mounts; return 0; }
  elif command -v findmnt >/dev/null 2>&1; then
    mounts="$(findmnt -rn -o TARGET 2>/dev/null)" || { _fp_unverifiable mounts; return 0; }
  else
    _fp_unverifiable mounts-unenumerable; return 0
  fi
  if printf '%s\n' "$mounts" | grep -q -F -- "$MAIN_CHECKOUT/"; then
    _fp_unverifiable mount-below-checkout; return 0
  fi
  local digest
  digest="$(printf '%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n' "$head" "$sym" "$refs" "$dirty" "$walk" "$cfg" "$hooks" "$idx" | sha256sum 2>/dev/null | cut -c1-64 | grep -E '^[0-9a-f]{64}$')" \
    || { _fp_unverifiable digest; return 0; }
  # MAIN_CHECKOUT_FP_MODE=parts (BL-0416): the same single measurement, but also print what it was
  # made of — one `P <part> <sha256>` line per component and one `R <refname>=<sha>=<symref>` line
  # per measured ref — so a rejection can say WHAT moved instead of two opaque digests. `D <digest>`
  # is the very digest the default mode prints, from the same read (no second, racing measurement).
  if [ "${MAIN_CHECKOUT_FP_MODE:-}" = parts ]; then
    local _pn _pv
    for _pn in head sym dirty walk cfg hooks idx; do
      case "$_pn" in head) _pv="$head" ;; sym) _pv="$sym" ;; dirty) _pv="$dirty" ;; walk) _pv="$walk" ;; cfg) _pv="$cfg" ;; hooks) _pv="$hooks" ;; idx) _pv="$idx" ;; esac
      printf 'P %s %s\n' "$_pn" "$(printf '%s' "$_pv" | sha256sum | cut -c1-64)"
    done
    printf 'H %s\n' "$head"
    printf '%s\n' "$refs" | sed -n 's/^\(.\)/R \1/p'
    printf 'U %s\n' "$( _fp_walk_untracked "$MAIN_CHECKOUT" | sha256sum | cut -c1-64 )"
    printf 'D %s\n' "$digest"
    # Detail dump (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z): when the caller sets
    # MAIN_CHECKOUT_FP_DETAIL_PREFIX, also write three 0600 files next to the parts output so a
    # later delta can NAME the moved paths instead of "component walk changed":
    #   <prefix>.walk    the full sorted stat walk (already computed above; one extra write)
    #   <prefix>.cfgkeys one `<key>\t<sha256-of-value>` per config entry — never the value
    #                    itself (config values can carry account-bearing URLs)
    #   <prefix>.hooks   the hooks listing (names, types, modes, sizes, mtimes — no contents)
    # Unset prefix ⇒ byte-identical behaviour (no fourth branch, no extra bytes on stdout).
    if [ -n "${MAIN_CHECKOUT_FP_DETAIL_PREFIX:-}" ]; then
      printf '%s\n' "$walk" >| "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.walk" 2>/dev/null \
        && chmod 600 "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.walk" 2>/dev/null
      printf '%s\n' "$hooks" >| "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.hooks" 2>/dev/null \
        && chmod 600 "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.hooks" 2>/dev/null
      # Key name + sha256 of the value, one sha256sum per entry (a fork each; the effective
      # config is tens of lines, so this is small next to the walk the parts mode already
      # hashes). Values are never written: only their digest leaves the config.
      printf '%s\n' "$cfg" | awk -F'\t' '
        NF >= 2 {
          if ($1 !~ /^(system|global|local|worktree|command)$/) next # continuation line of a multi-line value
          pair = $0; sub(/^[^\t]*\t[^\t]*\t/, "", pair)
          key = pair
          if (key !~ /=/) next # a line with no = is not a key=value entry
          # Mask BEFORE cutting at `=` (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z): a key that IS a
          # credentialed URL (url.<url>.insteadOf, base64 passwords end in `=`) loses its `@`
          # when cut first, so the mask never matches and the account leaks into the key column.
          gsub(/:\/\/[^\/@]*@/, "://***@", key); sub(/=.*/, "", key)
          print key "\t" pair
        }' | while IFS=$'\t' read -r _fp_k _fp_v; do
        _fp_h="$(printf '%s' "${_fp_v#*=}" | sha256sum 2>/dev/null | cut -c1-64)"
        printf '%s\t%s\n' "$_fp_k" "${_fp_h:-unhashable}"
      done >| "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.cfgkeys" 2>/dev/null \
        && chmod 600 "$MAIN_CHECKOUT_FP_DETAIL_PREFIX.cfgkeys" 2>/dev/null
    fi
    return 0
  fi
  printf '%s\n' "$digest"
}

# main_checkout_parts_digest <parts-text> → the `D` digest of a parts-mode measurement (an
# UNVERIFIABLE-… answer has no D line and passes through whole).
main_checkout_parts_digest() {
  local d
  d="$(printf '%s\n' "$1" | sed -n 's/^D //p')"
  if [ -n "$d" ]; then printf '%s' "$d"; else printf '%s' "$1"; fi
}

# --- detail diffs (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z) --------------------------------------
# All of these run only on a fingerprint delta (the failure or warning path): joining two
# detail files costs ~75–190 ms on a 6k–26k-entry walk, never paid on the happy path.

# _fp_detail_clean_path <path> — one line: control characters (newline, tab, …) become `?`
# and a path longer than 120 chars is truncated. Paths in messages stay relative and single-line.
_fp_detail_clean_path() {
  printf '%s' "$1" | tr '\000-\037\177' '?' | cut -c1-120
}

# _fp_detail_clean_lines — `kind<TAB>name` detail lines in, same lines out, with every name run
# through _fp_detail_clean_path (single line, ≤120 chars). `total`/`counts` summary lines pass
# through untouched so the caller's parsers keep their shape.
_fp_detail_clean_lines() {
  local _fpd_k _fpd_p
  while IFS=$'\t' read -r _fpd_k _fpd_p; do
    case "$_fpd_k" in
      total|counts) printf '%s\t%s\n' "$_fpd_k" "$_fpd_p" ;;
      *) printf '%s\t%s\n' "$_fpd_k" "$(_fp_detail_clean_path "$_fpd_p")" ;;
    esac
  done
}

# main_checkout_detail_walk <before.walk> <after.walk> [limit=5]
# Joins two stat-walk files on the path (field 1) and prints:
#   line 1: `total <n>` — every differing entry, dir-mtime-only included
#   line 2: `counts <added> <deleted> <changed> <dir_mtime>`
#   then up to <limit> lines `added|deleted|changed|dir_mtime\t<path>` in listing priority
#   (added/deleted first, then changed entries, then dir-mtime-only directories).
# A changed directory whose ONLY differing field is its mtime is classified dir_mtime and is
# never listed as a file (it is the "另 N 個目錄只改了時間" count in the human text).
main_checkout_detail_walk() {
  local bf="$1" af="$2" limit="${3:-5}"
  awk -F'\t' -v limit="$limit" '
    FNR == NR { if ($0 != "" && $1 != "") b[$1] = $0; next } # $1=="": the checkout root itself, no path to name
    $1 == "" { next }
    {
      if ($1 in b) {
        if (b[$1] != $0) {
          split(b[$1], pb, "\t")
          onlymtime = ($2 == "d" && pb[2] == "d")
          if (onlymtime) for (i = 3; i <= 6; i++) if (i != 5 && pb[i] != $i) { onlymtime = 0; break }
          if (onlymtime) { m++; kind[$1] = "dir_mtime" }
          else { c++; kind[$1] = "changed" }
        }
        delete b[$1]
      } else {
        if ($2 == "d") { kind[$1] = "added_dir" } else { kind[$1] = "added" }
        a++
      }
      next
    }
    END {
      for (p in b) { d++; kind[p] = "deleted" } # in before, gone from after
      total = a + d + c + m
      printf "total\t%d\ncounts\t%d\t%d\t%d\t%d\n", total, a, d, c, m
      listed = 0
      for (k = 1; listed < limit && k <= 3; k++) {
        for (p in kind) {
          if (listed >= limit) break
          lab = ""
          if (k == 1 && kind[p] == "added") lab = "added"
          else if (k == 2 && kind[p] == "deleted") lab = "deleted"
          else if (k == 3 && kind[p] == "changed") lab = "changed"
          else if (k == 3 && kind[p] == "added_dir") lab = "added"
          if (lab != "") { q = p; gsub(/[^[:print:]\t]/, "?", q); printf "%s\t%s\n", lab, q; listed++ }
        }
      }
    }' "$bf" "$af" 2>/dev/null
}

# main_checkout_detail_names <before-file> <after-file> [limit=5]
# Same join for the `name<TAB>rest…` detail files (cfgkeys, hooks): prints
# `total <n>` then up to <limit> `added|deleted|changed\t<name>` lines.
main_checkout_detail_names() {
  local bf="$1" af="$2" limit="${3:-5}"
  awk -F'\t' -v limit="$limit" '
    FNR == NR { if ($0 != "" && $1 != "") b[$1] = b[$1] $0 "\n"; next } # a multi-valued key keeps every value, in order
    $1 == "" { next }
    { if (!($1 in a)) order[++m] = $1; a[$1] = a[$1] $0 "\n" }
    END {
      for (k = 1; k <= m; k++) {
        p = order[k]; n = p; gsub(/[^[:print:]\t]/, "?", n)
        if (p in b) { if (b[p] != a[p]) { total++; if (listed < limit) { print "changed\t" n; listed++ } }; delete b[p] }
        else { total++; if (listed < limit) { print "added\t" n; listed++ } }
      }
      for (p in b) { n = p; gsub(/[^[:print:]\t]/, "?", n); total++; if (listed < limit) { print "deleted\t" n; listed++ } }
      printf "total\t%d\n", total
    }' "$bf" "$af" 2>/dev/null
}

# main_checkout_describe_changes <prefix-before> <prefix-after> [limit=5]
# Human text naming WHAT moved, from the detail files the parts mode wrote under the two
# prefixes. Missing or unreadable files drop that component from the output — the caller
# falls back to the old "component X changed" wording; this never fails and never changes
# a verdict. Only names (relative paths, config key names, hook names) are ever printed,
# control-character-cleaned to one line — never a file content, never a config value.
main_checkout_describe_changes() {
  local pb="$1" pa="$2" limit="${3:-5}" out="" sec
  if [ -s "$pb.walk" ] && [ -s "$pa.walk" ]; then
    sec="$(main_checkout_detail_walk "$pb.walk" "$pa.walk" "$limit" | _fp_detail_clean_lines)"
    if [ -n "$sec" ]; then
      out="walk: $(printf '%s\n' "$sec" | awk -F'\t' '
        $1 == "total" { total = $2 + 0; next }
        $1 == "counts" { a = $2 + 0; d = $3 + 0; c = $4 + 0; m = $5 + 0; next }
        {
          if ($1 == "dir_mtime") { listed++; next } # dirs mtime-only: counted, never listed as files
          paths = paths (paths == "" ? "" : ", ") $2
          listed++
        }
        END {
          printf "新增 %d、刪除 %d、變動 %d", a, d, c
          if (paths != "") printf "（%s）", paths
          if (m > 0) printf "%s%d 個目錄只改了時間", (paths != "" ? "、" : ""), m
          u = total - listed; if (u < 0) u = 0
          printf "；共 %d 項，另 %d 項未列", total, u
        }')"
    fi
  fi
  if [ -s "$pb.cfgkeys" ] && [ -s "$pa.cfgkeys" ]; then
    sec="$(main_checkout_detail_names "$pb.cfgkeys" "$pa.cfgkeys" "$limit" | _fp_detail_clean_lines)"
    if [ -n "$sec" ]; then
      out="${out:+$out; }cfg: $(printf '%s\n' "$sec" | awk -F'\t' '
        $1 == "total" { total = $2 + 0; next }
        { c++; listed++; names = names (names == "" ? "" : ", ") $2 }
        END {
          printf "變動 %d 個設定鍵", total
          if (c > 0) printf "（%s）", names
        }')"
    fi
  fi
  if [ -s "$pb.hooks" ] && [ -s "$pa.hooks" ]; then
    sec="$(main_checkout_detail_names "$pb.hooks" "$pa.hooks" "$limit" | _fp_detail_clean_lines)"
    if [ -n "$sec" ]; then
      out="${out:+$out; }hooks: $(printf '%s\n' "$sec" | awk -F'\t' '
        $1 == "total" { total = $2 + 0; next }
        { c++; listed++; names = names (names == "" ? "" : ", ") $2 }
        END {
          printf "變動 %d 個 hook", total
          if (c > 0) printf "（%s）", names
        }')"
    fi
  fi
  printf '%s' "$out"
}


# main_checkout_describe_delta <before-parts> <after-parts> [detail-prefix-before] [detail-prefix-after]
# → one line naming what differs: the components that changed, HEAD before→after, and every ref
# that was added, removed or moved with its before and after sha. When both detail prefixes are
# given and their files exist, walk/cfg/hooks carry the moved PATHS (capped), and refs are capped
# the same way. Used only to explain a rejection or a warning; the verdict is the digest compare.
main_checkout_describe_delta() {
  local b="$1" a="$2" pdb="${3:-}" pda="${4:-}" out="" n bv av
  local detail="" _pfx_limit="${MAIN_CHECKOUT_FP_DETAIL_LIMIT:-5}"
  for n in sym dirty walk cfg hooks idx; do
    bv="$(printf '%s\n' "$b" | sed -n "s/^P $n //p")"; av="$(printf '%s\n' "$a" | sed -n "s/^P $n //p")"
    if [ "$bv" = "$av" ]; then continue; fi
    # Detail text only replaces a component when the caller handed over both prefixes.
    if [ -n "$pdb" ] && [ -n "$pda" ] && [ -z "$detail" ]; then
      detail="$(main_checkout_describe_changes "$pdb" "$pda" "$_pfx_limit")"
    fi
    local sec="" comp="${n/#sym/HEAD-symref}"
    case "$n" in
      walk) sec="${detail#*walk: }"; [ "$sec" = "$detail" ] && sec=""; sec="${sec%%; cfg:*}"; sec="${sec%%; hooks:*}" ;;
      cfg) sec="${detail#*cfg: }"; [ "$sec" = "$detail" ] && sec=""; sec="${sec%%; hooks:*}" ;;
      hooks) sec="${detail#*hooks: }"; [ "$sec" = "$detail" ] && sec="" ;;
    esac
    if [ -n "$sec" ]; then
      out="${out:+$out, }component $comp changed: $sec"
    else
      out="${out:+$out, }component $comp changed"
    fi
  done
  bv="$(printf '%s\n' "$b" | sed -n 's/^H //p')"; av="$(printf '%s\n' "$a" | sed -n 's/^H //p')"
  [ "$bv" = "$av" ] || out="${out:+$out, }HEAD ${bv:0:12} -> ${av:0:12}"
  # refs: join on refname; a line is refname=sha=symref. Capped like the components: the first
  # _pfx_limit clauses are named, the rest collapse into a count.
  local d
  d="$(awk -F= -v cap="$_pfx_limit" '
    FNR==NR { if ($0 ~ /^R /) { l=substr($0,3); split(l,f,"="); B[f[1]]=f[2]; S[f[1]]=l } next }
    { if ($0 ~ /^R /) { l=substr($0,3); split(l,f,"="); A[f[1]]=f[2]; if (!(f[1] in B)) { n++; if (n <= cap) printf "%s added (-> %s); ", f[1], substr(f[2],1,12) } else if (B[f[1]]!=f[2]) { n++; if (n <= cap) printf "%s %s -> %s; ", f[1], substr(B[f[1]],1,12), substr(f[2],1,12) } } }
    END { for (k in B) if (!(k in A)) { n++; if (n <= cap) printf "%s removed (was %s); ", k, substr(B[k],1,12) } if (n > cap) printf "…; 另 %d 個參照; ", n - cap }
  ' <(printf '%s\n' "$b") <(printf '%s\n' "$a"))"
  [ -z "$d" ] || out="${out:+$out, }refs: ${d%; }"
  printf '%s' "${out:-no component differs (digest differs only through an unmeasured race)}"
}

# main_checkout_ro_warning_eligible <before-parts> <after-parts> → 0 when only config and hooks
# are identical; head, the symbolic ref and every ref line MAY differ. That is the precondition
# for downgrading a fingerprint delta to a warning when the worker is proven read-only walled
# (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z). The proof's protected set covers the git common dir and the
# git dir, so a worker behind it cannot write a ref, HEAD or the symbolic ref either: a ref that
# moved during the round is another seat's advance, not this worker's write (fleet
# 01MAWK09CCK6Q6D5X9TJ4MPBHS). Config or hooks moving still answers 1: those keep the strict path
# (§4). The caller decides what to do with the answer — eligibility alone changes no verdict.
main_checkout_ro_warning_eligible() {
  local b="$1" a="$2" n bv av
  for n in cfg hooks; do
    bv="$(_fp_part "$b" "$n")"; av="$(_fp_part "$a" "$n")"
    [ "$bv" = "$av" ] || return 1
  done
  # head/sym and every R line are deliberately NOT compared here: under a read-only proof none of
  # them is reachable by the worker, so a delta in one belongs to whoever else holds the repo.
  # The caller only gets here on a digest delta, and boundary_warning_json_build names which
  # component (head, sym, refs or working-tree content) actually moved.
  return 0
}

# main_checkout_worker_ro_proof <prefix-array-name> <worktree-path>
# → 0 when the worker's sandbox prefix PROVES the main checkout is not writable by the worker
# (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z). Sets WORKER_RO_PROOF_NOTE either way: the evidence line on
# success, the reason on failure. Four conditions, ALL required:
#   1. the prefix is non-empty and starts with bwrap;
#   2. the root is read-only: `--ro-bind / /`, or the sealed `--remount-ro /` with no writable
#      bind onto `/`; a writable `--bind / /`, `--dev-bind / /` or any `--overlay*` never proves;
#   3. no writable bind source equals, contains or sits under any protected path G (main
#      checkout, git common dir, git dir, resolved hooks dir, every objects/info/alternates
#      entry, every config file `--show-origin` names). A later read-only bind never cancels an
#      earlier writable one (conservative);
#   4. a live probe through the SAME prefix sees every existing G path not writable and the
#      worktree writable (a negative control on the probe itself). The probe only runs `test` —
#      it creates and writes nothing.
# The proof covers filesystem writes only; it says nothing about network or socket reachability.
main_checkout_worker_ro_proof() {
  local -n _ro_pfx="$1"
  local wt="$2"
  WORKER_RO_PROOF_NOTE=""
  local bin="${_ro_pfx[0]:-}"
  [ -n "$bin" ] || { WORKER_RO_PROOF_NOTE="empty sandbox prefix"; return 1; }
  bin="${bin##*/}"
  [ "$bin" = "bwrap" ] || { WORKER_RO_PROOF_NOTE="prefix is not bwrap"; return 1; }
  [ -n "$MAIN_CHECKOUT" ] || { WORKER_RO_PROOF_NOTE="no main checkout"; return 1; }

  # G: the protected set, each entry resolved. Built once per call from live git state.
  local -a gset=()
  local _g _common="" _gitdir="" _alts
  _g="$(readlink -f "$MAIN_CHECKOUT" 2>/dev/null || printf '%s' "$MAIN_CHECKOUT")"
  gset+=("$_g")
  _common="$(git -C "$MAIN_CHECKOUT" rev-parse --git-common-dir 2>/dev/null || true)"
  case "$_common" in
    /*) ;;
    "") ;;
    *) _common="$MAIN_CHECKOUT/$_common" ;;
  esac
  _gitdir="$(git -C "$MAIN_CHECKOUT" rev-parse --git-dir 2>/dev/null || true)"
  case "$_gitdir" in
    /*) ;;
    "") ;;
    *) _gitdir="$MAIN_CHECKOUT/$_gitdir" ;;
  esac
  for _g in "$_common" "$_gitdir"; do
    [ -n "$_g" ] || continue
    gset+=("$(readlink -f "$_g" 2>/dev/null || printf '%s' "$_g")")
    # hooks as the git commands resolve them: follow a symlinked hooks dir to the live target
    if [ -e "$_g/hooks" ]; then
      gset+=("$(readlink -f "$_g/hooks" 2>/dev/null || printf '%s' "$_g/hooks")")
    fi
    _alts="$_g/objects/info/alternates"
    if [ -r "$_alts" ]; then
      local _alt
      while IFS= read -r _alt; do
        [ -n "$_alt" ] || continue
        case "$_alt" in
          /*) ;;
          *) _alt="$_g/objects/$_alt" ;;
        esac
        gset+=("$(readlink -m "$_alt" 2>/dev/null || printf '%s' "$_alt")")
      done < "$_alts"
    fi
  done
  # Every config file git would read. Origin lines look like `file:<path>\t<scope>\tkey=value`.
  local _cfgline
  while IFS= read -r _cfgline; do
    case "$_cfgline" in
      file:*) _cfgline="${_cfgline#file:}" ; gset+=("$(readlink -f "${_cfgline%%$'\t'*}" 2>/dev/null || printf '%s' "${_cfgline%%$'\t'*}")") ;;
    esac
  done < <(git -C "$MAIN_CHECKOUT" config --list --show-origin 2>/dev/null || true)

  # Static shape: one scan until the bare `--`. Writable-bind sources are collected for condition 3.
  local i=0 n="${#_ro_pfx[@]}" tok src dest ro_root=0 writable_root=0 overlay=0
  local -a wsrc=()
  while [ "$i" -lt "$n" ]; do
    tok="${_ro_pfx[i]}"
    if [ "$tok" = "--" ]; then break; fi
    case "$tok" in
      --ro-bind|--ro-bind-try)
        src="${_ro_pfx[$((i + 1))]:-}"; dest="${_ro_pfx[$((i + 2))]:-}"; i=$((i + 2))
        [ "$src" = "/" ] && [ "$dest" = "/" ] && ro_root=1
        ;;
      --bind|--bind-try|--dev-bind|--dev-bind-try)
        src="${_ro_pfx[$((i + 1))]:-}"; dest="${_ro_pfx[$((i + 2))]:-}"; i=$((i + 2))
        [ "$dest" = "/" ] && writable_root=1
        src="$(readlink -m "$src" 2>/dev/null || printf '%s' "$src")"
        wsrc+=("$src")
        ;;
      --overlay*) overlay=1 ;;
      --remount-ro)
        [ "${_ro_pfx[$((i + 1))]:-}" = "/" ] && ro_root=1
        i=$((i + 1))
        ;;
    esac
    i=$((i + 1))
  done
  [ "$overlay" -eq 0 ] || { WORKER_RO_PROOF_NOTE="overlay mount in prefix"; return 1; }
  [ "$writable_root" -eq 0 ] || { WORKER_RO_PROOF_NOTE="writable bind onto /"; return 1; }
  [ "$ro_root" -eq 1 ] || { WORKER_RO_PROOF_NOTE="no read-only root bind"; return 1; }
  # Condition 3: no writable bind source may equal, contain or sit under any protected path.
  local s g
  for s in "${wsrc[@]}"; do
    for g in "${gset[@]}"; do
      [ -n "$g" ] || continue
      # The fingerprint prunes <main>/.claude/worktrees, so a bind strictly below it cannot move the digest.
      if [ "$g" = "${gset[0]}" ] && [[ "$s" == "$g/.claude/worktrees/"?* ]]; then continue; fi
      if [ "$s" = "$g" ] || [[ "$s" == "$g"/* ]] || [[ "$g" == "$s"/* ]]; then
        WORKER_RO_PROOF_NOTE="writable bind source overlaps a protected path"
        return 1
      fi
    done
  done
  # Condition 4: live probe through the same prefix. Only `test` runs; nothing is created and
  # nothing is written. Evidence: one `g<n> <verdict>` line per protected path plus `wt ok`.
  local probe_out probe_rc=0
  probe_out="$("${_ro_pfx[@]}" /bin/sh -c '
    n=0
    while [ $# -gt 0 ]; do
      p="$1"; shift
      [ "$p" = "--" ] && break
      n=$((n + 1))
      if [ -e "$p" ]; then
        if [ -w "$p" ]; then printf "g%d writable\n" "$n"; else printf "g%d ro\n" "$n"; fi
      else
        printf "g%d absent\n" "$n"
      fi
    done
    if [ -w "${1:-}" ]; then printf "wt ok\n"; else printf "wt not writable\n"; exit 1; fi
  ' _ ${gset[@]+"${gset[@]}"} -- "$wt" 2>/dev/null)" || probe_rc=$?
  [ "$probe_rc" -eq 0 ] || { WORKER_RO_PROOF_NOTE="sandbox probe failed (rc=$probe_rc)"; return 1; }
  local seen
  seen="$(printf '%s\n' "$probe_out" | grep -c '^g[0-9]\{1,\} ' || true)"
  [ "$seen" = "${#gset[@]}" ] || { WORKER_RO_PROOF_NOTE="sandbox probe evidence incomplete"; return 1; }
  printf '%s\n' "$probe_out" | grep -q '^g[0-9][0-9]* writable' && { WORKER_RO_PROOF_NOTE="probe saw a protected path writable"; return 1; }
  printf '%s\n' "$probe_out" | grep -q '^wt ok$' || { WORKER_RO_PROOF_NOTE="probe could not confirm the worktree writable"; return 1; }
  WORKER_RO_PROOF_NOTE="bwrap read-only root, no protected-path overlap, live probe clean"
  return 0
}

# main_checkout_wt_symlink_leaks <worktree> → one `path -> target` per symlink inside the worktree
# whose resolved target lies inside the guarded main checkout (BL-0416: a worktree's
# client/node_modules linked to the main checkout's node_modules lets any tool write through it,
# vite's node_modules/.vite-temp for one). The main checkout's own linked worktrees
# (.claude/worktrees) and the worktree itself are not leaks. Used only to explain a rejection
# (never to excuse one): the verdict stays the digest compare.
main_checkout_wt_symlink_leaks() {
  local wt="$1" main="$MAIN_CHECKOUT" lnk tgt out="" n=0
  [ -n "$wt" ] && [ -d "$wt" ] && [ -n "$main" ] || return 0
  # readlink -m resolves symlink components and drops a trailing slash, so "$wt"/* and
  # "$main"/* compare against the same form the symlink targets are resolved to.
  wt="$(readlink -m -- "$wt")"; wt="${wt%/}"
  main="$(readlink -m -- "$main")"; main="${main%/}"
  while IFS= read -r -d '' lnk; do
    tgt="$(readlink -m -- "$lnk" 2>/dev/null)" || continue
    case "$tgt" in
      "$wt"/*|"$wt"|"$main/.claude/worktrees"/*) continue ;;
      "$main"/*|"$main") ;;
      *) continue ;;
    esac
    n=$((n+1))
    [ "$n" -le 5 ] && out="${out:+$out; }${lnk#"$wt"/} -> $tgt"
  done < <(find "$wt" -xdev -path "$wt/.git" -prune -o -type l '(' -lname '/*' -o -lname '*..*' ')' -print0 2>/dev/null)
  [ "$n" -gt 5 ] && out="$out; (+$((n-5)) more)"
  printf '%s' "$out"
}

# --- sibling-namespace validators (308 BACKLOG #46) -------------------------------------
# Shared so dispatch-foreman.sh's own --sibling-ref-prefix / --sibling-path-prefix (added for
# two concurrent foremen on one repo) validate identically to dispatch-hetero.sh's long-standing
# flags of the same name, instead of a second hand-copied rule set drifting from the first.
# Each prints its error text on stdout (rc 1) or nothing (rc 0); the caller's own
# die_precondition decides how to fail — every rail here already defines one.
main_checkout_validate_sibling_ref_prefix() {
  case "$1" in
    refs/heads/) printf '%s' "--sibling-ref-prefix refs/heads/ would exempt every branch; name the namespace"; return 1 ;;
    *//*) printf '%s' "--sibling-ref-prefix has an empty path segment (got '$1')"; return 1 ;;
    refs/heads/*/) return 0 ;;
    *) printf '%s' "--sibling-ref-prefix must look like refs/heads/<namespace>/ (got '$1')"; return 1 ;;
  esac
}
main_checkout_validate_sibling_path_prefix() {
  case "$1" in
    ""|/|./|.) printf '%s' "--sibling-path-prefix would exempt the whole checkout; name the directory"; return 1 ;;
    /*) printf '%s' "--sibling-path-prefix must be checkout-relative (got '$1')"; return 1 ;;
    .git|.git/|.git/*) printf '%s' "--sibling-path-prefix may not name .git"; return 1 ;;
    ..|../*|*/..|*/../*) printf '%s' "--sibling-path-prefix may not contain .. (got '$1')"; return 1 ;;
    ./*|*/./*) printf '%s' "--sibling-path-prefix may not contain a ./ segment (got '$1')"; return 1 ;;
    *//*) printf '%s' "--sibling-path-prefix has an empty path segment (got '$1')"; return 1 ;;
    */) return 0 ;;
    *) printf '%s' "--sibling-path-prefix must look like <dir>/ (got '$1')"; return 1 ;;
  esac
}

# main_checkout_seed_sibling_env_defaults — optional env-var defaults for the two flags above,
# read once by any caller that sources this file AFTER declaring MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES
# / MAIN_CHECKOUT_FP_EXCLUDE_PATHS and its own die_precondition (308 BACKLOG #46, gap 1): a rail
# that spawns children (dispatch-foreman.sh spawning dispatch-hetero.sh hands) can pre-set these
# in the child's environment so the child gets the right exclusion WITHOUT the foreman's own
# prompt/protocol having to remember the flag by name. CLI flags always ADD to these; the env
# vars never replace an explicit flag, they only widen the same array. Colon-separated (":"
# cannot appear in a ref name or a path component here, so it is an unambiguous delimiter).
main_checkout_seed_sibling_env_defaults() {
  local _v _list
  if [ -n "${AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX:-}" ]; then
    IFS=':' read -r -a _list <<<"$AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX"
    for _v in "${_list[@]}"; do
      [ -n "$_v" ] || continue
      _err="$(main_checkout_validate_sibling_ref_prefix "$_v")" || die_precondition "AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX: $_err"
      MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES+=("$_v")
    done
  fi
  if [ -n "${AUTOPILOT_DISPATCH_SIBLING_PATH_PREFIX:-}" ]; then
    IFS=':' read -r -a _list <<<"$AUTOPILOT_DISPATCH_SIBLING_PATH_PREFIX"
    for _v in "${_list[@]}"; do
      [ -n "$_v" ] || continue
      _err="$(main_checkout_validate_sibling_path_prefix "$_v")" || die_precondition "AUTOPILOT_DISPATCH_SIBLING_PATH_PREFIX: $_err"
      MAIN_CHECKOUT_FP_EXCLUDE_PATHS+=("$_v")
    done
  fi
}

build_hands_git_env() {
  _hands_env_i="${GIT_CONFIG_COUNT:-0}"
  case "$_hands_env_i" in ''|*[!0-9]*) _hands_env_i=0 ;; esac
  # `protocol.allow` is only the FALLBACK for protocols without their own `protocol.<name>.allow`;
  # a repo-level `protocol.file.allow=always` (common in repos that test submodules) beats it
  # (measured 2026-09-13: the tag push landed). Env config is command-line scope and wins over
  # repo config, so deny every protocol git knows by name, plus the fallback for any other.
  HANDS_GIT_ENV=()
  # …and every protocol the repo (or the user/system config) has given its OWN allow key —
  # a custom remote helper with `protocol.<helper>.allow=always` would otherwise beat the
  # fallback exactly as protocol.file.allow did (round 5, 2026-09-13).
  _configured_protos="$(git -C "${MAIN_CHECKOUT:-.}" config --get-regexp '^protocol\..*\.allow$' 2>/dev/null | awk '{print $1}' | sed 's/^protocol\.//' | LC_ALL=C sort -u)"
  for _proto in allow file.allow ssh.allow git.allow http.allow https.allow ftp.allow ftps.allow ext.allow $_configured_protos; do
    HANDS_GIT_ENV+=("GIT_CONFIG_KEY_${_hands_env_i}=protocol.${_proto}" "GIT_CONFIG_VALUE_${_hands_env_i}=never")
    _hands_env_i=$((_hands_env_i+1))
  done
  # GIT_ALLOW_PROTOCOL is consulted BEFORE protocol.* config: an inherited value would beat every
  # deny above, and an EMPTY value allows nothing — measured 2026-09-13 to block a push even after
  # the repo config gained a fresh `protocol.file.allow=always`. It is set here explicitly so an
  # inherited allowlist cannot leak through and so a worker-added allow key changes nothing.
  HANDS_GIT_ENV=("GIT_ALLOW_PROTOCOL=" "GIT_CONFIG_COUNT=${_hands_env_i}" "${HANDS_GIT_ENV[@]}")
}
