#!/usr/bin/env bash
# Temp-registry (tmp-owner.py) for external dispatch worktrees.
# Fake fleet release layout + fake tmp-owner.py; never the real fleet/home.
# Taken before the prelude repoints TMPDIR: the fallback root must not sit inside any repo tree.
_ORIG_TMPDIR="${TMPDIR:-/var/tmp}"
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"

TASK="01MAKH45BHW3V48XM9N67PB209"
WTPARENT="$TEST_TMP/wt-parent"
mkdir -p "$WTPARENT"

# Build a fake fleet release: <release>/bin/fleet + <release>/app/deploy/tmp-owner.py
make_release() {
  local rel="$1" mode="$2"
  mkdir -p "$rel/bin" "$rel/app/deploy"
  printf '#!/bin/sh\nexit 0\n' > "$rel/bin/fleet"; chmod +x "$rel/bin/fleet"
  cat > "$rel/app/deploy/tmp-owner.py" <<EOF
#!/usr/bin/env python3
import os, sys, json
args = sys.argv[1:]
with open(os.environ["TMP_OWNER_LOG"], "a") as f:
    f.write(" ".join(args) + "\\n")
if os.environ.get("TMP_OWNER_FAIL") == "1":
    sys.exit(1)
opts = dict(zip(args[1::2], args[2::2]))
root, name, child = opts["--root"], opts["--name"], opts["--child"]
outer = os.path.join(root, name)
if os.environ.get("TMP_OWNER_CREATE_THEN_FAIL") == "1":
    os.makedirs(outer, mode=0o700)
    with open(os.path.join(outer, ".tmp-owner.json"), "w") as f:
        json.dump({"task": opts.get("--task", ""), "pid": opts.get("--pid", ""), "name": name, "child": child}, f)
    sys.exit(1)
if os.environ.get("TMP_OWNER_CREATE_FOREIGN_THEN_FAIL") == "1":
    # Simulates another process's registration appearing at the planned path:
    # same name/child, but a foreign pid. Cleanup must not delete it.
    os.makedirs(outer, mode=0o700)
    with open(os.path.join(outer, ".tmp-owner.json"), "w") as f:
        json.dump({"task": opts.get("--task", ""), "pid": "999999", "name": name, "child": child}, f)
    sys.exit(1)
os.makedirs(outer, mode=0o700)
with open(os.path.join(outer, ".tmp-owner.json"), "w") as f:
    json.dump({"task": opts.get("--task", ""), "pid": opts.get("--pid", ""), "name": name, "child": child}, f)
if os.environ.get("TMP_OWNER_REAL_FORMAT") == "1":
    # The shipped tmp-owner.py records no name/child, and pid is an int.
    with open(os.path.join(outer, ".tmp-owner.json"), "w") as f:
        json.dump({"v": 2, "task": opts.get("--task", ""), "pid": int(opts["--pid"])}, f)
print(os.path.join(outer, child))
if os.environ.get("TMP_OWNER_TRAILING_BLANK") == "1":
    print()
EOF
  chmod +x "$rel/app/deploy/tmp-owner.py"
}

run_dispatch() { # script branch release-dir|"-" extra-env...
  local script="$1" branch="$2" rel="$3"; shift 3
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
  local path_prefix=""
  [ "$rel" != "-" ] && path_prefix="$rel/bin:"
  local -a _keep=()
  [ "${RUN_KEEP:-1}" = "1" ] && _keep=(--keep-worktree --retain-owner tmpreg-test --retain-reason tmpreg --retain-until "$RETAIN_UNTIL")
  local _out_file="$TEST_TMP/run-dispatch-out.txt"
  # No subshell around the dispatch: $! must be dispatch-hetero.sh itself
  # (the --pid it passes is its own $$), not a wrapper shell.
  cd "$SBX" || return 1
  env ${path_prefix:+PATH="$path_prefix$PATH"} "$@" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
      --runner agy --pin-reason "test fixture" --agy-bin "${AGY_BIN:-$STUB_OK}" \
      --fleet-task "$TASK" --branch "$branch" --prompt-file "$PROMPT" \
      --worktree-parent "$WTPARENT" "${_keep[@]}" >"$_out_file" 2>&1 &
  printf '%s' "$!" > "$TEST_TMP/last-dispatch.pid"
  local _rc=0; wait "$!" || _rc=$?
  cat "$_out_file"
  return "$_rc"
}
# The result JSON may be spaced or compact; match either.
assert_committed() { assert_contains "${1//\"status\":\"/\"status\": \"}" '"status": "committed"' "$2"; }
wt_of() { printf '%s' "$1" | grep -o '"worktree": *"[^"]*"' | head -1 | cut -d'"' -f4; }
drop_wt() { local wt; wt="$(wt_of "$1")"; [ -n "$wt" ] && [ -d "$wt" ] && git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || true; git -C "$SBX" branch -D "$2" >/dev/null 2>&1 || true; }

# --- a: tool present -> nested under registered outer, args correct ---
REL_A="$TEST_TMP/release-a"; make_release "$REL_A" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-a.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-a "$REL_A")"; EXIT=$?
assert_eq "$EXIT" "0" "a: dispatch succeeds with registry tool"
assert_committed "$OUT" "a: committed"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "a: worktree exists"
assert_eq "$(realpath "$WTPARENT")" "$(dirname "$(dirname "$WT")")" "a: worktree nested one level under parent"
assert_file_exists "$(dirname "$WT")/.tmp-owner.json" "a: outer holds .tmp-owner.json"
assert_contains "$(cat "$TMP_OWNER_LOG")" --task "a: --task passed"
assert_contains "$(cat "$TMP_OWNER_LOG")" "$TASK" "a: correct task id"
assert_contains "$(cat "$TMP_OWNER_LOG")" --root "a: --root passed"
assert_contains "$(cat "$TMP_OWNER_LOG")" "$(realpath "$WTPARENT")" "a: correct --root"
assert_contains "$(cat "$TMP_OWNER_LOG")" --pid "a: --pid passed"
_LOG_PID="$(grep -o -- '--pid [0-9][0-9]*' "$TMP_OWNER_LOG" | head -1 | awk '{print $2}')"
assert_eq "$_LOG_PID" "$(cat "$TEST_TMP/last-dispatch.pid")" "a: --pid equals dispatch process pid"
drop_wt "$OUT" feat/tmpreg-a

# --- b: no fleet on PATH -> dispatch succeeds, NOTE on stderr ---
NOFLEET="$TEST_TMP/nofleet"; mkdir -p "$NOFLEET"
for d in $(printf '%s' "$PATH" | tr ':' ' '); do [ -x "$d/fleet" ] && continue; [ -d "$d" ] && for f in "$d"/*; do [ -f "$f" ] && ln -sf "$f" "$NOFLEET/$(basename "$f")" 2>/dev/null || true; done; done
OUT="$(cd "$SBX" && AUTOPILOT_NONCLAUDE_HOME_DENY=0 PATH="$NOFLEET" "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner agy --pin-reason "test fixture" --agy-bin "$STUB_OK" --fleet-task "$TASK" \
  --branch feat/tmpreg-b --prompt-file "$PROMPT" --worktree-parent "$WTPARENT" \
  --keep-worktree --retain-owner tmpreg-test --retain-reason tmpreg --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "b: dispatch succeeds without fleet"
assert_committed "$OUT" "b: committed"
assert_contains "$OUT" 'dispatch-hetero: NOTE — temp registry not written:' "b: NOTE on stderr"
WT="$(wt_of "$OUT")"; assert_eq "$(realpath "$WTPARENT")" "$(dirname "$WT")" "b: worktree directly under parent"
drop_wt "$OUT" feat/tmpreg-b

# --- c: tool exits non-zero -> same as b ---
REL_C="$TEST_TMP/release-c"; make_release "$REL_C" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-c.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-c "$REL_C" TMP_OWNER_FAIL=1)"; EXIT=$?
assert_eq "$EXIT" "0" "c: dispatch succeeds when tool fails"
assert_committed "$OUT" "c: committed"
assert_contains "$OUT" 'dispatch-hetero: NOTE — temp registry not written:' "c: NOTE on stderr"
drop_wt "$OUT" feat/tmpreg-c

# --- f: tool creates the outer dir, then fails -> fresh flat path, no outer left ---
REL_F="$TEST_TMP/release-f"; make_release "$REL_F" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-f.log"; : > "$TMP_OWNER_LOG"
_REG_COUNT_BEFORE="$(find "$WTPARENT" -name '.tmp-owner.json' | wc -l | tr -d ' ')"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-f "$REL_F" TMP_OWNER_CREATE_THEN_FAIL=1)"; EXIT=$?
assert_eq "$EXIT" "0" "f: dispatch succeeds when tool creates outer then fails"
assert_committed "$OUT" "f: committed"
assert_contains "$OUT" 'dispatch-hetero: NOTE — temp registry not written:' "f: NOTE on stderr"
WT="$(wt_of "$OUT")"; assert_eq "$(realpath "$WTPARENT")" "$(dirname "$WT")" "f: worktree directly under parent on fresh path"
assert_eq "$(find "$WTPARENT" -name '.tmp-owner.json' | wc -l | tr -d ' ')" "$_REG_COUNT_BEFORE" "f: failed attempt outer not left"
drop_wt "$OUT" feat/tmpreg-f

# --- d: real removal path: nested dispatch, then reap_worktree removes it ---
# Dispatch keeps the tree on success, so removal goes through the shared
# reap_worktree path (scripts/lib/worktree-reap.sh) — the same call dispatch
# makes on teardown. The stub for d2 drops an extra file into the outer
# before reap, so the outer must be kept; d1's registry-only outer must be
# gone. Removing the post-removal cleanup call turns both assertions red.
STUB_EXTRA="$TEST_TMP/agy-extra"
cat > "$STUB_EXTRA" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: smoke"
printf 'x' > ../extra
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOF
chmod +x "$STUB_EXTRA"; make_agy_stub_versioned "$STUB_EXTRA"
REL_D="$TEST_TMP/release-d"; make_release "$REL_D" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-d.log"; : > "$TMP_OWNER_LOG"
. "$REPO_ROOT/scripts/lib/worktree-reap.sh"
TEARDOWN_CONFIG_LOADED=1; TEARDOWN_HOOK=""
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"; mkdir -p "$XDG_RUNTIME_DIR"
unset AUTOPILOT_WORKTREE_ROOT_RUN_ID
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-d "$REL_D")"; EXIT=$?
assert_eq "$EXIT" "0" "d: nested dispatch succeeds"
assert_committed "$OUT" "d: committed"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "d: nested worktree exists before reap"
( cd "$SBX" && WT_TMP_OWNER_PID="$(cat "$TEST_TMP/last-dispatch.pid")" WT_TMP_OWNER_TASK="$TASK" reap_worktree "$WT" ) >/dev/null 2>&1
assert_file_absent "$WT" "d: worktree removed by reap_worktree"
assert_file_absent "$(dirname "$WT")" "d: registry-only outer removed after removal"
git -C "$SBX" branch -D feat/tmpreg-d >/dev/null 2>&1 || true
OUT="$(AGY_BIN="$STUB_EXTRA" run_dispatch "$REAL_SCRIPT" feat/tmpreg-d2 "$REL_D")"; EXIT=$?
assert_eq "$EXIT" "0" "d: extra-file dispatch succeeds"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "d: extra-file nested worktree exists before reap"
( cd "$SBX" && WT_TMP_OWNER_PID="$(cat "$TEST_TMP/last-dispatch.pid")" WT_TMP_OWNER_TASK="$TASK" reap_worktree "$WT" ) >/dev/null 2>&1
assert_file_absent "$WT" "d: extra-file worktree removed by reap_worktree"
assert_file_exists "$(dirname "$WT")/.tmp-owner.json" "d: outer with extra file kept"
assert_file_exists "$(dirname "$WT")/extra" "d: extra file untouched"
rm -f -- "$(dirname "$WT")/.tmp-owner.json" "$(dirname "$WT")/extra"; rmdir "$(dirname "$WT")" 2>/dev/null || true
git -C "$SBX" branch -D feat/tmpreg-d2 >/dev/null 2>&1 || true

# --- h: success closeout removes its own tree AND the registry-only outer ---
# remove_own_worktree_after_release (no --keep-worktree) is the path an ordinary dispatch takes.
REL_H="$TEST_TMP/release-h"; make_release "$REL_H" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-h.log"; : > "$TMP_OWNER_LOG"
OUT="$(RUN_KEEP=0 run_dispatch "$REAL_SCRIPT" feat/tmpreg-h "$REL_H" TMP_OWNER_REAL_FORMAT=1)"; EXIT=$?
assert_eq "$EXIT" "0" "h: dispatch succeeds"
WT="$(wt_of "$OUT")"; assert_neq "$WT" "" "h: result names the worktree"
assert_file_absent "$WT" "h: own worktree removed at closeout"
assert_file_absent "$(dirname "$WT")" "h: registry-only outer removed at closeout"
git -C "$SBX" branch -D feat/tmpreg-h >/dev/null 2>&1 || true

# --- g1: flat (no fleet) removal keeps the empty WORKTREE_PARENT ---
# _wt_tmp_registry_cleanup_outer used to rmdir any empty outer, deleting the
# caller's parent. With no .tmp-owner.json it must stay.
dispatch_flat() { # branch parent
  (cd "$SBX" && AUTOPILOT_NONCLAUDE_HOME_DENY=0 PATH="$NOFLEET" "$REAL_SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output \
    --runner agy --pin-reason "test fixture" --agy-bin "$STUB_OK" \
    --fleet-task "$TASK" --branch "$1" --prompt-file "$PROMPT" \
    --worktree-parent "$2" --keep-worktree --retain-owner tmpreg-test \
    --retain-reason tmpreg --retain-until "$RETAIN_UNTIL" 2>&1)
}
OUT="$(dispatch_flat feat/tmpreg-g1 "$WTPARENT")"; EXIT=$?
assert_eq "$EXIT" "0" "g1: flat dispatch succeeds"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "g1: flat worktree exists"
(cd "$SBX" && reap_worktree "$WT") >/dev/null 2>&1
assert_file_absent "$WT" "g1: flat worktree removed by reap_worktree"
assert_file_exists "$WTPARENT" "g1: empty WORKTREE_PARENT kept after flat removal"
git -C "$SBX" branch -D feat/tmpreg-g1 >/dev/null 2>&1 || true

# --- g2: an unrelated .tmp-owner.json in WORKTREE_PARENT is not deleted ---
UNRELATED_PARENT="$TEST_TMP/wt-parent-unrelated"; mkdir -p "$UNRELATED_PARENT"
printf '{"unrelated": true}\n' > "$UNRELATED_PARENT/.tmp-owner.json"
OUT="$(dispatch_flat feat/tmpreg-g2 "$UNRELATED_PARENT")"; EXIT=$?
assert_eq "$EXIT" "0" "g2: flat dispatch succeeds with unrelated marker in parent"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "g2: flat worktree exists"
(cd "$SBX" && reap_worktree "$WT") >/dev/null 2>&1
assert_file_absent "$WT" "g2: flat worktree removed by reap_worktree"
assert_file_exists "$UNRELATED_PARENT/.tmp-owner.json" "g2: unrelated .tmp-owner.json kept"
rm -f -- "$UNRELATED_PARENT/.tmp-owner.json"; rmdir "$UNRELATED_PARENT" 2>/dev/null || true
git -C "$SBX" branch -D feat/tmpreg-g2 >/dev/null 2>&1 || true

# --- g3: trailing blank line from tmp-owner.py is multiple lines -> flat ---
REL_G3="$TEST_TMP/release-g3"; make_release "$REL_G3" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-g3.log"; : > "$TMP_OWNER_LOG"
_REG_COUNT_BEFORE="$(find "$WTPARENT" -name '.tmp-owner.json' | wc -l | tr -d ' ')"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-g3 "$REL_G3" TMP_OWNER_TRAILING_BLANK=1)"; EXIT=$?
assert_eq "$EXIT" "0" "g3: dispatch succeeds when tool prints trailing blank line"
assert_committed "$OUT" "g3: committed"
assert_contains "$OUT" 'tmp-owner.py printed multiple lines' "g3: trailing blank treated as multiple lines"
WT="$(wt_of "$OUT")"; assert_eq "$(realpath "$WTPARENT")" "$(dirname "$WT")" "g3: worktree directly under parent on trailing blank"
assert_eq "$(find "$WTPARENT" -name '.tmp-owner.json' | wc -l | tr -d ' ')" "$_REG_COUNT_BEFORE" "g3: no new outer left on trailing blank"
drop_wt "$OUT" feat/tmpreg-g3

# --- g4: bwrap re-allocation drops the first (registered) outer ---
# First allocation registers under --worktree-parent inside the repo; the
# bwrap nested-repo check then re-allocates outside. The first outer must
# not be left behind (regression: it was only replaced, never cleaned).
BWRAP_BIN="$TEST_TMP/bin-g4"; mkdir -p "$BWRAP_BIN"
printf '#!/usr/bin/env bash\nexit 0\n' > "$BWRAP_BIN/bwrap"; chmod +x "$BWRAP_BIN/bwrap"
# cc-shim drives the Claude Code CLI and refuses at `command -v claude`
# (dispatch-hetero.sh) before the first registry call. The stub satisfies the
# check only — the fake bwrap above never execs the worker argv, so it never
# runs: no network, no real HOME.
printf '#!/usr/bin/env bash\nexit 0\n' > "$BWRAP_BIN/claude"; chmod +x "$BWRAP_BIN/claude"
INSIDE_PARENT="$SBX/inside-parent-g4"; mkdir -p "$INSIDE_PARENT" "$TEST_TMP/nest-tmp-g4"
REL_G4="$TEST_TMP/release-g4"; make_release "$REL_G4" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-g4.log"; : > "$TMP_OWNER_LOG"
# The re-allocation's parent comes from local-sandbox-parent.js, which
# refuses tmpfs/ramfs bases. On a host where every writable mount is tmpfs
# (this sandbox) the second allocation cannot run at all, so the check is
# skipped rather than faked; where a parent resolves, both assertions run.
if ! node "$REPO_ROOT/scripts/lib/local-sandbox-parent.js" "$TEST_TMP/nest-tmp-g4" >/dev/null 2>&1; then
  echo "g4: SKIP — local-sandbox-parent unusable in this sandbox; second allocation cannot run"
else
OUT="$(cd "$SBX" && PATH="$BWRAP_BIN:$REL_G4/bin:$PATH" TMPDIR="$TEST_TMP/nest-tmp-g4" \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_ENDPOINT_PREPROBE=off \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL=http://127.0.0.1:9 \
  AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN=fake-test-token \
  "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --context-window off --runner cc-shim --pin-reason "test fixture" \
  --endpoint qwen_local --model qwen-local --sandbox bwrap \
  --fleet-task "$TASK" --worktree-parent "$INSIDE_PARENT" \
  --branch feat/tmpreg-g4 --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_contains "$OUT" "NOTE — worktree moved outside repo working tree:" "g4: nested bwrap worktree moved (rc $EXIT)"
_FIRST_NAME="$(grep -o -- '--name [^ ]*' "$TMP_OWNER_LOG" | head -1 | awk '{print $2}')"
if [ -z "$_FIRST_NAME" ]; then
  # An empty capture would silently turn the assert below into a check of
  # $INSIDE_PARENT itself (always present) — a misleading "outer not left"
  # red that names the wrong thing. Fail plainly instead, and carry the
  # dispatch's terminal line so the rc cause is readable from the failure.
  fail "g4: first registered outer not left after second allocation: --name never logged in $TMP_OWNER_LOG (dispatch died before the first registry call? rc $EXIT; terminal line: $(printf '%s' "$OUT" | tail -n 1))"
else
  assert_file_absent "$INSIDE_PARENT/$_FIRST_NAME" "g4: first registered outer not left after second allocation"
fi
git -C "$SBX" branch -D feat/tmpreg-g4 >/dev/null 2>&1 || true
fi

# --- h: cleanup_outer proves ownership from marker content, not name alone ---
# Same-shaped outer/inner name but a marker recording a different name/child
# (or no JSON fields at all) must survive; a marker recording this pair goes.
_H_OUTER="$TEST_TMP/h-outer/hetero-h"; mkdir -p "$_H_OUTER/hetero-h"
printf '{"name": "someone-else", "child": "someone-else", "pid": "999999"}\n' > "$_H_OUTER/.tmp-owner.json"
rmdir "$_H_OUTER/hetero-h"; _wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h" >/dev/null 2>&1
assert_file_exists "$_H_OUTER/.tmp-owner.json" "h: outer with foreign name/child marker kept"
rm -f -- "$_H_OUTER/.tmp-owner.json"; rmdir "$_H_OUTER/hetero-h" "$_H_OUTER" 2>/dev/null || true
_H_OUTER="$TEST_TMP/h-outer2/hetero-h2"; mkdir -p "$_H_OUTER/hetero-h2"
printf 'not json\n' > "$_H_OUTER/.tmp-owner.json"
rmdir "$_H_OUTER/hetero-h2"; _wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h2" >/dev/null 2>&1
assert_file_exists "$_H_OUTER/.tmp-owner.json" "h: outer with unparsable marker kept"
rm -f -- "$_H_OUTER/.tmp-owner.json"; rmdir "$_H_OUTER/hetero-h2" "$_H_OUTER" 2>/dev/null || true
_H_OUTER="$TEST_TMP/h-outer3/hetero-h3"; mkdir -p "$_H_OUTER/hetero-h3"
printf '{"task": "T", "pid": "123", "name": "hetero-h3", "child": "hetero-h3"}\n' > "$_H_OUTER/.tmp-owner.json"
rmdir "$_H_OUTER/hetero-h3"; _wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h3" "123" "T" >/dev/null 2>&1
assert_file_absent "$_H_OUTER" "h: outer with matching name/child marker removed"
# An identity-less caller cannot prove that this registration owns the outer.
_H_OUTER="$TEST_TMP/h-outer-no-id/hetero-no-id"; mkdir -p "$_H_OUTER"
printf '{"task":"T","pid":"123","name":"hetero-no-id","child":"hetero-no-id"}\n' > "$_H_OUTER/.tmp-owner.json"
_wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-no-id" >/dev/null 2>&1
assert_file_exists "$_H_OUTER/.tmp-owner.json" "h: matching marker without expected identity kept"
rm -f -- "$_H_OUTER/.tmp-owner.json"; rmdir "$_H_OUTER" 2>/dev/null || true
# --- h4/h5: same name/child but a different registration identity is kept;
# the expected pid/task carried into cleanup must match before removal. ---
_H_OUTER="$TEST_TMP/h-outer4/hetero-h4"; mkdir -p "$_H_OUTER/hetero-h4"
printf '{"task": "T", "pid": "999999", "name": "hetero-h4", "child": "hetero-h4"}\n' > "$_H_OUTER/.tmp-owner.json"
rmdir "$_H_OUTER/hetero-h4"; _wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h4" "123" "T" >/dev/null 2>&1
assert_file_exists "$_H_OUTER/.tmp-owner.json" "h4: outer with foreign pid kept despite matching name/child"
rm -f -- "$_H_OUTER/.tmp-owner.json"; rmdir "$_H_OUTER" 2>/dev/null || true
_H_OUTER="$TEST_TMP/h-outer5/hetero-h5"; mkdir -p "$_H_OUTER/hetero-h5"
printf '{"task": "T", "pid": "123", "name": "hetero-h5", "child": "hetero-h5"}\n' > "$_H_OUTER/.tmp-owner.json"
rmdir "$_H_OUTER/hetero-h5"; _wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h5" "123" "other-task" >/dev/null 2>&1
assert_file_exists "$_H_OUTER/.tmp-owner.json" "h5: outer with wrong expected task kept"
_WT_TMP_OWNER_PID_OLD="${WT_TMP_OWNER_PID:-}"; _WT_TMP_OWNER_TASK_OLD="${WT_TMP_OWNER_TASK:-}"
WT_TMP_OWNER_PID="123"; WT_TMP_OWNER_TASK="T"
_wt_tmp_registry_cleanup_outer "$_H_OUTER/hetero-h5" >/dev/null 2>&1
assert_file_absent "$_H_OUTER" "h6: outer removed when carried WT_TMP_OWNER_PID/TASK match marker"
WT_TMP_OWNER_PID="$_WT_TMP_OWNER_PID_OLD"; WT_TMP_OWNER_TASK="$_WT_TMP_OWNER_TASK_OLD"; unset _WT_TMP_OWNER_PID_OLD _WT_TMP_OWNER_TASK_OLD

# --- i: allocate failure leaves a foreign-pid outer at the planned path ---
REL_I="$TEST_TMP/release-i"; make_release "$REL_I" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-i.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-i "$REL_I" TMP_OWNER_CREATE_FOREIGN_THEN_FAIL=1)"; EXIT=$?
assert_eq "$EXIT" "0" "i: dispatch succeeds when foreign outer appears then tool fails"
assert_committed "$OUT" "i: committed"
_FOREIGN_NAME="$(grep -o -- '--name [^ ]*' "$TMP_OWNER_LOG" | head -1 | awk '{print $2}')"
assert_file_exists "$WTPARENT/$_FOREIGN_NAME/.tmp-owner.json" "i: foreign-pid outer not deleted by allocate retry"
rm -f -- "$WTPARENT/$_FOREIGN_NAME/.tmp-owner.json"; rmdir "$WTPARENT/$_FOREIGN_NAME" 2>/dev/null || true
drop_wt "$OUT" feat/tmpreg-i

# --- e: negative control: stripped copy (no _wt_allocate call) must be red on (a) ---
# The copy lives beside the real script (SELF_DIR is script-relative) and is
# removed immediately after the run.
STRIPPED="$REPO_ROOT/scripts/dispatch-hetero-tmp-registry-stripped.sh"
python3 -I - "$REAL_SCRIPT" "$STRIPPED" <<'PYEOF'
import sys
s = open(sys.argv[1]).read()
old = '_wt_allocate || die_precondition "cannot allocate worktree path"'
assert s.count(old) == 2, s.count(old)
open(sys.argv[2], "w").write(s.replace(old, 'WT="$(mktemp -u -d "$_wt_template")"'))
PYEOF
chmod +x "$STRIPPED"
assert_eq "$(grep -c '_wt_allocate ||' "$STRIPPED" || true)" "0" "e: stripped copy has no _wt_allocate call"
REL_E="$TEST_TMP/release-e"; make_release "$REL_E" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-e.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$STRIPPED" feat/tmpreg-e "$REL_E")"; EXIT=$?
rm -f "$STRIPPED"
assert_eq "$EXIT" "0" "e: stripped dispatch still succeeds"
WT="$(wt_of "$OUT")"
[ "$(dirname "$(dirname "$WT")")" = "$(realpath "$WTPARENT")" ] && NESTED=1 || NESTED=0
assert_eq "$NESTED" "0" "e: stripped copy does NOT nest (case a goes red without the call)"
assert_file_absent "$(dirname "$WT")/.tmp-owner.json" "e: stripped copy writes no registry"
drop_wt "$OUT" feat/tmpreg-e

# --- j/k: a refusal or a disk move before `git worktree add` leaves no registry-only outer ---
# Real marker format throughout. Each case has a reverse control: the same run with its cleanup line cut.
leftovers() { find "$1" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' '; }
GIB=1073741824
JK_PARENT="$TEST_TMP/jk-parent"; mkdir -p "$JK_PARENT"
JK_FB="$(mktemp -d "$_ORIG_TMPDIR/tmpreg-fb.XXXXXX")"
printf '{"total_bytes":%s,"free_bytes":%s}\n' "$((1000*GIB))" "$GIB" > "$TEST_TMP/dg-full.json"
# The original place for k is a small (<500 GiB) disk: only then does the guard look for a fallback root.
printf '{"total_bytes":%s,"free_bytes":%s,"mounts":[{"root":"%s","total_bytes":%s,"free_bytes":%s}]}\n' \
  "$((1000*GIB))" "$((900*GIB))" "$(realpath "$JK_PARENT")" "$((400*GIB))" "$GIB" > "$TEST_TMP/dg-move.json"
REL_JK="$TEST_TMP/release-jk"; make_release "$REL_JK" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-jk.log"; : > "$TMP_OWNER_LOG"
run_jk() { # script branch statfs-file
  local _wtp="$WTPARENT" _rc=0
  WTPARENT="$JK_PARENT"
  run_dispatch "$1" "$2" "$REL_JK" TMP_OWNER_REAL_FORMAT=1 AUTOPILOT_DISK_GUARD_FAKE_STATFS="$3" \
    AUTOPILOT_DISK_GUARD_FALLBACK_ROOTS="$JK_FB" || _rc=$?
  WTPARENT="$_wtp"
  return "$_rc"
}
cut_line() { # out-file marker-comment
  python3 -I - "$REAL_SCRIPT" "$1" "$2" <<'PYEOF'
import sys
lines = open(sys.argv[1]).read().split("\n")
kept = [l for l in lines if sys.argv[3] not in l]
assert len(lines) - len(kept) == 1, len(lines) - len(kept)
open(sys.argv[2], "w").write("\n".join(kept))
PYEOF
  chmod +x "$1"
}
OUT="$(run_jk "$REAL_SCRIPT" feat/tmpreg-j "$TEST_TMP/dg-full.json")"; EXIT=$?
assert_eq "$EXIT" "2" "j: disk refusal exits 2"
assert_contains "$OUT" "disk-guard: refused" "j: refused by the disk guard"
assert_contains "$(cat "$TMP_OWNER_LOG")" "$(realpath "$JK_PARENT")" "j: an outer was registered before the refusal"
assert_eq "$(leftovers "$JK_PARENT")" "0" "j: no registry-only dir left after a refusal"
OUT="$(run_jk "$REAL_SCRIPT" feat/tmpreg-k "$TEST_TMP/dg-move.json")"; EXIT=$?
assert_eq "$EXIT" "0" "k: dispatch moved to the fallback root succeeds"
assert_contains "$(wt_of "$OUT")" "$(realpath "$JK_FB")/" "k: worktree is on the fallback root"
assert_eq "$(leftovers "$JK_PARENT")" "0" "k: no registry-only dir left at the original place"
drop_wt "$OUT" feat/tmpreg-k
for _case in j k; do
  _CUT="$REPO_ROOT/scripts/dispatch-hetero-tmp-registry-cut-$_case.sh"
  if [ "$_case" = j ]; then cut_line "$_CUT" '# tmp-outer:refusal'; _sf="$TEST_TMP/dg-full.json"
  else cut_line "$_CUT" '# tmp-outer:move'; _sf="$TEST_TMP/dg-move.json"; fi
  OUT="$(run_jk "$_CUT" "feat/tmpreg-$_case-neg" "$_sf")"
  rm -f "$_CUT"
  assert_eq "$(leftovers "$JK_PARENT")" "1" "$_case (reverse control): without the cleanup line the empty dir stays"
  find "$JK_PARENT" -mindepth 2 -maxdepth 2 -name .tmp-owner.json -delete
  find "$JK_PARENT" -mindepth 1 -maxdepth 1 -type d -empty -delete
  drop_wt "$OUT" "feat/tmpreg-$_case-neg"
done

rm -rf -- "${JK_FB:?}"

# --- l: real marker format (no name/child): only the expected pid may remove it ---
_L="$TEST_TMP/l-outer/hetero-l"; mkdir -p "$_L"
printf '{"v":2,"task":"T","pid":123}\n' > "$_L/.tmp-owner.json"
_wt_tmp_registry_cleanup_outer "$_L/hetero-l" "999" "T" >/dev/null 2>&1
assert_file_exists "$_L/.tmp-owner.json" "l: real marker with foreign pid kept"
_wt_tmp_registry_cleanup_outer "$_L/hetero-l" "" "" >/dev/null 2>&1
assert_file_exists "$_L/.tmp-owner.json" "l: real marker without expected pid kept"
_wt_tmp_registry_cleanup_outer "$_L/hetero-l" "123" "T" >/dev/null 2>&1
assert_file_absent "$_L" "l: real marker with matching pid removed"

finalize_test
