#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# nonclaude-home-missing-home.test.sh — a home WITHOUT Claude config paths still
# dispatches (Fleet-Task 01MAMFMJ6FAQAPX0EK9VZ8AKZS).
#
# sandbox_setup's ~/.claude and ~/.claude.json masks used to be added whenever
# [ -d ] / [ -f ] followed a symlink, so a symlinked ~/.claude put a symlink in
# bwrap's mount-destination slot ("Can't bind mount ... No such file or
# directory", the agy_bind_target lesson) and aborted the whole dispatch. The
# masks are now added only when the path EXISTS after full symlink resolution;
# a missing or dangling-symlink path gets no mask, a live symlink is masked at
# its resolved target, and the user's directory is never created.
#
# Part 1 (no bwrap): the deny plan (nonclaude-home-deny.js resolve-args) for the
#   four Claude config paths — absent / present / dangling symlink / live
#   symlink — emits mounts only for existing paths, at resolved targets.
# Part 2 (no bwrap): the SANDBOX_ARGV masks, extracted from sandbox_setup, for
#   the same four layouts — absent/dangling: no mask; present: mask at the
#   canonical path; live symlink: mask at the resolved target, never the link.
# Part 3 (real bwrap, skipped when namespaces are unavailable): the assembled
#   argv actually runs (`bwrap ... true`) for every layout — the pre-fix
#   live-symlink argv is what aborted the dispatch.
#
# HOME is always a mktemp sandbox; the real ~/.claude is never read.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
DENY_JS="$REPO_ROOT/scripts/lib/nonclaude-home-deny.js"
DISPATCH_QUIET=1

# plan_mounts <fake-home>: mounts (tmpfs dirs + ro-bind files) the deny plan
# emits for paths UNDER the fake home, one per line. Mounts outside the fake
# home (passwd-homedir roots, CLAUDE_CONFIG_DIR of the test process) ignored.
plan_mounts() {
  node -e '
    const { resolveDenyPlan } = require(process.argv[1]);
    const home = process.argv[2];
    const plan = resolveDenyPlan({ home, claudeConfigDir: "" });
    const under = (p) => p === home || p.startsWith(home + "/");
    for (const d of plan.deniedDirs) if (under(d)) process.stdout.write("dir " + d + "\n");
    for (const f of plan.deniedFiles) if (under(f)) process.stdout.write("file " + f + "\n");
  ' "$DENY_JS" "$1" 2>/dev/null
}

# --- Part 1: the deny plan skips absent paths, masks existing ones -----------
P1="$TEST_TMP/p1-home"; mkdir -p "$P1"
assert_eq "$(plan_mounts "$P1")" "" "deny plan: home with none of the four paths emits no mounts under it"

mkdir -p "$P1/.claude" "$P1/.claude-pools" "$P1/.claude-profiles"
printf 'x' > "$P1/.claude.json"
PLAN="$(plan_mounts "$P1")"
assert_contains "$PLAN" "dir $P1/.claude" "deny plan: existing ~/.claude is masked"
assert_contains "$PLAN" "dir $P1/.claude-pools" "deny plan: existing ~/.claude-pools is masked"
assert_contains "$PLAN" "dir $P1/.claude-profiles" "deny plan: existing ~/.claude-profiles is masked"
assert_contains "$PLAN" "file $P1/.claude.json" "deny plan: existing ~/.claude.json is masked"

P2="$TEST_TMP/p2-home"; mkdir -p "$P2"
ln -s "$P2/gone" "$P2/.claude"
ln -s "$P2/gone2" "$P2/.claude.json"
ln -s "$P2/gone3" "$P2/.claude-pools"
ln -s "$P2/gone4" "$P2/.claude-profiles"
assert_eq "$(plan_mounts "$P2")" "" "deny plan: dangling symlinks for all four paths emit no mounts"

P3="$TEST_TMP/p3-home"; mkdir -p "$P3/target-dir"
printf 'x' > "$P3/target-file"
ln -s "$P3/target-dir" "$P3/.claude"
ln -s "$P3/target-file" "$P3/.claude.json"
PLAN="$(plan_mounts "$P3")"
assert_contains "$PLAN" "dir $P3/target-dir" "deny plan: live-symlinked ~/.claude is masked at its resolved target"
assert_contains "$PLAN" "file $P3/target-file" "deny plan: live-symlinked ~/.claude.json is masked at its resolved target"
assert_not_contains "$PLAN" "$P3/.claude" "deny plan: the symlink path itself is never a mount destination"

# --- Part 2: SANDBOX_ARGV masks, extracted from sandbox_setup ----------------
FNS="$TEST_TMP/sbx-fns.sh"
: > "$FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

argv_for() { # argv_for <fake-home> -> space-joined SANDBOX_ARGV on stdout
  local home="$1" wt="$TEST_TMP/wt-$$"
  mkdir -p "$wt"
  (
    export HOME="$home" WT="$wt" RUNNER_RESOLVED=1 IS_CCSHIM=1
    . "$FNS"
    sandbox_setup >/dev/null 2>&1 || exit 9
    printf '%s\n' "${SANDBOX_ARGV[*]}"
    rm -rf "$SANDBOX_TMP"
  )
}

A="$TEST_TMP/argv-home"; mkdir -p "$A"
OUT="$(argv_for "$A")" || fail "sandbox_setup (all four absent) failed"
assert_not_contains "$OUT" "/empty $A/.claude" "all four absent: no ~/.claude mask"
assert_not_contains "$OUT" "ro-bind /dev/null $A/.claude.json" "all four absent: no ~/.claude.json mask"

B="$TEST_TMP/argv-home-b"; mkdir -p "$B/.claude"; printf 'x' > "$B/.claude.json"
OUT="$(argv_for "$B")" || fail "sandbox_setup (paths present) failed"
assert_contains "$OUT" "/empty $B/.claude" "present: ~/.claude masked"
assert_contains "$OUT" "ro-bind /dev/null $B/.claude.json" "present: ~/.claude.json masked"

C="$TEST_TMP/argv-home-c"; mkdir -p "$C"
ln -s "$C/gone" "$C/.claude"; ln -s "$C/gone2" "$C/.claude.json"
OUT="$(argv_for "$C")" || fail "sandbox_setup (dangling symlinks) failed"
assert_not_contains "$OUT" " $C/.claude" "dangling symlink: no ~/.claude mask"
assert_not_contains "$OUT" " $C/.claude.json" "dangling symlink: no ~/.claude.json mask"

D="$TEST_TMP/argv-home-d"; mkdir -p "$D/target-dir"; printf 'x' > "$D/target-file"
ln -s "$D/target-dir" "$D/.claude"; ln -s "$D/target-file" "$D/.claude.json"
OUT="$(argv_for "$D")" || fail "sandbox_setup (live symlinks) failed"
assert_contains "$OUT" "/empty $D/target-dir" "live symlink: ~/.claude masked at the resolved target"
assert_contains "$OUT" "ro-bind /dev/null $D/target-file" "live symlink: ~/.claude.json masked at the resolved target"
assert_not_contains "$OUT" " $D/.claude " "live symlink: the link path itself is never a mount destination"

# --- Part 3 (real bwrap): the assembled argv runs for every layout -----------
if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  for H in "$A" "$B" "$C" "$D"; do
    # SANDBOX_ARGV is a worker prefix; `true` stands in for the worker command.
    if ( export HOME="$H" WT="$TEST_TMP/wt-$$" RUNNER_RESOLVED=1 IS_CCSHIM=1
         . "$FNS"
         sandbox_setup >/dev/null 2>&1 || exit 9
         "${SANDBOX_ARGV[@]}" true ) >/dev/null 2>&1; then
      assert_eq "0" "0" "bwrap argv runs: home layout $H"
    else
      assert_eq "0" "1" "bwrap argv runs: home layout $H"
    fi
  done
else
  echo "SKIP [nonclaude-home-missing-home] bwrap cannot create a namespace on this host (host rerun covers Part 3)"
fi

finalize_test
