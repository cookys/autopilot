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
    ;;
  normal-only)
    echo normal > normal.txt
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
keys1_without="$(printf '%s' "$keys1" | tr ',' '\n' | grep -vx 'skipped_untracked' | sort | paste -sd, -)"
assert_eq "$keys3" "$keys1_without" "result key set equals case 1 minus skipped_untracked"

printf 'dispatch-scratch-skip: %d passed, %d failed\n' "$PASS" "$FAIL" >&2
[ "$FAIL" -eq 0 ]
