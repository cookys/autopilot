#!/usr/bin/env bash
# opencode_seal_git_setup (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K): the sealed git
# dir must prepare cleanly when the source repo and the sealed dir sit on
# DIFFERENT filesystems (pack-objects streams via --stdout into
# `GIT_DIR=<sealed> git index-pack --stdin`, so no temporary pack is staged in
# the source repo's .git — the old direct-write form died with EXDEV), and every
# step failure must leave a diagnostic in OPENCODE_SEAL_GIT_ERR:
# "<step>: <first 3 lines of git stderr, sanitized>".
#
# The function is extracted with sed and eval'd — the whole dispatch rail (and
# bwrap) never runs. The pre-fix function is pulled from git history and must go
# RED on the same cross-device scenario; a sed-reverted copy of the new function
# (--stdout line put back to the old direct write) is the negative control.
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

# ---------------------------------------------------------------------------
# Extract the function under test: current (new) + pre-fix (old) + variant.
# ---------------------------------------------------------------------------
NEW_FN="$(sed -n '/^opencode_seal_git_setup() {/,/^}/p' "$SCRIPT")"
[ -n "$NEW_FN" ] || { fail "cannot extract opencode_seal_git_setup from $SCRIPT"; finalize_test; }
eval "$(printf '%s\n' "$NEW_FN" | sed '1s/^opencode_seal_git_setup()/seal_git_new()/')"

# Old version: walk recent history until the function text differs from the
# current one (HEAD carries the fix as soon as the lane merges, so the first
# differing ancestor is the pre-fix code).
OLD_FN=""
for c in $(git -C "$REPO_ROOT" rev-list -n 12 HEAD 2>/dev/null); do
  cand="$(git -C "$REPO_ROOT" show "$c:scripts/dispatch-hetero.sh" 2>/dev/null | sed -n '/^opencode_seal_git_setup() {/,/^}/p')"
  if [ -n "$cand" ] && [ "$cand" != "$NEW_FN" ]; then
    OLD_FN="$cand"
    break
  fi
done
if [ -n "$OLD_FN" ]; then
  eval "$(printf '%s\n' "$OLD_FN" | sed '1s/^opencode_seal_git_setup()/seal_git_old()/')"
fi

# Negative control: put the old direct-write pack-objects form back into the
# new function. The variant must fail cross-device (red) — the test can see the
# bug it exists for.
VARIANT_FN="$(printf '%s\n' "$NEW_FN" | sed 's|pack-objects --stdout <"$listf" 2>"$packerrf" .*$|pack-objects "$gitdir/objects/pack/pack" >/dev/null 2>\&1|')"
[ "$VARIANT_FN" != "$NEW_FN" ] || { fail "variant sed did not change the function"; finalize_test; }
eval "$(printf '%s\n' "$VARIANT_FN" | sed '1s/^opencode_seal_git_setup()/seal_git_variant()/')"

# ---------------------------------------------------------------------------
# Fixtures: a real repo + a linked worktree (with a .git pointer file), and a
# sealed-dir root on ANOTHER device.
# ---------------------------------------------------------------------------
if [ "$(stat -c %d "$TEST_TMP")" = "$(stat -c %d /dev/shm)" ]; then
  echo "SKIP: same device"
  exit 1
fi
REPO="$TEST_TMP/repo"
WT="$TEST_TMP/wt"
git init -q -b main "$REPO"
printf 'hello\n' > "$REPO/regular.txt"
printf 'spaces\n' > "$REPO/with space.txt"
printf 'non-ascii\n' > "$REPO/台灣-測試.md"
printf '#!/bin/sh\necho hi\n' > "$REPO/run.sh"
chmod 755 "$REPO/run.sh"
ln -s regular.txt "$REPO/link.lnk"
git -C "$REPO" add -A
git -C "$REPO" -c user.email=t@t -c user.name=t commit -q -m base
git -C "$REPO" worktree add -q --detach "$WT" HEAD
HEAD_SHA="$(git -C "$REPO" rev-parse HEAD)"
GDROOT="$(mktemp -d /dev/shm/sealgit-XXXXXX)"

run_case() { # <fn> <gitdir>: run the seal fn, surface RC + OPENCODE_SEAL_GIT_ERR
  RC=0
  ERR=""
  "$1" "$WT" "$2" "$2.ptr" || RC=$?
  ERR="${OPENCODE_SEAL_GIT_ERR:-}"
}

# ---------------------------------------------------------------------------
# Case A: new function, cross device — green, and the sealed dir really works.
# ---------------------------------------------------------------------------
GD="$GDROOT/gd-a"
run_case seal_git_new "$GD"
echo "new-version cross-device: rc=$RC err=${ERR:-<none>}"
assert_exit_code "$RC" 0 "new: cross-device seal returns 0"
assert_eq "$(git --git-dir="$GD" cat-file -t "$HEAD_SHA" 2>/dev/null)" "commit" "new: HEAD object readable as commit"
porcelain="$(GIT_DIR="$GD" GIT_WORK_TREE="$WT" git status --porcelain 2>&1)"
assert_eq "$porcelain" "" "new: index matches the worktree"
assert_eq "$(ls "$GD/objects/pack" | grep -c '^tmp_' )" "0" "new: no tmp_ residue in the pack dir"
ls "$GD/objects/pack"/pack-*.pack >/dev/null 2>&1
assert_exit_code "$?" 0 "new: a pack file landed in the sealed dir"
ls "$GD/objects/pack"/pack-*.idx >/dev/null 2>&1
assert_exit_code "$?" 0 "new: an idx file landed in the sealed dir"
assert_eq "$(cat "$GD.ptr")" "gitdir: /opt/gitdir" "new: pointer file written"

# ---------------------------------------------------------------------------
# Case B: pre-fix function — must be RED on the same scenario (EXDEV proof).
# ---------------------------------------------------------------------------
if [ -n "$OLD_FN" ]; then
  GD="$GDROOT/gd-b"
  run_case seal_git_old "$GD"
  echo "old-version evidence (expected red): rc=$RC err=${ERR:-<no diagnostic — that is the bug>}"
  assert_exit_code "$RC" 1 "old: cross-device seal fails (EXDEV reproduced)"
else
  echo "NOTE: no pre-fix version found in the last 12 commits; the revert variant below carries the red proof"
fi

# ---------------------------------------------------------------------------
# Case C: negative control — new function with the fix reverted, must be red.
# ---------------------------------------------------------------------------
GD="$GDROOT/gd-c"
run_case seal_git_variant "$GD"
echo "revert-variant evidence (expected red): rc=$RC err=${ERR:-<none>}"
assert_exit_code "$RC" 1 "negative control: reverted --stdout line fails cross-device"

# ---------------------------------------------------------------------------
# Cases D-H: injected git failures — each maps to its step name, the message
# is carried, sanitized (control chars dropped, long token -> [redacted],
# first 3 lines only, one line).
# ---------------------------------------------------------------------------
FAKEBIN="$TEST_TMP/fakebin"
mkdir -p "$FAKEBIN"
REAL_GIT="$(command -v git)"
LONGTOK="0123456789abcdefghijklmnopqrstuvwxyz01234567" # 44 alnum chars
cat > "$FAKEBIN/git" <<'FAKE'
#!/bin/bash
sub=""
for a in "$@"; do
  case "$a" in
    rev-parse|rev-list|pack-objects|index-pack|read-tree) sub="$a"; break ;;
  esac
done
if [ -n "$sub" ] && [ "$sub" = "${FAKE_GIT_FAIL_ON:-}" ]; then
  printf 'fatal: injected failure for %s\n' "$sub" >&2
  printf 'context\t\001%s tail\n' "$FAKE_LONGTOK" >&2
  printf 'third line\n' >&2
  printf 'fourth line must be dropped\n' >&2
  exit 1
fi
exec "${FAKE_REAL_GIT:?}" "$@"
FAKE
chmod +x "$FAKEBIN/git"

inject_case() { # <git-subcommand> <expected-step-name>
  local sub="$1" want="$2"
  local gd="$GDROOT/gd-inj-$sub"
  RC=0
  ERR=""
  PATH="$FAKEBIN:$PATH" FAKE_GIT_FAIL_ON="$sub" FAKE_LONGTOK="$LONGTOK" FAKE_REAL_GIT="$REAL_GIT" \
    seal_git_new "$WT" "$gd" "$gd.ptr" || RC=$?
  ERR="${OPENCODE_SEAL_GIT_ERR:-}"
  echo "inject $sub: rc=$RC err=$ERR"
  assert_exit_code "$RC" 1 "inject $sub: function returns 1"
  assert_contains "$ERR" "$want" "inject $sub: step name is $want"
  assert_contains "$ERR" "injected failure for $sub" "inject $sub: git message carried"
  assert_not_contains "$ERR" "$LONGTOK" "inject $sub: long token redacted"
  assert_contains "$ERR" "[redacted]" "inject $sub: [redacted] marker present"
  assert_not_contains "$ERR" "fourth line" "inject $sub: capped at first 3 lines"
  case "$ERR" in
    *$'\n'*) fail "inject $sub: ERR still has a newline" ;;
    *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  esac
  case "$ERR" in
    *$'\t'*) fail "inject $sub: ERR still has a tab (control char)" ;;
    *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  esac
}
inject_case rev-parse resolve-head
inject_case rev-list list-objects
inject_case pack-objects pack-objects
inject_case index-pack index-pack
inject_case read-tree read-tree

# ---------------------------------------------------------------------------
# Case I: prepare-dir — gitdir's parent is a regular file, mkdir cannot build.
# ---------------------------------------------------------------------------
BLOCKER="$TEST_TMP/blocker"
printf x > "$BLOCKER"
run_case seal_git_new "$BLOCKER/gd"
echo "prepare-dir: rc=$RC err=$ERR"
assert_exit_code "$RC" 1 "prepare-dir: parent is a file -> 1"
case "$ERR" in
  "prepare-dir:"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "prepare-dir: step name missing, got '$ERR'" ;;
esac

# ---------------------------------------------------------------------------
# Case J: call sites + classification wiring (grep-level; the end-to-end
# classification of a full dispatch run is NOT covered here — that needs the
# whole rail with bwrap, out of scope for this suite).
# ---------------------------------------------------------------------------
assert_eq "$(grep -cF 'OPENCODE_SEAL_FAIL_CLASS="seal_git_setup_failed"' "$SCRIPT")" "2" "both call sites set the fail class"
assert_eq "$(grep -cF '${OPENCODE_SEAL_GIT_ERR:-no diagnostic}' "$SCRIPT")" "2" "both call sites pass the diagnostic as reason"
assert_eq "$(grep -cF 'if [ -n "${OPENCODE_SEAL_FAIL_CLASS:-}" ]; then' "$SCRIPT")" "2" "both classify branches honor the class"
assert_eq "$(grep -cF 'OPENCODE_SEAL_FAIL_CLASS=""' "$SCRIPT")" "2" "class reset at both seal setup entries"
assert_eq "$(grep -cF "seal_git_setup_failed" "$REPO_ROOT/scripts/engine-qualify.js")" "1" "engine-qualify.js knows the class"

# ---------------------------------------------------------------------------
# Case K: end-to-end classification — a FULL dispatch run (--sandbox bwrap,
# --runner opencode) whose fake git fails index-pack must surface
# status=engine_unavailable with error_category=seal_git_setup_failed, the
# diagnostic carried in the error field, and the engine never started. This is
# the case Case J's grep-level wiring checks point at (its comment predates this
# case). Env setup mirrors hooks/tests/dispatch-hetero-opencode-seal.test.sh.
# If bwrap cannot start on this host the case prints SKIP and exits non-zero —
# never a fake pass.
# ---------------------------------------------------------------------------
pin_fake_build_host
install_cli_sentinels
E2E_HOME="$TEST_TMP/e2e-home"
mkdir -p "$E2E_HOME/.local/share/opencode" "$TEST_TMP/e2e-runs" "$TEST_TMP/e2e-tmp" "$TEST_TMP/e2e-bin"
printf '%s\n' '{"opencode-go":{"key":"SENTINEL-REAL-not-a-real-key-e2e"}}' > "$E2E_HOME/.local/share/opencode/auth.json"
export HOME="$E2E_HOME"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/e2e-runs"
export TMPDIR="$TEST_TMP/e2e-tmp"
export DISPATCH_QUIET=1
unset OPENCODE_API_KEY XDG_DATA_HOME
SBX2="$TEST_TMP/e2e-repo"
mkdir -p "$SBX2"
git -C "$SBX2" init -q -b develop
git -C "$SBX2" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT2="$TEST_TMP/e2e-wts"
mkdir -p "$WTPARENT2"
PROMPT2="$TEST_TMP/e2e-prompt.txt"
echo 'edit' > "$PROMPT2"
ENG_MARKER="engine-ran-marker"

# Engine stub. The precondition --version probe runs the STAGED copy inside bwrap
# and does NOT count as "the engine ran"; only a real spawn writes the marker.
E2E_STUB="$TEST_TMP/e2e-bin/opencode"
cat > "$E2E_STUB" <<EOS
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
prompt="\$(cat)"
printf '%s\n' "\$prompt" > "\${dir:-.}/e2e-prompt-echo.txt"
echo spawned > "\${dir:-.}/$ENG_MARKER"
echo edited > "\${dir:-.}/oc_out.txt"
exit 0
EOS
chmod +x "$E2E_STUB"

# Fake git: every call passes through to the real git (absolute path, no
# recursion); index-pack prints the injected failure and exits 1 when
# FAKE_GIT_FAIL_ON=index-pack.
E2E_FAKEBIN="$TEST_TMP/e2e-fakebin"
mkdir -p "$E2E_FAKEBIN"
E2E_REAL_GIT="$(command -v git)"
cat > "$E2E_FAKEBIN/git" <<'FAKE'
#!/bin/bash
sub=""
for a in "$@"; do
  case "$a" in
    index-pack) sub="index-pack"; break ;;
  esac
done
if [ -n "$sub" ] && [ "$sub" = "${FAKE_GIT_FAIL_ON:-}" ]; then
  printf 'fatal: injected failure for index-pack\n' >&2
  exit 1
fi
exec "${FAKE_REAL_GIT:?}" "$@"
FAKE
chmod +x "$E2E_FAKEBIN/git"

# Test-only can-run probe, independent of the shipped probe (as in the
# opencode-seal suite): the whole case needs bwrap to actually start.
E2E_PROBE_ERR="$TEST_TMP/e2e-bwrap-probe.err"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
     --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /etc /etc \
     --proc /proc --dev /dev --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>"$E2E_PROBE_ERR"; then
  E2E_PROBE_REASON="$(tr '\n' ' ' < "$E2E_PROBE_ERR" 2>/dev/null | head -c 300)"
  [ -n "$E2E_PROBE_REASON" ] || E2E_PROBE_REASON="(bwrap wrote no diagnostic)"
  rm -rf -- "$GDROOT"
  echo "SKIP e2e seal-git classification cases: bwrap cannot start (not a pass): $E2E_PROBE_REASON"
  exit 1
fi

# Short seal root for the proxy socket/seams: root + 32 stays far under the
# 107-char unix sun_path cap whatever TEST_TMP's length is.
E2E_SEAL_ROOT="$(mktemp -d "/tmp/sealgit2e2e-$$-XXXXXX")"
export OPENCODE_SEAL_TMP_ROOT="$E2E_SEAL_ROOT"
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1

e2e_parse_result() { # <dispatch-stdout>: fields of the terminal result JSON line
  printf '%s\n' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s.trim().split("\n").filter(Boolean).pop());process.stdout.write(JSON.stringify({status:o.status||null,error_category:o.error_category||null,error:o.error||null}))}catch(e){process.stdout.write("PARSE_FAIL")}})'
}

e2e_run() { # <branch> <script>: one full dispatch; FAKE_GIT_FAIL_ON set by the caller
  local branch="$1" script="$2" rc=0
  E2E_OUT="$(cd "$SBX2" && PATH="$E2E_FAKEBIN:$PATH" FAKE_GIT_FAIL_ON="${FAKE_GIT_FAIL_ON:-}" FAKE_REAL_GIT="$E2E_REAL_GIT" \
    "$script" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --opencode-bin "$E2E_STUB" --prompt-file "$PROMPT2" --context-window off --branch "$branch" \
    --sandbox bwrap --worktree-parent "$WTPARENT2" 2>"$TEST_TMP/e2e-stderr")" || rc=$?
  E2E_RC=$rc
}

# Injection run: index-pack dies -> seal git setup fails -> classified.
FAKE_GIT_FAIL_ON=index-pack e2e_run feat/sealgit-e2e-inj "$SCRIPT"
E2E_RES="$(e2e_parse_result "${E2E_OUT:-}")"
echo "e2e injected: rc=$E2E_RC res=$E2E_RES stderr=$(head -c 200 "$TEST_TMP/e2e-stderr" 2>/dev/null | tr '\n' ' ')"
assert_contains "$E2E_RES" '"status":"engine_unavailable"' "e2e: injected index-pack failure is engine_unavailable"
assert_contains "$E2E_RES" '"error_category":"seal_git_setup_failed"' "e2e: classified seal_git_setup_failed"
assert_contains "$E2E_RES" 'index-pack' "e2e: error carries the index-pack step name"
assert_contains "$E2E_RES" 'injected failure' "e2e: error carries the git diagnostic"
assert_not_contains "$E2E_RES" 'exam_sandbox_unavailable' "e2e: not misclassified exam_sandbox_unavailable"
if find "$WTPARENT2" -name "$ENG_MARKER" -print -quit 2>/dev/null | grep -q .; then
  fail "e2e: engine stub ran although the seal git setup failed"
else
  assert_eq "0" "0" "e2e: engine stub never executed (no marker under the worktree parent)"
fi

# Control: the same call WITHOUT the injection must not classify as
# seal_git_setup_failed (whatever later stage the run reaches).
FAKE_GIT_FAIL_ON="" e2e_run feat/sealgit-e2e-ctrl "$SCRIPT"
E2E_CTRL_RES="$(e2e_parse_result "${E2E_OUT:-}")"
echo "e2e control: rc=$E2E_RC res=$E2E_CTRL_RES"
case "$E2E_CTRL_RES" in
  *'"error_category":"seal_git_setup_failed"'*)
    fail "e2e control: no injection classified seal_git_setup_failed (res: $E2E_CTRL_RES)" ;;
  *)
    assert_eq "0" "0" "e2e control: without injection the category is not seal_git_setup_failed" ;;
esac

# Negative control: disable the OPENCODE_SEAL_FAIL_CLASS override branch in a
# temp copy placed NEXT TO the real script (SELF_DIR keeps resolving lib/). The
# same injection must then classify differently — proof this case goes red when
# the classification is removed.
E2E_MUTANT="$(mktemp "$REPO_ROOT/scripts/.dispatch-hetero-mutant-XXXXXX")"
sed 's/if \[ -n "\${OPENCODE_SEAL_FAIL_CLASS:-}" \]; then/if false; then/g' "$SCRIPT" > "$E2E_MUTANT"
chmod +x "$E2E_MUTANT"
assert_eq "$(grep -cF 'if [ -n "${OPENCODE_SEAL_FAIL_CLASS:-}" ]; then' "$E2E_MUTANT")" "0" "e2e mutant: override branch disabled"
bash -n "$E2E_MUTANT"
assert_exit_code "$?" 0 "e2e mutant: mutated script still parses"
FAKE_GIT_FAIL_ON=index-pack e2e_run feat/sealgit-e2e-mut "$E2E_MUTANT"
E2E_MUT_RES="$(e2e_parse_result "${E2E_OUT:-}")"
echo "e2e mutant evidence (expected red): rc=$E2E_RC res=$E2E_MUT_RES"
case "$E2E_MUT_RES" in
  *'"error_category":"seal_git_setup_failed"'*)
    fail "e2e mutant: classification override still fired on the mutant (res: $E2E_MUT_RES)" ;;
  *)
    assert_eq "0" "0" "e2e mutant: without the override the same injection is NOT seal_git_setup_failed" ;;
esac
rm -f -- "$E2E_MUTANT"

# Hygiene: no proxy of ours may outlive the runs; the seal root goes with it.
for _e2e_pid in $(pgrep -f -- "exam-key-proxy.js serve --socket $E2E_SEAL_ROOT" 2>/dev/null || true); do
  kill -KILL "$_e2e_pid" 2>/dev/null || true
done
rm -rf -- "$E2E_SEAL_ROOT"

rm -rf -- "$GDROOT"
finalize_test
