# hooks/tests/lib/sealed-fixture.sh — shared fixture for the local-dispatch suites that
# must run through the sealed exam sandbox (Fleet-Task 01MA7A9WVFYTBD6ZWYFHF02945).
#
# Since 2026-12-23 a local dispatch (--runner local, or cc-shim on a listed local
# endpoint) is forced into the sealed exam sandbox: --sandbox bwrap, no whole-root
# bind, networkless key proxy, engine staged at /opt/exam-bin/claude
# (scripts/dispatch-hetero.sh, ccshim_exam_seal_setup). The old per-suite fixtures —
# a drop-flags bwrap stub plus a fake claude that assumes the host root is visible
# as-is — no longer match that shape, so every sealed case died in preflight.
#
# Source this file BEFORE lib.sh / dispatch-hetero-prelude.sh (it repins TMPDIR before
# the test tree allocates TEST_TMP), then call `sealed_fixture_install <bin-dir>` once
# the test's own bin dir exists. The fake bwrap lands in that dir, so the suites'
# existing PATH="$TEST_TMP/bin:$PATH" picks it up without per-case edits.
#
# What the fake bwrap emulates — and what it deliberately does not:
#   * It parses the REAL sealed argv (binds, symlinks, --dir, --setenv, --chdir and the
#     engine command after --), maps every sandbox-internal path back to its host
#     source (longest match first: /opt/exam-bin/claude -> $SANDBOX_TMP/staged/claude,
#     /run/examkey/proxy.sock -> the key-proxy socket, /sandbox/home -> the exam home),
#     builds a shim tree so the sealed PATH (/opt/exam-bin:/opt/node/bin:...) resolves
#     on the host, applies the --setenv overrides, and execs the engine command.
#   * It does NOT emulate --clearenv: the ambient test env (stub sentinel files,
#     endpoint vars) stays visible, with --setenv applied on top. Isolation itself is
#     proven — where a real bwrap can start — by
#     dispatch-hetero-local-sealed-default.test.sh; these suites prove usage
#     accounting, credential flow and lane identity through the sealed SHAPE (staged
#     engine, key proxy, exam env file), not the isolation.
#   * Bridge lifecycle is per-run: the worker stub records the bridge PID of its
#     own run (sealed-fixture-reap-own-bridge: the bridge is a child of the
#     worker this bwrap execs) and ends exactly that one. This bwrap never
#     searches the host for processes by name — a fixture must not touch
#     processes outside the run it launched.
#   * The bridge itself is the fixture's own fake (bin/exam-key-proxy.js, a
#     node placeholder): the bwrap swaps it for the staged real bridge in the
#     worker script and neutralizes the sealed port probe, so the playback
#     binds NO host port — host 41999 stays free for whatever else runs there
#     and two concurrent fixtures cannot collide. The worker-facing loopback
#     URL (http://127.0.0.1:41999, written into the endpoint env file before
#     the bwrap runs) and the pid record are unchanged.
#   * Unrecognized bwrap flags fail loudly (exit 2), never silently ignored: a sealed
#     argv this fixture cannot parse must go red, not pass by accident.
#
# Negative control (evidence-discipline §58): SEALED_FIXTURE_NO_MAP=1 in the
# installing shell strips the path mapping; every sealed case must then go red.
# The worker is launched through `env -i`, so the knob is baked into the generated
# bwrap as a marker file at install time, not read from the worker's environment.
#
# Env the fixture pins (each only when this host needs it):
#   WORKER_MOUNT_FORCE_MODE=no_root     user namespaces are blocked here; the
#                                       mount-isolation probe must not fail closed
#                                       (same override as
#                                       dispatch-hetero-local-default.test.sh)
#   TMPDIR                              absolute, writable, outside every repo working
#                                       tree (the bwrap worktree relocation refuses a
#                                       worktree nested in a repo, and runtime-paths
#                                       refuses foreign-owned ancestors)
#   AUTOPILOT_LOCAL_SANDBOX_PARENT      only when the product's own candidate chain
#                                       (XDG_RUNTIME_DIR/TMPDIR -> /tmp -> /var/tmp)
#                                       finds no usable base
#   OPENCODE_SEAL_TMP_ROOT +            only when /tmp is unwritable: the key-proxy
#   AUTOPILOT_TEST_ALLOW_HETERO_SEAMS   state and socket roots move under /dev/shm
#                                       through the product's own test seam
#
# The three overrides above are chosen by THIS fixture: any inherited value is
# cleared at source time (section 1b) so a caller's environment — an exported
# AUTOPILOT_LOCAL_SANDBOX_PARENT=/dev/null, say — cannot pin the sandbox
# worktree relocation or the seal state root to a path nobody validated here.

# ── 1. temp roots ─────────────────────────────────────────────────────────────
_sealed_fixture_tmp_ok() { # <dir>: absolute, writable, outside every repo working tree
  local d="$1"
  case "$d" in /*) ;; *) return 1 ;; esac
  [ -d "$d" ] && [ -w "$d" ] || return 1
  d="$(realpath -m -- "$d" 2>/dev/null)" || return 1
  while :; do
    [ -e "$d/.git" ] && return 1
    [ "$d" = "/" ] && return 0
    d="$(dirname -- "$d")"
  done
}

if ! _sealed_fixture_tmp_ok "${TMPDIR:-/tmp}"; then
  _sealed_fixture_root="/dev/shm/autopilot-sealed-$(id -u 2>/dev/null || printf x)"
  mkdir -m 0700 -p "$_sealed_fixture_root/tmp" 2>/dev/null || true
  if _sealed_fixture_tmp_ok "$_sealed_fixture_root/tmp"; then
    export TMPDIR="$_sealed_fixture_root/tmp"
  fi
  unset _sealed_fixture_root
fi
unset -f _sealed_fixture_tmp_ok

# ── 1b. drop inherited sandbox / seal-root overrides ──────────────────────────
# Sections 2 and 3 below choose AUTOPILOT_LOCAL_SANDBOX_PARENT and
# OPENCODE_SEAL_TMP_ROOT (+ its seam flag) with their own candidate chains and
# judges. An inherited value would take over at the [ -z ] guards and pin the
# product's sandbox worktree relocation — or the key-proxy state root — to a
# path this fixture never validated (an exported /dev/null included), so clear
# the pair first and let the fixture set what this host needs.
unset AUTOPILOT_LOCAL_SANDBOX_PARENT OPENCODE_SEAL_TMP_ROOT AUTOPILOT_TEST_ALLOW_HETERO_SEAMS 2>/dev/null || true

# ── 2. worktree parent for the bwrap relocation ───────────────────────────────
# Under --sandbox bwrap the rail moves the worktree out of every repo via
# scripts/lib/local-sandbox-parent.js. Its default chain is
# ${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}} -> /tmp -> /var/tmp; when none of those can
# qualify on this host, pin the first candidate that can (the product's own tool
# judges, so the fixture never loosens a rule).
if [ -z "${AUTOPILOT_LOCAL_SANDBOX_PARENT:-}" ]; then
  # The lib lives at <repo>/hooks/tests/lib/sealed-fixture.sh: the repo root is
  # THREE levels up from this file's directory, or the judge script below is
  # never found and the pin silently no-ops (review round 2, item 6).
  _sealed_fixture_repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
  if ! node "$_sealed_fixture_repo/scripts/lib/local-sandbox-parent.js" \
       "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}" >/dev/null 2>&1; then
    for _sealed_fixture_c in "${TMPDIR:-}" "${HOME:-}" /var/tmp /tmp; do
      [ -n "$_sealed_fixture_c" ] || continue
      _sealed_fixture_p="$(node "$_sealed_fixture_repo/scripts/lib/local-sandbox-parent.js" \
        "$_sealed_fixture_c" 2>/dev/null)" \
        && { export AUTOPILOT_LOCAL_SANDBOX_PARENT="$_sealed_fixture_p"; break; }
    done
  fi
  unset _sealed_fixture_repo _sealed_fixture_c _sealed_fixture_p
fi

# ── 3. sealed scratch roots when /tmp is unusable ─────────────────────────────
# ccshim_exam_seal_setup keeps the key-proxy state and socket under /tmp unless the
# test seam (AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 + OPENCODE_SEAL_TMP_ROOT) relocates
# it. Honor the seam exactly like dispatch-hetero-local-sealed-default.test.sh does.
if [ -z "${OPENCODE_SEAL_TMP_ROOT:-}" ]; then
  _sealed_fixture_probe="$(mktemp -d /tmp/sealed-fixture-probe-XXXXXX 2>/dev/null)" && {
    rmdir -- "$_sealed_fixture_probe" 2>/dev/null
  } || {
    _sealed_fixture_root="/dev/shm/autopilot-sealed-$(id -u 2>/dev/null || printf x)"
    mkdir -m 0700 -p "$_sealed_fixture_root" 2>/dev/null || true
    if [ -d "$_sealed_fixture_root" ] && [ -w "$_sealed_fixture_root" ] \
       && [ "${#_sealed_fixture_root}" -le 75 ]; then
      export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
      export OPENCODE_SEAL_TMP_ROOT="$_sealed_fixture_root"
    fi
  }
  unset _sealed_fixture_probe _sealed_fixture_root
fi

# ── 4. mount isolation: deterministic no_root (test seam, see header) ────────
export WORKER_MOUNT_FORCE_MODE=no_root

# ── 5. the fake bwrap ─────────────────────────────────────────────────────────
sealed_fixture_install() { # <bin-dir>: write the fake bwrap there
  local bin_dir="$1"
  [ -n "$bin_dir" ] || return 1
  mkdir -p "$bin_dir" || return 1
  # Physical path from here on: the generated bwrap records its own dir with
  # `pwd -P` too, so the end-of-suite leak check can compare the two directly
  # without a second symlink-resolution pass.
  bin_dir="$(cd -- "$bin_dir" && pwd -P)" || return 1
  # The shim tree the fake bwrap builds at worker time lands directly in the bin
  # dir (inside the suite's own TEST_TMP, which lib.sh allocated before install),
  # so the existing test temp cleanup reaps it and nothing here ever deletes
  # recursively (review round 2, item 5). The bwrap cannot take that root from
  # the environment: the worker is launched through `env -i`, so a fixture
  # variable is gone by the time the bwrap runs — it mktemps next to itself
  # instead. The bwrap appends every shim dir it creates to a record log in that
  # same bin dir, and the end-of-suite leak check (sealed_fixture_shim_leak_check)
  # judges exactly that record — never a scan of the shared /tmp or /dev/shm,
  # so another suite's concurrently created dirs can neither trip nor mask the
  # guard. Truncate here so a re-install starts a fresh record.
  SEALED_FIXTURE_BIN="$bin_dir"
  export SEALED_FIXTURE_BIN
  SEALED_FIXTURE_SHIM_LOG="$bin_dir/.sealed-fixture-shim-dirs"
  export SEALED_FIXTURE_SHIM_LOG
  : > "$SEALED_FIXTURE_SHIM_LOG"
  # The worker stub records the bridge PID of its own run here and ends exactly
  # that one; the suites assert on it (review round 2, item 4).
  SEALED_FIXTURE_BRIDGE_PIDS="$bin_dir/.sealed-fixture-bridge-pids"
  export SEALED_FIXTURE_BRIDGE_PIDS
  : > "$SEALED_FIXTURE_BRIDGE_PIDS"
  cat > "$bin_dir/sealed-fixture-reap-own-bridge" <<'EOS'
#!/usr/bin/env bash
# Generated by hooks/tests/lib/sealed-fixture.sh. Record and end ONLY the
# exam-key-proxy bridge belonging to THIS worker run: the worker bash execs the
# engine (same PID), so the bridge it started in the background is a child of
# this process — the caller's parent. Never a host-wide name search.
# $1 = the bridge-pid record file (absolute; the worker env is env -i'd, so no
# fixture variable can carry it — the caller's trap bakes it in).
log="${1:-}"
for _p in $(pgrep -P "$PPID" 2>/dev/null); do
  case "$(tr '\0' ' ' < "/proc/$_p/cmdline" 2>/dev/null)" in
    *"exam-key-proxy.js bridge"*)
      [ -n "$log" ] && printf '%s\n' "$_p" >> "$log"
      kill "$_p" 2>/dev/null || true ;;
  esac
done
exit 0
EOS
  chmod +x "$bin_dir/sealed-fixture-reap-own-bridge" || return 1
  # The fixture's own fake bridge (review round: port-free playback). The sealed
  # worker script starts the REAL staged bridge and probes host port 41999; played
  # back verbatim through this bwrap, that occupies a fixed host port — colliding
  # with whatever else listens on 41999 and with a second concurrently running
  # fixture. The bwrap below swaps this script in for the staged bridge (keeping
  # the `node` invocation) and neutralizes the port probe; the cmdline keeps the
  # "exam-key-proxy.js bridge" marker so sealed-fixture-reap-own-bridge records
  # and ends it exactly like the real one, and the argv shape (--socket/--port,
  # ignored here) is unchanged. The .js name mirrors the staged bridge's basename,
  # which is what the worker script invokes. Node, not bash: the reaper's kill
  # must take effect at once (a bash wait would run the TERM trap only after the
  # current sleep completes, and the suites check the recorded pid is gone).
  cat > "$bin_dir/exam-key-proxy.js" <<'EOS'
#!/usr/bin/env node
// Fake exam-key-proxy bridge — generated by hooks/tests/lib/sealed-fixture.sh.
// Stands in for the staged real bridge inside the sealed worker script: binds NO
// host port and ignores the --socket/--port arguments. The held timeout bounds
// the life at 5 minutes; the per-run reaper normally ends this process right
// after the worker finishes (default SIGTERM disposition exits at once).
setTimeout(() => process.exit(0), 300000);
EOS
  chmod +x "$bin_dir/exam-key-proxy.js" || return 1
  cat > "$bin_dir/bwrap" <<'EOS'
#!/usr/bin/env bash
# Fake bwrap for the sealed exam argv — generated by hooks/tests/lib/sealed-fixture.sh.
# Parses the real SANDBOX_ARGV, maps sandbox-internal paths back to their host sources,
# and execs the engine command. See the fixture header for the contract.
set -u
# The NO_MAP knob is baked at install time as a marker file next to this script: the
# worker is launched through `env -i` (dispatch-hetero.sh worker launch), so the test
# runner's environment cannot reach this script — only the file can.
_bwrap_self_dir="$(cd -- "$(dirname -- "$0")" && pwd -P)"
if [ -f "$_bwrap_self_dir/.sealed-fixture-no-map" ]; then
  SEALED_FIXTURE_NO_MAP=1
else
  SEALED_FIXTURE_NO_MAP="${SEALED_FIXTURE_NO_MAP:-0}"
fi
SHIM=""

M_DST=(); M_SRC=(); M_KIND=()   # kind: bind | dir | link
S_K=(); S_V=()                  # --setenv pairs
CHDIR=""
CMD=()

in_cmd=0
args=("$@")
n=${#args[@]}
i=0
while [ "$i" -lt "$n" ]; do
  a="${args[$i]}"
  if [ "$in_cmd" = 1 ]; then CMD+=("$a"); i=$((i + 1)); continue; fi
  case "$a" in
    --) in_cmd=1 ;;
    --ro-bind|--bind|--ro-bind-try|--dev-bind|--dev-bind-try)
      i=$((i + 1)); s="${args[$i]:-}"
      i=$((i + 1)); d="${args[$i]:-}"
      if [ -z "$s" ] || [ -z "$d" ]; then echo "sealed-fixture bwrap: $a needs two args" >&2; exit 2; fi
      M_DST+=("$d"); M_SRC+=("$s"); M_KIND+=(bind) ;;
    --dir)
      i=$((i + 1)); d="${args[$i]:-}"
      [ -n "$d" ] && { M_DST+=("$d"); M_SRC+=("$d"); M_KIND+=(dir); } ;;
    --symlink)
      i=$((i + 1)); t="${args[$i]:-}"
      i=$((i + 1)); d="${args[$i]:-}"
      if [ -z "$t" ] || [ -z "$d" ]; then echo "sealed-fixture bwrap: --symlink needs two args" >&2; exit 2; fi
      M_DST+=("$d"); M_SRC+=("$t"); M_KIND+=(link) ;;
    --setenv)
      i=$((i + 1)); k="${args[$i]:-}"
      i=$((i + 1)); v="${args[$i]:-}"
      if [ -z "$k" ]; then echo "sealed-fixture bwrap: --setenv needs two args" >&2; exit 2; fi
      S_K+=("$k"); S_V+=("$v") ;;
    --chdir) i=$((i + 1)); CHDIR="${args[$i]:-}" ;;
    --proc|--dev|--tmpfs) i=$((i + 1)) ;;
    --remount-ro) i=$((i + 1)) ;;
    --unsetenv)
      i=$((i + 1)); k="${args[$i]:-}"
      if [ -z "$k" ]; then echo "sealed-fixture bwrap: --unsetenv needs one arg" >&2; exit 2; fi
      unset "$k" ;;
    --die-with-parent|--new-session|--unshare-pid|--unshare-ipc|--unshare-uts|--unshare-net|--clearenv) ;;
    *)
      # Real bwrap treats the first non-option as the command (no "--" required),
      # e.g. `bwrap --ro-bind / / --dev /dev --proc /proc true`.
      case "$a" in
        -*)
          printf 'sealed-fixture bwrap: unrecognized flag: %s\n' "$a" >&2
          exit 2 ;;
        *)
          in_cmd=1
          CMD+=("$a") ;;
      esac ;;
  esac
  i=$((i + 1))
done

apply_map() { printf '%s' "$1"; }  # replaced below when mapping is on
apply_map_in_text() { apply_map "$1"; }  # replaced below when mapping is on
# Byte-preserving variant for engine argv tokens: command substitution around apply_map
# strips trailing newlines (`tok="$(apply_map "$tok")"`), which silently truncated a
# role.md value carried as `--system-prompt` (role-kit.sh preserves the exact bytes with
# its `printf x` trick; the fake bwrap must not re-trim them). Writes the mapped string
# into the variable named by $2 via printf -v — no $() in the path, both map modes.
# _apply_map_scan exists only in the mapped branch below; this runs after it is defined.
apply_map_ref() { # <src-string> <dst-var-name> [quote-mode]
  if [ "$SEALED_FIXTURE_NO_MAP" != "1" ]; then
    _apply_map_scan "$1" "${3:-0}"
    printf -v "$2" '%s' "$_AM_OUT"
  else
    printf -v "$2" '%s' "$1"
  fi
}
if [ "$SEALED_FIXTURE_NO_MAP" != "1" ]; then
  # The shim tree lives next to this script: _bwrap_self_dir is the installing
  # suite's bin dir inside its TEST_TMP, so the existing test temp cleanup reaps
  # it. No environment variable carries the root — the worker is launched through
  # `env -i` — and an unusable location must fail loudly, never skip the shim
  # silently.
  SHIM="$(mktemp -d "$_bwrap_self_dir/sealed-fixture-shim-XXXXXX" 2>/dev/null)" || SHIM=""
  [ -n "$SHIM" ] || { printf 'sealed-fixture bwrap: cannot create the shim dir under %s\n' "$_bwrap_self_dir" >&2; exit 2; }
  # Record the shim dir in this bin dir's log at creation time; an
  # unrecordable shim dir is a hard error, never a silent skip — the
  # end-of-suite leak check (sealed_fixture_shim_leak_check) judges exactly
  # this record, so a missed entry would turn that guard green by accident.
  printf '%s\n' "$SHIM" >> "$_bwrap_self_dir/.sealed-fixture-shim-dirs" || {
    printf 'sealed-fixture bwrap: cannot record the shim dir in %s/.sealed-fixture-shim-dirs\n' "$_bwrap_self_dir" >&2
    exit 2
  }
  for idx in ${!M_DST[@]}; do
    d="${M_DST[$idx]}"; s="${M_SRC[$idx]}"; k="${M_KIND[$idx]}"
    [ "$d" != "$s" ] || continue   # identity bind: the host already matches
    case "$k" in
      dir)  mkdir -p "$SHIM$d" 2>/dev/null || true ;;
      link) mkdir -p "$SHIM$(dirname -- "$d")" 2>/dev/null || true; ln -s -- "$s" "$SHIM$d" 2>/dev/null || true ;;
      bind) mkdir -p "$SHIM$(dirname -- "$d")" 2>/dev/null || true
            [ -e "$SHIM$d" ] || ln -s -- "$s" "$SHIM$d" 2>/dev/null || true ;;
    esac
  done
  # Bind-only map, longest dst first, for substring translation (a dst that is a
  # prefix of another must be applied after it, e.g. /opt/node after /opt/node/bin).
  SORTED=()
  while IFS= read -r idx; do SORTED+=("$idx"); done < <(
    for idx in ${!M_DST[@]}; do
      [ "${M_KIND[$idx]}" = bind ] || continue
      printf '%s %s\n' "${#M_DST[$idx]}" "$idx"
    done | sort -rn | awk '{print $2}'
  )
  # Protected sequential substitution: each bind dst is first swapped for a sentinel
  # byte sequence no path can contain, and only afterwards are the sentinels resolved
  # to their host sources. A plain sequential replace is not enough for the sealed
  # argv's overlapping binds: the exam home dst /sandbox/home is a PREFIX of a worktree
  # bound at its own path under it (--bind "$WT" "$WT", the daily local-sandbox-parent
  # pin under /sandbox/home), so the shorter rule re-mapped the prefix the longer rule
  # had already consumed and the sealed chdir pointed under the fake exam home — the
  # worker's edit missed the worktree and every run judged no_op. Longest-first order
  # plus sentinel protection yields the documented longest-match-at-each-position
  # semantics: once a longer dst matched, no shorter dst can rewrite inside it.
  _apply_map_scan() { # <string> <quote-mode 1|0>
    local s="$1" quote="$2" idx rep sent pat k
    local -a _ap_reps=()
    for idx in ${SORTED[@]+"${SORTED[@]}"}; do
      rep="${M_SRC[$idx]}"
      # Quote mode (apply_map_in_text): a `bash -c` script embeds sandbox paths in
      # SHELL TEXT — a host source with spaces must stay one shell word there
      # (a TEST_TMP with spaces is enough), while argv elements and colon-lists
      # keep the raw form (apply_map) and must not grow quote characters.
      if [ "$quote" = 1 ]; then
        case "$rep" in *[[:space:]]*) rep="'$rep'" ;; esac
      fi
      sent="$(printf '\001%d\002' "${#_ap_reps[@]}")"
      s="${s//"${M_DST[$idx]}"/$sent}"
      _ap_reps+=("$rep")
    done
    for k in "${!_ap_reps[@]}"; do
      rep="${_ap_reps[$k]}"
      pat="$(printf '\001%d\002' "$k")"
      s="${s//"$pat"/$rep}"
    done
    _AM_OUT="$s"
  }
  apply_map() { _apply_map_scan "$1" 0; printf '%s' "$_AM_OUT"; }
  apply_map_in_text() { _apply_map_scan "$1" 1; printf '%s' "$_AM_OUT"; }
  # Byte-preserving variant for engine argv tokens: command substitution around apply_map
  # strips trailing newlines (`tok="$(apply_map "$tok")"`), which silently truncated a
  # role.md value carried as `--system-prompt` (role-kit.sh preserves the exact bytes with
  # its `printf x` trick; the fake bwrap must not re-trim them). Writes the mapped string
  # into the variable named by $2 via printf -v — no $() in the path, both map modes.
  apply_map_ref() { # <src-string> <dst-var-name> [quote-mode]
    if [ "$SEALED_FIXTURE_NO_MAP" != "1" ]; then
      _apply_map_scan "$1" "${3:-0}"
      printf -v "$2" '%s' "$_AM_OUT"
    else
      printf -v "$2" '%s' "$1"
    fi
  }
fi

for idx in ${!S_K[@]}; do
  export "${S_K[$idx]}=$(apply_map "${S_V[$idx]}")"
done
# PATH entries that exist as shim dirs resolve through the shim (the staged engine,
# the staged node, the npm links); every other entry stays host-side.
if [ -n "$SHIM" ] && [ -n "${PATH:-}" ]; then
  _out=""
  _rest="$PATH:"
  while [ -n "$_rest" ]; do
    _p="${_rest%%:*}"
    _rest="${_rest#*:}"
    [ -n "$_out" ] && _out="$_out:"
    if [ -n "$_p" ] && [ -d "$SHIM$_p" ]; then _out="$_out$SHIM$_p"; else _out="$_out$_p"; fi
  done
  export PATH="$_out"
fi
[ -n "${PATH:-}" ] || export PATH=/usr/bin:/bin

# The bridge lifecycle is per-run: the worker stub reaps the bridge PID it
# recorded for its own run (sealed-fixture-reap-own-bridge). This bwrap never
# searches the whole host for processes by name — a fixture must not touch
# processes outside the run it launched (review round 2, item 4).

if [ "${#CMD[@]}" = 0 ]; then
  echo "sealed-fixture bwrap: no command after --" >&2
  exit 2
fi
[ -z "$CHDIR" ] || cd -- "$(apply_map "$CHDIR")" || exit 2

# Port-free playback: the sealed worker script (a `bash -c` token) starts the
# staged real bridge and then probes host port 41999. Swap the staged bridge for
# this fixture's fake (same cmdline marker for the per-run reaper, binds no
# port) and neutralize the probe, so the playback never occupies a host port.
# _sf_mapped_bridge is the EXACT bytes the -c token carries after mapping — it
# is computed with the same apply_map_in_text the token went through, so the
# literal substitution below matches in both map modes (NO_MAP included, where
# it is the raw sandbox path).
_sf_fake_bridge="$_bwrap_self_dir/exam-key-proxy.js"
case "$_sf_fake_bridge" in
  *[[:space:]]*) _sf_fake_bridge_q="'$_sf_fake_bridge'" ;;
  *) _sf_fake_bridge_q="$_sf_fake_bridge" ;;
esac
_sf_mapped_bridge="$(apply_map_in_text "/opt/bridge/exam-key-proxy.js")"
# The sealed readiness probe (dispatch-hetero.sh worker snippet), verbatim: a
# TCP connect to 127.0.0.1:41999. With no listener — the fake bridge binds
# nothing — it would loop and exit 2, so the bwrap replaces it with `:`.
_sf_probe='node -e "const n=require(\"net\");const s=n.connect(41999,\"127.0.0.1\",()=>{s.end();process.exit(0)});s.on(\"error\",()=>process.exit(1))"'

translated=()
prev_was_dash_c=0
for tok in "${CMD[@]}"; do
  _sf_was_c=0
  if [ "$prev_was_dash_c" = 1 ]; then
    # The `-c` script carries sandbox paths inside shell text: mapped host
    # sources with spaces must stay single shell words (apply_map_in_text).
    apply_map_ref "$tok" tok 1
    _sf_was_c=1
  else
    # Byte-preserving: argv elements keep their exact bytes (trailing newlines
    # included) — no command substitution in the mapping path.
    apply_map_ref "$tok" tok
  fi
  _sf_before="$tok"
  case "$tok" in
    *exam-key-proxy.js*)
      tok="${tok//"$_sf_mapped_bridge" bridge/"$_sf_fake_bridge_q" bridge}"
      # The `-c` script carried a bridge start line (staged bridge path followed
      # by `bridge`, even with extra whitespace) but the exact substitution did
      # not replace it: fail closed with one reason, never silently run the real
      # bridge.
      if [ "$_sf_was_c" = 1 ]; then
        case "$_sf_before" in
          *"$_sf_mapped_bridge"*bridge*)
            case "$tok" in
              *"$_sf_mapped_bridge"*)
                printf 'sealed-fixture bwrap: bridge start in bash -c was not replaced (expected exact "%s bridge"); refusing to run the real bridge\n' "$_sf_mapped_bridge" >&2
                exit 2 ;;
            esac ;;
        esac
      fi ;;
  esac
  tok="${tok//"$_sf_probe"/: }"
  translated+=("$tok")
  case "$tok" in -c) prev_was_dash_c=1 ;; *) prev_was_dash_c=0 ;; esac
done
exec "${translated[@]}"
EOS
  chmod +x "$bin_dir/bwrap" || return 1
  # Negative-control knob (evidence-discipline §58): SEALED_FIXTURE_NO_MAP=1 in the
  # installing shell bakes "no path mapping" into the generated bwrap via the marker
  # file. The worker launch is `env -i`, so an env var set only for the test run
  # would never reach the bwrap — the marker file is the channel.
  if [ "${SEALED_FIXTURE_NO_MAP:-0}" = "1" ]; then
    : > "$bin_dir/.sealed-fixture-no-map"
  fi
}

# sealed_fixture_cleanup — kept for the suites' EXIT-trap chains. Deliberately
# does NOT delete anything: the shim tree lives inside the suite's own TEST_TMP
# (the bin dir the fake bwrap runs from), which the existing test temp cleanup
# (cleanup_test_tmp) already removes recursively at EXIT. A fixture rm -rf of a
# caller-visible root is the residue and the hazard at once (review round 2,
# item 5).
sealed_fixture_cleanup() {
  return 0
}

# ── 6. shim-dir leak guard ───────────────────────────────────────────────────
# sealed_fixture_shim_leak_check <label> — assert (through lib.sh's fail, so call
# it from the suite body) that the fake bwrap's own record log is non-empty and
# that every recorded shim dir sits directly inside this run's bin dir. The
# bwrap appends each shim dir to the log at creation time and hard-errors when
# the append fails (section 5), so the record is complete for this run alone:
# no scan of the shared /tmp or /dev/shm and no before/after diff, which means
# another test's concurrently created sealed-fixture-shim-* dirs can neither
# trip nor mask the guard — and moving the shim mktemp back outside the bin
# dir (to /tmp, TMPDIR=/tmp included) goes red (evidence-discipline §58).
sealed_fixture_shim_leak_check() { # <label>
  local d parent bad=""
  if [ -z "${SEALED_FIXTURE_BIN:-}" ]; then
    fail "sealed fixture (${1:-leak check}): SEALED_FIXTURE_BIN is unset — sealed_fixture_install never ran"
    return 0
  fi
  if [ ! -s "${SEALED_FIXTURE_SHIM_LOG:-}" ]; then
    fail "sealed fixture (${1:-leak check}): the bwrap's shim record ${SEALED_FIXTURE_SHIM_LOG:-<unset>} is missing or empty — no shim dir was ever created inside $SEALED_FIXTURE_BIN"
    return 0
  fi
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    parent="$(realpath -- "$(dirname -- "$d")" 2>/dev/null)" || parent=""
    [ "$parent" = "$SEALED_FIXTURE_BIN" ] || bad="$bad ${d}:parent=$(dirname -- "$d")"
  done < "$SEALED_FIXTURE_SHIM_LOG"
  [ -z "$bad" ] || fail "sealed fixture (${1:-leak check}): shim dirs whose parent is not this run's bin dir ($SEALED_FIXTURE_BIN):${bad}"
}
