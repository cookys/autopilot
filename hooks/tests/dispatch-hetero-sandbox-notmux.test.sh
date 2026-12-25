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
unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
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

# --- Fleet socket vars (FLEET_TMUX / FLEET_TMUX_TMPDIR / FLEET_TMUX_SANDBOX) ---
# Same gate as the trio above. No real tmux is started. Every case unsets the
# session vars and the three fleet vars before it sets only what that case needs.
unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
assert_contains "$(cat "$SCRIPT")" 'unset FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX' \
  "top-level unset also drops the three fleet tmux variables"
assert_contains "$(cat "$SCRIPT")" 'declare -p _AP_HOST_FLEET_TMUX' \
  "saved FLEET_TMUX crosses the detach boundary via declare -p"
assert_contains "$(cat "$ENV_FNS")" 'FLEET_TMUX|FLEET_TMUX_TMPDIR|FLEET_TMUX_SANDBOX) continue' \
  "worker_env_build drops a stray fleet tmux allowlist entry"
FLEET_ENV_OUT="$(
  (
    unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
    export PATH="${PATH:-/usr/bin}" FLEET_TMUX="/tmp/not-a-socket,1,0" FLEET_TMUX_TMPDIR="/tmp" FLEET_TMUX_SANDBOX=1
    . "$ENV_FNS"
    WORKER_ENV_ALLOWLIST_BASE=(PATH FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX)
    worker_env_build
    printf '%s\n' "${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"}"
  )
)"
assert_not_contains "$FLEET_ENV_OUT" "FLEET_TMUX=" "worker_env_build drops FLEET_TMUX"
assert_not_contains "$FLEET_ENV_OUT" "FLEET_TMUX_TMPDIR=" "worker_env_build drops FLEET_TMUX_TMPDIR"
assert_not_contains "$FLEET_ENV_OUT" "FLEET_TMUX_SANDBOX=" "worker_env_build drops FLEET_TMUX_SANDBOX"
assert_contains "$FLEET_ENV_OUT" "PATH=" "worker_env_build still forwards PATH beside the fleet skip"

# Helpers live in the deny lib. sandbox_setup calls them only when declare -F sees them,
# so sourcing the lib here is what a real dispatch does after the top-level unset.
argv_fleet() { # argv_fleet <out>  — caller exports _AP_HOST_FLEET_* / TMUX_TMPDIR first
  local out="$1"
  (
    unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    # shellcheck source=/dev/null
    . "$DENY_LIB"
    . "$FNS"
    sandbox_setup || exit 9
    printf '%s\n' "${SANDBOX_ARGV[@]}"
    rm -rf "$SANDBOX_TMP"
  ) > "$out"
}

# None of the three set: sandbox argv is byte-identical to a copy with the fleet hooks removed.
ARGV_BARE="$TEST_TMP/argv-fleet-bare.txt"
argv_fleet "$ARGV_BARE" || fail "sandbox_setup (no fleet vars) failed"
MUT_BARE="$TEST_TMP/mut-fleet-hooks"
rm -rf "$MUT_BARE"
mkdir -p "$MUT_BARE"
# Drop only the two declare -F hooks inside sandbox_setup. The rest of the argv stays.
awk '
  /declare -F ap_fleet_tmux_mask_into/ { skip=1 }
  /declare -F ap_fleet_tmux_unsetenv_into/ { skip=1 }
  skip && /^  fi$/ { skip=0; next }
  skip { next }
  { print }
' "$SCRIPT" > "$MUT_BARE/dispatch-hetero.sh"
grep -q 'ap_fleet_tmux_mask_into SANDBOX_ARGV' "$MUT_BARE/dispatch-hetero.sh" && fail "bare mutant still calls the fleet mask helper"
FNS_BARE="$TEST_TMP/notmux-fns-bare.sh"
: > "$FNS_BARE"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$MUT_BARE/dispatch-hetero.sh" >> "$FNS_BARE"
done
ARGV_BARE_MUT="$TEST_TMP/argv-fleet-bare-mut.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  . "$FNS_BARE"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_BARE_MUT" || fail "sandbox_setup (fleet hooks removed) failed"
# mktemp gives each sandbox_setup its own scratch dir; that path is the only
# expected difference. Compare everything else byte for byte.
normalize_argv() { sed -E "s#$TEST_TMP/[^ ]*sandbox[^ ]*#SANDBOX#g; s#/fast/seats-twgame/seat-tmp/[^ ]*sandbox[^ ]*#SANDBOX#g" "$1"; }
normalize_argv "$ARGV_BARE" > "$ARGV_BARE.norm"
normalize_argv "$ARGV_BARE_MUT" > "$ARGV_BARE_MUT.norm"
if cmp -s "$ARGV_BARE.norm" "$ARGV_BARE_MUT.norm"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "unset fleet vars must leave SANDBOX_ARGV byte-identical to the pre-fleet hooks"
fi

# Foreground cc-shim: all three set. Socket dir is named tmux-<uid>, so the whole dir is covered.
# Short paths: an AF_UNIX name must fit in sockaddr_un (108 bytes).
FLEET_SHORT="$REPO_ROOT/.scratch/f$$"
mkdir -p "$REPO_ROOT/.scratch"
rm -rf "$FLEET_SHORT"
FLEET_UID_PARENT="$FLEET_SHORT/tmux-$UID_NUM"
mkdir -p "$FLEET_UID_PARENT"
FLEET_SOCK="$FLEET_UID_PARENT/s$$"

FLEET_TTD="$FLEET_SHORT/ttd"
mkdir -p "$FLEET_TTD/tmux-$UID_NUM"
printf 'keep\n' > "$FLEET_TTD/tmux-$UID_NUM/sibling"
ARGV_FG="$TEST_TMP/argv-fleet-fg.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  export _AP_HOST_FLEET_TMUX="$FLEET_SOCK,9,sess" _AP_HOST_FLEET_TMUX_TMPDIR="$FLEET_TTD" _AP_HOST_FLEET_TMUX_SANDBOX=1
  . "$DENY_LIB"
  . "$FNS"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
) > "$ARGV_FG" || fail "sandbox_setup (foreground fleet) failed"
ARGV_FG_TEXT="$(paste -sd' ' "$ARGV_FG")"
assert_contains "$ARGV_FG_TEXT" "--unsetenv FLEET_TMUX --unsetenv FLEET_TMUX_TMPDIR --unsetenv FLEET_TMUX_SANDBOX" \
  "foreground cc-shim argv unsets the three fleet variables"
assert_contains "$ARGV_FG_TEXT" "--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR" \
  "foreground cc-shim argv still unsets TMUX"
assert_contains "$ARGV_FG_TEXT" "--tmpfs $FLEET_UID_PARENT" \
  "foreground cc-shim covers the tmux-<uid> parent of FLEET_TMUX"
assert_contains "$ARGV_FG_TEXT" "--tmpfs $FLEET_TTD/tmux-$UID_NUM" \
  "foreground cc-shim covers FLEET_TMUX_TMPDIR/tmux-<uid>"

# Read the actual state-file output section of dispatch_detached_run.
DETACH_STATE="$(sed -n '/^dispatch_detached_run() {/,/^  } > "\$state_file.tmp"/p' "$SCRIPT")"
DETACH_DECL="$(printf '%s\n' "$DETACH_STATE" | sed -n '/^[[:space:]]*declare -p _AP_HOST_FLEET_TMUX /p')"
DETACH_OUTPUT="$( _AP_HOST_FLEET_TMUX="$FLEET_SOCK,9,sess"; eval "$DETACH_DECL" )"
assert_contains "$DETACH_OUTPUT" "_AP_HOST_FLEET_TMUX=\"$FLEET_SOCK,9,sess\"" "detached state output contains saved fleet socket"

# Explicitly empty caller variable must still request all three unsets.
EMPTY_UNSETS="$(unset _AP_HOST_FLEET_TMUX _AP_HOST_FLEET_TMUX_TMPDIR _AP_HOST_FLEET_TMUX_SANDBOX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX; FLEET_TMUX=""; . "$DENY_LIB"; a=(); ap_fleet_tmux_unsetenv_into a; printf '%s ' "${a[@]}")"
assert_contains "$EMPTY_UNSETS" "--unsetenv FLEET_TMUX --unsetenv FLEET_TMUX_TMPDIR --unsetenv FLEET_TMUX_SANDBOX" "empty fleet variable triggers all unsetenv options"

# Background: the saved values arrive only through declare -p, as in the detached child.
ARGV_BG="$TEST_TMP/argv-fleet-bg.txt"
FLEET_STATE="$(
  _AP_HOST_FLEET_TMUX="$FLEET_SOCK,9,sess"
  _AP_HOST_FLEET_TMUX_TMPDIR="$FLEET_TTD"
  _AP_HOST_FLEET_TMUX_SANDBOX=1
  declare -p _AP_HOST_FLEET_TMUX _AP_HOST_FLEET_TMUX_TMPDIR _AP_HOST_FLEET_TMUX_SANDBOX
)"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  unset _AP_HOST_FLEET_TMUX _AP_HOST_FLEET_TMUX_TMPDIR _AP_HOST_FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  eval "$FLEET_STATE"
  . "$DENY_LIB"
  . "$FNS"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
) > "$ARGV_BG" || fail "sandbox_setup (background declare -p) failed"
normalize_argv "$ARGV_FG" > "$ARGV_FG.norm"
normalize_argv "$ARGV_BG" > "$ARGV_BG.norm"
if cmp -s "$ARGV_FG.norm" "$ARGV_BG.norm"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "background child argv differs from the foreground fleet argv"
fi

# Ordinary directory: only the socket file is covered. A sibling stays out of the argv.
PLAIN_DIR="$FLEET_SHORT/x"
mkdir -p "$PLAIN_DIR"
PLAIN_SOCK="$PLAIN_DIR/s.sock"
python3 -c 'import socket,sys,time
socks=[]
for path in sys.argv[1:]:
 s=socket.socket(socket.AF_UNIX); s.bind(path); s.listen(8); socks.append(s)
while True: time.sleep(60)' "$FLEET_SOCK" "$PLAIN_SOCK" &
FLEET_SERVER=$!
for _ in {1..100}; do [ -S "$FLEET_SOCK" ] && [ -S "$PLAIN_SOCK" ] && break; sleep 0.05; done
for _sock in "$FLEET_SOCK" "$PLAIN_SOCK"; do
  python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' "$_sock" || fail "host cannot connect to fake listener: $_sock"
done
printf 'sibling\n' > "$PLAIN_DIR/other"
ARGV_PLAIN="$TEST_TMP/argv-fleet-plain.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  export _AP_HOST_FLEET_TMUX="$PLAIN_SOCK,1,0" _AP_HOST_FLEET_TMUX_TMPDIR="" _AP_HOST_FLEET_TMUX_SANDBOX=""
  . "$DENY_LIB"
  . "$FNS"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
) > "$ARGV_PLAIN" || fail "sandbox_setup (plain socket dir) failed"
ARGV_PLAIN_TEXT="$(paste -sd' ' "$ARGV_PLAIN")"
assert_contains "$ARGV_PLAIN_TEXT" "--ro-bind /dev/null $PLAIN_SOCK" \
  "plain parent covers only the socket file"
assert_not_contains "$ARGV_PLAIN_TEXT" "--tmpfs $PLAIN_DIR" \
  "plain parent is not covered as a directory"
assert_not_contains "$ARGV_PLAIN_TEXT" "$PLAIN_DIR/other" \
  "sibling file is not a mount target"
# dispatch-author: socket lives inside the scratch working directory. Extract the
# real builder and substitute only its fresh-directory allocator.
ARGV_AUTHOR="$TEST_TMP/argv-fleet-author.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" LOCAL_RUNNER=1 _AP_HOST_FLEET_TMUX="$PLAIN_SOCK,1,0"
  unset _AP_HOST_FLEET_TMUX_TMPDIR _AP_HOST_FLEET_TMUX_SANDBOX
  . "$DENY_LIB"
  eval "$(awk '/^ccshim_scratch_setup\(\) \{/ {p=1} p {print} p && /^}/ {exit}' "$REPO_ROOT/scripts/dispatch-author.sh")"
  mktemp() { printf '%s\n' "$PLAIN_DIR"; }
  ccshim_scratch_setup
  printf '%s\n' "${_LOCAL_WRAP[@]}"
) > "$ARGV_AUTHOR" || fail "dispatch-author fleet argv setup failed"
assert_contains "$(paste -sd' ' "$ARGV_AUTHOR")" "--bind $PLAIN_DIR $PLAIN_DIR --ro-bind /dev/null $PLAIN_SOCK" "author masks socket after binding its working directory"

# Relative socket path is ignored.
ARGV_REL="$TEST_TMP/argv-fleet-rel.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  export _AP_HOST_FLEET_TMUX="rel.sock,1,0" _AP_HOST_FLEET_TMUX_TMPDIR="rel-ttd" _AP_HOST_FLEET_TMUX_SANDBOX=1
  . "$DENY_LIB"
  . "$FNS"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_REL" || fail "sandbox_setup (relative fleet paths) failed"
assert_not_contains "$(paste -sd' ' "$ARGV_REL")" "rel.sock" "relative FLEET_TMUX is ignored"
assert_not_contains "$(paste -sd' ' "$ARGV_REL")" "rel-ttd" "relative FLEET_TMUX_TMPDIR is ignored"
assert_contains "$(paste -sd' ' "$ARGV_REL")" "--unsetenv FLEET_TMUX" \
  "relative paths still unset the fleet variables"

# Non-Claude engine: the deny prefix (agy branch) covers the same socket and unsets the three.
ARGV_AGY="$TEST_TMP/argv-fleet-agy.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME"
  export _AP_HOST_FLEET_TMUX="$FLEET_SOCK,9,sess" _AP_HOST_FLEET_TMUX_TMPDIR="$FLEET_TTD" _AP_HOST_FLEET_TMUX_SANDBOX=1
  . "$DENY_LIB"
  NONCLAUDE_HOME_DENY_ACTIVE=1
  NONCLAUDE_HOME_DENY_BWRAP_BIN="$(command -v bwrap || echo /usr/bin/bwrap)"
  NONCLAUDE_HOME_DENY_BWRAP_ARGS=(--unsetenv CLAUDE_CONFIG_DIR)
  tmux_unset_line="$(grep -Fxc "  NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)" "$DENY_LIB")"
  [ "$tmux_unset_line" = 1 ] || exit 1
  eval "$(grep -Fx "  NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)" "$DENY_LIB")"
  ap_fleet_tmux_unsetenv_into NONCLAUDE_HOME_DENY_BWRAP_ARGS
  NONCLAUDE_HOME_DENY_RUNNER=agy
  nonclaude_home_deny_build_prefix
  printf '%s\n' "${NONCLAUDE_HOME_DENY_PREFIX[@]}"
) > "$ARGV_AGY" || fail "agy deny prefix (fleet) failed"
ARGV_AGY_TEXT="$(paste -sd' ' "$ARGV_AGY")"
assert_contains "$ARGV_AGY_TEXT" "--tmpfs $FLEET_UID_PARENT" "non-Claude prefix covers the fleet socket dir"
assert_contains "$ARGV_AGY_TEXT" "--tmpfs $FLEET_TTD/tmux-$UID_NUM" "non-Claude prefix covers FLEET_TMUX_TMPDIR"
assert_contains "$ARGV_AGY_TEXT" "--unsetenv FLEET_TMUX --unsetenv FLEET_TMUX_TMPDIR --unsetenv FLEET_TMUX_SANDBOX" \
  "non-Claude prefix unsets the three fleet variables"
# Same prefix with the three unset adds no fleet mount and no fleet --unsetenv.
ARGV_AGY_BARE="$TEST_TMP/argv-fleet-agy-bare.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  unset _AP_HOST_FLEET_TMUX _AP_HOST_FLEET_TMUX_TMPDIR _AP_HOST_FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME"
  . "$DENY_LIB"
  NONCLAUDE_HOME_DENY_ACTIVE=1
  NONCLAUDE_HOME_DENY_BWRAP_BIN="$(command -v bwrap || echo /usr/bin/bwrap)"
  NONCLAUDE_HOME_DENY_BWRAP_ARGS=(--unsetenv CLAUDE_CONFIG_DIR)
  tmux_unset_line="$(grep -Fxc "  NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)" "$DENY_LIB")"
  [ "$tmux_unset_line" = 1 ] || exit 1
  eval "$(grep -Fx "  NONCLAUDE_HOME_DENY_BWRAP_ARGS+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)" "$DENY_LIB")"
  ap_fleet_tmux_unsetenv_into NONCLAUDE_HOME_DENY_BWRAP_ARGS
  NONCLAUDE_HOME_DENY_RUNNER=agy
  nonclaude_home_deny_build_prefix
  printf '%s\n' "${NONCLAUDE_HOME_DENY_PREFIX[@]}"
) > "$ARGV_AGY_BARE" || fail "agy deny prefix (no fleet) failed"
assert_not_contains "$(paste -sd' ' "$ARGV_AGY_BARE")" "FLEET_TMUX" \
  "non-Claude prefix with the three unset does not mention FLEET_TMUX"

# Negative: drop the fleet --unsetenv hook. The foreground assertion goes red.
MUT_FU="$TEST_TMP/mut-fleet-unset"
rm -rf "$MUT_FU"
mkdir -p "$MUT_FU"
awk '
  /declare -F ap_fleet_tmux_unsetenv_into/ { skip=1 }
  skip && /^  fi$/ { skip=0; next }
  skip { next }
  { print }
' "$SCRIPT" > "$MUT_FU/dispatch-hetero.sh"
grep -q 'ap_fleet_tmux_unsetenv_into SANDBOX_ARGV' "$MUT_FU/dispatch-hetero.sh" \
  && fail "fleet-unset mutant still calls ap_fleet_tmux_unsetenv_into"
FNS_FU="$TEST_TMP/notmux-fns-fleet-unset.sh"
: > "$FNS_FU"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$MUT_FU/dispatch-hetero.sh" >> "$FNS_FU"
done
ARGV_FU="$TEST_TMP/argv-fleet-unset-mut.txt"
(
  unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
  export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
  export _AP_HOST_FLEET_TMUX="$FLEET_SOCK,9,sess" _AP_HOST_FLEET_TMUX_TMPDIR="$FLEET_TTD" _AP_HOST_FLEET_TMUX_SANDBOX=1
  . "$DENY_LIB"
  . "$FNS_FU"
  sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"
  rm -rf "$SANDBOX_TMP"
) > "$ARGV_FU" || fail "mutant (no fleet unsetenv) sandbox_setup failed"
if printf '%s' "$(paste -sd' ' "$ARGV_FU")" | grep -q -- '--unsetenv FLEET_TMUX'; then
  fail "mutant (no fleet unsetenv) still unsets FLEET_TMUX; the negative control is blind"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# --- Part 2: behavioral (real bwrap). Skip with reason when bwrap is missing or
# user namespaces are impossible; Part 1 above already ran.
if ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap not installed: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  echo "主機未跑：bwrap 不在，前景／背景／非 Claude／cc-shim 的沙箱內 env 與假 socket 連線未實跑"
  kill "$FLEET_SERVER" 2>/dev/null || true; wait "$FLEET_SERVER" 2>/dev/null || true
  rm -rf "${FLEET_SHORT:-}"
  finalize_test
  exit 0
fi
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-sandbox-notmux] bwrap cannot create a namespace on this host: behavioral cases (a)-(c) and mutant (d) are skipped, not passed"
  echo "主機未跑：bwrap 無法建 namespace，前景／背景／非 Claude／cc-shim 的沙箱內 env 與假 socket 連線未實跑"
  kill "$FLEET_SERVER" 2>/dev/null || true; wait "$FLEET_SERVER" 2>/dev/null || true
  rm -rf "${FLEET_SHORT:-}"
  finalize_test
  exit 0
fi

# Python listener is a fake endpoint; never start or connect to tmux.
OWN_MARK="s$$"
OWN_DIR="$FLEET_UID_PARENT"
OWN_SOCK="$FLEET_SOCK"
TMUX_DIR="$FLEET_UID_PARENT"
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
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -Fxq -- "$OWN_MARK"; then SOCK_SEEN=0; fi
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
    sh -c "ls -A -- '$OWN_DIR'" 2>/dev/null | grep -Fxq -- "$OWN_MARK"; then SOCK_SEEN=0; fi
assert_eq "$SOCK_SEEN" "0" "mutant (no tmpfs): unmasked argv lists the fake socket file (c control)"

# Fleet live probes (this host can create a namespace). The child is started
# with the fleet vars in the environment; --unsetenv must drop them, and the
# socket mount must make the fake socket unreachable. No tmux binary is used.
fleet_live() { # <label> <argv-file> <sock> <sibling-or-empty>
  local label="$1" file="$2" sock="$3" sibling="${4:-}"
  local -a args=()
  mapfile -t args < "$file"
  local out="" rc=0
  if [ "${args[-1]:-}" = "--" ]; then
    args+=(sh -c 'printf "FT=[%s]\nTT=[%s]\nTS=[%s]\nTM=[%s]\n" "${FLEET_TMUX-}" "${FLEET_TMUX_TMPDIR-}" "${FLEET_TMUX_SANDBOX-}" "${TMUX-}"; if python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(1); s.connect(sys.argv[1])" "$1" 2>/dev/null; then echo SOCK_UP; else echo SOCK_DOWN; fi; if [ -n "$2" ]; then if [ -e "$2" ]; then echo SIB_OK; else echo SIB_GONE; fi; fi' _ "$sock" "$sibling")
  else
    args+=(-- sh -c 'printf "FT=[%s]\nTT=[%s]\nTS=[%s]\nTM=[%s]\n" "${FLEET_TMUX-}" "${FLEET_TMUX_TMPDIR-}" "${FLEET_TMUX_SANDBOX-}" "${TMUX-}"; if python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(1); s.connect(sys.argv[1])" "$1" 2>/dev/null; then echo SOCK_UP; else echo SOCK_DOWN; fi; if [ -n "$2" ]; then if [ -e "$2" ]; then echo SIB_OK; else echo SIB_GONE; fi; fi' _ "$sock" "$sibling")
  fi
  out="$(env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR \
    FLEET_TMUX="$sock,9,sess" FLEET_TMUX_TMPDIR="$FLEET_TTD" FLEET_TMUX_SANDBOX=1 TMUX="host-tmux" \
    "${args[@]}" 2>"$TEST_TMP/fleet-live.err")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    fail "${label}: bwrap failed (rc=$rc): $(tail -n 5 "$TEST_TMP/fleet-live.err")"
    return
  fi
  if [ "$label" != "author socket inside working directory" ]; then
  assert_contains "$out" "FT=[]" "${label}: sandbox env has no FLEET_TMUX"
  assert_contains "$out" "TT=[]" "${label}: sandbox env has no FLEET_TMUX_TMPDIR"
  assert_contains "$out" "TS=[]" "${label}: sandbox env has no FLEET_TMUX_SANDBOX"
  assert_contains "$out" "TM=[]" "${label}: sandbox env has no TMUX"
  fi
  assert_contains "$out" "SOCK_DOWN" "${label}: fake socket is not reachable"
  if [ -n "$sibling" ]; then
    assert_contains "$out" "SIB_OK" "${label}: sibling file remains visible"
  fi
}
fleet_live "foreground cc-shim" "$ARGV_FG" "$FLEET_SOCK" ""
fleet_live "background cc-shim" "$ARGV_BG" "$FLEET_SOCK" ""
fleet_live "non-Claude agy" "$ARGV_AGY" "$FLEET_SOCK" ""
fleet_live "plain socket file" "$ARGV_PLAIN" "$PLAIN_SOCK" "$PLAIN_DIR/other"
fleet_live "author socket inside working directory" "$ARGV_AUTHOR" "$PLAIN_SOCK" "$PLAIN_DIR/other"
kill "$FLEET_SERVER" 2>/dev/null || true; wait "$FLEET_SERVER" 2>/dev/null || true
rm -rf "$FLEET_SHORT"

finalize_test
