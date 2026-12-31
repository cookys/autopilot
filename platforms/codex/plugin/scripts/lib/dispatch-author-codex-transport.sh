#!/usr/bin/env bash
# dispatch-author-codex-transport.sh — Codex author transport helpers (D0-T v4.1).
#
# Sourced by scripts/dispatch-author.sh. Process-tree supervision, private
# artifact lifecycle, exit-first classification support, stdout/sidecar witness
# verification, and chrome-frame session-id extraction.
#
# No side effects at source time. Double-source is a no-op for function defs.
# shellcheck source=codex-no-fast.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/codex-no-fast.sh"
# shellcheck source=scope-memory.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/scope-memory.sh"

# Create a dispatcher-owned per-run directory (0700) with three exclusive regular
# files (0600, nlink 1): stdout, stderr, last-message sidecar.
# Sets: CODEX_RUN_DIR, CODEX_STDOUT, CODEX_STDERR, CODEX_SIDECAR
codex_transport_create_artifacts() {
  local dir f
  dir="$(mktemp -d -t dispatch-author-codex-XXXXXX)" || return 1
  chmod 700 "$dir" || { rm -rf "$dir"; return 1; }
  # Owner must be the invoking uid (mktemp default); refuse anything else.
  if [ "$(stat -c '%u' "$dir" 2>/dev/null || true)" != "$(id -u)" ]; then
    rm -rf "$dir"
    return 1
  fi
  for f in stdout stderr last-message; do
    # Exclusive create: fail if the path already exists (incl. symlink).
    # umask 077 + noclobber avoids follow-on-create races for pre-existing links.
    (
      umask 077
      set -o noclobber
      : > "$dir/$f"
    ) || { rm -rf "$dir"; return 1; }
    chmod 600 "$dir/$f" || { rm -rf "$dir"; return 1; }
    if [ -L "$dir/$f" ] || [ ! -f "$dir/$f" ]; then
      rm -rf "$dir"
      return 1
    fi
    if [ "$(stat -c '%h' "$dir/$f" 2>/dev/null || true)" != "1" ]; then
      rm -rf "$dir"
      return 1
    fi
    if [ "$(stat -c '%u' "$dir/$f" 2>/dev/null || true)" != "$(id -u)" ]; then
      rm -rf "$dir"
      return 1
    fi
  done
  # Caller-scope globals (consumed by sourcing scripts/dispatch-author.sh).
  # shellcheck disable=SC2034
  CODEX_RUN_DIR="$dir"
  # shellcheck disable=SC2034
  CODEX_STDOUT="$dir/stdout"
  # shellcheck disable=SC2034
  CODEX_STDERR="$dir/stderr"
  # shellcheck disable=SC2034
  CODEX_SIDECAR="$dir/last-message"
  return 0
}

# Post-run inode integrity: regular file, not symlink, mode 0600, owner, nlink 1.
codex_transport_check_artifact() {
  local path="$1"
  [ -n "$path" ] || return 1
  [ -e "$path" ] || return 1
  [ -f "$path" ] || return 1
  [ ! -L "$path" ] || return 1
  [ "$(stat -c '%a' "$path" 2>/dev/null || true)" = "600" ] || return 1
  [ "$(stat -c '%u' "$path" 2>/dev/null || true)" = "$(id -u)" ] || return 1
  [ "$(stat -c '%h' "$path" 2>/dev/null || true)" = "1" ] || return 1
  return 0
}

codex_transport_check_all_artifacts() {
  local dir="${1:-}"
  [ -n "$dir" ] || return 1
  [ -d "$dir" ] || return 1
  [ ! -L "$dir" ] || return 1
  [ "$(stat -c '%a' "$dir" 2>/dev/null || true)" = "700" ] || return 1
  [ "$(stat -c '%u' "$dir" 2>/dev/null || true)" = "$(id -u)" ] || return 1
  codex_transport_check_artifact "$dir/stdout" || return 1
  codex_transport_check_artifact "$dir/stderr" || return 1
  codex_transport_check_artifact "$dir/last-message" || return 1
  return 0
}

# True if pid is a live non-zombie process (excludes self and pid 0/1).
codex_transport_pid_is_live() {
  local pid="$1"
  local state
  case "$pid" in
    ''|*[!0-9]*|0|1) return 1 ;;
  esac
  [ "$pid" = "$$" ] && return 1
  kill -0 "$pid" 2>/dev/null || return 1
  state="$(awk '{ print $3 }' "/proc/$pid/stat" 2>/dev/null || true)"
  [ "$state" != "Z" ]
}

# True if any non-zombie process remains in the process group.
codex_transport_pgid_has_live() {
  local pgid="$1"
  local pid state
  case "$pgid" in
    ''|*[!0-9]*|0|1) return 1 ;;
  esac
  # shellcheck disable=SC2009
  while read -r pid state; do
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    [ "$state" = "Z" ] && continue
    # Skip our own shell if it somehow shares the group (should not).
    [ "$pid" = "$$" ] && continue
    return 0
  done < <(ps -o pid=,state= -g "$pgid" 2>/dev/null || true)
  return 1
}

# Recursively emit children of pid via /proc/<pid>/task/*/children (setsid-safe walk).
codex_transport_walk_children() {
  local pid="$1"
  local f child
  case "$pid" in
    ''|*[!0-9]*|0|1) return 0 ;;
  esac
  for f in /proc/"$pid"/task/*/children; do
    [ -r "$f" ] || continue
    # shellcheck disable=SC2013
    for child in $(cat "$f" 2>/dev/null || true); do
      case "$child" in ''|*[!0-9]*) continue ;; esac
      printf '%s\n' "$child"
      codex_transport_walk_children "$child"
    done
  done
}

# Snapshot worker descendants ∪ process-group members (unique pids, one per line).
# Additive over pgid: keeps group members and also setsid-escaped PPID descendants.
codex_transport_snapshot_tree_pids() {
  local worker_pid="$1"
  local pgid="$2"
  {
    case "$worker_pid" in
      ''|*[!0-9]*) ;;
      *)
        printf '%s\n' "$worker_pid"
        codex_transport_walk_children "$worker_pid"
        ;;
    esac
    case "$pgid" in
      ''|*[!0-9]*|0|1) ;;
      *)
        # shellcheck disable=SC2009
        ps -o pid= -g "$pgid" 2>/dev/null || true
        ;;
    esac
  } | tr -s '[:space:]' '\n' | while read -r pid; do
    case "$pid" in ''|*[!0-9]*|0|1) continue ;; esac
    [ "$pid" = "$$" ] && continue
    printf '%s\n' "$pid"
  done | sort -u
}

# True if any pid in the newline-separated set is still live (non-zombie).
codex_transport_pidset_has_live() {
  local pidset="$1"
  local pid
  while IFS= read -r pid; do
    codex_transport_pid_is_live "$pid" && return 0
  done <<< "$pidset"
  return 1
}

codex_transport_kill_tree() {
  local pgid="$1"
  local signal="${2:-TERM}"
  case "$pgid" in
    ''|*[!0-9]*|0|1) return 0 ;;
  esac
  kill "-$signal" -- "-$pgid" 2>/dev/null || true
}

# Signal every pid in a newline-separated set (individual kills; covers setsid escapees).
codex_transport_kill_pidset() {
  local signal="$1"
  local pidset="$2"
  local pid
  while IFS= read -r pid; do
    case "$pid" in ''|*[!0-9]*|0|1) continue ;; esac
    [ "$pid" = "$$" ] && continue
    kill "-$signal" "$pid" 2>/dev/null || true
  done <<< "$pidset"
}

# Union two newline-separated pid sets (unique, stable).
codex_transport_merge_pidsets() {
  printf '%s\n%s\n' "${1-}" "${2-}" | tr -s '[:space:]' '\n' | while read -r pid; do
    case "$pid" in ''|*[!0-9]*|0|1) continue ;; esac
    [ "$pid" = "$$" ] && continue
    printf '%s\n' "$pid"
  done | sort -u
}

# Scan own-uid processes for open fds whose readlink target equals one of this
# run's private capture paths (stdout, stderr, sidecar). Emits matching pids
# (one per line), excluding the dispatcher itself. Permission errors on
# /proc/<pid>/fd/* are ignored. CODEX-branch only.
#
# Also matches the Linux "path (deleted)" readlink form so a holder that
# unlinked the capture path while keeping the fd open is still detected
# (orphan_deleted_fd_holder contract).
codex_transport_scan_fd_holders() {
  local stdout_path="$1"
  local stderr_path="$2"
  local sidecar_path="$3"
  local caller_pid="${4:-$BASHPID}"
  # Single-process /proc walk. The previous shell loop forked stat(1) once per PID and
  # readlink(1) once per fd — ~5000 forks, measured 7.4-8.2s on a 543-process host — and it
  # runs on the NORMAL-exit path of essentially every codex dispatch, so it dominated both
  # production dispatch latency and the 318s test file. Cost is O(host process count), so it
  # got worse under a parallel test pool. Semantics are preserved one-for-one:
  #   · exclude only a fixed set: pid 0, 1, the caller (arg 4, else $BASHPID),
  #     this node process (process.pid), and node's parent (process.ppid) —
  #     the $( ) subshell that ran this function when it was invoked that way.
  #     No child enumeration: a live direct child (e.g. an engine still
  #     holding a capture fd) is reported, never silently dropped. The old
  #     _self_children ps listing could only ever see the just-exited ps/tr
  #     inside $( ), and on a direct call it would exclude live children.
  #   · own-uid only (explicit uid compare, as before — not merely "readdir succeeded")
  #   · skip zombies (they hold no fds and are not live for incomplete-tree)
  #   · match the Linux "path (deleted)" readlink form (orphan_deleted_fd_holder contract)
  #   · one pid per line, deduplicated, lexicographic like the previous `sort -u`
  # Zombie detection reads /proc/<pid>/stat AFTER the last ')' rather than by whitespace
  # field: a comm containing a space or paren shifted the old `awk '{print $3}'` onto the
  # wrong field, which could misread a live holder as a zombie and skip it — a containment
  # miss, so it is fixed here rather than faithfully reproduced.
  node -e '
    const fs = require("fs");
    const [caller, ...paths] = process.argv.slice(1);
    // Fixed exclusion set only: 0, 1, the caller, this node process, and its
    // parent (the $( ) subshell that invoked the scan). No child enumeration.
    const excluded = new Set(["0", "1", caller, String(process.pid), String(process.ppid)]);
    const targets = new Set(paths.filter(Boolean).flatMap((p) => [p, `${p} (deleted)`]));
    const uid = process.getuid();
    const hits = new Set();
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^[0-9]+$/u.test(pid) || excluded.has(pid)) continue;
      try {
        if (fs.statSync(`/proc/${pid}`).uid !== uid) continue;
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const after = stat.slice(stat.lastIndexOf(")") + 1).trim();
        if (after.startsWith("Z")) continue;
      } catch { continue; }
      let fds;
      try { fds = fs.readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let link;
        try { link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
        if (targets.has(link)) { hits.add(pid); break; }
      }
    }
    process.stdout.write([...hits].sort().map((p) => `${p}\n`).join(""));
  ' "$caller_pid" "$stdout_path" "$stderr_path" "$sidecar_path"
}

# ap-watch-commit: env path, then AUTOPILOT_NATIVE_BIN_DIR, then the same
# directory as the real `fleet` on PATH. Prints the path or returns 1.
codex_transport_watch_bin() {
  local cand="" fleet_bin=""
  if [ -n "${AUTOPILOT_AP_WATCH_COMMIT:-}" ] && [ -x "${AUTOPILOT_AP_WATCH_COMMIT}" ]; then
    printf '%s\n' "$AUTOPILOT_AP_WATCH_COMMIT"
    return 0
  fi
  if [ -n "${AUTOPILOT_NATIVE_BIN_DIR:-}" ] && [ -x "${AUTOPILOT_NATIVE_BIN_DIR%/}/ap-watch-commit" ]; then
    printf '%s\n' "${AUTOPILOT_NATIVE_BIN_DIR%/}/ap-watch-commit"
    return 0
  fi
  fleet_bin="$(command -v fleet 2>/dev/null || true)"
  if [ -n "$fleet_bin" ]; then
    fleet_bin="$(readlink -f -- "$fleet_bin" 2>/dev/null || true)"
    case "$fleet_bin" in
      /*)
        cand="$(dirname -- "$fleet_bin")/ap-watch-commit"
        if [ -x "$cand" ]; then
          printf '%s\n' "$cand"
          return 0
        fi
        ;;
    esac
  fi
  return 1
}

# Block until pid exits (exit 0) or ms elapses (exit 1). Uses ap-watch-commit
# pidfd+timerfd when codex_transport_watch_bin finds it. Otherwise one sleep
# of the same duration (exit 1). A watcher that exists but errors (rc>=2)
# falls back to the same timed sleep: returning the error to the supervision
# loop would make it retry immediately and spin.
codex_transport_wait_event() {
  local pid="$1" ms="$2" bin=""
  local fallback_rc=1
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  case "$ms" in ''|*[!0-9]*) ms=1 ;; esac
  [ "$ms" -ge 1 ] || ms=1
  bin="$(codex_transport_watch_bin)" || bin=""
  if [ -n "$bin" ]; then
    "$bin" block --pid "$pid" --ms "$ms"
    fallback_rc=$?
    case "$fallback_rc" in
      0|1) return "$fallback_rc" ;;
    esac
  fi
  # Never longer than a second: this sleep cannot see the worker exit.
  [ "$ms" -le 1000 ] || ms=1000
  sleep "$(awk -v m="$ms" 'BEGIN { printf "%.3f", (m < 1 ? 1 : m) / 1000 }')"
  return 1
}

# Read the report `ap-watch-commit hold` leaves when the tree is settled.
# Prints one word: clean, reaped (descendants outlived the worker and were
# ended), or left (some could not be ended; their pids follow, one per line,
# only while the starttime still matches). No report: prints missing.
codex_transport_read_tree_report() {
  local file="$1" word="" pid start rest
  if [ ! -f "$file" ] || [ -L "$file" ]; then
    printf 'missing\n'
    return 0
  fi
  {
    read -r word || true
    case "$word" in clean|reaped|left) printf '%s\n' "$word" ;; *) printf 'missing\n' ;; esac
    while read -r pid start; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      rest=""
      { IFS= read -r rest < "/proc/$pid/stat"; } 2>/dev/null || continue
      # shellcheck disable=SC2086
      set -- ${rest##*) }
      [ "${20:-}" = "$start" ] && printf '%s\n' "$pid"
    done
  } < "$file"
  return 0
}

# Reap remaining members of the worker tree within a fixed cleanup budget (seconds).
# Snapshots descendants∪pgid before signalling; TERM first, then KILL after 1s;
# hard stop at budget. Returns 0 if clean (no live survivors in the same set).
# The initial snapshot is retained for the whole budget so setsid escapees remain
# addressable after their PPID chain is torn down (orphans reparent to init).
# Optional seed_pidset (arg 4) is unioned into the kill set — used by the normal-
# exit path for supervision-time seen-set + post-exit fd-holder detections.
# Args: pgid [budget_s] [worker_pid] [seed_pidset]
codex_transport_reap_tree() {
  local pgid="$1"
  local budget_s="${2:-10}"
  local worker_pid="${3:-}"
  local seed_pidset="${4:-}"
  local start now pidset fresh
  case "$pgid" in
    ''|*[!0-9]*|0|1)
      # Still try worker-rooted descendants / seed when pgid is unusable.
      case "$worker_pid" in
        ''|*[!0-9]*)
          if [ -z "$seed_pidset" ]; then
            return 0
          fi
          ;;
      esac
      ;;
  esac

  # Snapshot BEFORE any signal so setsid escapees are recorded while the
  # PPID chain is still intact. Seed retains pids from earlier supervision /
  # fd-holder scans that reparented to init and are no longer walkable.
  pidset="$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")"
  pidset="$(codex_transport_merge_pidsets "$pidset" "$seed_pidset")"
  if ! codex_transport_pidset_has_live "$pidset" && ! codex_transport_pgid_has_live "$pgid"; then
    return 0
  fi

  codex_transport_kill_tree "$pgid" TERM
  codex_transport_kill_pidset TERM "$pidset"

  start="$(date +%s)"
  while codex_transport_pidset_has_live "$pidset" || codex_transport_pgid_has_live "$pgid"; do
    now="$(date +%s)"
    # Additive re-snapshot: never drop pids already seen (PPID walk goes blind
    # once parents die and children reparent to init).
    fresh="$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")"
    pidset="$(codex_transport_merge_pidsets "$pidset" "$fresh")"
    if [ $((now - start)) -ge 1 ]; then
      codex_transport_kill_tree "$pgid" KILL
      codex_transport_kill_pidset KILL "$pidset"
    fi
    if [ $((now - start)) -ge "$budget_s" ]; then
      codex_transport_kill_tree "$pgid" KILL
      codex_transport_kill_pidset KILL "$pidset"
      break
    fi
    sleep 0.1
  done
  fresh="$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")"
  pidset="$(codex_transport_merge_pidsets "$pidset" "$fresh")"
  codex_transport_kill_tree "$pgid" KILL
  codex_transport_kill_pidset KILL "$pidset"
  if codex_transport_pidset_has_live "$pidset" || codex_transport_pgid_has_live "$pgid"; then
    return 1
  fi
  return 0
}

# GNU timeout duration grammar → ceiling integer seconds.
# NUMBER[SUFFIX] with optional fractional NUMBER; SUFFIX ∈ s|m|h|d (bare = seconds).
# Zero/negative clamp to 1. Unparseable → return 1 (caller fail-closes as precondition).
codex_transport_timeout_seconds() {
  local t="$1"
  local num suffix mult secs
  case "$t" in
    ''|*[!0-9smhd.]* ) return 1 ;;
  esac
  if [[ "$t" =~ ^([0-9]+(\.[0-9]*)?|\.[0-9]+)([smhd])?$ ]]; then
    num="${BASH_REMATCH[1]}"
    suffix="${BASH_REMATCH[3]:-s}"
    case "$suffix" in
      s) mult=1 ;;
      m) mult=60 ;;
      h) mult=3600 ;;
      d) mult=86400 ;;
      *) return 1 ;;
    esac
    # Ceiling of num*mult via awk (no bc dependency); clamp ≤0 → 1.
    secs="$(awk -v n="$num" -v m="$mult" 'BEGIN {
      v = n * m;
      if (v <= 0) { print 1; exit }
      c = int(v);
      if (v > c) c = c + 1;
      if (c < 1) c = 1;
      printf "%d", c;
    }')" || return 1
    case "$secs" in
      ''|*[!0-9]*) return 1 ;;
    esac
    printf '%s' "$secs"
    return 0
  fi
  return 1
}

# Probe whether systemd-run --user --scope is available (teardown hygiene only —
# NOT a same-UID security boundary; see dispatch-hetero.sh cgroup notes).
codex_transport_cgroup_available() {
  command -v systemd-run >/dev/null 2>&1 \
    && systemd-run --user --scope --quiet -- true >/dev/null 2>&1
}

# Verify a cgroup scope has empty cgroup.procs (or is already gone).
# Returns 0 when empty/gone, 1 when live descendants remain.
codex_transport_cgroup_empty() {
  local unit="$1"
  local cg=""
  # Resolve the cgroup path from the unit name via systemd property when available.
  cg="$(systemctl --user show -p ControlGroup --value "$unit" 2>/dev/null || true)"
  if [ -z "$cg" ]; then
    # Scope already gone → treated as empty (contained).
    return 0
  fi
  if [ -s "/sys/fs/cgroup${cg}/cgroup.procs" ]; then
    return 1
  fi
  return 0
}

# Run the codex binary under process-group supervision, with an optional
# systemd-run --user --scope cgroup tier (D3 A07).
# Sets: RUNNER_EXIT, CODEX_DEADLINE_HIT, CODEX_INCOMPLETE_TREE, CODEX_WORKER_PGID,
#       CODEX_CONTAINMENT (cgroup|setsid|plain), CODEX_CONTAINED (0|1),
#       CODEX_CGROUP_UNIT (when cgroup tier used)
#
# Args: bin model effort prompt_file stdout stderr sidecar timeout_spec
# Optional 9th: trusted_cwd — when set, child runs with that working directory
# (plan-review repository-trust binding). Empty keeps ambient cwd.
codex_transport_run() {
  local _run_bashpid="$BASHPID"
  local bin="$1"
  local model="$2"
  local effort="$3"
  local prompt="$4"
  local stdout_path="$5"
  local stderr_path="$6"
  local sidecar_path="$7"
  local timeout_spec="$8"
  local trusted_cwd="${9:-}"
  # oom_kill counter (01MAMZ6M6HPM97Y6FGMZVQ1KW1): same shared sh outer shell
  # as dispatch-hetero.sh — the count is captured while the scope still exists.
  # Cap off → both stay empty → the launches below are unchanged.
  local _oom_countfile=""
  local -a _oom_shell=()

  local _cnf_why=""
  _cnf_why="$(codex_no_fast_reason "$model")"
  if [ -n "$_cnf_why" ]; then
    echo "codex fast mode is refused: $_cnf_why. Autopilot dispatches Codex without a service_tier override (default tier) and with --disable fast_mode --disable ultrafast_mode." >&2
    RUNNER_EXIT=2
    return 1
  fi

  CODEX_DEADLINE_HIT=0
  CODEX_OOM_KILLS=""
  CODEX_INCOMPLETE_TREE=0
  CODEX_WORKER_PGID=""
  CODEX_CONTAINMENT="setsid"
  CODEX_CONTAINED=0
  CODEX_CGROUP_UNIT=""
  RUNNER_EXIT=0

  local deadline_secs
  # Fail closed: unparseable timeout must never silently default (pre-validated
  # by dispatch-author.sh; double-check here so a direct caller cannot mis-run).
  if ! deadline_secs="$(codex_transport_timeout_seconds "$timeout_spec")"; then
    RUNNER_EXIT=2
    return 1
  fi
  # Guard against zero/negative (would fire immediately).
  if [ "$deadline_secs" -lt 1 ]; then
    deadline_secs=1
  fi

  # Launch under setsid (process-group identity) — proven transport path.
  # D3 A07: optional cgroup when AUTOPILOT_CODEX_CGROUP=1 (teardown hygiene via
  # empty cgroup.procs). Default is setsid with honest CODEX_CONTAINMENT so
  # incomplete-tree matrices and hosts without user systemd stay green.
  if [ -n "$trusted_cwd" ] && [ ! -d "$trusted_cwd" ]; then
    RUNNER_EXIT=2
    return 1
  fi

  if [[ "${AUTOPILOT_CODEX_CGROUP:-0}" == "1" ]] && codex_transport_cgroup_available; then
    CODEX_CONTAINMENT="cgroup"
    CODEX_CGROUP_UNIT="dispatch-author-codex-$$-$RANDOM.scope"
  else
    CODEX_CONTAINMENT="setsid"
  fi

  # Non-fast pin comes only from codex_no_fast_append. Inlining the same
  # tokens here would keep a dispatch green after that call is removed.
  local -a _cnf_args=()
  codex_no_fast_append _cnf_args

  # KNOWLEDGE_NO_WEB (lib/knowledge-attach.sh contract, Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ):
  # when the caller attached a knowledge lookup, this run's web search is disabled. Empty
  # otherwise, so the no-attach argv stays byte-identical.
  local -a _kl_web_args=()
  if [ "${KNOWLEDGE_NO_WEB:-0}" = "1" ]; then
    _kl_web_args=(-c 'web_search="disabled"')
  fi

  # Redirections attach before exec so the worker and same-group descendants
  # inherit the private capture fds. setsid-escaped grandchildren leave the
  # group; reap_tree walks PPID descendants so they are still reaped.
  # ⛔ --skip-git-repo-check 不可省。codex 從**非 git 目錄**執行時會直接拒跑：
  #        Not inside a trusted directory and --skip-git-repo-check was not specified.
  #    而它的輸出是 **stdout 0 bytes、rc=1** —— harness 仍會產出帶 verdict 的完整
  #    artifact（transport_status=transport_exhausted、stdout_sha256 是空字串的雜湊），
  #    只讀 verdict 的呼叫端會誤以為審查跑過了（2026-08-10 於 PEACE A-2 複審實測）。
  #
  #    D3 的 trusted_cwd 讓有 --repo-root 的呼叫端在真 repo 裡跑，那條路徑本來就通得過；
  #    但註解自己寫的「empty keeps ambient cwd（legacy callers / non-repo authoring）」
  #    那條**沒有** —— dispatch-plan-review.js 就是（它 spawn 時 cwd 是 mkdtemp 且不傳
  #    --repo-root）。四個分支一律帶旗標：trusted_cwd 存在時它是 no-op，
  #    不存在時它是唯一讓 codex 跑得起來的東西。
  #
  #    ⚠️ 在 ~/.codex/config.toml 把 /tmp 設成 trusted **不是**替代解：信任不繼承到子目錄。
  # When wrapped in outer nonclaude-home-deny bwrap (--ro-bind / /), codex cannot create
  # a nested userns for --sandbox read-only; outer bwrap owns filesystem isolation and
  # inner codex uses danger-full-access. Use a throwaway CODEX_HOME (auth.json only)
  # so real ~/.codex is never bound writable.
  # Codex filters the environment of the shells it spawns (the default
  # shell_environment_policy is not inherit-all); without the
  # shell_environment_policy.inherit=all flag on every invocation below, dispatcher
  # env such as FLEET_READ_ONLY_SOCKET never reaches the fleet CLI the worker runs.
  # Same pattern as scripts/qc-panel.js. The flag relaxes only codex's own env filter —
  # the outer bwrap sandbox still bounds what the process holds.
  local _codex_sandbox_mode="read-only"
  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -eq 1 ]; then
    _codex_sandbox_mode="danger-full-access"
    if declare -F nonclaude_home_deny_prepare_codex_home >/dev/null 2>&1; then
      # Login budget, not the raw hard cap: with no explicit --hard-timeout the
      # other author paths use author_login_budget_seconds (default 3600 s),
      # so a login with 2 h left is admitted; an explicit cap is honoured
      # through the same helper. Fall back to the raw hard cap only when the
      # helper is not defined (a direct caller that never sourced dispatch-author).
      local _login_budget
      if declare -F author_login_budget_seconds >/dev/null 2>&1; then
        _login_budget="$(author_login_budget_seconds 2>/dev/null)" || _login_budget=""
      fi
      case "${_login_budget:-}" in ''|*[!0-9]*) _login_budget="${AUTHOR_HARD_S:-14400}" ;; esac
      if ! nonclaude_home_deny_prepare_codex_home --hard-seconds "$_login_budget"; then
        RUNNER_EXIT=2
        return 1
      fi
    fi
    if declare -F nonclaude_home_deny_build_prefix >/dev/null 2>&1; then
      local -a _nhd_opts=()
      [ -n "${sidecar_path:-}" ] && _nhd_opts+=(--writable "$(dirname "$sidecar_path")")
      [ -n "${NONCLAUDE_HOME_DENY_CODEX_HOME:-}" ] && _nhd_opts+=(--codex-home "$NONCLAUDE_HOME_DENY_CODEX_HOME")
      if ! nonclaude_home_deny_build_prefix "${_nhd_opts[@]}"; then
        RUNNER_EXIT=2
        return 1
      fi
    fi
  fi

  # With the native watcher the worker is started by `ap-watch-commit hold`
  # instead of setsid(1). It makes the new session itself, so its pid is still
  # the group id, and it is the child subreaper of everything below it: when
  # the worker exits first, the kernel gives its orphans, setsid ones too, to
  # `hold` and not to init. `hold` exits only when it has no child left (or
  # after the same TERM, 1s, KILL, 10s budget as reap_tree), then says in the
  # report whether any descendant had to be ended. No snapshot timing is
  # involved, so nothing is missed between two wakes.
  local watch_bin="" tree_report=""
  local -a _session_cmd=(setsid)
  if watch_bin="$(codex_transport_watch_bin)" \
    && watch_bin="$(readlink -f -- "$watch_bin" 2>/dev/null)" \
    && "$watch_bin" hold --probe >/dev/null 2>&1; then
    tree_report="$sidecar_path.tree"
    rm -f -- "$tree_report"
    _session_cmd=("$watch_bin" hold --report "$tree_report" --)
  else
    watch_bin=""
  fi

  if [ "$CODEX_CONTAINMENT" = "cgroup" ]; then
    # Memory cap (01MAKQK7M6B8X0KF897WM3HM6Q): additive only — the array is
    # empty (and both launches below unchanged) whenever the cap is off,
    # unset or unsupported.
    local -a _mem_args=()
    scope_memory_args_into _mem_args
    scope_memory_wrap_prepare _oom_countfile _oom_shell
    if [ -n "$trusted_cwd" ]; then
      systemd-run --user --scope --quiet ${_mem_args[@]+"${_mem_args[@]}"} --unit="$CODEX_CGROUP_UNIT" -- ${_oom_shell[@]+"${_oom_shell[@]}"} env -C "$trusted_cwd" "${_session_cmd[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} "$bin" exec --model "$model" \
        --sandbox "$_codex_sandbox_mode" \
        -c 'approval_policy="never"' \
        -c 'shell_environment_policy.inherit=all' \
        --skip-git-repo-check \
        -c "model_reasoning_effort=\"$effort\"" \
        ${_kl_web_args[@]+"${_kl_web_args[@]}"} \
        "${_cnf_args[@]}" \
        --output-last-message "$sidecar_path" \
        < "$prompt" > "$stdout_path" 2> "$stderr_path" &
    else
      systemd-run --user --scope --quiet ${_mem_args[@]+"${_mem_args[@]}"} --unit="$CODEX_CGROUP_UNIT" -- ${_oom_shell[@]+"${_oom_shell[@]}"} \
        "${_session_cmd[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} "$bin" exec --model "$model" \
        --sandbox "$_codex_sandbox_mode" \
        -c 'approval_policy="never"' \
        -c 'shell_environment_policy.inherit=all' \
        --skip-git-repo-check \
        -c "model_reasoning_effort=\"$effort\"" \
        ${_kl_web_args[@]+"${_kl_web_args[@]}"} \
        "${_cnf_args[@]}" \
        --output-last-message "$sidecar_path" \
        < "$prompt" > "$stdout_path" 2> "$stderr_path" &
    fi
  else
    if [ -n "$trusted_cwd" ]; then
      env -C "$trusted_cwd" "${_session_cmd[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} "$bin" exec --model "$model" \
        --sandbox "$_codex_sandbox_mode" \
        -c 'approval_policy="never"' \
        -c 'shell_environment_policy.inherit=all' \
        --skip-git-repo-check \
        -c "model_reasoning_effort=\"$effort\"" \
        ${_kl_web_args[@]+"${_kl_web_args[@]}"} \
        "${_cnf_args[@]}" \
        --output-last-message "$sidecar_path" \
        < "$prompt" > "$stdout_path" 2> "$stderr_path" &
    else
      "${_session_cmd[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} "$bin" exec --model "$model" \
        --sandbox "$_codex_sandbox_mode" \
        -c 'approval_policy="never"' \
        -c 'shell_environment_policy.inherit=all' \
        --skip-git-repo-check \
        -c "model_reasoning_effort=\"$effort\"" \
        ${_kl_web_args[@]+"${_kl_web_args[@]}"} \
        "${_cnf_args[@]}" \
        --output-last-message "$sidecar_path" \
        < "$prompt" > "$stdout_path" 2> "$stderr_path" &
    fi
  fi
  local worker_pid=$!

  local pgid="" i
  # The caller's own group (BASHPID, not $$: $$ is the parent shell in a
  # subshell). Until setsid execs, ps reports the worker in this group;
  # adopting it would make cleanup signal the caller itself.
  local caller_pgid
  caller_pgid="$(ps -o pgid= -p "$BASHPID" 2>/dev/null | tr -d '[:space:]' || true)"
  # shellcheck disable=SC2034  # retry counter only; body uses sleep/break
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    pgid="$(ps -o pgid= -p "$worker_pid" 2>/dev/null | tr -d '[:space:]' || true)"
    case "$pgid" in
      ''|*[!0-9]*) ;;
      *)
        # Still in the caller's group: setsid has not run yet; keep waiting.
        if [ -n "$caller_pgid" ] && [ "$pgid" = "$caller_pgid" ]; then
          pgid=""
        else
          break
        fi
        ;;
    esac
    # If the worker already exited, fall through to wait.
    kill -0 "$worker_pid" 2>/dev/null || break
    sleep 0.05
  done
  case "$pgid" in
    ''|*[!0-9]*) pgid="$worker_pid" ;;
  esac
  # Caller-scope global (consumed by sourcing scripts/dispatch-author.sh).
  # shellcheck disable=SC2034
  CODEX_WORKER_PGID="$pgid"

  local start now state pidset seen_set holders seed poll_i
  start="$(date +%s)"
  local timed_out=0
  seen_set=""
  poll_i=0
  # Idle/hard when dispatch-author exported the limits. A direct caller that
  # leaves AUTOPILOT_AUTHOR_IDLE_S unset keeps the wall-clock deadline above.
  local idle_watch=0 idle_s=0 hard_s=0 sample_s=15
  local idle_deadline=0 hard_deadline=0 next_sample=0
  local base_bytes=0 base_cpu="" have_base=0 failed_measure=0
  local sample_line="" sample_rc=0 sb="" sc="" sa="" sig="" ext_line=""
  local idle_js
  idle_js="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/idle-watch.js"
  if [[ "${AUTOPILOT_AUTHOR_IDLE_S:-}" =~ ^[1-9][0-9]*$ ]] \
    && [[ "${AUTOPILOT_AUTHOR_HARD_S:-}" =~ ^[1-9][0-9]*$ ]]; then
    idle_watch=1
    idle_s="$AUTOPILOT_AUTHOR_IDLE_S"
    hard_s="$AUTOPILOT_AUTHOR_HARD_S"
    if [[ "${AUTOPILOT_AUTHOR_SAMPLE_S:-}" =~ ^([0-9]+(\.[0-9]*)?|\.[0-9]+)$ ]]; then
      sample_s="$(awk -v s="$AUTOPILOT_AUTHOR_SAMPLE_S" 'BEGIN { v=int(s); if ((s - v) > 0) v++; if (v < 1) v=1; printf "%d", v }')"
    fi
    idle_deadline=$((start + idle_s))
    hard_deadline=$((start + hard_s))
    next_sample="$start"
  fi

  while kill -0 "$worker_pid" 2>/dev/null; do
    state="$(awk '{ print $3 }' "/proc/$worker_pid/stat" 2>/dev/null || echo Z)"
    if [ "$state" = "Z" ]; then
      break
    fi
    now="$(date +%s)"
    if [ "$idle_watch" -eq 1 ]; then
      # Hard cap wins over an extend in the same second.
      if [ "$now" -ge "$hard_deadline" ]; then
        timed_out=1
        AUTHOR_WATCH_KIND=hard_timeout
        break
      fi
      if [ "$now" -ge "$next_sample" ] || [ "$now" -ge "$idle_deadline" ]; then
        sample_rc=0
        sample_line="$(node "$idle_js" sample --pid "$worker_pid" \
          --watch "$stdout_path" --watch "$stderr_path" --watch "$sidecar_path" 2>/dev/null)" || sample_rc=$?
        if [ "$sample_rc" -ne 0 ] || ! [[ "$sample_line" =~ ^bytes=([0-9]+)[[:space:]]cpu=([0-9]+|null)[[:space:]]alive=([01])$ ]]; then
          failed_measure=1
          if [ "$now" -ge "$idle_deadline" ]; then
            timed_out=1
            AUTHOR_WATCH_KIND=idle_timeout
            break
          fi
        else
          sb="${BASH_REMATCH[1]}"
          sc="${BASH_REMATCH[2]}"
          sa="${BASH_REMATCH[3]}"
          if [ "$sa" = "0" ]; then
            break
          fi
          if [ "$have_base" -eq 0 ] || [ "$failed_measure" -eq 1 ]; then
            # A failed sample is not progress. At the deadline, fail closed.
            if [ "$failed_measure" -eq 1 ] && [ "$now" -ge "$idle_deadline" ]; then
              timed_out=1
              AUTHOR_WATCH_KIND=idle_timeout
              break
            fi
            base_bytes="$sb"
            base_cpu="$sc"
            have_base=1
            failed_measure=0
          else
            sig=""
            if [ "$sb" -gt "$base_bytes" ]; then sig="bytes"; fi
            if [ "$base_cpu" != "null" ] && [ "$sc" != "null" ] && [ "$sc" -gt "$base_cpu" ]; then
              if [ -n "$sig" ]; then sig="bytes+cpu"; else sig="cpu"; fi
            fi
            if [ "$now" -ge "$idle_deadline" ]; then
              if [ -n "$sig" ]; then
                ext_line="dispatch-author: extend: progress seen (${sig}), idle reset"
                printf '%s\n' "$ext_line" >> "$stdout_path"
                # The note itself must not count as the next window's progress.
                base_bytes=$((sb + ${#ext_line} + 1))
                base_cpu="$sc"
                idle_deadline=$((now + idle_s))
              else
                timed_out=1
                AUTHOR_WATCH_KIND=idle_timeout
                break
              fi
            else
              base_bytes="$sb"
              base_cpu="$sc"
            fi
          fi
        fi
        next_sample=$((now + sample_s))
      fi
    elif [ $((now - start)) -ge "$deadline_secs" ]; then
      timed_out=1
      break
    fi
    # With the native watcher, sleep until the next sample or deadline on
    # pidfd+timerfd (no 50ms poll) and take no snapshot: `hold` accounts for
    # the descendants, and `ps -g` reads every process on the host. If `hold`
    # itself is killed, the run is reported as an incomplete tree and hold's
    # session is ended, but not a descendant that had already left it.
    # Without the watcher, keep the 50ms loop and accumulate descendant∪pgid
    # snapshots, so a setsid escapee reparented to init after the worker exits
    # is still remembered.
    if [ -n "$watch_bin" ]; then
      local wake_ms=250 soon=0 delta=0
      if [ "$idle_watch" -eq 1 ]; then
        soon="$next_sample"
        [ "$idle_deadline" -lt "$soon" ] && soon="$idle_deadline"
        [ "$hard_deadline" -lt "$soon" ] && soon="$hard_deadline"
        delta=$((soon - now))
      else
        delta=$((deadline_secs - (now - start)))
      fi
      [ "$delta" -lt 0 ] && delta=0
      wake_ms=$((delta * 1000))
      [ "$wake_ms" -lt 1 ] && wake_ms=1
      local wr=0
      codex_transport_wait_event "$worker_pid" "$wake_ms" || wr=$?
      if [ "$wr" -eq 0 ]; then
        break
      fi
      if [ "$wr" -ne 1 ]; then
        # Watcher error: the original timed wait, never an immediate retry-spin.
        sleep "$(awk -v m="$wake_ms" 'BEGIN { printf "%.3f", (m < 1 ? 1 : m) / 1000 }')"
      fi
    else
      if [ $((poll_i % 5)) -eq 0 ]; then
        seen_set="$(codex_transport_merge_pidsets "$seen_set" \
          "$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")")"
      fi
      poll_i=$((poll_i + 1))
      sleep 0.05
    fi
  done

  if [ "$timed_out" -eq 1 ]; then
    # Terminal BEFORE signalling — deadline is not author time.
    # Caller-scope global (consumed by sourcing scripts/dispatch-author.sh).
    # shellcheck disable=SC2034
    CODEX_DEADLINE_HIT=1
    # Deadline path unchanged: post-wait liveness uses a fresh snapshot only
    # (no seen-set / fd-holder extension — those are normal-exit path only).
    codex_transport_reap_tree "$pgid" 10 "$worker_pid" || CODEX_INCOMPLETE_TREE=1
    wait "$worker_pid" 2>/dev/null || true
    [ -z "$tree_report" ] || rm -f -- "$tree_report"
    # Canonical deadline status for consumers (matches GNU timeout).
    RUNNER_EXIT=124
    # Final survivor check after wait (descendants ∪ pgid, including setsid escapees).
    pidset="$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")"
    if codex_transport_pidset_has_live "$pidset" || codex_transport_pgid_has_live "$pgid"; then
      CODEX_INCOMPLETE_TREE=1
      codex_transport_kill_tree "$pgid" KILL
      codex_transport_kill_pidset KILL "$pidset"
    fi
    return 0
  fi

  wait "$worker_pid" 2>/dev/null
  # Caller-scope global (consumed by sourcing scripts/dispatch-author.sh).
  # shellcheck disable=SC2034
  RUNNER_EXIT=$?

  if [ -n "$tree_report" ]; then
    local tree_state=""
    tree_state="$(codex_transport_read_tree_report "$tree_report")"
    rm -f -- "$tree_report"
    # No report means `hold` was killed: containment is unproven.
    case "$tree_state" in
      clean) ;;
      missing) CODEX_INCOMPLETE_TREE=1 ;;
      # shellcheck disable=SC2034
      *) CODEX_INCOMPLETE_TREE=1; seen_set="$(printf '%s\n' "$tree_state" | tail -n +2)" ;;
    esac
  fi

  # Normal-exit incomplete-tree detection (two complementary sources):
  #   1) supervision-time seen-set ∪ post-wait snapshot ∪ pgid (FAST path —
  #      must run before any expensive walk so a short-lived late writer in the
  #      original group cannot finish and vanish before we classify)
  #   2) post-exit fd-holder scan (SLOW; only when the fast path looks clean —
  #      catches setsid orphans reparented to init that still hold private fds)
  # Residual honesty: a descendant that never appeared in any live snapshot AND
  # holds none of the private capture fds remains out of detection reach.
  pidset="$(codex_transport_merge_pidsets \
    "$(codex_transport_snapshot_tree_pids "$worker_pid" "$pgid")" \
    "$seen_set")"
  holders=""
  if ! codex_transport_pidset_has_live "$pidset" \
    && ! codex_transport_pgid_has_live "$pgid"; then
    holders="$(codex_transport_scan_fd_holders \
      "$stdout_path" "$stderr_path" "$sidecar_path" "$_run_bashpid")"
    pidset="$(codex_transport_merge_pidsets "$pidset" "$holders")"
  fi
  seed="$(codex_transport_merge_pidsets "$seen_set" "$holders")"
  if codex_transport_pidset_has_live "$pidset" || codex_transport_pgid_has_live "$pgid"; then
    # Caller-scope global (consumed by sourcing scripts/dispatch-author.sh).
    # shellcheck disable=SC2034
    CODEX_INCOMPLETE_TREE=1
    # TERM→KILL within the existing 10s budget; seed keeps reparented holders
    # addressable after the PPID walk goes blind.
    codex_transport_reap_tree "$pgid" 10 "$worker_pid" "$seed" || true
  fi

  # Cgroup empty-procs verification (D3). Only claim contained=1 when the scope
  # is empty/gone; fallback hosts leave CODEX_CONTAINED=0 and never claim cgroup.
  if [ "$CODEX_CONTAINMENT" = "cgroup" ] && [ -n "$CODEX_CGROUP_UNIT" ]; then
    if [ "$CODEX_INCOMPLETE_TREE" -eq 0 ] && codex_transport_cgroup_empty "$CODEX_CGROUP_UNIT"; then
      CODEX_CONTAINED=1
    else
      CODEX_CONTAINED=0
      # Attempt to stop the scope unit so leftovers are reaped.
      systemctl --user stop "$CODEX_CGROUP_UNIT" >/dev/null 2>&1 || true
      if ! codex_transport_cgroup_empty "$CODEX_CGROUP_UNIT"; then
        CODEX_INCOMPLETE_TREE=1
      fi
    fi
  else
    # Honest provenance: non-cgroup paths never claim cgroup containment.
    CODEX_CONTAINED=0
  fi
  # The counting shell (scope_memory_wrap_prepare) is done with its file by now.
  if [ -n "$_oom_countfile" ]; then
    scope_memory_read_oom_kills "${CODEX_CGROUP_UNIT:-none}" "$_oom_countfile"
    CODEX_OOM_KILLS="$WORKER_OOM_KILLS"
  fi
  [ -n "$_oom_countfile" ] && rm -f "$_oom_countfile" || true
  return 0
}

# True when stderr has a complete INITIAL chrome frame anchored at start.
# Codex 0.145.0 may emit exactly one benign "Reading prompt from stdin..."
# line before its version banner; codex 0.177 renames it to "Reading
# additional input from stdin...". Both are the same prompt-source line.
# (ISO-8601 UTC timestamp, level, text) before the banner and between the
# prompt-source line and the banner. No other pre-banner content is accepted.
# The prompt-source path requires an OpenAI Codex semver banner, optionally
# followed by a space and trailing text. The next line must be opening
# "--------", then body to the next "--------".
# Delimiter blocks after the initial frame are ignored.
codex_transport_has_chrome_frame() {
  local stderr_path="$1"
  [ -r "$stderr_path" ] || return 1
  node -e '
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1]);
const lines = raw.toString("binary").split("\n");
const strip = (s) => s.replace(/\r$/, "");
const isTrace = (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z[ \t]+(?:TRACE|DEBUG|INFO|WARN|ERROR)[ \t]+\S/.test(s);
let i = 0;
while (i < lines.length && strip(lines[i]) === "") i++;
if (i >= lines.length) process.exit(1);
// codex 0.174 prints a WARNING block (approval) before the banner: a
// "WARNING:" line plus its "- " or indented continuation lines.
const skipPre = () => {
  for (;;) {
    while (i < lines.length && isTrace(strip(lines[i]))) i++;
    if (i < lines.length && /^WARNING:/.test(strip(lines[i]))) {
      i++;
      while (i < lines.length && /^(?:- |[ \t]+\S)/.test(strip(lines[i]))) i++;
      continue;
    }
    return;
  }
};
skipPre();
if (i >= lines.length) process.exit(1);
let hasPromptSourceLine = false;
if (strip(lines[i]) === "Reading prompt from stdin..." ||
    strip(lines[i]) === "Reading additional input from stdin...") {
  hasPromptSourceLine = true;
  i += 1;
  skipPre();
  if (i >= lines.length) process.exit(1);
}
const banner = strip(lines[i]);
if (hasPromptSourceLine &&
    !/^OpenAI Codex v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?(?: .+)?$/.test(banner)) {
  process.exit(1);
}
if (banner === "--------") process.exit(1);
i += 1;
if (i >= lines.length || strip(lines[i]) !== "--------") process.exit(1);
i += 1;
for (; i < lines.length; i++) {
  if (strip(lines[i]) === "--------") process.exit(0);
}
process.exit(1);
' "$stderr_path" 2>/dev/null
}

# Exact witness: stdout == sidecar OR stdout == sidecar + single trailing LF.
# No other normalization. Sidecar must be non-empty. Empty stdout fails.
codex_transport_verify_witness() {
  local stdout_path="$1"
  local sidecar_path="$2"
  [ -f "$stdout_path" ] && [ -f "$sidecar_path" ] || return 1
  node -e '
const fs = require("fs");
const stdout = fs.readFileSync(process.argv[1]);
const sidecar = fs.readFileSync(process.argv[2]);
if (sidecar.length === 0) process.exit(1);
const marker = Buffer.from("dispatch-author: extend:");
let left = stdout;
if (stdout.includes(marker)) {
  const re = /^dispatch-author: extend: progress seen \([^)\r\n]*\), idle reset\r?$/;
  const parts = [];
  let start = 0;
  for (let i = 0; i <= stdout.length; i++) {
    if (i === stdout.length || stdout[i] === 0x0a) {
      const line = stdout.subarray(start, i);
      if (!re.test(line.toString("utf8"))) {
        if (parts.length) parts.push(Buffer.from("\n"));
        parts.push(line);
      }
      start = i + 1;
    }
  }
  left = Buffer.concat(parts);
}
if (Buffer.compare(left, sidecar) === 0) process.exit(0);
const withLf = Buffer.concat([sidecar, Buffer.from([0x0a])]);
if (Buffer.compare(left, withLf) === 0) process.exit(0);
process.exit(1);
' "$stdout_path" "$sidecar_path" 2>/dev/null
}

# Extract exactly one canonical session id from the INITIAL chrome frame only.
# Frame anchoring matches codex_transport_has_chrome_frame, including its
# prompt-source line, pre-banner tracing lines, and optional banner trailer.
# Delimiter blocks after the anchored frame never supply or override a session id.
# Prints the UUID on success; exits nonzero on any ambiguity/malformed/missing.
codex_transport_extract_session_id() {
  local stderr_path="$1"
  [ -r "$stderr_path" ] || return 1
  node -e '
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1]);
const lines = raw.toString("binary").split("\n");
const strip = (s) => s.replace(/\r$/, "");
const isTrace = (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z[ \t]+(?:TRACE|DEBUG|INFO|WARN|ERROR)[ \t]+\S/.test(s);
let i = 0;
while (i < lines.length && strip(lines[i]) === "") i++;
if (i >= lines.length) process.exit(1);
// Same pre-banner allowances as codex_transport_has_chrome_frame: Rust
// tracing lines and a codex 0.174+ approval WARNING block, before or after
// the prompt-source line.
const skipPre = () => {
  for (;;) {
    while (i < lines.length && isTrace(strip(lines[i]))) i++;
    if (i < lines.length && /^WARNING:/.test(strip(lines[i]))) {
      i++;
      while (i < lines.length && /^(?:- |[ \t]+\S)/.test(strip(lines[i]))) i++;
      continue;
    }
    return;
  }
};
skipPre();
if (i >= lines.length) process.exit(1);
let hasPromptSourceLine = false;
if (strip(lines[i]) === "Reading prompt from stdin..." ||
    strip(lines[i]) === "Reading additional input from stdin...") {
  hasPromptSourceLine = true;
  i += 1;
  skipPre();
  if (i >= lines.length) process.exit(1);
}
const banner = strip(lines[i]);
if (hasPromptSourceLine &&
    !/^OpenAI Codex v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?(?: .+)?$/.test(banner)) {
  process.exit(1);
}
if (banner === "--------") process.exit(1);
i += 1;
if (i >= lines.length || strip(lines[i]) !== "--------") process.exit(1);
i += 1;
const frame = [];
let closed = false;
for (; i < lines.length; i++) {
  const t = strip(lines[i]);
  if (t === "--------") { closed = true; break; }
  frame.push(t);
}
if (!closed) process.exit(1);
const re = /^session id: ([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const matches = [];
for (const line of frame) {
  const m = re.exec(line);
  if (m) matches.push(m[1]);
}
if (matches.length !== 1) process.exit(1);
process.stdout.write(matches[0]);
' "$stderr_path" 2>/dev/null
}
