#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
# C5 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG): --head-sha pins the reviewed content.
# A fixture repo has TWO commits; the caller's worktree stays on the OLD one while
# --head-sha names the NEW one. The fake runner (no model) reports what IT sees from
# its cwd: the file content and its git HEAD. Assertions:
#   1. the runner read the NEW commit's content (the worktree was pinned at --head-sha);
#   2. the result JSON carries read_sha == the NEW commit;
#   3. the caller's worktree HEAD and file content are unchanged afterwards;
#   4. the run manifest carries read_sha too;
#   5. an unresolvable --head-sha returns no_verdict without running the engine;
#   6. NEGATIVE CONTROL: with the pin disabled (AUTOPILOT_HEAD_SHA_PIN=0) the runner
#      reads the OLD worktree — this suite's pinned assertions would go RED.
#
# The runs dir goes through scripts/lib/runtime-paths.js, which refuses any chain below a
# parent not owned by this user or root. Some sandboxes make the ambient TMPDIR chain
# unusable (/tmp read-only, /fast owned by another uid), so lib.sh's mktemp -d -t fails
# and every path below collapses to "/". Pick the first candidate the trust check
# accepts BEFORE sourcing lib.sh (same pattern as dispatch-hetero-manifest-usage.test.sh).
HL_REAL_NODE="$(command -v node)"
HL_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
hl_private_ok() { # $1 = candidate runs dir
  "$HL_REAL_NODE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    process.exit(rp.evaluateRunsDir(env).decision === "refuse" ? 1 : 0);
  ' "$HL_REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
HL_PRIVATE_BASE=""
# /dev/shm and /run are replaced by an empty --tmpfs inside the codex home-deny
# bwrap. A fixture or pin worktree there is invisible to the runner (empty read).
for _hl_cand in "${TMPDIR:-/tmp}" "$HOME"; do
  [ -n "$_hl_cand" ] && [ -d "$_hl_cand" ] && [ -w "$_hl_cand" ] || continue
  case "$_hl_cand" in
    /dev/shm|/dev/shm/*|/run|/run/*) continue ;;
  esac
  if hl_private_ok "$_hl_cand/hl-runs-probe"; then HL_PRIVATE_BASE="$_hl_cand"; break; fi
done
unset _hl_cand
# A user namespace that maps real root to overflow uid 65534 makes evaluateRunsDir refuse
# every absolute path (the parent of / is not "us" or uid 0). The pin assertions do not
# depend on that trust rule. On a normal host the probe above wins and this stays off.
HL_TRUST_OVERFLOW=0
if [ -z "$HL_PRIVATE_BASE" ]; then
  HL_TRUST_OVERFLOW=1
  HL_PRIVATE_BASE="${HOME:?}/hl-private-base"
  mkdir -p "$HL_PRIVATE_BASE"
  chmod 700 "$HL_PRIVATE_BASE"
fi
export TMPDIR="$HL_PRIVATE_BASE"   # lib.sh mktemps under it; also the scratch base this suite re-exports

. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

if [ "$HL_TRUST_OVERFLOW" = 1 ]; then
  # runtime-paths.js exits 1 for every directory in this container, so the rail would
  # skip the run manifest. Answer only its CLI; every other node invocation is real.
  mkdir -p "$TEST_TMP/bin"
  cat > "$TEST_TMP/bin/node" << EOF
#!/usr/bin/env bash
case "\${1:-}" in
  */runtime-paths.js)
    case "\${2:-}" in
      runs-dir|rail-runs-dir)
        mkdir -p "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        chmod 700 "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        printf '%s\n' "\${AUTOPILOT_DISPATCH_RUNS_DIR:-\$TMPDIR/runs}"
        exit 0
        ;;
      tmpdir)
        printf '%s\n' "\$TMPDIR"
        exit 0
        ;;
    esac
    ;;
esac
exec "$HL_REAL_NODE" "\$@"
EOF
  chmod +x "$TEST_TMP/bin/node"
  export PATH="$TEST_TMP/bin:$PATH"
fi

export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
chmod 700 "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_REVIEW_LANE=autopilot
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
# 489214c616 made every non-Claude worker refuse unless a bwrap home-deny sandbox can
# start; a host whose kernel forbids unprivileged user namespaces would redden this
# suite for a reason unrelated to the pin. Probe once and disable ONLY when bwrap
# cannot start (same pattern as codex-effort-cap.test.sh). Never a skip.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

REPO="$TEST_TMP/repo"
mkdir -p "$REPO"
# A real git hook from ~/.gitconfig (core.hooksPath) must never run inside the fixture.
git -C "$REPO" init -q
git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
git -C "$REPO" config core.hooksPath /dev/null
printf 'old\n' > "$REPO/subject.txt"
git -C "$REPO" add -A
git -C "$REPO" commit -qm one
OLD_SHA="$(git -C "$REPO" rev-parse HEAD)"
printf 'new\n' > "$REPO/subject.txt"
git -C "$REPO" add -A
git -C "$REPO" commit -qm two
NEW_SHA="$(git -C "$REPO" rev-parse HEAD)"
[ "$OLD_SHA" != "$NEW_SHA" ] || fail "fixture: the two commits collapsed"

# The worktree stays parked on the OLD commit; --head-sha names the NEW one.
git -C "$REPO" checkout -q "$OLD_SHA" -- 2>/dev/null || true
git -C "$REPO" switch -q --detach "$OLD_SHA" 2>/dev/null || git -C "$REPO" checkout -q "$OLD_SHA"
[ "$(git -C "$REPO" rev-parse HEAD)" = "$OLD_SHA" ] || fail "fixture: worktree did not stay on the old commit"

# The diff file lives OUTSIDE the repo (the caller cut it elsewhere), so the pin's
# repo lookup must come from cwd, not from the diff path.
DIFF="$TEST_TMP/pinned.diff"
printf 'diff --git a/subject.txt b/subject.txt\n' > "$DIFF"

# Fake runner (no model): reports what IT sees — the file in its cwd and the cwd's
# git HEAD — inside the NO-FINDING-PROOF line, then exits 0.
# The observation must travel on stdout. Codex runs under the home-deny bwrap
# (--ro-bind / / plus a private writable TMPDIR, and --tmpfs on /dev/shm). Side
# files under the suite TMPDIR are not writable there, and a worktree on /dev/shm
# is hidden by that tmpfs, so a redirect to $READ_FILE stays empty on the host
# even when the runner read the pinned tree. The proof line is captured through
# the pipe and lands in the result JSON.
cat > "$STUB_MARKER.pinned" <<'EOF'
#!/usr/bin/env bash
prompt="$(cat)"
[ -z "${HEADLOCK_CALLED:-}" ] || : > "$HEADLOCK_CALLED"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
[ -n "$begin" ] && [ -n "$end" ] || exit 0
file_seen="$(tr -d '\n' < subject.txt 2>/dev/null || true)"
head_seen="$(git rev-parse HEAD 2>/dev/null | tr -d '\n' || true)"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=subject.txt in the runner cwd; evidence=file=%s head=%s; conclusion=the runner reported the cwd file and HEAD it actually observed\n%s\n' \
  "$begin" "$file_seen" "$head_seen" "$end"
EOF
chmod +x "$STUB_MARKER.pinned"

run_pinned() { # <run-id> — review from the parked (OLD) worktree with --head-sha NEW
  ( cd "$REPO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
        --bin "$STUB_MARKER.pinned" --head-sha "$NEW_SHA" --run-id "$1" 2>&1 )
}

# 1. reviewed, and the runner read the NEW commit's content — not the parked worktree's.
# The headlock worktree lives under the runs dir (a 0700 private dir), so the stub's
# subject.txt read and HEAD probe run with that mode relaxed for this suite only.
OUT="$(run_pinned rv-lock)"; EXIT=$?
assert_eq "0" "$EXIT" "pinned review exits 0"
assert_contains "$OUT" '"status": "reviewed"' "pinned review is reviewed"
assert_contains "$OUT" "evidence=file=new head=$NEW_SHA" "the runner read the NEW commit's file content"
assert_contains "$OUT" "head=$NEW_SHA" "the runner's cwd HEAD is the NEW commit"

# 2. the receipt records what was actually read.
assert_contains "$OUT" "\"read_sha\": \"$NEW_SHA\"" "result JSON carries read_sha == the pinned commit"

# 3. the caller's worktree is untouched: HEAD and file content both still OLD.
assert_eq "$OLD_SHA" "$(git -C "$REPO" rev-parse HEAD)" "caller worktree HEAD unchanged"
assert_eq "old" "$(cat "$REPO/subject.txt")" "caller worktree file content unchanged"

# 4. the run manifest carries read_sha (and head stays the cwd HEAD: the parked one).
MANIFEST="$AUTOPILOT_DISPATCH_RUNS_DIR/rv-lock.manifest.json"
assert_file_exists "$MANIFEST" "run manifest written"
field() { node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const v=m[process.argv[2]]; process.stdout.write(v===null?"null":String(v))' "$1" "$2"; }
assert_eq "$NEW_SHA" "$(field "$MANIFEST" read_sha)" "manifest records read_sha"
assert_eq "$OLD_SHA" "$(field "$MANIFEST" head)" "manifest head stays the cwd HEAD"

# 5. An unresolvable --head-sha must fail closed before the engine runs.
export HEADLOCK_CALLED="$TEST_TMP/headlock-called"
rm -f "$HEADLOCK_CALLED"
OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
  --bin "$STUB_MARKER.pinned" --head-sha "$(printf 'ab%.0s' $(seq 1 20))" --run-id rv-unres 2>&1)"; EXIT=$?
assert_file_absent "$HEADLOCK_CALLED" "missing head does not launch engine"
unset HEADLOCK_CALLED
assert_eq "1" "$EXIT" "unresolvable --head-sha fails closed"
assert_contains "$OUT" '"status": "no_verdict"' "unresolvable sha has no verdict"
assert_contains "$OUT" "沒讀到: 提交" "unresolvable sha explains the missing commit"
assert_not_contains "$OUT" '"read_sha"' "unresolvable --head-sha records no read_sha"
assert_eq "$OLD_SHA" "$(git -C "$REPO" rev-parse HEAD)" "unresolvable pin leaves the caller worktree alone"

# 6. NEGATIVE CONTROL: with the pin disabled the runner reads the parked OLD worktree —
#    assertions 1-2 above are exactly what goes RED without the lock.
OUT="$( cd "$REPO" && AUTOPILOT_HEAD_SHA_PIN=0 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
    --bin "$STUB_MARKER.pinned" --head-sha "$NEW_SHA" --run-id rv-nopin 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "pin-disabled review still exits 0 (old behavior)"
assert_contains "$OUT" "evidence=file=old head=$OLD_SHA" "NEG-CONTROL: without the pin the runner reads the OLD worktree content"
assert_contains "$OUT" "head=$OLD_SHA" "NEG-CONTROL: without the pin the runner's cwd HEAD is the OLD commit"
assert_not_contains "$OUT" '"read_sha"' "NEG-CONTROL: without the pin no read_sha is recorded"

# 7. CDPATH must not retarget a relative --diff-file/--spec-file/--pack-file. `cd sub` with
# CDPATH prints the decoy directory and leaves the caller's tree; the pin then cannot see the file.
mkdir -p "$REPO/sub" "$TEST_TMP/sub"
printf 'diff --git a/subject.txt b/subject.txt\n' > "$REPO/sub/rel.diff"
printf 'spec body\n' > "$REPO/sub/rel.spec"
printf 'pack body\n' > "$REPO/sub/rel.pack"
printf 'not-the-diff\n' > "$TEST_TMP/sub/rel.diff"
OUT="$(cd "$REPO" && CDPATH="$TEST_TMP" \
  "$SCRIPT" --runner codex --model gpt-5.5 \
    --diff-file sub/rel.diff --spec-file sub/rel.spec --pack-file sub/rel.pack \
    --bin "$STUB_MARKER.pinned" --head-sha "$NEW_SHA" --run-id rv-cdpath 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "relative diff/spec/pack still review when CDPATH is set"
assert_contains "$OUT" '"status": "reviewed"' "CDPATH relative paths are reviewed"
assert_contains "$OUT" "\"read_sha\": \"$NEW_SHA\"" "CDPATH case still pins read_sha"
assert_contains "$OUT" "evidence=file=new head=$NEW_SHA" "CDPATH case runner still reads the pinned commit"
assert_contains "$OUT" "head=$NEW_SHA" "CDPATH case runner cwd HEAD is the NEW commit"

# 8. A precondition failure after the pin is created (cleanup is not installed yet) must
# deregister the worktree and remove its temp dir.
_hl_count() { git -C "$REPO" worktree list | wc -l | tr -d ' '; }
BEFORE="$(_hl_count)"
OUT="$(cd "$REPO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
  --spec-file "$REPO/no-such-spec" --bin "$STUB_MARKER.pinned" --head-sha "$NEW_SHA" --run-id rv-early 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing spec after a resolved pin exits 2"
assert_contains "$OUT" 'precondition_failed' "missing spec is precondition_failed"
assert_eq "$BEFORE" "$(_hl_count)" "early precondition does not leave a registered worktree"
LEFT="$(find "$TMPDIR" -maxdepth 2 -type d -name 'dispatch-review-headlock-*' 2>/dev/null | wc -l | tr -d ' ')"
assert_eq "0" "$LEFT" "early precondition removes the headlock temp dir"

# 9. A ref or a leading-dash --head-sha is an argument error: no worktree, no read_sha.
BEFORE="$(_hl_count)"
OUT="$(cd "$REPO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --head-sha HEAD --run-id rv-headref 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "ref --head-sha exits 2"
assert_contains "$OUT" "--head-sha requires 40 or 64 lowercase hex" "ref --head-sha message"
assert_not_contains "$OUT" '"read_sha"' "ref --head-sha emits no read_sha"
OUT="$(cd "$REPO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --head-sha --verify --run-id rv-dashsha 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "leading-dash --head-sha exits 2"
assert_contains "$OUT" "--head-sha requires 40 or 64 lowercase hex" "leading-dash --head-sha message"
assert_not_contains "$OUT" '"read_sha"' "leading-dash --head-sha emits no read_sha"
assert_eq "$BEFORE" "$(_hl_count)" "invalid --head-sha creates no worktree"

# 10. pin-cwd-metadata: a resolved pin whose caller has no HEAD (cwd is not a repo;
#     --diff-file walk finds the commit) must not publish the pinned sha as manifest
#     head or the temp worktree as repo_root. Identity binds to the repo that owns
#     the pin (HEADLOCK_REPO), which survives teardown.
OUTSIDE="$TEST_TMP/outside-repo"
mkdir -p "$OUTSIDE"
WALK_DIFF="$REPO/walk-from-outside.diff"
printf 'diff --git a/subject.txt b/subject.txt\n' > "$WALK_DIFF"
OUT="$(cd "$OUTSIDE" && GIT_CEILING_DIRECTORIES="$TEST_TMP" "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$WALK_DIFF" \
  --bin "$STUB_MARKER.pinned" --head-sha "$NEW_SHA" --run-id rv-outsideroot 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "outside-repo pin still reviews"
assert_contains "$OUT" "\"read_sha\": \"$NEW_SHA\"" "outside-repo pin records read_sha"
assert_contains "$OUT" "evidence=file=new head=$NEW_SHA" "outside-repo runner still reads the pinned commit"
OMANIFEST="$AUTOPILOT_DISPATCH_RUNS_DIR/rv-outsideroot.manifest.json"
assert_file_exists "$OMANIFEST" "outside-repo manifest written"
assert_eq "null" "$(field "$OMANIFEST" head)" "empty caller HEAD is not replaced by the pinned sha"
assert_eq "null" "$(field "$OMANIFEST" repo_root)" "empty caller root is not replaced by the pin worktree"
_hl_common="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)"
_hl_common="$(cd "$_hl_common" && pwd -P)"
assert_eq "git-common-dir:$_hl_common" "$(field "$OMANIFEST" repo_identity)" "repo_identity is the owning repo, not the pin worktree"
assert_eq "repo_root" "$(field "$OMANIFEST" repo_identity_source)" "identity source is the owning repo_root"
case "$(field "$OMANIFEST" repo_identity)" in
  *dispatch-review-headlock*) fail "repo_identity bound to the pin worktree" ;;
esac

# 11. relative-input-retarget: a relative --spec-file whose parent cannot be entered
#     must stay anchored on the caller pwd. Otherwise the post-pin -f check loads
#     ghost-parent/secret.spec from the commit under review.
git -C "$REPO" switch -q --detach "$NEW_SHA"
mkdir -p "$REPO/ghost-parent"
printf 'FROM-THE-PINNED-COMMIT\n' > "$REPO/ghost-parent/secret.spec"
git -C "$REPO" add -- ghost-parent/secret.spec
git -C "$REPO" commit -qm decoy-spec
DECOY_SHA="$(git -C "$REPO" rev-parse HEAD)"
git -C "$REPO" switch -q --detach "$OLD_SHA"
[ ! -e "$REPO/ghost-parent" ] || fail "fixture: decoy spec leaked onto the caller commit"
OUT="$(cd "$REPO" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
  --spec-file ghost-parent/secret.spec \
  --bin "$STUB_MARKER.pinned" --head-sha "$DECOY_SHA" --run-id rv-relparent 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unenterable relative spec parent fails on the caller path"
assert_contains "$OUT" "precondition_failed" "unenterable relative spec is precondition_failed"
assert_contains "$OUT" "--spec-file must be a readable regular file" "spec precondition names the caller path"
assert_not_contains "$OUT" '"status": "reviewed"' "pinned commit spec is not reviewed"
assert_not_contains "$OUT" "FROM-THE-PINNED-COMMIT" "pinned commit spec body is not loaded"
assert_eq "$OLD_SHA" "$(git -C "$REPO" rev-parse HEAD)" "relative-spec pin leaves the caller worktree alone"

# Packet-only seats must receive unchanged lines outside the diff context.
printf 'REMOTE-CONTEXT-LINE\n' > "$REPO/long.txt"
for i in $(seq 1 20); do printf 'padding-%s\n' "$i" >> "$REPO/long.txt"; done
printf 'old-end\n' >> "$REPO/long.txt"
git -C "$REPO" add long.txt
git -C "$REPO" commit -qm packet-base
sed -i 's/old-end/new-end/' "$REPO/long.txt"
git -C "$REPO" add long.txt
git -C "$REPO" commit -qm packet-head
PACKET_SHA="$(git -C "$REPO" rev-parse HEAD)"
git -C "$REPO" diff HEAD^ HEAD > "$TEST_TMP/packet.diff"
cat > "$TEST_TMP/packet-engine" <<'EOF'
#!/usr/bin/env bash
prompt="$(cat)"
printf '%s' "$prompt" > "$PACKET_CAPTURE"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]*>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]*>>>\)$/\1/p' | head -n1)"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture; evidence=content; conclusion=complete\n%s\n' "$begin" "$end"
EOF
chmod +x "$TEST_TMP/packet-engine"
export PACKET_CAPTURE="$TEST_TMP/packet-prompt"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
OUT="$(cd "$REPO" && "$SCRIPT" --runner claude-native --model haiku --bin "$TEST_TMP/packet-engine" --diff-file "$TEST_TMP/packet.diff" --head-sha "$PACKET_SHA" 2>&1)"; EXIT=$?
assert_contains "$(cat "$PACKET_CAPTURE" 2>/dev/null)" 'REMOTE-CONTEXT-LINE' 'packet receives content outside diff'
rm -f "$PACKET_CAPTURE"
OUT="$(cd "$REPO" && AUTOPILOT_REVIEW_FULLTEXT_CAP=1 "$SCRIPT" --runner claude-native --model haiku --bin "$TEST_TMP/packet-engine" --diff-file "$TEST_TMP/packet.diff" --head-sha "$PACKET_SHA" 2>&1)"; EXIT=$?
assert_eq 1 "$EXIT" 'packet exceeding cap fails closed'
assert_contains "$OUT" '沒讀到:' 'packet cap explains failure'
assert_file_absent "$PACKET_CAPTURE" 'packet cap does not start engine'

# Blob lookup without a head SHA uses the diff's new object, not the worktree.
FULLTEXT_JS="$HL_REPO_ROOT/scripts/lib/review-fulltext.js"
printf 'dirty worktree\n' > "$REPO/long.txt"
BLOB_TEXT="$(cd "$REPO" && node "$FULLTEXT_JS" "$TEST_TMP/packet.diff" '')"; EXIT=$?
assert_eq 0 "$EXIT" 'blob fulltext lookup succeeds'
assert_contains "$BLOB_TEXT" 'REMOTE-CONTEXT-LINE' 'blob lookup uses committed content'
assert_not_contains "$BLOB_TEXT" 'dirty worktree' 'blob lookup ignores dirty worktree'
printf 'diff --git a/x b/x\n--- a/x\n+++ b/x\n' > "$TEST_TMP/no-index.diff"
BLOB_TEXT="$(cd "$REPO" && node "$FULLTEXT_JS" "$TEST_TMP/no-index.diff" '')"; EXIT=$?
assert_eq 0 "$EXIT" 'diff without index remains supported'
assert_eq '' "$BLOB_TEXT" 'diff without index adds no fulltext'
sed -E 's/^(index [0-9a-f]+\.\.)[0-9a-f]+/\1deadbeefdeadbeefdeadbeefdeadbeefdeadbeef/' "$TEST_TMP/packet.diff" > "$TEST_TMP/missing-blob.diff"
BLOB_ERROR="$(cd "$REPO" && node "$FULLTEXT_JS" "$TEST_TMP/missing-blob.diff" '' 2>&1)"; EXIT=$?
assert_eq 1 "$EXIT" 'missing blob fails closed'
assert_contains "$BLOB_ERROR" '沒讀到: long.txt' 'missing blob identifies file'
git -C "$REPO" restore long.txt
printf 'binary\0data\n' > "$REPO/binary file.dat"
git -C "$REPO" add 'binary file.dat'
git -C "$REPO" commit -qm binary-add
git -C "$REPO" diff HEAD^ HEAD > "$TEST_TMP/binary.diff"
BLOB_TEXT="$(cd "$REPO" && node "$FULLTEXT_JS" "$TEST_TMP/binary.diff" '')"; EXIT=$?
assert_eq 0 "$EXIT" 'binary blob lookup succeeds'
assert_contains "$BLOB_TEXT" 'binary file.dat' 'binary path with spaces is identified'
assert_contains "$BLOB_TEXT" '二進位檔，未附' 'binary content is not attached'
git -C "$REPO" rm -q 'binary file.dat'
git -C "$REPO" commit -qm binary-delete
git -C "$REPO" diff HEAD^ HEAD > "$TEST_TMP/deleted.diff"
BLOB_TEXT="$(cd "$REPO" && node "$FULLTEXT_JS" "$TEST_TMP/deleted.diff" '')"; EXIT=$?
assert_eq 0 "$EXIT" 'deleted binary is skipped'
assert_eq '' "$BLOB_TEXT" 'deleted binary adds no fulltext'

finalize_test