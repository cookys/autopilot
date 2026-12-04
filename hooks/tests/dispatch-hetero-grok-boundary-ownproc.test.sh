#!/usr/bin/env bash
# Grok main-checkout boundary attributes writes to this dispatch's worker only.
# Another lane committing on the main checkout during the round is not
# main_checkout_mutated. The worker itself writing a main-checkout file is.
# Negative control: GROK_BOUNDARY_SCOPE=allcheckout restores the old reject.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_HETERO_HARD_TIMEOUT 2>/dev/null || true
export AUTOPILOT_GROK_EFFORT_PROBE=0
export DISPATCH_QUIET=1

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
echo "create ok.txt" > "$PROMPT"

json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);const k=process.argv[1];let v=o;for (const p of k.split('.')) v=v==null?undefined:v[p];if(v===undefined)console.log('');else if(typeof v==='object')console.log(JSON.stringify(v));else console.log(String(v))}catch(e){console.log('')}})" "$2"
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

install_stub() { # dest mode readyfile main
  { cat <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  echo "grok-4.7"
  exit 0
fi
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: unknown effort level '__autopilot_probe__'" >&2
  exit 1 ;;
esac
EOF
    printf 'MODE=%q\nREADY=%q\nMAIN=%q\n' "$2" "$3" "$4"
    cat <<'EOF'
case "$MODE" in
  foreign)
    : > "$READY"
    sleep 3
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker commit"
    ;;
  ownwrite)
    echo owned > "$MAIN/owned-by-worker.txt"
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker commit"
    ;;
  chdirwrite)
    (cd "$MAIN" && echo owned > owned-by-chdir.txt) || exit 1
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker commit"
    ;;
esac
exit 0
EOF
  } > "$1"
  chmod +x "$1"
}

run_dispatch() { # script branch mode
  local script="$1" branch="$2" mode="$3"
  local stub="$TEST_TMP/grok-$mode-$$" ready="$TEST_TMP/ready-$mode-$$"
  install_stub "$stub" "$mode" "$ready" "$SBX"
  if [ "$mode" = foreign ]; then
    (cd "$SBX" && "$script" --no-verify-tip --runner grok --pin-reason "test fixture" \
      --model grok-4.7 --effort low --grok-bin "$stub" --branch "$branch" \
      --prompt-file "$PROMPT" --timeout 60s >"$TEST_TMP/$mode.out" 2>"$TEST_TMP/$mode.err") &
    local pid=$!
    local i=0
    while [ "$i" -lt 50 ] && [ ! -f "$ready" ]; do sleep 0.1; i=$((i + 1)); done
    [ -f "$ready" ] || { wait "$pid" || true; fail "foreign: worker never became ready"; cat "$TEST_TMP/$mode.err" >&2; return 0; }
    git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "other lane merge"
    wait "$pid" || true
    cat "$TEST_TMP/$mode.out"
  else
    (cd "$SBX" && "$script" --no-verify-tip --runner grok --pin-reason "test fixture" \
      --model grok-4.7 --effort low --grok-bin "$stub" --branch "$branch" \
      --prompt-file "$PROMPT" --timeout 60s 2>&1) || true
  fi
}

# Positive: another lane's empty commit on the main checkout is not this worker's write.
OUT="$(run_dispatch "$SCRIPT" feat/grok-foreign foreign)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "positive: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "positive: other lane merge stays committed (err=$(json_get "$JSON" error))"
assert_not_contains "$JSON" "main_checkout_mutated" "positive: not main_checkout_mutated"

# Own process writing the main checkout still rejects.
OUT="$(run_dispatch "$SCRIPT" feat/grok-ownwrite ownwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "ownwrite: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "ownwrite: worker write is boundary_rejected (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "ownwrite: boundary_code main_checkout_mutated"

# Negative control: attribution off. The same foreign merge rejects again.
TREE="$TEST_TMP/tree-mut"
mkdir -p "$TREE"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$TREE/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/GROK_BOUNDARY_SCOPE=ownproc/GROK_BOUNDARY_SCOPE=allcheckout/'
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-foreign-mut foreign)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "mutant: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "mutant: allcheckout rejects the other lane (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "mutant: boundary_code main_checkout_mutated"

# Relative write after chdir into the main checkout is this worker's write.
# Break-it: drop chdir from the trace and the same write is classified foreign.
OUT="$(run_dispatch "$SCRIPT" feat/grok-chdir chdirwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "chdir: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "chdir: relative write after cd is boundary_rejected (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "chdir: boundary_code main_checkout_mutated"
TREE="$TEST_TMP/tree-chdir"
mkdir -p "$TREE"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$TREE/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/trace=chdir,fchdir/trace=fchdir/'
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-chdir-mut chdirwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "chdir mutant: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "chdir mutant: without chdir in the trace the relative write is missed (err=$(json_get "$JSON" error))"

# Break-it: default strace string cap truncates checkout paths, so a foreign merge is
# no longer positively separable from this worker and the round is rejected.
TREE="$TEST_TMP/tree-strlen"
mkdir -p "$TREE"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$TREE/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/-s 4096 //'
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-strlen-mut foreign)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "strlen mutant: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "strlen mutant: truncated paths fail toward detecting (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "strlen mutant: boundary_code main_checkout_mutated"

# Parser cases that do not need a full dispatch: dirfd, clone cwd inheritance,
# unfinished/resumed rejoin, and the own-branch ref lock.
LIBSRC="$REPO_ROOT/scripts/lib/main-checkout-boundary.sh"
# shellcheck disable=SC1090
source "$LIBSRC"
UNIT_MAIN="$TEST_TMP/unit-main"
UNIT_WT="$TEST_TMP/unit-wt"
mkdir -p "$UNIT_MAIN/.git/refs/heads/feat" "$UNIT_WT"
export IS_GROK=1 GROK_BOUNDARY_SCOPE=ownproc
MAIN_CHECKOUT="$UNIT_MAIN"
WT="$UNIT_WT"
BRANCH="feat/own"
boundary_verdict() { # log body → hit|miss
  local log="$TEST_TMP/boundary-unit.log"
  printf '%s\n' "$1" > "$log"
  GROK_BOUNDARY_LOG="$log"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
}

OWN_REF="$UNIT_MAIN/.git/refs/heads/feat/own"
assert_eq "$(boundary_verdict "[pid 10] openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 5
[pid 10] openat(5, \"owned.txt\", O_WRONLY|O_CREAT, 0666) = 6")" "hit" "dirfd: relative openat on a main dirfd is this worker"
assert_eq "$(boundary_verdict "chdir(\"$UNIT_WT\") = 0
clone(child_stack=0, flags=SIGCHLD) = 50
[pid 50] openat(AT_FDCWD, \"ok.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "miss" "clone: child inherits the worktree cwd, so its relative write is not main"
assert_eq "$(boundary_verdict "[pid 111] openat(AT_FDCWD, \"$UNIT_MAIN/owned-by-worker.txt\", O_WRONLY|O_CREAT <unfinished ...>
[pid 222] openat(AT_FDCWD, \"$UNIT_WT/ok.txt\", O_WRONLY|O_CREAT <unfinished ...>
[pid 222] <... openat resumed> , 0666) = 4
[pid 111] <... openat resumed> , 0666) = 3")" "hit" "rejoin: unfinished/resumed main write is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$OWN_REF.lock\", O_WRONLY|O_CREAT, 0666) = 3")" "miss" "lock: own branch ref lock is not a main-checkout write"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/refs/heads/other.lock\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "lock: another branch's ref lock still counts"

# Break-it: stop rejoining unfinished lines and the split main write disappears.
TREE="$TEST_TMP/tree-rejoin"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's/rejoinUnfinished(text)/{ lines: text.split("\\n").filter(Boolean).map((line) => ["*", line]), leftovers: [] }/'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/rejoin-mut.log"
  printf '%s\n' "[pid 111] openat(AT_FDCWD, \"$UNIT_MAIN/owned-by-worker.txt\", O_WRONLY|O_CREAT <unfinished ...>
[pid 111] <... openat resumed> , 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/rejoin-mut.verdict"
assert_eq "$(cat "$TEST_TMP/rejoin-mut.verdict")" "miss" "rejoin mutant: split lines are dropped and the write is missed"

# Break-it: drop the .lock exemption and the own-branch lock counts.
TREE="$TEST_TMP/tree-lock"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's/rel === `${ref}.lock` || //'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/lock-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"$OWN_REF.lock\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/lock-mut.verdict"
assert_eq "$(cat "$TEST_TMP/lock-mut.verdict")" "hit" "lock mutant: without the exemption the own-branch lock counts"

# Break-it: resolve every relative path against the worktree and dirfd opens miss.
TREE="$TEST_TMP/tree-dirfd"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's/const base = dirfdBase(state, dirfdTok);/const base = state.cwd;/'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/dirfd-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 5
openat(5, \"owned.txt\", O_WRONLY|O_CREAT, 0666) = 6" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/dirfd-mut.verdict"
assert_eq "$(cat "$TEST_TMP/dirfd-mut.verdict")" "miss" "dirfd mutant: relative to the worktree cwd misses the main dirfd write"

finalize_test
