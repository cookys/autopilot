#!/usr/bin/env bash
# scripts/dispatch-scratch-skip.test.sh — fleet 01MAKQK7M6B8X0KF897WM3HM6Q
#
# End-to-end over the REAL dispatch-hetero.sh closeout: a fake grok engine leaves untracked
# residue in the dispatch worktree; the wrapper commit must keep it out of history, report it
# in `skipped_untracked`, and every pending-changes check must treat it as nonexistent.
#   1. `.x-scratch/` dir + `tgt/` with CACHEDIR.TAG + a 21 MiB file + one normal file
#      → the commit holds only the normal file, `skipped_untracked` has 3 entries, and the
#      status equals the normal-file-only run. (Red on the pre-fix script: the residue was
#      committed and the field absent.)
#   2. a TRACKED `.x-scratch/a` modified → committed as usual (tracked files never skip).
#   3. no residue at all → result JSON has NO `skipped_untracked` key and the key set equals
#      case 1's minus that field.
#   4. ONLY skip items in the tree → same exit/status/commit as a clean tree.
#   5. names with spaces, CJK, leading dash/colon, pathspec/glob characters.
#   6. the only pending file starts with a newline → committed, not read as a clean tree.
#   Negative control: a copy of the script with the skip pathspecs removed re-runs cases
#   2, 4 and 5 and each must then show the residue in history.
# Run: bash scripts/dispatch-scratch-skip.test.sh
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HETERO="$ROOT/scripts/dispatch-hetero.sh"
PASS=0
FAIL=0

fail() { printf '  FAIL: %s\n' "$1" >&2; FAIL=$((FAIL + 1)); }
pass() { printf '  ok: %s\n' "$1" >&2; PASS=$((PASS + 1)); }
assert_eq() { # got want label
  if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (got: $1, want: $2)"; fi
}

# Last stdout line that parses as JSON = the result object.
parse_result() { # <stdout-file> -> compact JSON on stdout
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      try { process.stdout.write(JSON.stringify(JSON.parse(lines[i]))); process.exit(0); }
      catch (e) { /* scan upward */ }
    }
    process.exit(1);
  ' "$1"
}
json_field() { # <json> <js-expr over o> -> value
  printf '%s' "$1" | node -e '
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { raw += d; });
    process.stdin.on("end", () => {
      const o = JSON.parse(raw);
      const v = eval(process.argv[1]);
      process.stdout.write(v === undefined ? "\n" : String(v));
    });
  ' "$2"
}

init_repo() { # <dir> [with-tracked-scratch-file]
  git init -q -b develop "$1"
  git -C "$1" config user.name scratch-skip-test
  git -C "$1" config user.email t@t
  printf 'base\n' > "$1/README.md"
  if [ "${2:-}" = "tracked-scratch" ]; then
    mkdir -p "$1/.x-scratch"
    printf 'tracked\n' > "$1/.x-scratch/a"
    git -C "$1" add README.md .x-scratch/a
  elif [ "${2:-}" = "tracked-build" ]; then
    mkdir -p "$1/build"
    printf 'tracked\n' > "$1/build/keep.sh"
    git -C "$1" add README.md build/keep.sh
  else
    git -C "$1" add README.md
  fi
  git -C "$1" commit -q -m base
  git -C "$1" rev-parse HEAD
}

write_stub() { # <bin-dir> <mode>
  local mode="$2"
  mkdir -p "$1"
  cat > "$1/grok" <<STUB
#!/usr/bin/env bash
set -e
case "$mode" in
  residue)
    mkdir -p .x-scratch tgt
    echo big > .x-scratch/big
    echo out > tgt/o
    printf 'Signature: 8A\n' > tgt/CACHEDIR.TAG
    dd if=/dev/zero of=large.bin bs=1M count=21 status=none
    echo normal > normal.txt
    ;;
  tracked-mod)
    printf 'modified\n' >> .x-scratch/a
    echo residue > .x-scratch/new
    ;;
  normal-only)
    echo normal > normal.txt
    ;;
  residue-only)
    mkdir -p .x-scratch tgt
    echo big > .x-scratch/big
    printf 'Signature: 8A\n' > tgt/CACHEDIR.TAG
    dd if=/dev/zero of=large.bin bs=1M count=21 status=none
    ;;
  newline-name)
    # the only pending file starts with a newline: a \$(... | head -c 1) probe sees nothing
    echo k > \$'\nlead.txt'
    ;;
  build-residue)
    mkdir -p node_modules/x sub/target dist sub/build
    echo x > node_modules/x/index.js
    echo o > sub/target/a.o
    echo js > dist/a.js
    echo o > sub/build/b.o
    echo normal > normal.txt
    ;;
  build-tracked)
    mkdir -p build
    echo new > build/new.sh
    ;;
  build-scope)
    mkdir -p dist
    echo out > dist/out.js
    echo normal > normal.txt
    ;;
  noop)
    ;;
  odd-names)
    mkdir -p -- '.中 文-scratch' '.-d-scratch' '.:c-scratch' '-cache' ':cache' '-dash-scratch' 'keep dir'
    echo r > '.中 文-scratch/r'
    echo r > '.-d-scratch/r'
    echo r > '.:c-scratch/r'
    printf 'Signature: 8A\n' > ./-cache/CACHEDIR.TAG
    printf 'Signature: 8A\n' > ./:cache/CACHEDIR.TAG
    # no leading dot: not a .*-scratch directory, must commit
    echo k > ./-dash-scratch/k
    echo k > 'keep dir/空 白.txt'
    echo k > ./-lead.txt
    echo k > ./:colon.txt
    echo k > './:(exclude)magic.txt'
    echo k > big1.bin
    for f in 'big[1].bin' '大 檔.bin' '-big.bin' ':big.bin'; do
      dd if=/dev/zero of="./\$f" bs=1M count=21 status=none
    done
    ;;
esac
exit 0
STUB
  chmod +x "$1/grok"
}

run_dispatch() { # <repo-dir> <prompt-file> <branch> <stdout-file> <stderr-file>
  (
    cd "$1"
    export AUTOPILOT_TEST_CN_GATE_OFF=1
    export FLEET_ADDRESS='testns/build/lane--claude'
    export AUTOPILOT_NONCLAUDE_HOME_DENY=0
    export DISPATCH_QUIET=1
    export AUTOPILOT_DISPATCH_ROLE='probe-scratch-skip'
    export DISPATCH_DETACH=0
    export AUTOPILOT_GROK_EFFORT_PROBE=0
    export AUTOPILOT_DISPATCH_USAGE=off
    export AUTOPILOT_RUNNER_HOME_FALLBACK=off
    export AUTOPILOT_EMPTY_GRACE_MS=200
    export AUTOPILOT_SETTLE_MS=200
    export AUTOPILOT_STABLE_POLLS=1
    export AUTOPILOT_DISPATCH_RUNS_DIR="$TMPDIR/runs"
    export AUTOPILOT_OUTBOUND_SCAN_ALLOW="$TMPDIR/no-allow"
    export AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TMPDIR/disk-guard-fake-statfs.json"
    unset AUTOPILOT_EVIDENCE_NOTES AUTOPILOT_PARENT_RUN_ID AUTOPILOT_ROOT_RUN_ID \
      AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_PARENT_SESSION_ID AUTOPILOT_DISPATCH_DEPTH \
      AUTOPILOT_MISSION_ROOT_RUN_ID ENGINE_CAPABILITY_FILE GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
    mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
    printf '{"free_pct":50}\n' > "$AUTOPILOT_DISK_GUARD_FAKE_STATFS"
    bash "$HETERO" \
      --runner grok --pin-reason 'test fixture' --model grok-4.5 \
      --prompt-file "$2" --branch "$3" --base HEAD --effort low --timeout 15s \
      --context-window off --scaffold-tier off --skill-mode off
  ) >"$4" 2>"$5"
}

FIXTURE="$(mktemp -d)"
trap '{ [ "$FAIL" -eq 0 ] && rm -rf "$FIXTURE" || printf "fixture kept for inspection: %s\n" "$FIXTURE" >&2; }' EXIT
mkdir -p "$FIXTURE/bin" "$FIXTURE/runs"
printf '{"free_pct":50}\n' > "$FIXTURE/disk-guard-fake-statfs.json"
export TMPDIR="$FIXTURE"
PATH="$FIXTURE/bin:$PATH"

# ---- case 1: residue + normal file → residue skipped, normal file committed -------------
echo "case 1: scratch/cache/large residue is skipped, normal file commits"
repo1="$FIXTURE/repo1"; mkdir -p "$repo1"
init_repo "$repo1" > /dev/null
write_stub "$FIXTURE/bin" residue
printf 'Make a small update.\n' > "$FIXTURE/prompt1.txt"
run_dispatch "$repo1" "$FIXTURE/prompt1.txt" "feat/scratch-skip-1" "$FIXTURE/out1" "$FIXTURE/err1"
r1="$(parse_result "$FIXTURE/out1")"
[ -n "$r1" ] || { echo "  FAIL: no result JSON on stdout" >&2; exit 1; }
assert_eq "$(json_field "$r1" 'o.status')" "committed" "status is committed with residue present"
assert_eq "$(json_field "$r1" 'o.files_changed')" "1" "exactly one file changed"
commit_files="$(git -C "$repo1" show --name-only --format= "$(json_field "$r1" 'o.commit')" | sort | tr '\n' ' ')"
assert_eq "$(printf '%s' "$commit_files" | tr -s ' ')" "normal.txt " "commit contains only normal.txt"
assert_eq "$(json_field "$r1" 'o.skipped_untracked.length')" "3" "skipped_untracked lists 3 entries"
assert_eq "$(json_field "$r1" 'o.skipped_untracked.map(e=>e.reason).sort().join(",")')" "cachedir,large_file,scratch_dir" "one entry per skip rule"
assert_eq "$(json_field "$r1" 'o.skipped_untracked.filter(e=>e.path==="large.bin").map(e=>e.bytes)[0]')" "22020096" "large.bin entry carries its byte size"
grep -q 'wrapper commit skips 3 untracked path' "$FIXTURE/err1" \
  && pass "stderr names the skip count once" || fail "stderr names the skip count once"

# ---- case 2: tracked file inside a scratch dir commits as usual -------------------------
echo "case 2: tracked .x-scratch/a modification commits as usual"
repo2="$FIXTURE/repo2"; mkdir -p "$repo2"
base2="$(init_repo "$repo2" tracked-scratch)"
write_stub "$FIXTURE/bin" tracked-mod
printf 'Make a small update.\n' > "$FIXTURE/prompt2.txt"
run_dispatch "$repo2" "$FIXTURE/prompt2.txt" "feat/scratch-skip-2" "$FIXTURE/out2" "$FIXTURE/err2"
r2="$(parse_result "$FIXTURE/out2")"
assert_eq "$(json_field "$r2" 'o.status')" "committed" "status is committed"
commit_files2="$(git -C "$repo2" show --name-only --format= "$(json_field "$r2" 'o.commit')" | sort | tr '\n' ' ')"
assert_eq "$(printf '%s' "$commit_files2" | tr -s ' ')" ".x-scratch/a " "tracked file under a skip-named dir is committed"

# ---- case 3: no residue → no skipped_untracked field, key set unchanged -----------------
echo "case 3: clean residue profile → no skipped_untracked field"
repo3="$FIXTURE/repo3"; mkdir -p "$repo3"
init_repo "$repo3" > /dev/null
write_stub "$FIXTURE/bin" normal-only
printf 'Make a small update.\n' > "$FIXTURE/prompt3.txt"
run_dispatch "$repo3" "$FIXTURE/prompt3.txt" "feat/scratch-skip-3" "$FIXTURE/out3" "$FIXTURE/err3"
r3="$(parse_result "$FIXTURE/out3")"
assert_eq "$(json_field "$r3" 'o.status')" "committed" "status matches the normal-file-only run"
assert_eq "$(json_field "$r3" 'o.skipped_untracked === undefined')" "true" "skipped_untracked absent"
keys1="$(json_field "$r1" 'Object.keys(o).sort().join(",")')"
keys3="$(json_field "$r3" 'Object.keys(o).sort().join(",")')"
keys1_without="$(printf '%s' "$keys1" | tr ',' '\n' | grep -vx 'skipped_untracked' | LC_ALL=C sort | paste -sd, -)"
assert_eq "$keys3" "$keys1_without" "result key set equals case 1 minus skipped_untracked"

# Fresh repo + one dispatch. Leaves $REPO, $BASE, $RC and $RES for the assertions.
dispatch_case() { # <tag> <stub-mode> [tracked-scratch]
  REPO="$FIXTURE/repo-$1"; mkdir -p "$REPO"
  BASE="$(init_repo "$REPO" "${3:-}")"
  write_stub "$FIXTURE/bin" "$2"
  run_dispatch "$REPO" "$FIXTURE/prompt1.txt" "feat/scratch-$1" "$FIXTURE/out-$1" "$FIXTURE/err-$1"
  RC=$?
  RES="$(parse_result "$FIXTURE/out-$1")"
}
committed_files() { # <repo> <result-json> -> sorted, |-joined paths of the result commit
  git -C "$1" -c core.quotepath=false show --name-only --format= "$(json_field "$2" 'o.commit')" \
    | LC_ALL=C sort | paste -sd'|' -
}
# The outcome fields a residue-only run must share with a clean run (shas normalized).
outcome() { # <rc> <base-sha> <result-json>
  local commit
  commit="$(json_field "$3" 'o.commit')"
  [ "$commit" = "$2" ] && commit=BASE
  printf 'rc=%s commit=%s %s' "$1" "$commit" \
    "$(json_field "$3" '[o.status, o.files_changed, o.error_category, o.no_op_kind, Boolean(o.error)].join(",")')"
}

# ---- case 4: only skip items in the tree → same outcome as a clean tree -----------------
echo "case 4: residue-only worktree classifies like a clean worktree"
dispatch_case clean noop
clean_outcome="$(outcome "$RC" "$BASE" "$RES")"
dispatch_case only residue-only
assert_eq "$(outcome "$RC" "$BASE" "$RES")" "$clean_outcome" "residue-only outcome equals clean outcome"
assert_eq "$(git -C "$REPO" rev-list --branches --count)" "1" "residue-only: no commit was made"

# ---- case 5: odd file names are neither wrongly skipped nor wrongly added ---------------
echo "case 5: names with spaces, CJK, leading dash/colon, pathspec and glob characters"
dispatch_case odd odd-names
assert_eq "$(json_field "$RES" 'o.status')" "committed" "odd names: status is committed"
want5="$(printf '%s\n' '-dash-scratch/k' '-lead.txt' ':(exclude)magic.txt' ':colon.txt' 'big1.bin' 'keep dir/空 白.txt' | LC_ALL=C sort | paste -sd'|' -)"
assert_eq "$(committed_files "$REPO" "$RES")" "$want5" "odd names: commit holds exactly the normal files"
want5_skip="$(node -e 'process.stdout.write([".中 文-scratch",".-d-scratch",".:c-scratch","-cache",":cache","big[1].bin","大 檔.bin","-big.bin",":big.bin"].sort().join("|"))')"
assert_eq "$(json_field "$RES" 'o.skipped_untracked.map(e=>e.path).sort().join("|")')" "$want5_skip" \
  "odd names: skipped list is exactly the residue"

# ---- case 6: a pending file whose name starts with a newline is not lost ------------------
echo "case 6: a file name starting with a newline counts as a pending change"
dispatch_case newline newline-name
assert_eq "$(json_field "$RES" 'o.status')" "committed" "newline name: status is committed"
assert_eq "$(git -C "$REPO" ls-tree -r -z --name-only "$(json_field "$RES" 'o.commit')" | od -An -c | tr -d ' \n')" \
  "$(printf '\nlead.txt\0README.md\0' | od -An -c | tr -d ' \n')" "newline name: the commit holds the file"

# ---- case 7: untracked build-output dirs are skipped, normal file commits ---------
echo "case 7: untracked dist/sub-build are build_dir skips; node_modules/sub-target excluded by junk excludes"
dispatch_case build build-residue
assert_eq "$(json_field "$RES" 'o.status')" "committed" "build residue: status is committed"
assert_eq "$(committed_files "$REPO" "$RES")" "normal.txt" "build residue: commit holds only normal.txt"
assert_eq "$(json_field "$RES" 'o.skipped_untracked.map(e=>e.path+":"+e.reason).sort().join("|")')" \
  "dist:build_dir|sub/build:build_dir" "build residue: only dist and sub/build reported as build_dir"
# Since bcf78499e82 (dispatch removes its own worktree at closeout), the
# tree is archived under refs/archive/dispatch/<run> and removed. The archive
# applies the same skip rules as the wrapper commit (01MAZ2KH), so build residue
# goes with the tree and is listed in the archive commit message.
assert_eq "$(json_field "$RES" 'o.worktree_removed === true')" "true" "build residue: worktree removed at closeout"
ARC7="$(json_field "$RES" 'o.worktree_archive_commit')"
[ -n "$ARC7" ] && [ "$ARC7" != "null" ]; assert_eq "0" "$?" "build residue: archive commit recorded"
for f in node_modules/x/index.js sub/target/a.o dist/a.js sub/build/b.o; do
  git -C "$REPO" cat-file -e "$ARC7:$f" 2>/dev/null && fail "build residue: $f left out of archive" || pass "build residue: $f left out of archive"
done
for d in node_modules sub/target dist sub/build; do
  git -C "$REPO" log -1 --format=%B "$ARC7" | grep -q "^archive skipped ([a-z_]*): $d" && pass "build residue: $d listed in archive message" || fail "build residue: $d listed in archive message"
done

# ---- case 8: a build-named dir with tracked files is source, not residue ----------
echo "case 8: tracked build/keep.sh means new build/new.sh commits"
dispatch_case buildtracked build-tracked tracked-build
assert_eq "$(json_field "$RES" 'o.status')" "committed" "tracked build: status is committed"
assert_eq "$(committed_files "$REPO" "$RES")" "build/new.sh" "tracked build: new file under tracked build/ commits"
assert_eq "$(json_field "$RES" 'o.skipped_untracked === undefined')" "true" "tracked build: nothing skipped"

# ---- case 9: SCOPE naming a path under dist/ lifts the build_dir skip -------------
echo "case 9: SCOPE naming dist/out.js commits it"
repo9="$FIXTURE/repo-scope"; mkdir -p "$repo9"
init_repo "$repo9" > /dev/null
write_stub "$FIXTURE/bin" build-scope
printf 'Make a small update.\nSCOPE: You may create or modify ONLY these paths: dist/out.js, normal.txt.\n' > "$FIXTURE/prompt-scope.txt"
run_dispatch "$repo9" "$FIXTURE/prompt-scope.txt" "feat/scratch-scope" "$FIXTURE/out-scope" "$FIXTURE/err-scope"
r9="$(parse_result "$FIXTURE/out-scope")"
assert_eq "$(json_field "$r9" 'o.status')" "committed" "scope build: status is committed"
assert_eq "$(committed_files "$repo9" "$r9")" "dist/out.js|normal.txt" "scope build: SCOPE-named dist file commits"
assert_eq "$(json_field "$r9" 'o.skipped_untracked === undefined')" "true" "scope build: nothing skipped"

# ---- negative control: without the skip pathspecs the key cases must go red -------------
echo "negative control: skip pathspecs removed"
NOFIX_ROOT="$FIXTURE/nofix"; mkdir -p "$NOFIX_ROOT"
for entry in "$ROOT"/*; do
  [ "${entry##*/}" = scripts ] || ln -s "$entry" "$NOFIX_ROOT/${entry##*/}"
done
cp -R "$ROOT/scripts" "$NOFIX_ROOT/scripts"
sed 's/^\([[:space:]]*\)SCRATCH_SKIP_ARGS+=(.*$/\1:/' "$HETERO" > "$NOFIX_ROOT/scripts/dispatch-hetero.sh"
if grep -q 'SCRATCH_SKIP_ARGS+=(' "$NOFIX_ROOT/scripts/dispatch-hetero.sh" \
  || cmp -s "$HETERO" "$NOFIX_ROOT/scripts/dispatch-hetero.sh"; then
  fail "negative control: skip pathspecs were not removed"
fi
HETERO="$NOFIX_ROOT/scripts/dispatch-hetero.sh"

dispatch_case nofix-tracked tracked-mod tracked-scratch
assert_eq "$(committed_files "$REPO" "$RES")" ".x-scratch/a|.x-scratch/new" \
  "control: untracked neighbour of a tracked scratch file is committed"
dispatch_case nofix-only residue-only
assert_eq "$(json_field "$RES" 'o.status')" "committed" "control: residue-only becomes a delivery"
dispatch_case nofix-odd odd-names
nofix_files="|$(committed_files "$REPO" "$RES")|"
for p in '.中 文-scratch/r' '-cache/CACHEDIR.TAG' ':cache/CACHEDIR.TAG' '-big.bin' ':big.bin'; do
  case "$nofix_files" in
    *"|$p|"*) pass "control: $p is committed" ;;
    *) fail "control: $p is committed" ;;
  esac
done

printf 'dispatch-scratch-skip: %d passed, %d failed\n' "$PASS" "$FAIL" >&2
[ "$FAIL" -eq 0 ]
