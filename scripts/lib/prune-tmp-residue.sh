# prune-tmp-residue.sh — sourceable startup retention prune for the dispatch
# scripts' own ${TMPDIR} residue (logs, prompt temps, scratch cwds, pi sessions).
#
# Why: dispatch-review/author/explore/hetero mktemp their raw logs and scratch
# into ${TMPDIR} with NO retention; on a long-lived machine that accumulated
# 1910 dispatch-review-log-* + 616 hetero fixture logs + 126 pi-rpc-session-*
# and exhausted the /tmp per-user quota (usrquota), which silently broke every
# harness Bash call on the host (2026-07-13 incident). Each dispatch script now
# best-effort prunes ITS OWN aged residue at startup.
#
# Contract:
#   prune_tmp_residue <days> <pattern>...
#     - deletes items directly under ${TMPDIR:-/tmp} owned by the CURRENT user whose
#       name matches a registry entry of kind scratch|evidence
#       (scripts/lib/tmp-residue-registry.json), with mtime older than max(<days>, the
#       entry's own retention); symlinks, dirs holding .autopilot-live.lock or an
#       .autopilot-worktree marker, and dirs whose .autopilot-owner pid is alive are kept
#     - <days> 0 / non-numeric => disabled no-op (callers pass
#       ${AUTOPILOT_TMP_LOG_RETENTION_DAYS:-3}; 0 is the operator kill-switch)
#     - ALSO gated by scripts/lib/residue-config.js `tmp_prune` (default false: only
#       residue.tmp_prune=true in ~/.autopilot/config.json or
#       AUTOPILOT_RESIDUE_TMP_PRUNE=1 enables it; env 0 disables an enabled config value;
#       env values other than 0/1 are ignored and fall back to the config value; a
#       missing/unreadable/corrupt config or resolver failure stays off). Not true
#       => no-op. Every caller of this function shares this one gate.
#     - when enabled and something was deleted, appends the JSON prune receipt to the
#       user-private state log ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/tmp-prune.log
#       (never the shared temp dir, ORPHAN_LOG, or AUTOPILOT_ORPHAN_STATE_DIR). The log directory is created with
#       umask 077; if the directory or log is a symlink, not owned by the current user, or
#       the log is not a regular file, nothing is pruned. The log is opened in append mode
#       BEFORE pruning: if it cannot be opened nothing is deleted and one reason line goes
#       to stderr. If writing the receipt after a deletion fails, or the log path no longer
#       names the open regular file, the receipt goes to stderr instead of being swallowed;
#       a failed parser or an unreadable receipt prints the raw receipt to stderr. Log
#       failures never break the dispatch.
#     - the registry is the only source of patterns: every call prunes all of its
#       scratch/evidence entries. A caller-passed pattern is honoured only if it
#       equals one of them (so it adds nothing); any other is dropped, as is one
#       containing '/' or starting with '.'. Live, lock, worktree and test-lockgated
#       kinds are never age-deleted.
#     - the work is done by scripts/lib/tmp-residue.js prune (Node); no node => no-op
#     - ALWAYS returns 0: a prune failure must never break or noise up a dispatch
#       (this runs before arg parsing on every invocation); only a log preflight
#       refusal, a failed post-delete receipt write/inode check, or a receipt parse failure
#       prints to stderr.
#
# Scope guard: this prunes LOGS AND SCRATCH ONLY — never pass a worktree
# pattern (e.g. hetero-<branch>-XXXXXX). Worktrees have a lock/marker-aware
# reaper (repo-residue-sweep.js reap --auto, dispatch-status.js --reap);
# blind mtime pruning them would race a live run.
#

prune_tmp_residue() {
  local days="${1:-}"
  shift 2>/dev/null || return 0
  case "$days" in ''|*[!0-9]*) return 0 ;; esac
  [ "$days" -gt 0 ] 2>/dev/null || return 0
  [ -d "${TMPDIR:-/tmp}" ] || return 0
  local here cli cfg enabled
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 0
  cli="$here/tmp-residue.js"
  [ -f "$cli" ] || return 0
  command -v node >/dev/null 2>&1 || return 0
  cfg="$here/residue-config.js"
  [ -f "$cfg" ] || return 0
  enabled="$(node "$cfg" --field tmp_prune 2>/dev/null)" || return 0
  [ "$enabled" = "true" ] || return 0
  # Log validation/preflight happens before any deletion.
  local state_base log_dir log saved_umask log_fd
  state_base="${XDG_STATE_HOME:-${HOME:+$HOME/.local/state}}"
  [ -n "$state_base" ] || return 0
  log_dir="$state_base/autopilot"
  log="$log_dir/tmp-prune.log"
  if [ -L "$log_dir" ] || { [ -e "$log_dir" ] && { [ ! -d "$log_dir" ] || [ ! -O "$log_dir" ]; }; }; then
    printf 'prune-tmp-residue: refusing log dir (symlink, not a directory, or not owned by this user): %s\n' "$log_dir" >&2
    return 0
  fi
  if [ ! -d "$log_dir" ]; then
    ( umask 077; mkdir -p -- "$log_dir" ) 2>/dev/null || {
      printf 'prune-tmp-residue: cannot create log dir: %s\n' "$log_dir" >&2
      return 0
    }
  fi
  if [ -L "$log_dir" ] || [ ! -d "$log_dir" ] || [ ! -O "$log_dir" ]; then
    printf 'prune-tmp-residue: refusing log dir (symlink, not a directory, or not owned by this user): %s\n' "$log_dir" >&2
    return 0
  fi
  if [ ! -w "$log_dir" ]; then
    printf 'prune-tmp-residue: log dir not writable: %s\n' "$log_dir" >&2
    return 0
  fi
  if [ -L "$log" ] || { [ -e "$log" ] && { [ ! -f "$log" ] || [ ! -O "$log" ]; }; }; then
    printf 'prune-tmp-residue: refusing log file (symlink, not a regular file, or not owned by this user): %s\n' "$log" >&2
    return 0
  fi
  saved_umask="$(umask)" || return 0
  umask 077
  if ! { exec {log_fd}>>"$log"; } 2>/dev/null; then
    umask "$saved_umask"
    printf 'prune-tmp-residue: cannot open log for append: %s\n' "$log" >&2
    return 0
  fi
  umask "$saved_umask"
  if [ -L "$log" ] || [ ! -f "$log" ] || [ ! -O "$log" ] || ! [ "$log" -ef "/dev/fd/$log_fd" ]; then
    exec {log_fd}>&-
    printf 'prune-tmp-residue: refusing log file (symlink, not a regular file, or not owned by this user): %s\n' "$log" >&2
    return 0
  fi
  # Bash opens redirection fds without CLOEXEC, so every child started while log_fd is
  # open explicitly closes it; all receipt writes go through this one append fd.
  # Caller patterns equal to a registry pattern are already pruned; the rest are dropped here.
  local receipt prune_rc
  prune_rc=0
  receipt="$(node "$cli" prune --days "$days" 2>/dev/null {log_fd}>&-)" || prune_rc=$?
  if [ "$prune_rc" -ne 0 ]; then
    [ -n "$receipt" ] && printf '%s\n' "$receipt" >&2
    exec {log_fd}>&-
    return 0
  fi
  local parsed parse_rc
  parse_rc=0
  parsed="$(node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{let r;try{r=JSON.parse(s)}catch(e){process.exit(2)}if(!r||!Array.isArray(r.deleted))process.exit(2);process.stdout.write(r.deleted.length>0?"deleted":"none")})' <<<"$receipt" {log_fd}>&- 2>/dev/null)" || parse_rc=$?
  if [ "$parse_rc" -ne 0 ] || { [ "$parsed" != "deleted" ] && [ "$parsed" != "none" ]; }; then
    printf '%s\n' "$receipt" >&2
    exec {log_fd}>&-
    return 0
  fi
  if [ "$parsed" = "deleted" ]; then
    local line
    line="$(date -u +%Y-%m-%dT%H:%M:%SZ {log_fd}>&-) prune-tmp-residue: $receipt" || line="$receipt"
    if ! printf '%s\n' "$line" >&"$log_fd" 2>/dev/null \
       || [ -L "$log" ] || [ ! -f "$log" ] || [ ! -O "$log" ] \
       || ! [ "$log" -ef "/dev/fd/$log_fd" ]; then
      printf '%s\n' "$line" >&2
    fi
  fi
  exec {log_fd}>&-
  return 0
}
