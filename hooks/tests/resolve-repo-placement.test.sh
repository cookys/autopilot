#!/usr/bin/env bash
# resolve-repo-placement.test.sh — one answer per repo for where its worktrees and handoffs go
# (plan docs/plans/2026-10-12-worktree-placement.md, D1/D8/D12): the same answer from the main
# checkout and from a linked worktree, a temp-dir fallback when there is no non-bare main checkout,
# and handoff keys that are per repo (manual) and per worktree (/clear).

set -uo pipefail
export AUTOPILOT_FAST_ROOT=off   # the in-repo placement is under test; a host fast disk must not leak in
. "$(dirname "$0")/lib.sh"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
R="$REPO_ROOT/scripts/resolve-repo-placement.js"

PASS=0; FAIL=0
ok() { PASS=$((PASS+1)); printf 'ok — %s\n' "$1"; }
no() { FAIL=$((FAIL+1)); printf 'FAIL — %s\n     want: %s\n     got:  %s\n' "$1" "$2" "$3"; }
eq() { [ "$2" = "$3" ] && ok "$1" || no "$1" "$2" "$3"; }
ne() { [ "$2" != "$3" ] && ok "$1" || no "$1" "not $2" "$3"; }

TMP="$(cd "$(mktemp -d)" && pwd -P)"; trap 'rm -rf "$TMP"; cleanup_test_tmp' EXIT
export HOME="$TMP/home" TMPDIR="$TMP/tmp"; mkdir -p "$HOME" "$TMPDIR"
export GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
G() { git -C "$1" "${@:2}" >/dev/null 2>&1; }
mkrepo() { mkdir -p "$1"; G "$1" init -q -b develop; G "$1" commit -q --allow-empty -m init; }
field() { node -e 'const v=JSON.parse(require("fs").readFileSync(0,"utf8"))[process.argv[1]];process.stdout.write(v===null?"null":String(v))' "$1"; }
rp() { node "$R" "$@" 2>/dev/null; }

A="$TMP/a/proj"; mkrepo "$A"
G "$A" worktree add -q -b feat/x "$TMP/a-wt1"
G "$A" worktree add -q -b feat/y "$TMP/a-wt2"

# 1. main: the same main checkout and identity from the main checkout and from a linked worktree.
eq "main from the main checkout" "$A" "$(rp main --from "$A" | field main_checkout)"
eq "main from a linked worktree is the main checkout" "$A" "$(rp main --from "$TMP/a-wt1" | field main_checkout)"
eq "identity is the same from both" "$(rp main --from "$A" | field repo_identity)" "$(rp main --from "$TMP/a-wt1" | field repo_identity)"
eq "not a fallback" "false" "$(rp main --from "$TMP/a-wt1" | field fallback)"
eq "behind is null without an upstream" "null" "$(rp main --from "$A" | field behind)"

# 2. behind counts the main checkout's branch against its upstream.
U="$TMP/u"; G "$TMP" clone -q "$A" "$U"; G "$A" commit -q --allow-empty -m ahead
G "$U" fetch -q origin
eq "behind counts commits behind upstream" "1" "$(rp main --from "$U" | field behind)"

# 3. worktree: a template under <main>/.claude/worktrees, the directory created, from either checkout.
rm -rf "$A/.claude"
T1="$(rp worktree --prefix hetero --slug feat/x --from "$TMP/a-wt1")"
eq "template from a linked worktree is under the main checkout" "$A/.claude/worktrees/hetero-feat-x-XXXXXX" "$T1"
[ -d "$A/.claude/worktrees" ] && ok "worktree creates <main>/.claude/worktrees" || no "worktree creates <main>/.claude/worktrees" "dir" "missing"
eq "template from the main checkout is the same" "$T1" "$(rp worktree --prefix hetero --slug feat/x --from "$A")"
W="$(mktemp -u -d "$T1")"; G "$A" worktree add -q --detach "$W" HEAD
case "$W" in "$A/.claude/worktrees/hetero-feat-x-"??????) ok "mktemp fills the template" ;; *) no "mktemp fills the template" "$A/.claude/worktrees/hetero-feat-x-??????" "$W" ;; esac
# 3b. a host fast disk (AUTOPILOT_FAST_ROOT) takes the worktree out of the repo (root fs stays free); "off" keeps it in the repo.
# The fixture fastroot shares the test disk with $A, so the "another disk" case pins a different
# dev through the AUTOPILOT_TEST_FAST_DEV seam (a fixture's "second disk" may live on the same
# real filesystem). The same-disk case must run first: the other one mkdir's the fast worktrees dir.
# A different device is no longer enough on its own (fleet 01MB3NYYH085V4KM5HTBEFVDEY): `/` is
# measured first, so these cases also pin the space side through AUTOPILOT_TEST_FAKE_STATFS —
# otherwise the answer would depend on how much room the host's `/` happens to have.
mkdir -p "$TMP/fastroot"
GiB=$((1024 * 1024 * 1024))
# space_json <sys total> <sys free> <fast root> <fast total> <fast free>
space_json() { printf '{"mounts":[{"root":"/","total_bytes":%d,"free_bytes":%d},{"root":"%s","total_bytes":%d,"free_bytes":%d}]}\n' "$1" "$2" "$3" "$4" "$5"; }
# `/` short: 100 GiB total is under the 500 GiB line, so the 25 GiB floor applies and 10 GiB free fails it.
space_json "$((100 * GiB))" "$((10 * GiB))" "$TMP/fastroot" "$((2000 * GiB))" "$((500 * GiB))" > "$TMP/statfs-short-sys.json"
# `/` roomy: 50 GiB free clears the 25 GiB floor.
space_json "$((100 * GiB))" "$((50 * GiB))" "$TMP/fastroot" "$((2000 * GiB))" "$((500 * GiB))" > "$TMP/statfs-roomy-sys.json"
# both short: the fast root is 2000 GiB (>= 500 GiB => 100 GiB floor) with only 50 GiB free.
space_json "$((100 * GiB))" "$((10 * GiB))" "$TMP/fastroot" "$((2000 * GiB))" "$((50 * GiB))" > "$TMP/statfs-both-short.json"
# Same-disk fast root (fleet 01MB30XNN891MBFXA979TJMBB3): a fast root on the main checkout's own
# filesystem does not move the worktree off the system disk, so it is not chosen, and nothing is
# created under it (the dev comparison runs before any mkdir).
eq "fast root same disk as the checkout: template stays under the repo" "$T1" "$(AUTOPILOT_FAST_ROOT="$TMP/fastroot" rp worktree --prefix hetero --slug feat/x --from "$A")"
[ ! -d "$TMP/fastroot/hetero-wt" ] && ok "same-disk fast root: nothing created under the fast root" || no "same-disk fast root: nothing created under the fast root" "absent" "present"
eq "fast root on another disk with a short system disk: worktree template under <root>/hetero-wt" "$TMP/fastroot/hetero-wt/hetero-feat-x-XXXXXX" "$(AUTOPILOT_TEST_FAST_DEV=2004318071 AUTOPILOT_TEST_FAKE_STATFS="$TMP/statfs-short-sys.json" AUTOPILOT_FAST_ROOT="$TMP/fastroot" rp worktree --prefix hetero --slug feat/x --from "$A")"
eq "fast root on another disk but the system disk has room: template stays under the repo" "$T1" "$(AUTOPILOT_TEST_FAST_DEV=2004318071 AUTOPILOT_TEST_FAKE_STATFS="$TMP/statfs-roomy-sys.json" AUTOPILOT_FAST_ROOT="$TMP/fastroot" rp worktree --prefix hetero --slug feat/x --from "$A")"
eq "system disk and fast root both short: template stays under the repo" "$T1" "$(AUTOPILOT_TEST_FAST_DEV=2004318071 AUTOPILOT_TEST_FAKE_STATFS="$TMP/statfs-both-short.json" AUTOPILOT_FAST_ROOT="$TMP/fastroot" rp worktree --prefix hetero --slug feat/x --from "$A")"
eq "fast root off: template stays under the repo" "$T1" "$(AUTOPILOT_FAST_ROOT=off rp worktree --prefix hetero --slug feat/x --from "$A")"
eq "fast root missing dir: template stays under the repo" "$T1" "$(AUTOPILOT_FAST_ROOT="$TMP/nope" rp worktree --prefix hetero --slug feat/x --from "$A")"
eq "a worktree inside .claude/worktrees still answers the main checkout" "$A" "$(rp main --from "$W" | field main_checkout)"

# 4. Fallback: a bare repo has no main checkout; the template stays in the temp dir and says so.
B="$TMP/bare.git"; G "$TMP" init -q --bare -b develop "$B"; G "$A" push -q "$B" develop
G "$B" worktree add -q "$TMP/b-wt" develop
eq "bare repo: fallback" "true" "$(rp main --from "$TMP/b-wt" | field fallback)"
eq "bare repo: no main checkout" "null" "$(rp main --from "$TMP/b-wt" | field main_checkout)"
eq "bare repo: temp-dir template" "$TMPDIR/foreman-r1-XXXXXX" "$(rp worktree --prefix foreman --slug r1 --from "$TMP/b-wt")"
ERR="$(node "$R" worktree --prefix foreman --slug r1 --from "$TMP/b-wt" 2>&1 >/dev/null)"
case "$ERR" in *"temp dir"*) ok "fallback says so on stderr" ;; *) no "fallback says so on stderr" "*temp dir*" "$ERR" ;; esac

# 4b. mkdir fails (`.claude` is a file): temp-dir template, the reason on stderr, exit 0.
M="$TMP/m"; mkrepo "$M"; : > "$M/.claude"
eq "mkdir failure: temp-dir template" "$TMPDIR/batch-r2-XXXXXX" "$(rp worktree --prefix batch --slug r2 --from "$M")"
ERR="$(node "$R" worktree --prefix batch --slug r2 --from "$M" 2>&1 >/dev/null)"
case "$ERR" in *"cannot create"*"temp dir"*) ok "mkdir failure says why on stderr" ;; *) no "mkdir failure says why on stderr" "*cannot create*temp dir*" "$ERR" ;; esac
(node "$R" worktree --prefix batch --slug r2 --from "$M" >/dev/null 2>&1); eq "mkdir failure exits 0" "0" "$?"

# 5. Separate --git-dir: the common dir is not `.git` ⇒ fallback.
S="$TMP/sep"; mkdir -p "$S/wt"; git --git-dir="$S/store" --work-tree="$S/wt" init -q -b develop >/dev/null 2>&1
eq "separate git dir: fallback" "true" "$(GIT_DIR="$S/store" GIT_WORK_TREE="$S/wt" node "$R" main --from "$S/wt" 2>/dev/null | field fallback)"

# 6. Handoff: manual is per repo (shared by worktrees, distinct for same-named repos); /clear is per worktree.
B2="$TMP/b/proj"; mkrepo "$B2"
M_A="$(rp handoff --route manual --from "$A")"
eq "manual: same path from a linked worktree" "$M_A" "$(rp handoff --route manual --from "$TMP/a-wt2")"
ne "manual: two repos named proj get different paths" "$M_A" "$(rp handoff --route manual --from "$B2")"
case "$M_A" in "$HOME/.autopilot/handoff-manual/proj-"????????.md) ok "manual: <basename>-<8 hex>.md under ~/.autopilot/handoff-manual" ;; *) no "manual path shape" "$HOME/.autopilot/handoff-manual/proj-XXXXXXXX.md" "$M_A" ;; esac
G "$B" worktree add -q -b feat/z "$TMP/b-wt2"
eq "manual: a bare repo's worktrees share one path" "$(rp handoff --route manual --from "$TMP/b-wt")" "$(rp handoff --route manual --from "$TMP/b-wt2")"
case "$(rp handoff --route manual --from "$TMP/b-wt")" in "$HOME/.autopilot/handoff-manual/bare-"????????.md) ok "manual: a bare repo is named without .git" ;; *) no "manual: bare repo name" "bare-XXXXXXXX.md" "$(rp handoff --route manual --from "$TMP/b-wt")" ;; esac
C1="$(rp handoff --route clear --from "$TMP/a-wt1")"
ne "clear: two worktrees of one repo differ" "$C1" "$(rp handoff --route clear --from "$TMP/a-wt2")"
eq "clear: sha1 of the realpath toplevel" "$HOME/.autopilot/handoff/$(printf '%s' "$TMP/a-wt1" | sha1sum | cut -d' ' -f1).md" "$C1"
NR="$TMP/plain"; mkdir -p "$NR"
case "$(rp handoff --route manual --from "$NR")" in "$HOME/.autopilot/handoff-manual/plain-"????????.md) ok "manual outside a repo: cwd name" ;; *) no "manual outside a repo" "plain-XXXXXXXX.md" "$(rp handoff --route manual --from "$NR")" ;; esac

# 7. Exit codes.
(node "$R" worktree --prefix hetero --slug x >/dev/null 2>&1); eq "worktree without --from exits 2" "2" "$?"
(node "$R" worktree --prefix hetero --slug x --from "$NR" >/dev/null 2>&1); eq "worktree outside a repo exits 1" "1" "$?"
(node "$R" handoff --route clear --from "$NR" >/dev/null 2>&1); eq "clear outside a repo exits 1" "1" "$?"
(node "$R" handoff --route other --from "$A" >/dev/null 2>&1); eq "unknown route exits 2" "2" "$?"
(node "$R" worktree --prefix 'a/b' --slug x --from "$A" >/dev/null 2>&1); eq "prefix with a slash exits 2" "2" "$?"
(node "$R" nope >/dev/null 2>&1); eq "unknown subcommand exits 2" "2" "$?"
(node "$R" main --from >/dev/null 2>&1); eq "flag without a value exits 2" "2" "$?"

# Test-sandbox guard: with the marker set, a worktree parent outside the test temp roots fails (negative control: unpinned = red).
GUARD_OUT="$TMP/guard-out"; mkdir -p "$GUARD_OUT"
(AUTOPILOT_TEST_TMP_ROOTS="$TMP/only-here" AUTOPILOT_FAST_ROOT="$GUARD_OUT" node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: parent outside test roots exits 3" "3" "$?"
(AUTOPILOT_TEST_TMP_ROOTS="$GUARD_OUT" AUTOPILOT_FAST_ROOT="$GUARD_OUT" node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: parent inside test roots passes" "0" "$?"
(AUTOPILOT_TEST_TMP_ROOTS="$TMP/only-here" AUTOPILOT_FAST_ROOT=off node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: AUTOPILOT_FAST_ROOT=off passes" "0" "$?"
cat > "$TMP/lib-pin-probe.sh" <<'EOF'
# Entry first with stdout open (the re-executed inner run's stdout IS the
# answer); only lib.sh's own noise is suppressed.
. "$1/hooks/tests/isolate-entry.sh"
. "$1/hooks/tests/lib.sh" >/dev/null 2>&1
[ -n "$TEST_TMP" ] || { echo 0; exit; }
case ":$AUTOPILOT_TEST_TMP_ROOTS" in *":$TEST_TMP"*) ;; *) echo 0; exit;; esac
case "$AUTOPILOT_FAST_ROOT" in "$TEST_TMP"/*) echo 1;; *) echo 0;; esac
EOF
LIBPIN="$(HOME=/nonexistent/lib-probe AUTOPILOT_FAST_ROOT="/host/preset/fast-root" bash "$TMP/lib-pin-probe.sh" "$REPO_ROOT")"
eq "lib.sh pins the parent under TEST_TMP despite a preset host AUTOPILOT_FAST_ROOT" "1" "$LIBPIN"

# lib.sh pin must be effective: the fast root exists, so the resolved worktree parent lands under TEST_TMP (not the in-repo fallback).
# The pinned fast root sits on the test disk (same dev as $A); the seam pins a different dev, so the
# pin keeps meaning "worktree on another disk" (fleet 01MB30XNN891MBFXA979TJMBB3). The space side is
# pinned the same way (fleet 01MB3NYYH085V4KM5HTBEFVDEY): `/` reads short, the pinned fast root
# roomy, so the answer does not depend on the host's real `/`. TEST_TMP is only known after lib.sh
# runs, so the fixture is written inside the probe.
cat > "$TMP/lib-parent-probe.sh" <<'EOF'
. "$1/hooks/tests/isolate-entry.sh"
. "$1/hooks/tests/lib.sh" >/dev/null 2>&1
[ -n "$TEST_TMP" ] || { echo 0; exit; }
GiB=$((1024 * 1024 * 1024))
printf '{"mounts":[{"root":"/","total_bytes":%d,"free_bytes":%d},{"root":"%s","total_bytes":%d,"free_bytes":%d}]}\n' \
  "$((100 * GiB))" "$((10 * GiB))" "$TEST_TMP/fast-root" "$((2000 * GiB))" "$((500 * GiB))" \
  > "$TEST_TMP/probe-statfs.json"
export AUTOPILOT_TEST_FAKE_STATFS="$TEST_TMP/probe-statfs.json"
node "$1/scripts/resolve-repo-placement.js" worktree --prefix hetero --slug p --from "$2" 2>/dev/null | head -1
echo "|$TEST_TMP"
EOF
LIBPARENT="$(env -u AUTOPILOT_FAST_ROOT AUTOPILOT_TEST_FAST_DEV=2004318071 HOME=/nonexistent/lib-probe bash "$TMP/lib-parent-probe.sh" "$REPO_ROOT" "$A")"
case "$LIBPARENT" in *'/hetero-wt/'*"|"*) ;; *) LIBPARENT="" ;; esac
LP_PATH="${LIBPARENT%%|*}"; LP_TMP="${LIBPARENT##*|}"
case "$LP_PATH" in "$LP_TMP"/fast-root/hetero-wt/*) ok "lib.sh pin: resolved worktree parent is under TEST_TMP" ;; *) no "lib.sh pin: resolved worktree parent under TEST_TMP" "$LP_TMP/fast-root/hetero-wt/..." "$LIBPARENT" ;; esac

# Sandbox HOME without TEST_TMP_ROOTS: parent outside HOME exits 3 (negative control), inside HOME passes, real-looking HOME is untouched.
SBH="/tmp/autopilot-test-home-$$"; mkdir -p "$SBH/fr"
(env -u AUTOPILOT_TEST_TMP_ROOTS HOME="$SBH" AUTOPILOT_FAST_ROOT="$GUARD_OUT" node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: sandbox HOME + parent outside HOME exits 3" "3" "$?"
(env -u AUTOPILOT_TEST_TMP_ROOTS HOME="$SBH" AUTOPILOT_FAST_ROOT="$SBH/fr" node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: sandbox HOME + parent inside HOME passes" "0" "$?"
(env -u AUTOPILOT_TEST_TMP_ROOTS HOME="/srv/example-nonsandbox" AUTOPILOT_FAST_ROOT="$GUARD_OUT" node "$R" worktree --prefix hetero --slug g --from "$A" >/dev/null 2>&1); eq "guard: non-sandbox HOME is not guarded" "0" "$?"
rm -rf "$SBH"

printf '\n%s passed, %s failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
