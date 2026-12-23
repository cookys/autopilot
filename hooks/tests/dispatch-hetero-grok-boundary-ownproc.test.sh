# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Grok main-checkout boundary attributes writes to this dispatch's worker only.
# Another lane committing on the main checkout during the round is not
# main_checkout_mutated. The worker itself writing a main-checkout file is.
# Negative control: GROK_BOUNDARY_SCOPE=allcheckout restores the old reject.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_HETERO_HARD_TIMEOUT 2>/dev/null || true
export AUTOPILOT_GROK_EFFORT_PROBE=0
# This suite is about the main-checkout boundary, not the outer non-Claude home deny sandbox (own
# suites: nonclaude-home-deny*.test.sh). Where bwrap starts, that sandbox wraps the fake grok in a
# read-only outer root and the fixture's writes fail (EROFS), so the suite turned red on hosts
# where bwrap works. Same override as dispatch-plan-review.test.sh.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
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
  foreign|foreigntmp)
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
  linkwrite)
    echo seed > "$READY.seed"
    python3 -c 'import ctypes,sys; libc=ctypes.CDLL(None); r=libc.link(sys.argv[1].encode(), sys.argv[2].encode()); raise SystemExit(0 if r==0 else 1)' "$READY.seed" "$MAIN/owned-by-link.txt" || exit 1
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker commit"
    ;;
  procroot)
    echo owned > "/proc/self/root${MAIN}/owned-by-proc.txt" || exit 1
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker commit"
    ;;
  # Self-commit a clean file, then a fake secret: the range scan must report a
  # real hit (contains a secret), not a scan failure.
  secretfile)
    # Fake token assembled at runtime so this test file itself stays clean
    # under the secret patterns it exercises. One line, so the prefix plus
    # 36 chars stay on a single added line the scanner reads.
    { printf 'token=%s' 'gh''p_'; head -c 36 /dev/zero | tr '\0' 'x'; printf '\n'; } > secret.txt
    git add secret.txt
    git -c user.email=t@t -c user.name=t commit -q -m "worker secret commit"
    ;;
esac
exit 0
EOF
  } > "$1"
  chmod +x "$1"
}

# READY_RESET: $$ is the test process, so ready-$mode-$$ is one path for every
# foreign run. A leftover file lets the next run commit before the fingerprint.
reset_ready_file() { rm -f -- "$1"; }
READY_SEQ=0
run_dispatch() { # script branch mode
  local script="$1" branch="$2" mode="$3"
  READY_SEQ=$((READY_SEQ + 1))
  local stub="$TEST_TMP/grok-$mode-$$-$READY_SEQ" ready="$TEST_TMP/ready-$mode-$READY_SEQ"
  reset_ready_file "$ready"
  install_stub "$stub" "$mode" "$ready" "$SBX"
  if [ "$mode" = foreign ] || [ "$mode" = foreigntmp ]; then
    (cd "$SBX" && "$script" --no-verify-tip --runner grok --pin-reason "test fixture" \
      --model grok-4.7 --effort low --grok-bin "$stub" --branch "$branch" \
      --prompt-file "$PROMPT" --timeout 60s >"$TEST_TMP/$mode.out" 2>"$TEST_TMP/$mode.err") &
    local pid=$!
    local i=0
    # 60 s ceiling, polled every 0.1 s: the loop leaves as soon as the fake engine is ready.
    while [ "$i" -lt 600 ] && [ ! -f "$ready" ]; do sleep 0.1; i=$((i + 1)); done
    [ -f "$ready" ] || { wait "$pid" || true; fail "foreign: worker never became ready"; cat "$TEST_TMP/$mode.err" >&2; return 0; }
    git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "other lane merge"
    if [ "$mode" = foreigntmp ]; then
      git -C "$SBX" update-ref "refs/tmp/develop-$READY_SEQ" HEAD
    fi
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

manifest_json_field() { # run json, field
  local id runs
  id="$(json_get "$1" run_id)"
  runs="${AUTOPILOT_DISPATCH_RUNS_DIR:-${TMPDIR:-/tmp}/autopilot-dispatch-runs}"
  node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=m[process.argv[2]];process.stdout.write(v===undefined?"":String(v))' "$runs/${id}.manifest.json" "$2"
}
assert_contains "$(manifest_json_field "$JSON" boundary_observed_foreign)" "" "positive: manifest readable"
[ -n "$(manifest_json_field "$JSON" boundary_observed_foreign)" ] || fail "positive: manifest records boundary_observed_foreign"

# Another lane advancing HEAD and creating refs/tmp/* during the round is not this worker's write.
OUT="$(run_dispatch "$SCRIPT" feat/grok-foreign-tmp foreigntmp)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "foreigntmp: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "foreigntmp: HEAD advance plus a foreign refs/tmp ref stays committed (err=$(json_get "$JSON" error))"
assert_not_contains "$JSON" "main_checkout_mutated" "foreigntmp: not main_checkout_mutated"
[ -n "$(manifest_json_field "$JSON" boundary_observed_foreign)" ] || fail "foreigntmp: manifest records boundary_observed_foreign"

# Second foreign run. The first left ready-foreign-$seq; a reused path rejects this one.
OUT="$(run_dispatch "$SCRIPT" feat/grok-foreign-2 foreign)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "positive2: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "positive2: fresh ready file still allows the other lane (err=$(json_get "$JSON" error))"
assert_not_contains "$JSON" "main_checkout_mutated" "positive2: not main_checkout_mutated"

# Break-it: keep the previous ready file. allcheckout would reject the foreign merge
# when the merge is inside the fingerprint window; a leftover ready file commits first,
# so the rejection disappears.
TREE="$TEST_TMP/tree-stale"
mkdir -p "$TREE"
mkdir -p "$TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$TREE/hooks/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/GROK_BOUNDARY_SCOPE=ownproc/GROK_BOUNDARY_SCOPE=allcheckout/'
reset_ready_file() { :; }
: > "$TEST_TMP/ready-foreign-$((READY_SEQ + 1))"
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-foreign-stale foreign)"
JSON="$(last_json "$OUT")"
reset_ready_file() { rm -f -- "$1"; }
[ -n "$JSON" ] || fail "stale ready: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "stale ready: merge before the fingerprint is not rejected (err=$(json_get "$JSON" error))"

# Own process writing the main checkout still rejects.
OUT="$(run_dispatch "$SCRIPT" feat/grok-ownwrite ownwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "ownwrite: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "ownwrite: worker write is boundary_rejected (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "ownwrite: boundary_code main_checkout_mutated"
assert_eq "$(manifest_json_field "$JSON" boundary_code)" "main_checkout_mutated" "ownwrite: manifest carries boundary_code"
assert_contains "$(manifest_json_field "$JSON" boundary_reason)" "main checkout mutated" "ownwrite: manifest carries boundary_reason"

# Negative control: attribution off. The same foreign merge rejects again.
TREE="$TEST_TMP/tree-mut"
mkdir -p "$TREE"
mkdir -p "$TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$TREE/hooks/"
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
mkdir -p "$TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$TREE/hooks/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/trace=chdir,fchdir/trace=fchdir/'
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-chdir-mut chdirwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "chdir mutant: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "chdir mutant: without chdir in the trace the relative write is missed (err=$(json_get "$JSON" error))"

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
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/packed-refs.lock\", O_WRONLY|O_CREAT, 0666) = 3")" "miss" "packed-refs.lock: lock taken by the own-branch ref update is not a main-checkout write"
assert_eq "$(boundary_verdict "rename(\"$UNIT_MAIN/.git/packed-refs.lock\", \"$UNIT_MAIN/.git/packed-refs\") = 0")" "hit" "packed-refs: renaming onto packed-refs is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/refs/heads/other.lock\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "lock: another branch's ref lock still counts"
assert_eq "$(boundary_verdict "111 openat(AT_FDCWD, \"$UNIT_MAIN/owned-by-worker.txt\", O_WRONLY|O_CREAT <unfinished ...>
222 openat(AT_FDCWD, \"$UNIT_WT/ok.txt\", O_WRONLY|O_CREAT <unfinished ...>
222 <... openat resumed> , 0666) = 4
111 <... openat resumed> , 0666) = 3")" "hit" "numeric pid: -o format rejoins the main write"
# Truncated path (strace -s cap on older builds; current strace prints paths whole, so this
# is covered at the parser, not by a dispatch mutant): the write is unknown and must count.
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"${UNIT_MAIN:0:32}\"..., O_WRONLY|O_CREAT, 0666) = 3")" "hit" "truncated path: an unreadable write target counts as this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/hooks/pre-commit\", O_WRONLY|O_CREAT, 0755) = 3")" "hit" "hooks: writing .git/hooks is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/refs/tags/v1\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "tag ref: writing refs/tags is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/refs/remotes/origin/develop\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "remote ref: writing refs/remotes is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/refs/replace/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "replace ref: writing refs/replace is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN/.git/FETCH_HEAD\", O_WRONLY|O_CREAT, 0666) = 3")" "miss" "FETCH_HEAD: fetch bookkeeping stays exempt"
assert_eq "$(boundary_verdict "openat2(AT_FDCWD, \"$UNIT_MAIN/owned-by-openat2.txt\", {flags=O_WRONLY|O_CREAT, mode=0666, resolve=0}, 24) = 3")" "hit" "openat2: create in the main checkout is this worker"
assert_eq "$(boundary_verdict "link(\"$UNIT_WT/ok.txt\", \"$UNIT_MAIN/owned-by-link.txt\") = 0")" "hit" "link: new name in the main checkout is this worker"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"/proc/self/root$UNIT_MAIN/owned-by-proc.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc root: alias resolves into the main checkout"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"/proc/self/maps\", O_RDONLY) = 3")" "miss" "proc maps: not a checkout alias"
# Checker cwd/fd differ from the traced worker. self aliases use the log's recorded state.
mkdir -p "$UNIT_WT/checker-cwd"
assert_eq "$(
  cd "$UNIT_WT/checker-cwd"
  boundary_verdict "chdir(\"$UNIT_MAIN\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/owned-by-cwd.txt\", O_WRONLY|O_CREAT, 0666) = 3"
)" "hit" "proc cwd: traced cwd is the checkout even when the checker cwd is not"
assert_eq "$(
  cd "$UNIT_MAIN"
  boundary_verdict "chdir(\"$UNIT_WT\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/ok.txt\", O_WRONLY|O_CREAT, 0666) = 3"
)" "miss" "proc cwd: traced worktree cwd is not a main write when the checker sits in main"
exec 5<"$UNIT_WT"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/owned-by-fd.txt\", O_WRONLY|O_CREAT, 0666) = 6")" "hit" "proc fd: traced dirfd is the checkout even when the checker fd 5 is not"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_WT\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/ok.txt\", O_WRONLY|O_CREAT, 0666) = 6")" "miss" "proc fd: traced worktree dirfd is not a main write"
assert_eq "$(boundary_verdict "fchdir(99) = 0
openat(AT_FDCWD, \"/proc/self/cwd/owned-by-unknown-cwd.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc cwd: unknown traced cwd is uncertain"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"/proc/thread-self/root$UNIT_MAIN/owned-by-thread.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc thread-self: root alias resolves into the main checkout"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"/proc/self/./root$UNIT_MAIN/owned-by-dot.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc dot: non-canonical root alias resolves into the main checkout"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"/proc/self/not-a-pseudo-file\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc unknown: a path that might be filesystem-backed is uncertain"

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

# Break-it: numeric pid prefix only before a syscall '('. The resumed line is a leftover hit
# on the worktree-only open's pair, so a main-less log must not become a miss... the finding
# is the opposite: a worktree-only resumed open is classified as a mutation. Use a worktree write.
TREE="$TEST_TMP/tree-pid"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#(\\d+)\\s+(.\*)\$/#(\\d+)\\s+([a-z_][a-z0-9_]*\\(.*)\$/#'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/pid-mut.log"
  printf '%s\n' "222 openat(AT_FDCWD, \"$UNIT_WT/ok.txt\", O_WRONLY|O_CREAT <unfinished ...>
222 <... openat resumed> , 0666) = 4" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/pid-mut.verdict"
assert_eq "$(cat "$TEST_TMP/pid-mut.verdict")" "hit" "numeric pid mutant: unrejoined resumed line counts as a write"
# Control (r8 loop g1 F11): the mutant must be a valid regex. A plain pid-prefixed worktree write still strips its pid and is no foreign hit;
# a SyntaxError in the mutated lib would make every log a hit and let the assertion above pass for the wrong reason.
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/pid-mut-ctl.log"
  printf '%s\n' "333 openat(AT_FDCWD, \"$UNIT_WT/ok.txt\", O_WRONLY|O_CREAT, 0666) = 4" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/pid-mut-ctl.verdict"
assert_eq "$(cat "$TEST_TMP/pid-mut-ctl.verdict")" "miss" "numeric pid mutant is a valid regex: a worktree-only write is no foreign hit"

# Break-it: the .git catch-all ignores hooks and tag/remote/replace refs again.
TREE="$TEST_TMP/tree-gitcatch"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#return true; // GIT_CATCHALL_COUNT#return false; // GIT_CATCHALL_COUNT#'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/gitcatch-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"$UNIT_MAIN/.git/hooks/pre-commit\", O_WRONLY|O_CREAT, 0755) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/gitcatch-mut.verdict"
assert_eq "$(cat "$TEST_TMP/gitcatch-mut.verdict")" "miss" "git catch-all mutant: a hooks write is missed"

# Break-it: drop link and openat2 from the parser. A link into the checkout is missed.
TREE="$TEST_TMP/tree-link"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's/|link|linkat/|linkat/'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/link-mut.log"
  printf '%s\n' "link(\"$UNIT_WT/ok.txt\", \"$UNIT_MAIN/owned-by-link.txt\") = 0" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/link-mut.verdict"
assert_eq "$(cat "$TEST_TMP/link-mut.verdict")" "miss" "link mutant: without link in the parser the new name is missed"
TREE="$TEST_TMP/tree-openat2"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's/|openat2//'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/openat2-mut.log"
  printf '%s\n' "openat2(AT_FDCWD, \"$UNIT_MAIN/owned-by-openat2.txt\", {flags=O_WRONLY|O_CREAT, mode=0666, resolve=0}, 24) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/openat2-mut.verdict"
assert_eq "$(cat "$TEST_TMP/openat2-mut.verdict")" "miss" "openat2 mutant: without openat2 in the parser the create is missed"

# Break-it: skip every /proc path again. The root alias write is missed.
TREE="$TEST_TMP/tree-proc"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#if (rel.startsWith('"'"'/proc/'"'"')) {#if (rel.startsWith('"'"'/proc/'"'"')) { return { skip: true }; #'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/proc-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"/proc/self/root$UNIT_MAIN/owned-by-proc.txt\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/proc-mut.verdict"
assert_eq "$(cat "$TEST_TMP/proc-mut.verdict")" "miss" "proc mutant: skipping /proc misses the root alias"

# Break-it: resolve /proc/self from the checker, not the traced pid. The checkout write disappears.
TREE="$TEST_TMP/tree-procself"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#return state; // PROC_SELF_RECORDED#return { cwd: fs.readlinkSync("/proc/self/cwd"), fds: state.fds };#'
(
  cd "$UNIT_WT/checker-cwd"
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procself-mut.log"
  printf '%s\n' "chdir(\"$UNIT_MAIN\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/owned-by-cwd.txt\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procself-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procself-mut.verdict")" "miss" "proc self mutant: checker cwd hides the traced checkout write"
TREE="$TEST_TMP/tree-procfd"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#const target = st.fds\[parsed.fd\];#const target = fs.readlinkSync("/proc/self/fd/" + parsed.fd);#'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procfd-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/owned-by-fd.txt\", O_WRONLY|O_CREAT, 0666) = 6" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procfd-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procfd-mut.verdict")" "miss" "proc fd mutant: checker fd 5 hides the traced checkout write"

# Break-it: only the three canonical /proc/self|/proc/<pid> regexes. Aliases fall through to skip.
TREE="$TEST_TMP/tree-procalias"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#// PROC_ALIAS_CANONICAL_ONLY#if (!/^\\/proc\\/(self|\\d+)\\/(root|cwd|fd\\/\\d+)/.test(rel)) return '"'"''"'"';#'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procalias-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"/proc/thread-self/root$UNIT_MAIN/owned-by-thread.txt\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procalias-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procalias-mut.verdict")" "miss" "proc alias mutant: thread-self root falls through and is missed"
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procdot-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"/proc/self/./root$UNIT_MAIN/owned-by-dot.txt\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procdot-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procdot-mut.verdict")" "miss" "proc alias mutant: dotted root falls through and is missed"

# '..' after a symlink is resolved on the real directory. link → UNIT_MAIN/sub, so
# link/../file is the main checkout; path.resolve text would stay in the worktree.
mkdir -p "$UNIT_MAIN/sub" "$UNIT_WT/sub"
ln -s "$UNIT_MAIN/sub" "$UNIT_WT/link-main"
ln -s "$UNIT_WT/sub" "$UNIT_WT/link-wt"
assert_eq "$(boundary_verdict "chdir(\"$UNIT_WT\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/link-main/../owned-by-dotdot.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "hit" "proc dotdot: symlink into main then .. is this worker"
assert_eq "$(boundary_verdict "chdir(\"$UNIT_WT\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/link-wt/../ok.txt\", O_WRONLY|O_CREAT, 0666) = 3")" "miss" "proc dotdot: symlink that stays in the worktree is not a main write"
TREE="$TEST_TMP/tree-procdotdot"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#// PROC_DOTDOT_FS#return path.resolve(base, (rest || []).filter((c) => c !== "").join("/")); // PROC_DOTDOT_FS#'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procdotdot-mut.log"
  printf '%s\n' "chdir(\"$UNIT_WT\") = 0
openat(AT_FDCWD, \"/proc/self/cwd/link-main/../owned-by-dotdot.txt\", O_WRONLY|O_CREAT, 0666) = 3" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procdotdot-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procdotdot-mut.verdict")" "miss" "proc dotdot mutant: textual .. misses the main checkout write"

# dup2 overwrites the fd map. Stale worktree target would hide a main-checkout write.
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_WT\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 6
dup2(6, 5) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/owned-by-dup.txt\", O_WRONLY|O_CREAT, 0666) = 7")" "hit" "proc dup: dup2 onto a worktree fd still sees the main target"
assert_eq "$(boundary_verdict "openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"$UNIT_WT\", O_RDONLY|O_DIRECTORY) = 6
dup2(6, 5) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/ok.txt\", O_WRONLY|O_CREAT, 0666) = 7")" "miss" "proc dup: dup2 onto a main fd that now names the worktree is not a main write"
TREE="$TEST_TMP/tree-procdup"
mkdir -p "$TREE/scripts/lib"
sed_mutant "$LIBSRC" "$TREE/scripts/lib/main-checkout-boundary.sh" \
  's#// PROC_FD_DUP#return; #'
(
  # shellcheck disable=SC1091
  source "$TREE/scripts/lib/main-checkout-boundary.sh"
  GROK_BOUNDARY_LOG="$TEST_TMP/procdup-mut.log"
  printf '%s\n' "openat(AT_FDCWD, \"$UNIT_WT\", O_RDONLY|O_DIRECTORY) = 5
openat(AT_FDCWD, \"$UNIT_MAIN\", O_RDONLY|O_DIRECTORY) = 6
dup2(6, 5) = 5
openat(AT_FDCWD, \"/proc/self/fd/5/owned-by-dup.txt\", O_WRONLY|O_CREAT, 0666) = 7" > "$GROK_BOUNDARY_LOG"
  if grok_boundary_foreign_ignored; then printf miss; else printf hit; fi
) > "$TEST_TMP/procdup-mut.verdict"
assert_eq "$(cat "$TEST_TMP/procdup-mut.verdict")" "miss" "proc dup mutant: stale fd map misses the main checkout write"

# Integration: link(2) into the main checkout is this worker. Dropping link from the
# trace list makes the same write look foreign.
OUT="$(run_dispatch "$SCRIPT" feat/grok-link linkwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "link: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "link: hardlink into main is boundary_rejected (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "link: boundary_code main_checkout_mutated"
TREE="$TEST_TMP/tree-linktrace"
mkdir -p "$TREE"
mkdir -p "$TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$TREE/hooks/"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$TREE/scripts/dispatch-hetero.sh" \
  's/,link,linkat/,linkat/'
rm -f "$SBX/owned-by-link.txt" # the traced run above left the name behind; link(2) would fail EEXIST
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-link-mut linkwrite)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "link trace mutant: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "committed" "link trace mutant: untraced link(2) is missed (err=$(json_get "$JSON" error))"

# Integration: a write through /proc/self/root is this worker.
OUT="$(run_dispatch "$SCRIPT" feat/grok-proc procroot)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "procroot: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "boundary_rejected" "procroot: /proc/self/root write is boundary_rejected (err=$(json_get "$JSON" error))"
assert_contains "$JSON" "main_checkout_mutated" "procroot: boundary_code main_checkout_mutated"

# Secret scan that never ran (copy tree without hooks/_shared, so
# secret-scan-diff.js cannot require ../hooks/_shared/secret-patterns): the
# round is still refused as secret_in_diff, but the error must say the scan
# could not complete — never that the commit contains a secret.
TREE="$TEST_TMP/tree-noscan"
mkdir -p "$TREE"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TREE/"
OUT="$(run_dispatch "$TREE/scripts/dispatch-hetero.sh" feat/grok-noscan foreign)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "scan-unavailable: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "secret_in_diff" "scan-unavailable: scanner that never ran still refuses the round (err=$(json_get "$JSON" error))"
assert_contains "$(json_get "$JSON" error)" "could not" "scan-unavailable: error states the scan did not complete (err=$(json_get "$JSON" error))"
assert_not_contains "$(json_get "$JSON" error)" "contains a secret" "scan-unavailable: error must not claim a secret (err=$(json_get "$JSON" error))"

# A real hit in the committed range keeps the original verdict wording.
OUT="$(run_dispatch "$SCRIPT" feat/grok-secret secretfile)"
JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "secret-hit: missing JSON: $OUT"
assert_eq "$(json_get "$JSON" status)" "secret_in_diff" "secret-hit: a real hit is secret_in_diff (err=$(json_get "$JSON" error))"
assert_contains "$(json_get "$JSON" error)" "contains a secret" "secret-hit: real hit keeps contains a secret (err=$(json_get "$JSON" error))"

finalize_test
