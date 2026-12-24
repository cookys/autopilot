# isolate-entry.sh — process-space isolation entry, shared by every test.
#
# Source this from each test file (or source hooks/tests/lib.sh, which loads
# this file for you):
#   . "$(dirname "$0")/isolate-entry.sh"
#
# Every *.test.sh / *.test.js re-executes itself inside scripts/isolated-run.sh
# BEFORE it creates a temp dir, spawns a child or installs a trap. Signals and
# tmux commands therefore cannot reach the host. A file may opt out with a
# `# isolation-exempt: <reason>` line in its first 40 lines (for the isolation
# tool's own tests only; never for a test that itself signals the host).
# The block is delimited so isolate-self.test.sh can remove it from a copy for
# a signal-free negative control.
# isolation-self-re-exec-begin
__iso_verified=0
__iso_verify_script="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/lib/iso-verified.sh"
if [ -f "$__iso_verify_script" ] && timeout 10 bash "$__iso_verify_script" >/dev/null 2>&1; then
  # Shared verifier (hooks/tests/lib/iso-verified.sh): marker file + token
  # + different PID namespace, not AUTOPILOT_ISOLATED=1 alone.
  __iso_verified=1
else
  # Verification failed, or the verifier is missing (isolate-entry.sh copied
  # away from hooks/tests/lib): either way this process is not verified. Drop
  # the whole iso env so a stale AUTOPILOT_ISOLATED=1 outside isolation
  # cannot skip the re-exec below, matching isolate-self.js.
  unset AUTOPILOT_ISOLATED AUTOPILOT_ISO_MARKER AUTOPILOT_ISO_TOKEN AUTOPILOT_ISO_OUTER_PIDNS
fi
unset __iso_verify_script
# Inside verified isolation only: the inner /tmp is private and disappears
# with the namespace, and nested bwrap is usually blocked, so dispatch-hetero
# tests would otherwise stop at precondition_failed. Set TMPDIR before any
# test temp dir is allocated (line ~292); probe for a nested sandbox only
# when the caller did not set the switch, and only then fail it open to 0.
# Unverified runs touch neither variable.
if [ "${__iso_verified:-0}" -eq 1 ]; then
  # Inner side of the run-marker contract (isolation-fallback.sh and its
  # callers): tell the outer side the isolation started, so a test's own
  # exit 97 is passed through instead of being read as "isolation could not
  # start" and run a second time. Best effort only.
  if [ -n "${AUTOPILOT_ISO_RUN_MARKER:-}" ]; then
    printf 'started\n' > "$AUTOPILOT_ISO_RUN_MARKER" 2>/dev/null || true
  fi
  export TMPDIR=/tmp
fi
if [ "${__iso_verified:-0}" -eq 1 ] && [ -z "${AUTOPILOT_NONCLAUDE_HOME_DENY+set}" ]; then
  if ! timeout 5 bwrap --ro-bind / / --unshare-pid true >/dev/null 2>&1; then
    export AUTOPILOT_NONCLAUDE_HOME_DENY=0
  fi
fi
if [ "$__iso_verified" -ne 1 ] && [ "${#BASH_SOURCE[@]}" -gt 1 ]; then
  __iso_src="${BASH_SOURCE[${#BASH_SOURCE[@]}-1]:-$0}"
  __iso_lib="${BASH_SOURCE[0]}"
  __iso_lib_dir="${__iso_lib%/*}"
  case "$__iso_lib" in */*) ;; *) __iso_lib_dir="." ;; esac
  case "$__iso_lib_dir" in
    /*) ;;
    *) __iso_lib_dir="$PWD/$__iso_lib_dir" ;;
  esac
  case "$__iso_src" in
    /*) ;;
    *) __iso_src="$PWD/$__iso_src" ;;
  esac
  __iso_pwd="$PWD"
  __iso_root="$__iso_pwd"
  if builtin cd -- "$__iso_lib_dir/../.." 2>/dev/null; then
    __iso_root="$PWD"
  fi
  builtin cd -- "$__iso_pwd" 2>/dev/null || true
  __iso_exempt=0
  if [ -f "$__iso_src" ]; then
    __iso_n=0
    while IFS= read -r __iso_line || [ -n "$__iso_line" ]; do
      __iso_n=$((__iso_n + 1))
      if [ "$__iso_n" -gt 40 ]; then break; fi
      if [[ "$__iso_line" =~ ^#[[:space:]]*isolation-exempt:[[:space:]]*[^[:space:]] ]]; then
        __iso_exempt=1
        break
      fi
    done < "$__iso_src"
  fi
  if [ "$__iso_exempt" -eq 0 ] && [ -f "$__iso_src" ]; then
    __iso_runner="${AUTOPILOT_TEST_ISO_RUNNER:-$__iso_root/scripts/isolated-run.sh}"
    __iso_bash="${BASH:-bash}"
    __iso_rc=97
    __iso_run_dir=""
    if [ "${AUTOPILOT_ISO_SELF_REEXEC:-}" != "1" ] && [ -f "$__iso_runner" ]; then
      # Run-marker directory (isolation-fallback.sh contract). It lives under
      # TMPDIR — never the repo root, where a leftover dir turns every test of
      # a copied repo red — and is bound --rw into the namespace, so the same
      # path is visible on both sides. The inner side writes the marker once
      # the isolation is up; the outer side then knows an exit 97 came from
      # the test itself and passes it through — never a re-run.
      __iso_run_dir="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-iso-run-XXXXXX" 2>/dev/null || true)"
      __iso_rw=()
      if [ -n "$__iso_run_dir" ]; then
        __iso_rw=(--rw "$__iso_run_dir")
      fi
      __iso_accounts_env=()
      __iso_accounts_ro=()
      if [ "${AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR:-}" = 1 ]; then
        __iso_accounts_env=("AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR=1" "AUTOPILOT_ACCOUNTS_DIR=${AUTOPILOT_ACCOUNTS_DIR:-}")
        if [ -d "${AUTOPILOT_ACCOUNTS_DIR:-}" ]; then
          __iso_accounts_ro=(--ro "$AUTOPILOT_ACCOUNTS_DIR")
        fi
      fi
      # iso-probe-carry-begin
      # The entry script itself may sit outside the workdir (a probe under
      # $TMPDIR next to the repo). The namespace starts with a private /tmp and
      # empty homes, so the inner run would not see it and die with "No such
      # file". Carry exactly that ONE file in read-only: the runner single-
      # file-binds a regular file with --ro at its real path (the
      # /etc/resolv.conf mechanism). Never the directory holding it — that may
      # be the home. A script in a config directory or with a credential name
      # is refused by the runner as before: the file is simply not added, and
      # $0 and the arguments stay the original ones.
      __iso_ro_src=()
      if [ -f "$__iso_src" ] && [ ! -L "$__iso_src" ]; then
        case "$__iso_src" in
          "$__iso_root"/*) ;;
          *) __iso_ro_src=(--ro "$__iso_src") ;;
        esac
      fi
      # iso-probe-carry-end
      if AUTOPILOT_ISO_SELF_REEXEC=1 \
        AUTOPILOT_ISO_RUN_MARKER="${__iso_run_dir:+$__iso_run_dir/inner-started}" \
        env -u AUTOPILOT_TEST_KEEP_ACCOUNTS_DIR -u AUTOPILOT_ACCOUNTS_DIR "${__iso_accounts_env[@]}" \
        "$__iso_bash" "$__iso_runner" \
        --workdir "$__iso_root" "${__iso_rw[@]}" "${__iso_ro_src[@]}" "${__iso_accounts_ro[@]}" -- "$__iso_bash" "$__iso_src" "$@"; then
        __iso_rc=0
      else
        __iso_rc=$?
      fi
      if [ -n "$__iso_run_dir" ]; then
        if [ "$__iso_rc" -eq 97 ] && [ -f "$__iso_run_dir/inner-started" ]; then
          # The isolation started and the test itself exited 97: pass the
          # code through unchanged — never re-run, never SKIP.
          rm -rf -- "$__iso_run_dir"
          exit "$__iso_rc"
        fi
        rm -rf -- "$__iso_run_dir"
      fi
      if [ "$__iso_rc" -ne 97 ]; then
        exit "$__iso_rc"
      fi
    fi
    # Exit 97 with no run marker: the isolation never started. Inside the
    # engine sandbox (isolation-fallback.sh: pid 1 bwrap, no tmux socket, no
    # session bus) running without the isolation layer is acceptable; on a
    # real host fail closed with 97 — never re-run, never SKIP.
    __iso_fb="$__iso_lib_dir/isolation-fallback.sh"
    if [ ! -f "$__iso_fb" ]; then
      printf 'isolate-entry: isolation unavailable (exit 97) and %s is missing\n' "$__iso_fb" >&2
      printf '隔離起不來，這支測試不在主機上直接跑\n' >&2
      exit 97
    fi
    __iso_fb_ok=0
    if bash "$__iso_fb"; then
      __iso_fb_ok=1
    else
      printf '隔離起不來，這支測試不在主機上直接跑\n' >&2
      exit 97
    fi
    __iso_danger=0
    while IFS= read -r __iso_line || [ -n "$__iso_line" ]; do
      __iso_trim="${__iso_line#"${__iso_line%%[![:space:]]*}"}"
      case "$__iso_trim" in
        ''|'#'*) continue ;;
      esac
      if [[ "$__iso_line" =~ (^|[^[:alnum:]_])(kill|pkill|killall)([^[:alnum:]_]|$) ]] \
        || [[ "$__iso_line" =~ (^|[^[:alnum:]_])tmux([^[:alnum:]_]|$) ]] \
        || [[ "$__iso_line" =~ (process\.kill|\.kill\() ]]; then
        __iso_danger=1
        break
      fi
    done < "$__iso_src"
    if [ "$__iso_danger" -eq 1 ]; then
      __iso_name="${__iso_src##*/}"
      __iso_name="${__iso_name%.test.sh}"
      printf 'SKIP [%s] isolation unavailable (exit 97); process-signal/tmux test not run\n' "$__iso_name"
      exit 0
    fi
    if [ "$__iso_fb_ok" -eq 1 ]; then
      # Diagnostics go to stderr, never stdout: a test sources this entry with
      # stdout open because the re-executed inner run's stdout IS the test's
      # output; anything the entry prints on stdout would be read as data.
      printf 'isolate-entry: isolation unavailable (exit 97); already inside the engine sandbox; running without isolation\n' >&2
    else
      printf 'isolate-entry: isolation unavailable (exit 97); running without isolation\n' >&2
    fi
  fi
  unset __iso_src __iso_lib __iso_lib_dir __iso_pwd __iso_root __iso_exempt \
    __iso_n __iso_line __iso_trim __iso_runner __iso_bash __iso_rc __iso_danger \
    __iso_name __iso_verified __iso_fb __iso_fb_ok __iso_run_dir __iso_rw \
    __iso_accounts_env __iso_accounts_ro __iso_ro_src 2>/dev/null || true
else
  unset __iso_verified 2>/dev/null || true
fi
# isolation-self-re-exec-end
