#!/usr/bin/env bash
# A dispatch from a sparse source follows the source's range when the left-out part is large, and
# spends the estimated checkout before the disk guard rule (Fleet-Task 01MAKH3E6S3Z1SYHRTVNGGT229).
# Real dispatcher, disposable agy runner, sandbox repos.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 DISPATCH_QUIET=1
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
chmod 700 "$AUTOPILOT_DISPATCH_RUNS_DIR"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
HELPER="$REPO_ROOT/scripts/lib/sparse-inherit.js"
STUB="$TEST_TMP/agy"
cat > "$STUB" <<'S'
#!/usr/bin/env bash
if [ -e assets/big.bin ]; then echo present > code/observed.txt; else echo absent > code/observed.txt; fi
echo edited >> code/a.txt
case "$2" in *EDIT_ASSETS*) mkdir -p assets; echo edited > assets/note.txt ;; esac
case "$2" in *EDIT_DEEP*) mkdir -p code/deep; echo edited > code/deep/d.txt ;; esac
node -e 'process.stdout.write(JSON.stringify({conversation_id:"sparse-fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
S
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
PROMPT="$TEST_TMP/brief"

# new_repo <name> <min_mb>: code/ (kept), assets/ (2 MB). The config file stays untracked-but-ignored,
# the way an operator sets it on a seat.
new_repo() {
  SBX="$TEST_TMP/$1"; mkdir -p "$SBX/assets" "$SBX/code/deep" "$SBX/.claude"
  git -C "$SBX" init -q -b develop
  git -C "$SBX" config user.name Test; git -C "$SBX" config user.email sparse-test
  head -c 2097152 /dev/zero > "$SBX/assets/big.bin"
  echo note > "$SBX/assets/note.txt"; echo a > "$SBX/code/a.txt"; echo d > "$SBX/code/deep/d.txt"; echo r > "$SBX/README"
  git -C "$SBX" add -A; git -C "$SBX" commit -qm base
  echo '.claude/' >> "$SBX/.git/info/exclude"
  printf 'sparse_inherit_min_mb: %s\n' "$2" > "$SBX/.claude/dispatch-config.md"
}
nocone() { git -C "$SBX" sparse-checkout set --no-cone '/*' '!/assets/'; }
jget() { printf '%s' "$J" | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{let v;try{v=JSON.parse(s)[process.argv[1]]}catch{v="UNPARSED"}process.stdout.write(v==null?"":typeof v==="object"?JSON.stringify(v):String(v))})' "$1"; }
run_case() { # <brief text> [dispatcher args...]
  printf '%s\n' "$1" > "$PROMPT"; shift
  EXIT=0
  OUT="$(cd "$SBX" && "${CASE_SCRIPT:-$SCRIPT}" --branch fix/sparse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output "$@" 2>&1)" || EXIT=$?
  J="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
}
committed() { git -C "$SBX" show "$(jget commit):$1" 2>/dev/null; }

# --- inherited, no-cone and cone
new_repo nocone 1; nocone
run_case 'edit the tree'
assert_eq "$EXIT" 0 "no-cone: dispatch succeeds: $OUT"
assert_eq "$(committed code/observed.txt)" absent "no-cone: the large directory is not checked out"
assert_eq "$(jget sparse_excluded_dirs)" '["assets"]' "no-cone: the left-out directory is listed"
assert_eq "$(jget sparse_source)" inherited "no-cone: the source of the exclusion is named"
assert_eq "$(git -C "$SBX" diff --name-only --diff-filter=D develop "$(jget commit)")" "" "no-cone: the commit deletes nothing"
assert_eq "$(git -C "$SBX" config --get core.sparseCheckout)" true "no-cone: the source keeps its own setting"
assert_eq "$([ "$(jget checkout_estimate_bytes)" -lt 1000 ] && echo small)" small "no-cone: the estimate leaves the directory out"
MAN="$AUTOPILOT_DISPATCH_RUNS_DIR/$(jget run_id).manifest.json"
assert_eq "$(J="$(cat "$MAN")" jget sparse_source)" inherited "no-cone: the manifest agrees"

new_repo cone 1; git -C "$SBX" sparse-checkout set --cone code
run_case 'edit the tree'
assert_eq "$EXIT" 0 "cone: dispatch succeeds: $OUT"
assert_eq "$(committed code/observed.txt)" absent "cone: the large directory is not checked out"
assert_eq "$(jget sparse_excluded_dirs)" '["assets"]' "cone: the left-out directory is listed"

# Negative control: the same dispatch with the inheritance branch removed checks everything out.
NEG_SCRIPT="$ROOT/scripts/.dispatch-hetero-neg-inherit-$$.sh"
sed 's@if \[ "\$_sp_source" = inherited \]; then@if false; then@' "$SCRIPT" > "$NEG_SCRIPT"; chmod +x "$NEG_SCRIPT"
cmp -s "$SCRIPT" "$NEG_SCRIPT" && fail "negative control: the mutation did not apply"
new_repo neg 1; nocone
CASE_SCRIPT="$NEG_SCRIPT" run_case 'edit the tree'
rm -f "$NEG_SCRIPT"
assert_eq "$(committed code/observed.txt)" present "negative control: without the inheritance the tree is whole again"

# --- not inherited: full checkout, and an edit outside the source's range is committed
for c in "below 3 below_threshold" "off 0 inherit_disabled"; do
  set -- $c
  new_repo "$1" "$2"; nocone
  run_case 'EDIT_ASSETS'
  assert_eq "$(jget status)" committed "$1: committed, not dirty: $OUT"
  assert_eq "$(committed assets/note.txt)" edited "$1: the edit outside the source range is committed"
  assert_eq "$(jget sparse_excluded_dirs)" '[]' "$1: nothing is left out"
  assert_contains "$(jget sparse_reason)" "$3" "$1: the reason is recorded"
done
new_repo partial 1; git -C "$SBX" sparse-checkout set --no-cone '/*' '!/code/deep/'
run_case 'EDIT_DEEP'
assert_eq "$(jget status)" committed "partial: committed, not dirty: $OUT"
assert_eq "$(committed code/deep/d.txt)" edited "partial: a partly checked out directory comes back whole"
assert_contains "$(jget sparse_reason)" "partly checked out" "partial: the reason is recorded"
new_repo mixed 1; git -C "$SBX" sparse-checkout set --no-cone '/*' '!/assets/' '!/code/deep/'
run_case 'EDIT_DEEP'
assert_eq "$(committed code/deep/d.txt)" edited "mixed: the partly checked out directory comes back whole"
assert_eq "$(jget sparse_excluded_dirs)" '["assets"]' "mixed: only the wholly left-out directory stays out"

# --- the brief or the flag names a left-out directory
new_repo need 1; nocone
run_case $'EDIT_ASSETS\nneed_dir: assets'
assert_eq "$(committed assets/note.txt)" edited "need_dir: the edit is committed: $OUT"
new_repo needflag 1; nocone
run_case 'EDIT_ASSETS' --need-dir assets
assert_eq "$(committed assets/note.txt)" edited "--need-dir: the edit is committed: $OUT"
new_repo scope 1; nocone
run_case $'EDIT_ASSETS\nSCOPE: You may create or modify ONLY these paths: code/a.txt, code/observed.txt, assets/note.txt.'
assert_eq "$(committed assets/note.txt)" edited "SCOPE: the edit is committed: $OUT"

# --- writing into a left-out directory is refused by name
new_repo violate 1; nocone
run_case 'EDIT_ASSETS'
assert_eq "$(jget status)" boundary_rejected "violate: rejected, not dirty: $OUT"
assert_contains "$(jget error)" "excluded sparse directory: assets" "violate: the directory is named"

# --- disk guard: free space covers the threshold but not the threshold plus this checkout
new_repo disk 0
printf '{"total_bytes":1099511627776,"free_bytes":107374182400}\n' > "$TEST_TMP/statfs.json"   # exactly 100 GiB
AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/statfs.json" run_case 'edit the tree'
assert_eq "$(jget status)" precondition_failed "disk: refused: $OUT"
assert_contains "$(jget error)" "remaining 100.0G - estimated checkout 2.0M < threshold 100.0G" "disk: free, estimate and threshold are named"
assert_eq "$(git -C "$SBX" worktree list | wc -l | tr -d ' ')" 1 "disk: no worktree is left"
assert_eq "$(git -C "$SBX" branch --list fix/sparse-test)" "" "disk: no branch is left"
guard() { AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/statfs.json" node "$REPO_ROOT/scripts/lib/disk-guard.js" check --path "$TEST_TMP" --repo "$SBX" "$@" 2>/dev/null; echo $?; }
assert_eq "$(guard)" 0 "disk: the same free space passes when no estimate is given"
assert_eq "$(guard --estimated-bytes 0)" 0 "disk: a zero estimate changes nothing"
assert_eq "$(guard --estimated-bytes x)" 2 "disk: a malformed estimate is a usage error"

# --- estimate: LFS pointers count as the size they name, only with an LFS attribute
plan() { node "$HELPER" plan --cwd "$SBX" --base HEAD --brief "$PROMPT" --config "$SBX/.claude/dispatch-config.md"; }
new_repo lfs 500
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 3000000000\n' 0 > "$SBX/assets/model.bin"
git -C "$SBX" add -A; git -C "$SBX" commit -qm pointer
assert_eq "$([ "$(plan | sed -n 4p)" -lt 3000000000 ] && echo small)" small "lfs: without the attribute the file is its own size"
echo '*.bin filter=lfs' > "$SBX/.gitattributes"; git -C "$SBX" add .gitattributes; git -C "$SBX" commit -qm attrs
whole="$(git -C "$SBX" ls-tree -r -l HEAD | awk '$5!="assets/model.bin" {n+=$4} END {print n+3000000000}')"
assert_eq "$(plan | sed -n 4p)" "$whole" "lfs: the pointer counts as the size it names"
nocone
assert_eq "$(plan | sed -n 1p)" '["assets"]' "lfs: the named size decides the default 500 MB threshold"

# --- the attribute is per path: a pointer-like file outside the LFS scope is its own size
new_repo lfsmix 500
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 3000000000\n' 0 > "$SBX/assets/model.bin"
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 4000000000\n' 0 > "$SBX/code/notes.bin"
printf 'assets/*.bin filter=lfs\n' > "$SBX/.gitattributes"
git -C "$SBX" add -A; git -C "$SBX" commit -qm mixed
mixed="$(git -C "$SBX" ls-tree -r -l HEAD | awk '$5!="assets/model.bin" {n+=$4} END {print n+3000000000}')"
assert_eq "$(plan | sed -n 4p)" "$mixed" "lfs per-path: only the attributed pointer counts as the size it names"
assert_eq "$(plan | sed -n 5p)" 0 "lfs per-path: the unattributed pointer is known, not unknown"

# --- the attribute in a subdirectory .gitattributes, read from the commit, not the worktree
new_repo lfssub 500
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 3000000000\n' 0 > "$SBX/assets/model.bin"
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 4000000000\n' 0 > "$SBX/code/notes.bin"
printf '*.bin filter=lfs\n' > "$SBX/assets/.gitattributes"
git -C "$SBX" add -A; git -C "$SBX" commit -qm subattrs
rm "$SBX/assets/.gitattributes"   # a sparse source would not have checked it out
sub="$(git -C "$SBX" ls-tree -r -l HEAD | awk '$5!="assets/model.bin" {n+=$4} END {print n+3000000000}')"
assert_eq "$(plan | sed -n 4p)" "$sub" "lfs sub-attr: the attribute comes from the commit tree, not the worktree"

# --- check-attr itself fails: a pointer is unknown, a non-pointer keeps its own size.
# A git that errors only on check-attr (other commands reach the real git) must not fall
# back to reading .gitattributes by hand and counting the pointer as the size it names.
new_repo lfsattrfail 500
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 3000000000\n' 0 > "$SBX/assets/model.bin"
echo 'not a pointer' > "$SBX/code/plain.bin"
echo '*.bin filter=lfs' > "$SBX/.gitattributes"
git -C "$SBX" add -A; git -C "$SBX" commit -qm attrfail
attrfail_bytes="$(git -C "$SBX" ls-tree -r -l HEAD | awk '$5 != "assets/model.bin" { n += $4 } END { print n + 0 }')"
REAL_GIT="$(command -v git)"
mkdir -p "$TEST_TMP/fakegit"
cat > "$TEST_TMP/fakegit/git" <<EOF
#!/bin/sh
for a in "\$@"; do
  if [ "\$a" = check-attr ]; then
    echo "check-attr failed" >&2
    exit 1
  fi
done
exec $(printf '%q' "$REAL_GIT") "\$@"
EOF
chmod +x "$TEST_TMP/fakegit/git"
attrfail_out="$(PATH="$TEST_TMP/fakegit:$PATH" plan)"
assert_eq "$(printf '%s\n' "$attrfail_out" | sed -n 4p)" "$attrfail_bytes" "check-attr fail: the pointer is not counted as a small file"
assert_eq "$(printf '%s\n' "$attrfail_out" | sed -n 5p)" 1 "check-attr fail: only the pointer size is unknown"

# --- a subdirectory .gitattributes blob that is not in this clone covers only that
# directory. The directory name is one character so the old slice(0, -16) (the name is
# 14 characters) eats the directory and the slash and marks every other path unknown.
new_repo lfsmissdir 500
mkdir -p "$SBX/d" "$SBX/data"
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 3000000000\n' 0 > "$SBX/d/model.bin"
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 4000000000\n' 0 > "$SBX/code/notes.bin"
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%064d\nsize 5000000000\n' 0 > "$SBX/data/keep.bin"
printf '*.bin filter=lfs\n# only d\n' > "$SBX/d/.gitattributes"
printf '*.bin filter=lfs\n' > "$SBX/code/.gitattributes"
git -C "$SBX" add -A; git -C "$SBX" commit -qm missdir
missdir_bytes="$(git -C "$SBX" ls-tree -r -l HEAD | awk '$5 == "d/model.bin" || $5 == "d/.gitattributes" { next } $5 == "code/notes.bin" { n += 4000000000; next } { n += $4 } END { print n + 0 }')"
miss_oid="$(git -C "$SBX" rev-parse 'HEAD:d/.gitattributes')"
rm "$SBX/.git/objects/${miss_oid:0:2}/${miss_oid:2}"
assert_eq "$(plan | sed -n 4p)" "$missdir_bytes" "missing subdir attr: other directories keep their own sizes"
assert_eq "$(plan | sed -n 5p)" 2 "missing subdir attr: only that directory's paths are unknown"

# --- a partial clone: sizes that are not local are unknown and nothing is fetched
git -C "$SBX" config uploadpack.allowFilter true
git clone -q --no-checkout --filter=blob:none "file://$SBX" "$TEST_TMP/pclone"
SBX="$TEST_TMP/pclone"
objects="$(git -C "$SBX" count-objects -v)"
assert_eq "$([ "$(plan | sed -n 5p)" -gt 0 ] && echo counted)" counted "partial clone: unknown sizes are counted"
assert_eq "$(git -C "$SBX" count-objects -v)" "$objects" "partial clone: nothing was fetched"

# The pointer's own blob arrives while its .gitattributes stays out: the attribute is
# undecidable, so the pointer is unknown — never its own small size, never zero.
poid="$(git -C "$SBX" ls-tree HEAD assets/model.bin | awk '{print $3}')"
git -c protocol.file.allow=always -C "$SBX" cat-file blob "$poid" > /dev/null
assert_eq "$(plan | sed -n 4p)" 0 "attr-fail: the undecidable pointer is not counted as a small file"
assert_eq "$([ "$(plan | sed -n 5p)" -ge 2 ] && echo counted)" counted "attr-fail: pointer and unreadable .gitattributes are unknown"
finalize_test
