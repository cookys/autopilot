#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-hetero-sandbox-notmux.test.sh — the bwrap sandbox sees no tmux socket and
# carries no tmux session variables (Fleet-Task 01VWEA6WY1P8HSH38FYJ5222):
#   Part 1 (static, no bwrap): the top-level unset line (with the _AP_HOST_TMUX_TMPDIR save),
#     the SANDBOX_ARGV socket-dir tmpfs rules (default dir masked only when it exists; the
#     saved TMUX_TMPDIR's tmux-<uid> dir masked when it exists) + --unsetenv trio (argv
#     extracted from sandbox_setup), the env-allowlist belt + absence of the trio from
#     WORKER_ENV_ALLOWLIST_BASE, the exec-env -u belts, the nonclaude-home-deny prefix
#     coverage, and the codex plugin mirror identity.
#   Part 2 (behavioral, real bwrap): a worker child under --sandbox bwrap sees
#     TMUX/TMUX_PANE/TMUX_TMPDIR empty even when the host exports all three,
#     /tmp/tmux-<uid> is empty inside, and a fake tmux server's socket under that dir
#     is unreachable from the same argv.
#   Part 3 (mutants): with the --unsetenv line removed (a) goes red; with the socket-dir
#     tmpfs line removed (c) goes red; with the default-dir exists-gate removed (d) and
#     with the saved-TMUX_TMPDIR mask removed (e) go red on the assembled argv — (d)/(e)
#     assert argv shapes only, so they run even where bwrap cannot create a namespace.
#     (f-mut)/(f2) are seam-gate controls: with the sandbox_setup HETERO_TEST_TMUX_UID_DIR
#     gate reverted, an inherited override displaces the default dir without the seam switch
#     (f red); with the deny-lib NONCLAUDE_HOME_DENY_TMUX_UID_DIR gates reverted, the same
#     happens in the deny prefix (f2 red).
# tmux safety: this suite NEVER runs tmux without -S. The fake server uses a unique
# socket under /tmp/tmux-<uid>/<own-mark>/sock; the suite creates only its own files
# there and removes only its own files. Other sessions' sockets are never touched.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
MIRROR_SCRIPT="$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"
DENY_LIB="$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
MIRROR_DENY_LIB="$REPO_ROOT/platforms/codex/plugin/scripts/lib/nonclaude-home-deny.sh"
UID_NUM="$(id -u)"
TMUX_DIR="/tmp/tmux-$UID_NUM"

# --- Part 0: codex plugin mirrors stay byte-identical ---
cmp -s "$SCRIPT" "$MIRROR_SCRIPT"
assert_eq "$?" "0" "codex plugin mirror matches scripts/dispatch-hetero.sh"
cmp -s "$DENY_LIB" "$MIRROR_DENY_LIB"
assert_eq "$?" "0" "codex plugin mirror matches scripts/lib/nonclaude-home-deny.sh"

# --- Part 1: static guards (no bwrap needed) ---
# 1a. exactly one top-level unset line, preceded by the _AP_HOST_TMUX_TMPDIR save, before
# any child, sandbox argv or state is built.
n="$(grep -cx 'unset TMUX TMUX_PANE TMUX_TMPDIR' "$SCRIPT")"
assert_eq "$n" "1" "exactly one 'unset TMUX TMUX_PANE TMUX_TMPDIR' line in dispatch-hetero.sh"
assert_neq "$n" "0" "top-level unset line exists (must not vanish)"
assert_contains "$(cat "$SCRIPT")" '_AP_HOST_TMUX_TMPDIR="${TMUX_TMPDIR:-}"' \
  "the caller's TMUX_TMPDIR is saved into _AP_HOST_TMUX_TMPDIR before the unset"

# 1b. SANDBOX_ARGV masks the socket dir and unsets the trio (extracted argv, cursor-sandbox-bind style).
FNS="$TEST_TMP/notmux-fns.sh"
: > "$FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

FAKE_HOME="$TEST_TMP/fake-home"
WT_DIR="$TEST_TMP/wt-notmux"
mkdir -p "$FAKE_HOME" "$WT_DIR"

argv_for() { # argv_for <out-file> <tmux_tmpdir-or-empty> [uid-dir-overrides...]
  # Extra env assignments (KEY=VAL words) are exported before sandbox_setup runs; the
  # HETERO_TEST_* seam knobs need AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 to be honoured.
  local out="$1" ttd="${2:-}"; shift 2 || true
  local -a extra=("$@")
  (
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    if [ -n "$ttd" ]; then export TMUX_TMPDIR="$ttd"; else unset TMUX_TMPDIR; fi
    if [ "${#extra[@]}" -gt 0 ]; then
      export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 "${extra[@]}"
    fi
    . "$FNS"
    sandbox_setup || exit 9
    printf '%s\n' "${SANDBOX_ARGV[@]}"
    rm -rf "$SANDBOX_TMP"
  ) > "$out"
}

# (a) missing-tmux-mountpoint: when the default socket dir does NOT exist, the argv must
# NOT carry --tmpfs for it (bwrap cannot create a mount point under a read-only root).
MISSING_UID_DIR="$TEST_TMP/no-such-tmux-uid-dir"
ARGV_MISSING="$TEST_TMP/argv-missing-uid.txt"
argv_for "$ARGV_MISSING" "" HETERO_TEST_TMUX_UID_DIR="$MISSING_UID_DIR" \
  || fail "sandbox_setup (default dir missing) failed"
assert_not_contains "$(paste -sd' ' "$ARGV_MISSING")" "--tmpfs $MISSING_UID_DIR" \
  "(a) missing default socket dir: SANDBOX_ARGV carries no --tmpfs for it"

# default case: when the default socket dir DOES exist (seam pointed at a real dir), the
# argv masks it.
PRESENT_UID_DIR="$TEST_TMP/present-tmux-uid-dir"
mkdir -p "$PRESENT_UID_DIR"
ARGV_DEF="$TEST_TMP/argv-def.txt"
argv_for "$ARGV_DEF" "" HETERO_TEST_TMUX_UID_DIR="$PRESENT_UID_DIR" \
  || fail "sandbox_setup (default) failed"
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--tmpfs $PRESENT_UID_DIR" \
  "SANDBOX_ARGV masks an existing default socket dir with --tmpfs"
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR" \
  "SANDBOX_ARGV carries the --unsetenv trio"

# 1c. TMUX_TMPDIR, when a carrier sets one, gets its own tmpfs overlay.
TTD="$TEST_TMP/fake-tmux-tmpdir"
mkdir -p "$TTD"
ARGV_TTD="$TEST_TMP/argv-ttd.txt"
argv_for "$ARGV_TTD" "$TTD" || fail "sandbox_setup (TMUX_TMPDIR set) failed"
assert_contains "$(paste -sd' ' "$ARGV_TTD")" "--tmpfs $TTD" \
  "SANDBOX_ARGV masks a caller-set TMUX_TMPDIR with its own --tmpfs"

# (b) custom-tmux-dir-lost: the top-level unset happens before sandbox_setup runs, so the
# caller's TMUX_TMPDIR only survives via _AP_HOST_TMUX_TMPDIR. When that saved dir holds a
# tmux-<uid> subdir, SANDBOX_ARGV must mask it even though TMUX_TMPDIR itself is unset.
CUSTOM_TTD="$TEST_TMP/custom-tmux-tmpdir"
mkdir -p "$CUSTOM_TTD/tmux-$UID_NUM"
ARGV_CUSTOM="$TEST_TMP/argv-custom-ttd.txt"
argv_for "$ARGV_CUSTOM" "" "_AP_HOST_TMUX_TMPDIR=$CUSTOM_TTD" \
  || fail "sandbox_setup (saved TMUX_TMPDIR) failed"
assert_contains "$(paste -sd' ' "$ARGV_CUSTOM")" "--tmpfs $CUSTOM_TTD/tmux-$UID_NUM" \
  "(b) saved custom TMUX_TMPDIR tmux-<uid> dir is masked by SANDBOX_ARGV"
# a saved dir WITHOUT tmux-<uid> adds no extra tmpfs (exists-gate on the custom path too)
ARGV_CUSTOM_EMPTY="$TEST_TMP/argv-custom-ttd-empty.txt"
argv_for "$ARGV_CUSTOM_EMPTY" "" "_AP_HOST_TMUX_TMPDIR=$TEST_TMP/custom-ttd-no-uid" \
  || fail "sandbox_setup (saved TMUX_TMPDIR without uid dir) failed"
assert_not_contains "$(paste -sd' ' "$ARGV_CUSTOM_EMPTY")" "custom-ttd-no-uid" \
  "(b) saved TMUX_TMPDIR without a tmux-<uid> subdir adds no tmpfs"

# the save-and-mask pair rides the detach state file into the detached child
assert_contains "$(cat "$SCRIPT")" "declare -p _AP_HOST_TMUX_TMPDIR" \
  "_AP_HOST_TMUX_TMPDIR crosses the detach boundary via declare -p"

# 3d/3e are argv-shape mutants of the two 01M9VWEA fixes; they build the argv only (bwrap
# is never launched), so they run even on hosts where bwrap cannot create a namespace.
# 3d. drop the exists-gate on the default socket dir -> a MISSING dir gets an unconditional
# --tmpfs again (missing-tmux-mountpoint red).
MUT_D="$TEST_TMP/mut-nogate"
make_pre_tree "$MUT_D"
rm -f "$MUT_D/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$MUT_D/scripts/dispatch-hetero.sh" \
  's/^  \[ -d "\$_ap_tmux_uid_dir" \] && SANDBOX_ARGV+=(--tmpfs "\$_ap_tmux_uid_dir")$/  SANDBOX_ARGV+=(--tmpfs "$_ap_tmux_uid_dir")/' \
  || fail "mutant anchor (default-dir exists gate) did not match"
chmod +x "$MUT_D/scripts/dispatch-hetero.sh"
FNS_MUT_D="$TEST_TMP/notmux-fns-mut-d.sh"
: > "$FNS_MUT_D"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$MUT_D/scripts/dispatch-hetero.sh" >> "$FNS_MUT_D"
done
ARGV_MUT_D="$TEST_TMP/argv-mut-nogate.txt"
(
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 HETERO_TEST_TMUX_UID_DIR="$MISSING_UID_DIR"
  . "$FNS_MUT_D"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_MUT_D" || fail "mutant (no exists gate) sandbox_setup failed"
assert_contains "$(paste -sd' ' "$ARGV_MUT_D")" "--tmpfs $MISSING_UID_DIR" \
  "mutant (no exists gate): missing default dir gets --tmpfs again (missing-tmux-mountpoint red)"

# 3e. drop the saved-TMUX_TMPDIR mask -> a custom TMUX_TMPDIR's tmux-<uid> dir is no longer
# covered after the top-level unset (custom-tmux-dir-lost red). The mask is a contiguous
# seven-line block; sed_mutant allows one plain command per call and __sed_one_command
# rejects brace groups and numbered s|| flags, so the six anchored lines are deleted one
# at a time, then the orphaned closing fi is deleted by its computed line number (the line
# right after the unique default-dir gate line — no hardcoded number, no brace form).
MUT_E="$TEST_TMP/mut-nosave"
make_pre_tree "$MUT_E"
# The mutant script is a real copy of the fixed one (make_pre_tree leaves a symlink; rm it
# first so cp does not see "same file"). sed_mutant refuses src==dest, so each anchored
# deletion below works copy -> .mut -> back.
rm -f "$MUT_E/scripts/dispatch-hetero.sh"
cp "$SCRIPT" "$MUT_E/scripts/dispatch-hetero.sh"
rm -f "$MUT_E/scripts/lib" 2>/dev/null || true
mkdir -p "$MUT_E/scripts/lib"
cp "$DENY_LIB" "$MUT_E/scripts/lib/nonclaude-home-deny.sh"
_mute_del() { # _mute_del <work-file> <sed-expr> <label>
  local f="$1" expr="$2" label="$3" next="$1.mut"
  sed_mutant "$f" "$next" "$expr" || { fail "mutant anchor ($label) did not match"; rm -f "$next"; return 1; }
  mv "$next" "$f"
}
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^  # TMUX_TMPDIR is unset near the top of this script; the caller.s original value rides in$/d' \
  "mask comment line 1" || exit 1
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^  # _AP_HOST_TMUX_TMPDIR (saved there, and across the detach state file, before the unset).$/d' \
  "mask comment line 2" || exit 1
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^  # When it points at a dir holding tmux-<uid>, that dir gets its own tmpfs overlay; the$/d' \
  "mask comment line 3" || exit 1
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^  # live-TMUX_TMPDIR guard stays as a belt in case a future carrier re-exports it.$/d' \
  "mask comment line 4" || exit 1
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^  if \[ -n "${_AP_HOST_TMUX_TMPDIR:-}" \] && \[ -d "${_AP_HOST_TMUX_TMPDIR}\/tmux-\$(id -u)" \]; then$/d' \
  "mask if line" || exit 1
_mute_del "$MUT_E/scripts/dispatch-hetero.sh" \
  '/^    SANDBOX_ARGV+=(--tmpfs "${_AP_HOST_TMUX_TMPDIR}\/tmux-\$(id -u)")$/d' \
  "mask body line" || exit 1
# the block's closing fi is now orphaned directly after the default-dir gate line.
# grep -F (fixed string) + -x: the line has regex metacharacters ($, (), []) that would
# otherwise need escaping and could silently stop matching.
_gate_line="$(grep -Fxn '  [ -d "$_ap_tmux_uid_dir" ] && SANDBOX_ARGV+=(--tmpfs "$_ap_tmux_uid_dir")' "$MUT_E/scripts/dispatch-hetero.sh" | cut -d: -f1)"
[ -n "$_gate_line" ] || { fail "mutant anchor (default-dir gate line) not found"; exit 1; }
sed_mutant "$MUT_E/scripts/dispatch-hetero.sh" "$MUT_E/scripts/dispatch-hetero.sh.fi" \
  "$((_gate_line + 1))d" || { fail "mutant anchor (orphaned fi at line $((_gate_line + 1))) did not match"; exit 1; }
mv "$MUT_E/scripts/dispatch-hetero.sh.fi" "$MUT_E/scripts/dispatch-hetero.sh"
chmod +x "$MUT_E/scripts/dispatch-hetero.sh"
FNS_MUT_E="$TEST_TMP/notmux-fns-mut-e.sh"
: > "$FNS_MUT_E"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$MUT_E/scripts/dispatch-hetero.sh" >> "$FNS_MUT_E"
done
ARGV_MUT_E="$TEST_TMP/argv-mut-nosave.txt"
(
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  _AP_HOST_TMUX_TMPDIR="$CUSTOM_TTD"
  . "$FNS_MUT_E"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_MUT_E" || fail "mutant (no saved-TMUX_TMPDIR mask) sandbox_setup failed"
assert_not_contains "$(paste -sd' ' "$ARGV_MUT_E")" "$CUSTOM_TTD/tmux-$UID_NUM" \
  "mutant (no saved-TMUX_TMPDIR mask): custom tmux dir no longer covered (custom-tmux-dir-lost red)"

# (f) seam-gate on the uid-dir overrides (Fleet-Task 01M9VWEA6WY1P8HSH38FYJ5222): without
# AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 BOTH overrides (dispatch-hetero's HETERO_TEST_TMUX_UID_DIR
# and the deny lib's NONCLAUDE_HOME_DENY_TMUX_UID_DIR) must be inert — the argv still masks the
# DEFAULT uid dir. The default path is created only when the host does not already have it, and
# removed only when this suite created it (never the other way round).
DEFAULT_UID_DIR_EXISTED=0
if [ -d "$TMUX_DIR" ]; then DEFAULT_UID_DIR_EXISTED=1; else mkdir -p "$TMUX_DIR" || fail "(f) cannot create $TMUX_DIR"; fi
ARGV_NOSEAM="$TEST_TMP/argv-no-seam-override.txt"
(
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  unset TMUX_TMPDIR
  # both overrides set, seam switch deliberately NOT set: both must be inert.
  export HETERO_TEST_TMUX_UID_DIR="$MISSING_UID_DIR" NONCLAUDE_HOME_DENY_TMUX_UID_DIR="$MISSING_UID_DIR"
  unset AUTOPILOT_TEST_ALLOW_HETERO_SEAMS
  . "$FNS"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_NOSEAM" || fail "sandbox_setup (no-seam override) failed"
assert_contains "$(paste -sd' ' "$ARGV_NOSEAM")" "--tmpfs $TMUX_DIR" \
  "(f) no seam switch: inherited uid-dir overrides are inert; the default uid dir is still masked"
assert_not_contains "$(paste -sd' ' "$ARGV_NOSEAM")" "$MISSING_UID_DIR" \
  "(f) no seam switch: the override path does not reach the argv"

# (f-mut) negative control for (f): revert the sandbox_setup seam gate (HETERO_TEST_* honoured
# unconditionally) -> the override displaces the default dir even without the switch; (f) red.
MUT_F="$TEST_TMP/mut-nogate-f"
make_pre_tree "$MUT_F"
rm -f "$MUT_F/scripts/dispatch-hetero.sh"
# Point the override at an EXISTING dir: an ungated gate then masks the override path in place
# of the default dir. (MISSING_UID_DIR would leave the mutant argv identical to the fixed one —
# the exists-gate hides it — so the control cannot go red.)
PRESENT_F="$TEST_TMP/present-fake-uid-dir"
mkdir -p "$PRESENT_F"
sed_mutant "$SCRIPT" "$MUT_F/scripts/dispatch-hetero.sh" \
  's/^  if \[ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" \] && \[ -n "${HETERO_TEST_TMUX_UID_DIR:-}" \]; then$/  if [ -n "${HETERO_TEST_TMUX_UID_DIR:-}" ]; then/' \
  || fail "mutant anchor (sandbox_setup HETERO_TEST_TMUX_UID_DIR gate) did not match"
chmod +x "$MUT_F/scripts/dispatch-hetero.sh"
FNS_MUT_F="$TEST_TMP/notmux-fns-mut-f.sh"
: > "$FNS_MUT_F"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$MUT_F/scripts/dispatch-hetero.sh" >> "$FNS_MUT_F"
done
ARGV_MUT_F="$TEST_TMP/argv-mut-nogate-f.txt"
(
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  unset TMUX_TMPDIR
  export HETERO_TEST_TMUX_UID_DIR="$PRESENT_F"
  unset AUTOPILOT_TEST_ALLOW_HETERO_SEAMS
  . "$FNS_MUT_F"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_MUT_F" || fail "mutant (no sandbox_setup seam gate) sandbox_setup failed"
assert_contains "$(paste -sd' ' "$ARGV_MUT_F")" "--tmpfs $PRESENT_F" \
  "mutant (no sandbox_setup seam gate): override masks its own path without the switch (f red)"
assert_not_contains "$(paste -sd' ' "$ARGV_MUT_F")" "--tmpfs $TMUX_DIR" \
  "mutant (no sandbox_setup seam gate): the default uid dir is no longer masked (f red)"
if [ "$DEFAULT_UID_DIR_EXISTED" = 0 ]; then rmdir -- "$TMUX_DIR" 2>/dev/null || true; fi

# (f2) same seam gate in the deny-lib prefix itself: build_prefix with the override set and
# the seam switch ABSENT must still mask the default uid dir, not the override.
ARGV_DENY_NOSEAM="$TEST_TMP/argv-deny-no-seam.txt"
(
  export HOME="$FAKE_HOME"
  unset AUTOPILOT_TEST_ALLOW_HETERO_SEAMS
  . "$DENY_LIB"
  NONCLAUDE_HOME_DENY_ACTIVE=1
  NONCLAUDE_HOME_DENY_BWRAP_BIN="$(command -v bwrap || echo /usr/bin/bwrap)"
  NONCLAUDE_HOME_DENY_BWRAP_ARGS=(--unsetenv CLAUDE_CONFIG_DIR)
  NONCLAUDE_HOME_DENY_RUNNER=agy
  NONCLAUDE_HOME_DENY_TMUX_UID_DIR="$MISSING_UID_DIR"
  nonclaude_home_deny_build_prefix
  printf '%s\n' "${NONCLAUDE_HOME_DENY_PREFIX[@]}"
) > "$ARGV_DENY_NOSEAM" || fail "deny build_prefix (no-seam override) failed"
assert_contains "$(paste -sd' ' "$ARGV_DENY_NOSEAM")" "--tmpfs $TMUX_DIR" \
  "(f2) deny prefix without the seam switch masks the default uid dir, not the inherited override"
assert_not_contains "$(paste -sd' ' "$ARGV_DENY_NOSEAM")" "$MISSING_UID_DIR" \
  "(f2) deny prefix without the seam switch keeps the override path out of the argv"
n="$(grep -c 'AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" \] && \[ -n "${NONCLAUDE_HOME_DENY_TMUX_UID_DIR' "$DENY_LIB")"
assert_eq "$n" "2" "deny lib gates both uid-dir override reads behind the seam switch"

# 1d. env allowlist belt: a stray tmux entry never reaches WORKER_ENV_ARGS, and the
# skip case exists in worker_env_build.
ENV_FNS="$TEST_TMP/notmux-env-fns.sh"
: > "$ENV_FNS"
awk -v f="worker_env_build" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$ENV_FNS"
grep -q '^worker_env_build() {' "$ENV_FNS" || fail "could not extract worker_env_build"
assert_contains "$(cat "$ENV_FNS")" 'case "$_var" in TMUX|TMUX_PANE|TMUX_TMPDIR) continue ;; esac' \
  "worker_env_build carries the tmux-skip belt"
ENV_OUT="$(
  (
    export TMUX="0,host-notmux,99" TMUX_PANE="%99" TMUX_TMPDIR="$TTD"
    . "$ENV_FNS"
    WORKER_ENV_ALLOWLIST_BASE=(PATH TMUX TMUX_PANE TMUX_TMPDIR)
    worker_env_build
    printf '%s\n' "${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"}"
  )
)"
assert_not_contains "$ENV_OUT" "TMUX=" "worker_env_build drops a stray TMUX entry"
assert_not_contains "$ENV_OUT" "TMUX_PANE=" "worker_env_build drops a stray TMUX_PANE entry"
assert_not_contains "$ENV_OUT" "TMUX_TMPDIR=" "worker_env_build drops a stray TMUX_TMPDIR entry"
assert_contains "$ENV_OUT" "PATH=" "worker_env_build still forwards a normal allowlist entry"

# 1e. exec-env belts: the codex (x2) and cc-shim (x1) launch lines strip the trio.
n="$(grep -c 'exec env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR' "$SCRIPT")"
assert_eq "$n" "3" "three exec-env launch lines strip the tmux trio (codex x2, cc-shim x1)"

# 1f. nonclaude-home-deny prefix: both bwrap branches gate the socket-dir tmpfs on the dir
# existing, mask the saved TMUX_TMPDIR's tmux-<uid> dir, and the bwrap argv carries the
# unsetenv trio (that path bypasses the env allowlist).
n="$(grep -c '_ap_tmux_uid_dir="/tmp/tmux-$(id -u)"' "$DENY_LIB")"
assert_eq "$n" "2" "nonclaude-home-deny prefix resolves the default socket dir in both branches"
n="$(grep -c '\[ -d "\$_ap_tmux_uid_dir" \] && tmux_args+=(--tmpfs "\$_ap_tmux_uid_dir")' "$DENY_LIB")"
assert_eq "$n" "2" "nonclaude-home-deny prefix masks the socket dir only when it exists (both branches)"
n="$(grep -c 'tmux_args+=(--tmpfs "\${_AP_HOST_TMUX_TMPDIR}/tmux-\$(id -u)")' "$DENY_LIB")"
assert_eq "$n" "2" "nonclaude-home-deny prefix masks the saved TMUX_TMPDIR tmux-<uid> dir (both branches)"
assert_contains "$(cat "$DENY_LIB")" \
  'NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)' \
  "nonclaude-home-deny bwrap argv carries the unsetenv trio"

# --- Part 2: behavioral (real bwrap). Skip with reason when bwrap is missing or
# user namespaces are impossible; Part 1 above already ran.
if ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap not installed: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  finalize_test
  exit 0
fi
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap cannot create a namespace on this host: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  finalize_test
  exit 0
fi

# Fake-server setup for case (c). Safety: tmux is only ever run WITH -S pointing at
# this suite's own socket path; only this suite's own files are created/removed.
TMUX_BIN="$(command -v tmux 2>/dev/null || true)"
if [ -z "$TMUX_BIN" ]; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] tmux not installed: case (c) fake-socket coverage is skipped, not passed"
  finalize_test
  exit 0
fi
OWN_MARK="notmux-$$-$(date +%s)"
OWN_DIR="$TMUX_DIR/$OWN_MARK"
OWN_SOCK="$OWN_DIR/sock"
OWN_DIR_CREATED=0
if ! mkdir -p "$OWN_DIR" 2>/dev/null; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] cannot create $OWN_DIR: case (c) fake-socket coverage is skipped, not passed"
  finalize_test
  exit 0
fi
OWN_DIR_CREATED=1
tmux_own_cleanup() {
  # Kill ONLY this suite's own fake server, with the same -S. Never a bare tmux call.
  "$TMUX_BIN" -S "$OWN_SOCK" kill-server >/dev/null 2>&1 || true
  rm -f -- "$OWN_SOCK"
  if [ "$OWN_DIR_CREATED" = 1 ]; then rmdir -- "$OWN_DIR" >/dev/null 2>&1 || true; fi
}
trap tmux_own_cleanup EXIT
if ! "$TMUX_BIN" -S "$OWN_SOCK" new-session -d -s notmux-fake >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] fake tmux server did not start: case (c) is skipped, not passed"
  finalize_test
  exit 0
fi

# --- dispatch fixture (same shape as dispatch-hetero-sandbox-hide Part 3) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nprobe tmux isolation\n' > "$PROMPT"
WTS="$TEST_TMP/wts"; mkdir -p "$WTS"

# The stub claude runs INSIDE the sandbox and writes its findings into the worktree;
# the dispatch commits them, so the test reads them back with git show.
CLAUDE_STUB="$TEST_TMP/claude-stub-bin"
mkdir -p "$CLAUDE_STUB"
cat > "$CLAUDE_STUB/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{
  printf 'TMUX:[%s]\n' "\${TMUX-}"
  printf 'TMUX_PANE:[%s]\n' "\${TMUX_PANE-}"
  printf 'TMUX_TMPDIR:[%s]\n' "\${TMUX_TMPDIR-}"
  if ls -A -- "$TMUX_DIR" >/dev/null 2>&1; then echo "LS_OK:$TMUX_DIR"; else echo "LS_FAIL:$TMUX_DIR"; fi
} > notmux-probe.txt 2>/dev/null || echo "PROBE_FAIL" > notmux-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$CLAUDE_STUB/claude"

run_probe() { # run_probe <tag> <script>
  local tag="$1" script="$2"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag" rc=0
  # The host exports all three vars; a correct rail strips them before the sandbox.
  (cd "$SBX" && timeout 90 env PATH="$CLAUDE_STUB:$PATH" HOME="$FAKE_HOME" \
      TMUX="$OWN_SOCK,0,hostfake" TMUX_PANE="%99" TMUX_TMPDIR="$TTD" \
      AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
      AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --pin-reason "test fixture" \
      --model mini --endpoint qwen_local --sandbox bwrap --worktree-parent "$WTS" \
      --prompt-file "$PROMPT" --context-window off --branch "feat/notmux-$tag" \
      >"$out" 2>"$err" < /dev/null) || rc=$?
  PROBE_RC="$rc"
  PROBE_ERR="$(cat "$err" 2>/dev/null || true)"
}
probe_text() { # probe_text <branch> -> worktree file content
  git -C "$SBX" show "$1:notmux-probe.txt" 2>/dev/null || true
}

run_probe fixed "$SCRIPT"
PROBE="$(probe_text "feat/notmux-fixed")"
assert_eq "$PROBE_RC" "0" "fixed: cc-shim bwrap dispatch exits 0 (stderr=$(printf '%s' "$PROBE_ERR" | tail -c 200))"
assert_contains "$PROBE" "TMUX:[]" "(a) sandboxed child sees no TMUX even though the host exported it"
assert_contains "$PROBE" "TMUX_PANE:[]" "(a) sandboxed child sees no TMUX_PANE even though the host exported it"
assert_contains "$PROBE" "TMUX_TMPDIR:[]" "sandboxed child sees no TMUX_TMPDIR"
# (b) the socket dir is an empty tmpfs inside: ls succeeds but lists nothing.
if printf '%s' "$PROBE" | grep -q '^LS_OK:'; then
  if printf '%s' "$PROBE" | grep -q "LS_OK:$TMUX_DIR"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "(b) sandbox ls reported an unexpected dir: $(printf '%s' "$PROBE" | grep '^LS_' | head -1)"
  fi
else
  fail "(b) sandboxed ls of $TMUX_DIR failed (expected an empty tmpfs listing)"
fi
assert_not_contains "$PROBE" "$OWN_MARK" "(b) host socket-dir content ($OWN_MARK) is not visible inside the sandbox"

# (c) with the same argv shape, a fake server's socket under that dir is unreachable.
SOCK_SEEN=1
if bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs "$TMUX_DIR" -- \
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -q '^sock$'; then SOCK_SEEN=0; fi
assert_eq "$SOCK_SEEN" "1" "(c) inside the masked argv the fake socket file is not listed"

# --- Part 3: mutants — remove the fix, (a) and (c) must go red ---
# 3a. drop the SANDBOX_ARGV --unsetenv trio -> the child keeps TMUX/TMUX_PANE (a red).
MUT_A="$TEST_TMP/mut-unsetenv"
make_pre_tree "$MUT_A"
rm -f "$MUT_A/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$MUT_A/scripts/dispatch-hetero.sh" \
  '/^  SANDBOX_ARGV+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)$/d' \
  || fail "mutant anchor (SANDBOX_ARGV unsetenv line) did not match"
chmod +x "$MUT_A/scripts/dispatch-hetero.sh"
run_probe mut-unsetenv "$MUT_A/scripts/dispatch-hetero.sh"
PROBE_A="$(probe_text "feat/notmux-mut-unsetenv")"
if printf '%s' "$PROBE_A" | grep -q '^TMUX:\[' && ! printf '%s' "$PROBE_A" | grep -q '^TMUX:\[\]'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "mutant (no --unsetenv) should leak TMUX into the child; got: $(printf '%s' "$PROBE_A" | tr '\n' ' ' | head -c 200)"
fi

# 3b. drop the socket-dir tmpfs -> the host socket dir content is visible (c red).
MUT_C="$TEST_TMP/mut-tmpfs"
make_pre_tree "$MUT_C"
rm -f "$MUT_C/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$MUT_C/scripts/dispatch-hetero.sh" \
  '/^  \[ -d "\$_ap_tmux_uid_dir" \] && SANDBOX_ARGV+=(--tmpfs "\$_ap_tmux_uid_dir")$/d' \
  || fail "mutant anchor (socket-dir tmpfs line) did not match"
chmod +x "$MUT_C/scripts/dispatch-hetero.sh"
run_probe mut-tmpfs "$MUT_C/scripts/dispatch-hetero.sh"
PROBE_C="$(probe_text "feat/notmux-mut-tmpfs")"
assert_contains "$PROBE_C" "$OWN_MARK" "mutant (no socket-dir tmpfs): host socket-dir content visible inside (c red)"

# Same mutant argv shape, direct check: without the tmpfs the fake socket is reachable.
SOCK_SEEN=1
if bwrap --ro-bind / / --dev /dev --proc /proc -- \
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -q '^sock$'; then SOCK_SEEN=0; fi
assert_eq "$SOCK_SEEN" "0" "mutant (no tmpfs): unmasked argv lists the fake socket file (c control)"

finalize_test
