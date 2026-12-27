#!/usr/bin/env bash
# Temp-registry (tmp-owner.py) for external dispatch worktrees.
# Fake fleet release layout + fake tmp-owner.py; never the real fleet/home.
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
os.makedirs(outer, mode=0o700)
with open(os.path.join(outer, ".tmp-owner.json"), "w") as f:
    json.dump({"task": opts.get("--task", ""), "pid": opts.get("--pid", ""), "name": name, "child": child}, f)
print(os.path.join(outer, child))
EOF
  chmod +x "$rel/app/deploy/tmp-owner.py"
}

run_dispatch() { # script branch release-dir|"-" extra-env...
  local script="$1" branch="$2" rel="$3"; shift 3
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
  local path_prefix=""
  [ "$rel" != "-" ] && path_prefix="$rel/bin:"
  ( cd "$SBX" && env ${path_prefix:+PATH="$path_prefix$PATH"} "$@" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
      --runner agy --pin-reason "test fixture" --agy-bin "$STUB_OK" \
      --fleet-task "$TASK" --branch "$branch" --prompt-file "$PROMPT" \
      --worktree-parent "$WTPARENT" --keep-worktree --retain-owner tmpreg-test \
      --retain-reason tmpreg --retain-until "$RETAIN_UNTIL" 2>&1 )
}
wt_of() { printf '%s' "$1" | grep -o '"worktree": "[^"]*"' | head -1 | cut -d'"' -f4; }
drop_wt() { local wt; wt="$(wt_of "$1")"; [ -n "$wt" ] && [ -d "$wt" ] && git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || true; git -C "$SBX" branch -D "$2" >/dev/null 2>&1 || true; }

# --- a: tool present -> nested under registered outer, args correct ---
REL_A="$TEST_TMP/release-a"; make_release "$REL_A" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-a.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-a "$REL_A")"; EXIT=$?
assert_eq "$EXIT" "0" "a: dispatch succeeds with registry tool"
assert_contains "$OUT" '"status": "committed"' "a: committed"
WT="$(wt_of "$OUT")"; assert_file_exists "$WT/.git" "a: worktree exists"
assert_eq "$(realpath "$WTPARENT")" "$(dirname "$(dirname "$WT")")" "a: worktree nested one level under parent"
assert_file_exists "$(dirname "$WT")/.tmp-owner.json" "a: outer holds .tmp-owner.json"
assert_contains "$(cat "$TMP_OWNER_LOG")" --task "a: --task passed"
assert_contains "$(cat "$TMP_OWNER_LOG")" "$TASK" "a: correct task id"
assert_contains "$(cat "$TMP_OWNER_LOG")" --root "a: --root passed"
assert_contains "$(cat "$TMP_OWNER_LOG")" "$(realpath "$WTPARENT")" "a: correct --root"
assert_contains "$(cat "$TMP_OWNER_LOG")" --pid "a: --pid passed"
drop_wt "$OUT" feat/tmpreg-a

# --- b: no fleet on PATH -> dispatch succeeds, NOTE on stderr ---
NOFLEET="$TEST_TMP/nofleet"; mkdir -p "$NOFLEET"
for d in $(printf '%s' "$PATH" | tr ':' ' '); do [ -x "$d/fleet" ] && continue; [ -d "$d" ] && for f in "$d"/*; do [ -f "$f" ] && ln -sf "$f" "$NOFLEET/$(basename "$f")" 2>/dev/null || true; done; done
OUT="$(cd "$SBX" && AUTOPILOT_NONCLAUDE_HOME_DENY=0 PATH="$NOFLEET" "$REAL_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner agy --pin-reason "test fixture" --agy-bin "$STUB_OK" --fleet-task "$TASK" \
  --branch feat/tmpreg-b --prompt-file "$PROMPT" --worktree-parent "$WTPARENT" \
  --keep-worktree --retain-owner tmpreg-test --retain-reason tmpreg --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "b: dispatch succeeds without fleet"
assert_contains "$OUT" '"status": "committed"' "b: committed"
assert_contains "$OUT" 'dispatch-hetero: NOTE — temp registry not written:' "b: NOTE on stderr"
WT="$(wt_of "$OUT")"; assert_eq "$(realpath "$WTPARENT")" "$(dirname "$WT")" "b: worktree directly under parent"
drop_wt "$OUT" feat/tmpreg-b

# --- c: tool exits non-zero -> same as b ---
REL_C="$TEST_TMP/release-c"; make_release "$REL_C" ok
export TMP_OWNER_LOG="$TEST_TMP/owner-c.log"; : > "$TMP_OWNER_LOG"
OUT="$(run_dispatch "$REAL_SCRIPT" feat/tmpreg-c "$REL_C" TMP_OWNER_FAIL=1)"; EXIT=$?
assert_eq "$EXIT" "0" "c: dispatch succeeds when tool fails"
assert_contains "$OUT" '"status": "committed"' "c: committed"
assert_contains "$OUT" 'dispatch-hetero: NOTE — temp registry not written:' "c: NOTE on stderr"
drop_wt "$OUT" feat/tmpreg-c

# --- d: outer cleanup helper (sourced lib) ---
. "$REPO_ROOT/scripts/lib/worktree-reap.sh"
OUTER1="$WTPARENT/outer-d1/inner"; mkdir -p "$(dirname "$OUTER1")"; printf '{}' > "$(dirname "$OUTER1")/.tmp-owner.json"
_wt_tmp_registry_cleanup_outer "$OUTER1"
assert_file_absent "$(dirname "$OUTER1")/.tmp-owner.json" "d: registry-only outer registry removed"
[ ! -d "$(dirname "$OUTER1")" ]; assert_eq "$?" "0" "d: registry-only outer removed"
OUTER2="$WTPARENT/outer-d2/inner"; mkdir -p "$OUTER2"; printf '{}' > "$(dirname "$OUTER2")/.tmp-owner.json"; printf 'x' > "$(dirname "$OUTER2")/extra"
_wt_tmp_registry_cleanup_outer "$OUTER2"
assert_file_exists "$(dirname "$OUTER2")/.tmp-owner.json" "d: outer with extra file kept"
assert_file_exists "$(dirname "$OUTER2")/extra" "d: extra file untouched"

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

finalize_test
