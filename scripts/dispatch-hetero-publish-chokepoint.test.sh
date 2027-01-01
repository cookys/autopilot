#!/usr/bin/env bash
# scripts/dispatch-hetero-publish-chokepoint.test.sh — publish_candidate_branch
# must re-check publish_public_guard at the push choke point (01MATMAXSK):
# a github.com / data-class-internal destination is refused even if preflight
# was bypassed, AUTOPILOT_DISABLE_PUBLISH_BRANCH refuses everything, and a
# missing guard function refuses fail-closed. Extracts the real functions
# from dispatch-hetero.sh; no network, no real origin.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${REPO_ROOT}/scripts/dispatch-hetero.sh"

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$REPO_ROOT/scripts/lib/fast-tmp.sh" ] && . "$REPO_ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-hetero-publish-chokepoint.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

GITCFG="${TMP_ROOT}/gitconfig"; : > "$GITCFG"
export GIT_CONFIG_GLOBAL="$GITCFG" GIT_CONFIG_SYSTEM="$GITCFG"
export HOME="${TMP_ROOT}/home"; mkdir -p "$HOME"
unset AUTOPILOT_DISABLE_PUBLISH_BRANCH

# Extract each guard function individually: from its ^<fn>() line to just before
# the next top-level function definition (the guard embeds a node heredoc whose
# bare `}` lines make a ^}-anchored range truncate it).
GUARD_EXTRACT="${TMP_ROOT}/guard-fns.sh"; : > "$GUARD_EXTRACT"
for _fn in publish_public_dest_host publish_public_ssh_hostname publish_public_norm_host publish_public_dest_repo publish_public_guard; do
  _start="$(grep -n "^${_fn}() {" "$SRC" | head -1 | cut -d: -f1)"
  _next="$(awk -v s="$_start" 'NR>s && /^[a-z_][a-z0-9_]*\(\) \{/ {print NR; exit}' "$SRC")"
  [ -n "$_start" ] && [ -n "$_next" ] || { echo "FAIL: cannot bound $_fn"; exit 1; }
  sed -n "${_start},$((_next - 1))p" "$SRC" >> "$GUARD_EXTRACT"
done
CHOK_E="${TMP_ROOT}/chokepoint-fn.sh"
awk '/^publish_candidate_branch\(\)/{f=1} f{print} f&&/^\}$/{exit}' "$SRC" > "$CHOK_E"
[ -s "$GUARD_EXTRACT" ] && [ -s "$CHOK_E" ] || { echo "FAIL: extraction empty"; exit 1; }
bash -n "$GUARD_EXTRACT" && bash -n "$CHOK_E" || { echo "FAIL: extraction syntax"; exit 1; }
bash -c 'source "$1"; for f in publish_public_dest_host publish_public_ssh_hostname publish_public_norm_host publish_public_dest_repo publish_public_guard; do declare -F "$f" >/dev/null || { echo "missing $f"; exit 1; }; done' _ "$GUARD_EXTRACT" || { echo "FAIL: guard extraction incomplete"; exit 1; }

R="${TMP_ROOT}/repo"; git init -q "$R"
git -C "$R" config user.name t; git -C "$R" config user.email t@example.invalid
printf 'x\n' > "$R/x"; git -C "$R" add x; git -C "$R" commit -qm init
SHA="$(git -C "$R" rev-parse HEAD)"
# Public destination: explicit github.com (hermetic — no ssh alias / home config).
git -C "$R" remote add origin https://github.com/example/public-repo.git
# Private local destination for the kill-switch case (host is a path, not github.com).
git init -q --bare "${TMP_ROOT}/private.git"
git -C "$R" remote add private "${TMP_ROOT}/private.git"

pass=0; fail=0
check() { # $1 desc $2 expected-rc $3 actual-rc $4 output-must-contain $5 output
  if [ "$2" = "$3" ] && printf '%s' "$5" | grep -q -- "$4"; then echo "PASS: $1"; pass=$((pass+1));
  else echo "FAIL: $1 (rc=$3 want $2; out=$5)"; fail=$((fail+1)); fi
}

run_case() { # $1 label; rest = env assignments applied inside
  local label="$1"; shift
  ( cd "$R" && env "$@" SELF_DIR="$REPO_ROOT/scripts" REPO_ROOT="$R" BRANCH="lane/test" \
      bash -c 'base_repo_git() { git -C "$REPO_ROOT" "$@"; }; source "$1"; source "$2"; publish_candidate_branch origin "$3"' \
      _ "$GUARD_EXTRACT" "$CHOK_E" "$SHA" ) 2>&1
}

# 1. Public github.com destination refused at the choke point.
out="$(run_case public)"; rc=$?
check "github.com destination refused" 1 "$rc" "publish_public_refused" "$out"

# 2. Kill switch refuses even a non-github destination.
out="$(cd "$R" && AUTOPILOT_DISABLE_PUBLISH_BRANCH=1 SELF_DIR="$REPO_ROOT/scripts" REPO_ROOT="$R" BRANCH="lane/test" \
  bash -c 'base_repo_git() { git -C "$REPO_ROOT" "$@"; }; source "$1"; source "$2"; publish_candidate_branch private "$3"' _ "$GUARD_EXTRACT" "$CHOK_E" "$SHA" 2>&1)"; rc=$?
check "kill switch refuses local destination" 1 "$rc" "AUTOPILOT_DISABLE_PUBLISH_BRANCH" "$out"

# 2b. Kill switch matching is case-insensitive (TRUE also refuses).
out="$(cd "$R" && AUTOPILOT_DISABLE_PUBLISH_BRANCH=TRUE SELF_DIR="$REPO_ROOT/scripts" REPO_ROOT="$R" BRANCH="lane/test" \
  bash -c 'base_repo_git() { git -C "$REPO_ROOT" "$@"; }; source "$1"; source "$2"; publish_candidate_branch private "$3"' _ "$GUARD_EXTRACT" "$CHOK_E" "$SHA" 2>&1)"; rc=$?
check "kill switch TRUE refuses local destination" 1 "$rc" "AUTOPILOT_DISABLE_PUBLISH_BRANCH" "$out"

# 3. Guard function missing -> fail closed, no push.
out="$(cd "$R" && SELF_DIR="$REPO_ROOT/scripts" REPO_ROOT="$R" BRANCH="lane/test" \
  bash -c 'base_repo_git() { git -C "$REPO_ROOT" "$@"; }; source "$1"; source "$2"; unset -f publish_public_guard; publish_candidate_branch origin "$3"' _ "$GUARD_EXTRACT" "$CHOK_E" "$SHA" 2>&1)"; rc=$?
check "missing guard refuses fail-closed" 1 "$rc" "fail-closed" "$out"

echo "dispatch-hetero-publish-chokepoint: $pass pass, $fail fail"
[ "$fail" -eq 0 ]
