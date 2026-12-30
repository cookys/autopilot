# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# seed-claude-config.js --exec removes the seeded dir on every child outcome, and --sweep only lists.
# Every case points CLAUDE_CONFIG_DIR and HOME at fixtures under $TEST_TMP. A case that can reach the
# real config dir is a bug.
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
REAL="$TEST_TMP/real-claude-config"
mkdir -p "$REAL"
printf '%s\n' '{"fake":"FAKE-token"}' > "$REAL/.credentials.json"
export CLAUDE_CONFIG_DIR="$REAL"
PARENT="$TEST_TMP/parent"
mkdir -p "$PARENT"
SCRIPT="$REPO_ROOT/scripts/lib/seed-claude-config.js"

left() {
  find "$PARENT" -mindepth 1 -maxdepth 1 -type d -name 'claude-config-*' 2>/dev/null | wc -l | tr -d ' '
}

reset_parent() {
  rm -rf "$PARENT"
  mkdir -p "$PARENT"
}

# a. child true -> 0, nothing left
reset_parent
node "$SCRIPT" --exec --parent "$PARENT" -- true
assert_eq "$?" "0" "a: wrapper exits 0 when the child exits 0"
assert_eq "$(left)" "0" "a: no claude-config-* dir left"

# b. child exits 3
reset_parent
node "$SCRIPT" --exec --parent "$PARENT" -- bash -c 'exit 3'
assert_eq "$?" "3" "b: wrapper returns the child exit code"
assert_eq "$(left)" "0" "b: dir removed after a non-zero child"

# c. child SIGKILL
reset_parent
node "$SCRIPT" --exec --parent "$PARENT" -- bash -c 'kill -9 $$'
assert_eq "$?" "137" "c: child SIGKILL is wrapper rc 137"
assert_eq "$(left)" "0" "c: dir removed after SIGKILL of the child"

# d. child sees the seeded dir; stdio passes through
reset_parent
REC="$TEST_TMP/d-rec"
rm -f "$REC"
OUT="$(printf 'hello-stdin\n' | node "$SCRIPT" --exec --parent "$PARENT" -- bash -c 'ls -A "$CLAUDE_CONFIG_DIR" > "$1"; stat -c %a "$CLAUDE_CONFIG_DIR/.credentials.json" >> "$1"; printf "%s\n" "$CLAUDE_CONFIG_DIR" >> "$1"; cat' _ "$REC")"
assert_eq "$?" "0" "d: stdio child exits 0"
assert_eq "$OUT" "hello-stdin" "d: stdin and stdout pass through"
assert_eq "$(sed -n '1p' "$REC")" ".credentials.json" "d: seeded dir contains only .credentials.json"
assert_eq "$(sed -n '2p' "$REC")" "600" "d: credentials mode is 600"
case "$(sed -n '3p' "$REC")" in
  "$PARENT"/claude-config-*) ;;
  *) fail "d: CLAUDE_CONFIG_DIR is not inside --parent: $(sed -n '3p' "$REC")" ;;
esac
assert_eq "$(left)" "0" "d: dir removed after the stdio child"

# e. SIGTERM to the wrapper is forwarded; rc 143; dir gone
reset_parent
READY="$TEST_TMP/e-ready"
MARKER="$TEST_TMP/e-marker"
export READY MARKER
rm -f "$READY" "$MARKER"
cat > "$TEST_TMP/e-child.sh" <<'EOF'
#!/usr/bin/env bash
trap 'echo termed > "$MARKER"; exit 143' TERM
echo ready > "$READY"
sleep 30
EOF
chmod +x "$TEST_TMP/e-child.sh"
node "$SCRIPT" --exec --parent "$PARENT" -- "$TEST_TMP/e-child.sh" >/dev/null 2>&1 &
WPID=$!
i=0
while [ ! -e "$READY" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
kill -TERM "$WPID"
wait "$WPID"
assert_eq "$?" "143" "e: SIGTERM to the wrapper exits 143"
assert_eq "$(cat "$MARKER" 2>/dev/null)" "termed" "e: child trap saw SIGTERM"
assert_eq "$(left)" "0" "e: dir removed after SIGTERM"

# f. missing source credentials
reset_parent
mv "$REAL/.credentials.json" "$REAL/.credentials.json.off"
node "$SCRIPT" --exec --parent "$PARENT" -- true >/dev/null 2>"$TEST_TMP/f.err"
assert_eq "$?" "2" "f: missing source credentials exits 2"
assert_eq "$(left)" "0" "f: nothing created"
mv "$REAL/.credentials.json.off" "$REAL/.credentials.json"

# g. --sweep lists and does not delete
reset_parent
mkdir -p "$PARENT/claude-config-b" "$PARENT/claude-config-a"
printf '%s\n' '{"fake":"FAKE-token"}' > "$PARENT/claude-config-b/.credentials.json"
printf '%s\n' '{"fake":"FAKE-token"}' > "$PARENT/claude-config-a/.credentials.json"
SWEEP="$(node "$SCRIPT" --sweep "$PARENT")"
assert_eq "$?" "1" "g: sweep exits 1 when leftovers exist"
A="$(cd "$PARENT/claude-config-a" && pwd)/.credentials.json"
B="$(cd "$PARENT/claude-config-b" && pwd)/.credentials.json"
assert_eq "$SWEEP" "$(printf '%s\n%s' "$A" "$B")" "g: sweep prints absolute paths, sorted"
assert_eq "$(test -f "$A" && test -f "$B" && echo yes)" "yes" "g: sweep does not delete"
EMPTY="$(node "$SCRIPT" --sweep "$PARENT/clean-absent-but-make")"
# clean parent that exists
mkdir -p "$PARENT/clean"
EMPTY="$(node "$SCRIPT" --sweep "$PARENT/clean")"
assert_eq "$?" "0" "g: clean parent exits 0"
assert_eq "$EMPTY" "" "g: clean parent prints nothing"
node "$SCRIPT" --sweep "$PARENT/does-not-exist" >/dev/null
assert_eq "$?" "0" "g: missing parent exits 0"

# h. single-shot unchanged
reset_parent
SHOT="$(node "$SCRIPT" --parent "$PARENT")"
assert_eq "$?" "0" "h: single-shot exits 0"
test -d "$SHOT"
assert_eq "$?" "0" "h: printed path exists"
assert_eq "$(ls -A "$SHOT" | tr '\n' ' ')" ".credentials.json " "h: only .credentials.json"
rm -rf "$SHOT"
assert_eq "$(left)" "0" "h: the test removed the single-shot dir"

# usage
node "$SCRIPT" --exec >/dev/null 2>&1
assert_eq "$?" "2" "exec without -- exits 2"
node "$SCRIPT" --check --exec -- true >/dev/null 2>&1
assert_eq "$?" "2" "--check with --exec exits 2"

# j. SIGTERM in the seeding window (test-only pause after the credentials copy is written): dir gone
for SIGNAME in TERM HUP INT; do
  reset_parent
  SEED_TEST_PAUSE_AFTER_WRITE_MS=3000 node "$SCRIPT" --exec --parent "$PARENT" -- sleep 30 >/dev/null 2>&1 &
  WPID=$!
  i=0
  while [ -z "$(find "$PARENT" -name .credentials.json 2>/dev/null)" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
  kill -"$SIGNAME" "$WPID"
  wait "$WPID" 2>/dev/null
  assert_eq "$(left)" "0" "j: SIG$SIGNAME inside the seeding window leaves no claude-config-* dir"
done

# k. (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ) the default tier is gone: a profile dir with no credentials
# and a $HOME/.claude symlink into another account dir no longer serve as a fallback. --check and
# single-shot must FAIL CLOSED (exit 2) with the seat-config remedy, not copy the symlinked bytes.
PROF="$TEST_TMP/profile-no-creds"
ACCT="$TEST_TMP/other-account"
mkdir -p "$PROF" "$ACCT" "$HOME/.claude"
printf '%s\n' '{"fake":"FAKE-other-account"}' > "$ACCT/.credentials.json"
ln -s "$ACCT/.credentials.json" "$HOME/.claude/.credentials.json"
export CLAUDE_CONFIG_DIR="$PROF"
node "$SCRIPT" --check >/dev/null 2>"$TEST_TMP/k.err"
assert_eq "$?" "2" "k: --check fails closed when the profile dir has no credentials (no HOME fallback)"
assert_contains "$(cat "$TEST_TMP/k.err")" "CLAUDE_CONFIG_DIR" "k: the refusal names the seat-config remedy"
reset_parent
node "$SCRIPT" --parent "$PARENT" >/dev/null 2>>"$TEST_TMP/k.err"
assert_eq "$?" "2" "k: single-shot fails closed for a symlink-only source"
assert_eq "$(left)" "0" "k: nothing seeded when it fails closed"
assert_eq "$(grep -c FAKE-other-account "$TEST_TMP/k.err" || true)" "0" "k: stderr does not contain credential bytes"
# negative control: a mutant that RE-ADDS the HOME default tier must go red on the fail-closed
# assertions above (it would seed from the symlink and exit 0). The anchor is the candidate-list
# return, so re-adding the default push sits just before it.
MUTKDIR="$TEST_TMP/seed-default-back-lib"
mkdir -p "$MUTKDIR"
MUTK="$MUTKDIR/seed-default-back.js"
cp "$SCRIPT" "$MUTK"
cp "$REPO_ROOT/scripts/lib/token-seat.js" "$MUTKDIR/"
cp "$REPO_ROOT/scripts/lib/config-path.js" "$MUTKDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/login-copy.js" "$MUTKDIR/"
sed_mutate "$MUTK" 's/^  return list;$/  list.push({ source: "default", file: path.join(home, ".claude", ".credentials.json") });\n  return list;/'
node "$MUTK" --check >/dev/null 2>"$TEST_TMP/k-nc.err"
assert_eq "$?" "0" "k-nc: the re-added-default mutant seeds from the HOME symlink (the fail-closed assertion above would be red on it)"
export CLAUDE_CONFIG_DIR="$REAL"
# HOME symlink must not shadow the explicit config dir used by the cases above
rm -f "$HOME/.claude/.credentials.json"

# l. credential source order (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ): the seat's current pool config dir
# (caller env CLAUDE_CONFIG_DIR) wins; with no env and no helper pool the seeder FAILS CLOSED instead
# of falling back to $HOME/.claude. Two fake config dirs hold meaningless strings; comparison is by
# sha256 only, never by printing content.
POOLCFG="$TEST_TMP/pool-config-dir"
DEFAULTCFG="$TEST_TMP/default-config-dir"
mkdir -p "$POOLCFG" "$DEFAULTCFG" "$HOME/.claude"
printf '%s\n' '{"fake":"FAKE-pool-value"}' > "$POOLCFG/.credentials.json"
printf '%s\n' '{"fake":"FAKE-default-value"}' > "$DEFAULTCFG/.credentials.json"
ln -sfn "$DEFAULTCFG/.credentials.json" "$HOME/.claude/.credentials.json"
POOL_SHA="$(sha256sum "$POOLCFG/.credentials.json" | cut -d' ' -f1)"
DEFAULT_SHA="$(sha256sum "$DEFAULTCFG/.credentials.json" | cut -d' ' -f1)"
assert_neq "$POOL_SHA" "$DEFAULT_SHA" "l: the two fixture credentials differ"
export CLAUDE_CONFIG_DIR="$POOLCFG"
reset_parent
SHOTL="$(node "$SCRIPT" --parent "$PARENT" 2>"$TEST_TMP/l.err")"
assert_eq "$?" "0" "l: single-shot exits 0 with the env config dir set"
assert_eq "$(sha256sum "$SHOTL/.credentials.json" | cut -d' ' -f1)" "$POOL_SHA" "l: the child config carries the env pool credentials, not the default"
assert_eq "$(grep -c FAKE-pool-value "$TEST_TMP/l.err" || true)" "0" "l: stderr does not contain credential bytes"
rm -rf "$SHOTL"
unset CLAUDE_CONFIG_DIR
# Helper-tier isolation (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ): a dispatch seat may export AUTOPILOT_ACCOUNT
# and a readable AUTOPILOT_CLAUDE_POOLS_DIR; with either still set the lookup would resolve the helper
# tier's real pool credentials. Clear both so the no-env lookup below genuinely finds nothing.
unset AUTOPILOT_ACCOUNT AUTOPILOT_CLAUDE_POOLS_DIR
# No env, no helper pool -> fail closed. The $HOME/.claude symlink above must NOT be consulted.
reset_parent
node "$SCRIPT" --parent "$PARENT" >/dev/null 2>"$TEST_TMP/l2.err"
assert_eq "$?" "2" "l: single-shot fails closed with no env and no helper pool (no default tier)"
assert_contains "$(cat "$TEST_TMP/l2.err")" "CLAUDE_CONFIG_DIR" "l: the fail-closed refusal names the seat-config remedy"
assert_contains "$(cat "$TEST_TMP/l2.err")" "AUTOPILOT_ACCOUNT" "l: the fail-closed refusal names the account remedy"
assert_eq "$(left)" "0" "l: nothing seeded when it fails closed"
# --json-source with the env set records source env and never credential bytes
export CLAUDE_CONFIG_DIR="$POOLCFG"
reset_parent
JSONL="$(node "$SCRIPT" --parent "$PARENT" --json-source 2>/dev/null)"
assert_eq "$?" "0" "l: --json-source exits 0"
case "$JSONL" in *'"source":"env"'*) : ;; *) fail "l: --json-source with the env set reports source env: $JSONL" ;; esac
rm -rf "$(printf '%s' "$JSONL" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dir))')"
# No env -> fail closed; --json-source never prints a source line because there is no file to seed.
unset CLAUDE_CONFIG_DIR AUTOPILOT_ACCOUNT AUTOPILOT_CLAUDE_POOLS_DIR
reset_parent
node "$SCRIPT" --parent "$PARENT" --json-source >/dev/null 2>"$TEST_TMP/l3.err"
assert_eq "$?" "2" "l: --json-source fails closed with no env and no helper pool"
assert_eq "$(left)" "0" "l: --json-source seeded nothing when it fails closed"
assert_not_contains "$(cat "$TEST_TMP/l2.err")$JSONL" "FAKE-" "l: the refusal and json-source carry no credential bytes"
node "$SCRIPT" --check --json-source >/dev/null 2>&1
assert_eq "$?" "2" "l: --json-source with --check exits 2"
node "$SCRIPT" --exec --json-source -- true >/dev/null 2>&1
assert_eq "$?" "2" "l: --json-source with --exec exits 2"
# negative control: a mutant that RE-ADDS the default tier must go red on the fail-closed assertion
# above (it would seed from the $HOME/.claude symlink and exit 0).
MUTLDIR="$TEST_TMP/seed-default-back-lib"
mkdir -p "$MUTLDIR"
MUTL="$MUTLDIR/seed-default-back.js"
cp "$SCRIPT" "$MUTL"
cp "$REPO_ROOT/scripts/lib/token-seat.js" "$MUTLDIR/"
cp "$REPO_ROOT/scripts/lib/config-path.js" "$MUTLDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/login-copy.js" "$MUTLDIR/"
sed_mutate "$MUTL" 's/^  return list;$/  list.push({ source: "default", file: path.join(home, ".claude", ".credentials.json") });\n  return list;/'
reset_parent
node "$MUTL" --parent "$PARENT" >/dev/null 2>"$TEST_TMP/l-nc.err"
assert_eq "$?" "0" "l-nc: the re-added-default mutant seeds from the HOME symlink (the fail-closed assertion above would be red on it)"
rm -rf "$PARENT"/claude-config-*
# restore the caller env case i relies on (the file's baseline: CLAUDE_CONFIG_DIR="$REAL"); the symlink
# fixture below is dropped so case i keeps the pre-existing layout.
export CLAUDE_CONFIG_DIR="$REAL"
rm -f "$HOME/.claude/.credentials.json"
rm -rf "$POOLCFG" "$DEFAULTCFG"

# l2. the helper tier resolves through this file's poolsDir resolver (seed-claude-config.js), and the
# native execution path carries the source class: a stub child compares the credential sha256 of
# the seeded dir against the configured pools root, and --json-source names the tier.
HELPCFG="$TEST_TMP/helper-pools-root"
HELPROOT="$HELPCFG/pools"
mkdir -p "$HELPROOT/helper-pool" "$HELPCFG/cfg"
printf '%s\n' '{"fake":"FAKE-helper-pool-value"}' > "$HELPROOT/helper-pool/.credentials.json"
HELPER_SHA="$(sha256sum "$HELPROOT/helper-pool/.credentials.json" | cut -d' ' -f1)"
assert_neq "$HELPER_SHA" "$(printf '%s' 'FAKE-default-value' | sha256sum | cut -d' ' -f1)" "l2: the helper fixture credential differs from the default fixture value"
unset CLAUDE_CONFIG_DIR
unset AUTOPILOT_CLAUDE_POOLS_DIR   # the caller seat may export an override; the config precedence below must see only the fixture config
export AUTOPILOT_ACCOUNT="helper-pool"   # set explicitly: case l above cleared the inherited one; never rely on seat inheritance
# The default pools root ($HOME/.claude-pools) holds NO credentials: a hardcoded root misses the
# configured one and the seed fails closed (exit 2), so the resolver is what makes this green.
# AUTOPILOT_CONFIG_FILE points the repo's ONE config resolver (config-path.js) at a scratch config.
export AUTOPILOT_CONFIG_FILE="$HELPCFG/cfg/config.json"
printf '%s\n' "{\"claude_pools_dir\":\"$HELPROOT\"}" > "$AUTOPILOT_CONFIG_FILE"
JSONH="$(node "$SCRIPT" --parent "$PARENT" --json-source 2>/dev/null)"
assert_eq "$?" "0" "l2: --json-source exits 0 with a pool name in the env"
case "$JSONH" in *'"source":"helper"'*) : ;; *) fail "l2: claude_pools_dir serves the helper tier: $JSONH" ;; esac
assert_not_contains "$JSONH" "FAKE-" "l2: --json-source carries no credential bytes"
rm -rf "$(printf '%s' "$JSONH" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dir))')"
# l2a. the env wins over the config: pointed at the real root the seed is green even though the
# config names an EMPTY root; with the env unset the same config fails closed (exit 2).
printf '%s\n' '{"claude_pools_dir":"'"$TEST_TMP"'/empty-pools-root"}' > "$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_CLAUDE_POOLS_DIR="$HELPROOT"
JSONHA="$(node "$SCRIPT" --parent "$PARENT" --json-source 2>/dev/null)"
assert_eq "$?" "0" "l2a: the env pools dir wins over a config.json naming another root"
case "$JSONHA" in *'"source":"helper"'*) : ;; *) fail "l2a: the env root serves the helper tier: $JSONHA" ;; esac
rm -rf "$(printf '%s' "$JSONHA" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dir))')"
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "$?" "0" "l2a: --check passes on the env precedence too"
unset AUTOPILOT_CLAUDE_POOLS_DIR
node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "$?" "2" "l2a: without the env the empty config root fails closed (the env tier is what made it green)"
# the config tier again, for the --exec case below
printf '%s\n' "{\"claude_pools_dir\":\"$HELPROOT\"}" > "$AUTOPILOT_CONFIG_FILE"
# l2c. regression (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ review): an EXPLICITLY EMPTY override does not win —
# the resolver only honours a non-empty value, so the config root still serves the helper tier. A mutant
# that treated "" as "set" would return the empty root and fail closed, going red here.
export AUTOPILOT_CLAUDE_POOLS_DIR=""
JSONHC="$(node "$SCRIPT" --parent "$PARENT" --json-source 2>/dev/null)"
assert_eq "$?" "0" "l2c: an explicitly empty override does not beat the config root"
case "$JSONHC" in *'"source":"helper"'*) : ;; *) fail "l2c: the config root serves the helper tier with the empty override set: $JSONHC" ;; esac
rm -rf "$(printf '%s' "$JSONHC" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dir))')"
unset AUTOPILOT_CLAUDE_POOLS_DIR
# l2b. the native execution path: the stub child hashes the seeded credentials itself and writes
# only the sha256; the wrapper must hand the child the CONFIGURED root's pool file (the default
# $HOME/.claude-pools holds none), proving the resolver — not a hardcoded root — feeds --exec.
export AUTOPILOT_ACCOUNT="helper-pool"
STUBH="$TEST_TMP/helper-stub.sh"
cat > "$STUBH" <<EOF
#!/usr/bin/env bash
sha256sum "\$CLAUDE_CONFIG_DIR/.credentials.json" | cut -d' ' -f1 > "$TEST_TMP/helper-child-sha"
EOF
chmod +x "$STUBH"
rm -f "$TEST_TMP/helper-child-sha"
node "$SCRIPT" --exec --parent "$PARENT" -- "$STUBH" >/dev/null 2>&1
assert_eq "$?" "0" "l2: --exec exits 0 with the stub child"
assert_eq "$(cat "$TEST_TMP/helper-child-sha" 2>/dev/null || echo missing)" "$HELPER_SHA" "l2: the child through --exec got the configured pools root's credentials, not the default"
assert_eq "$(left)" "0" "l2: no claude-config-* dir left after --exec"
# negative control: a mutant that hardcodes $HOME/.claude-pools must go red on the --json-source
# helper assertion above (the configured root is elsewhere) while the rest of the file stays green.
MUTHDIR="$TEST_TMP/seed-hardcode-lib"
mkdir -p "$MUTHDIR"
MUTH="$MUTHDIR/seed-hardcode.js"
cp "$SCRIPT" "$MUTH"
cp "$REPO_ROOT/scripts/lib/token-seat.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/pool-mech-route.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/routing-table.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/routing-table.json" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/data-class-policy.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/stage-write.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/cn-model-dispatch-gate.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/ar-redact-rules.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/personal-data-patterns.js" "$MUTHDIR/"
cp "$REPO_ROOT/scripts/lib/outbound-secret-scan.js" "$MUTHDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/local-sandbox-roster.js" "$MUTHDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/config-path.js" "$MUTHDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/login-copy.js" "$MUTHDIR/"
sed_mutate "$MUTH" 's/path.join(poolsDir({ env, home }), poolName, /path.join(home, ".claude-pools", poolName, /'
rm -f "$TEST_TMP/helper-child-sha"
JSONHNC="$(node "$MUTH" --parent "$PARENT" --json-source 2>/dev/null)"
assert_eq "$?" "2" "l2-nc: the hardcoded-root mutant fails closed (exit 2) where the real resolver is green"
unset AUTOPILOT_ACCOUNT AUTOPILOT_CONFIG_FILE
# case i relies on the file baseline env (CLAUDE_CONFIG_DIR="$REAL"); restore it after the unset above.
export CLAUDE_CONFIG_DIR="$REAL"
rm -rf "$HELPCFG" "$STUBH" "$TEST_TMP/helper-child-sha" "$HOME/.claude-pools"

# i. negative control: neutralising fs.rmSync must leave a dir (the leftover check can fail)
# The mutant sits in its own lib dir next to a copy of token-seat.js: seed-claude-config.js requires './token-seat'.
MUTDIR="$TEST_TMP/seed-noclean-lib"
mkdir -p "$MUTDIR"
MUT="$MUTDIR/seed-noclean.js"
cp "$SCRIPT" "$MUT"
cp "$REPO_ROOT/scripts/lib/token-seat.js" "$MUTDIR/"
cp "$REPO_ROOT/scripts/lib/config-path.js" "$MUTDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/login-copy.js" "$MUTDIR/"
sed_mutate "$MUT" 's/fs\.rmSync(/(()=>{})(/'
reset_parent
node "$MUT" --exec --parent "$PARENT" -- true >/dev/null
assert_neq "$(left)" "0" "i: negative control leaves a claude-config-* dir when removal is neutralised"
rm -rf "$PARENT"/claude-config-*

# m. (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ) token seat by env token alone. A seat with
# CLAUDE_CODE_OAUTH_TOKEN set but NO CLAUDE_CONFIG_DIR / AUTOPILOT_ACCOUNT (and no AUTOPILOT_TOKEN_SEAT)
# is authenticated by the inherited env token: the seed dir must be empty (no .credentials.json), and a
# readable $HOME/.claude/.credentials.json must NOT be copied or used. The negative control re-adds the
# default tier, which would make the empty-dir assertion go red.
unset CLAUDE_CONFIG_DIR AUTOPILOT_TOKEN_SEAT AUTOPILOT_ACCOUNT AUTOPILOT_CLAUDE_POOLS_DIR CLAUDE_SECURESTORAGE_CONFIG_DIR
mkdir -p "$HOME/.claude"
printf '%s\n' '{"fake":"FAKE-home-default"}' > "$HOME/.claude/.credentials.json"
reset_parent
SHOTM="$(CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-test node "$SCRIPT" --parent "$PARENT" 2>"$TEST_TMP/m.err")"
assert_eq "$?" "0" "m: token seat seeds with the env token alone"
assert_eq "$(stat -c %a "$SHOTM")" "700" "m: seeded dir mode is 700"
assert_eq "$(ls -A "$SHOTM" | wc -l | tr -d ' ')" "0" "m: token seat seeds an EMPTY dir (no .credentials.json)"
assert_eq "$(grep -c FAKE-home-default "$TEST_TMP/m.err" || true)" "0" "m: stderr does not carry the HOME default bytes"
rm -rf "$SHOTM"
# --check on the same seat passes (token present, no file needed)
CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-test node "$SCRIPT" --check >/dev/null 2>&1
assert_eq "$?" "0" "m: --check passes for a token seat with no credentials file"
# --exec: the child sees an empty seeded dir and the inherited token
reset_parent
SEENM="$TEST_TMP/m-seen"
rm -f "$SEENM"
CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-test node "$SCRIPT" --exec --parent "$PARENT" -- bash -c 'printf "%s\n" "$(ls -A "$CLAUDE_CONFIG_DIR" | wc -l)" "${CLAUDE_CODE_OAUTH_TOKEN-}" > "$1"' _ "$SEENM"
assert_eq "$?" "0" "m: --exec child exits 0 for a token seat"
assert_eq "$(sed -n '1p' "$SEENM")" "0" "m: child saw an empty seeded dir"
assert_eq "$(sed -n '2p' "$SEENM")" "fake-token-for-test" "m: child inherited the env token"
assert_eq "$(left)" "0" "m: no claude-config-* dir left after --exec"
rm -f "$SEENM"
# negative control: re-add the default tier; the token seat would now copy $HOME/.claude bytes and the
# empty-dir assertion above (m) would go red.
MUTMDIR="$TEST_TMP/seed-default-back-m-lib"
mkdir -p "$MUTMDIR"
MUTM="$MUTMDIR/seed-default-back-m.js"
cp "$SCRIPT" "$MUTM"
cp "$REPO_ROOT/scripts/lib/token-seat.js" "$MUTMDIR/"
cp "$REPO_ROOT/scripts/lib/config-path.js" "$MUTMDIR/" 2>/dev/null || true
cp "$REPO_ROOT/scripts/lib/login-copy.js" "$MUTMDIR/"
sed_mutate "$MUTM" 's/^  return list;$/  list.push({ source: "default", file: path.join(home, ".claude", ".credentials.json") });\n  return list;/'
reset_parent
SHOTMNC="$(CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-test node "$MUTM" --parent "$PARENT" 2>/dev/null)"
assert_eq "$(ls -A "$SHOTMNC" 2>/dev/null | wc -l | tr -d ' ')" "1" "m-nc: the re-added-default mutant copies the HOME default into a token seat (the empty-dir assertion m above would be red on it)"
rm -rf "$SHOTMNC"
rm -f "$HOME/.claude/.credentials.json"

# n. (fleet 01MA8P5YX9SNJ1BM7VSCN50GKZ) no regression: a seat that DOES set CLAUDE_CONFIG_DIR at a pool
# config dir seeds from that pool exactly as before, even with no token. (Task case 3.)
unset CLAUDE_CODE_OAUTH_TOKEN
POOLN="$TEST_TMP/pool-config-n"
mkdir -p "$POOLN"
printf '%s\n' '{"fake":"FAKE-pool-n"}' > "$POOLN/.credentials.json"
POOLN_SHA="$(sha256sum "$POOLN/.credentials.json" | cut -d' ' -f1)"
export CLAUDE_CONFIG_DIR="$POOLN"
reset_parent
SHOTN="$(node "$SCRIPT" --parent "$PARENT" 2>"$TEST_TMP/n.err")"
assert_eq "$?" "0" "n: single-shot exits 0 with CLAUDE_CONFIG_DIR at a pool"
assert_eq "$(sha256sum "$SHOTN/.credentials.json" | cut -d' ' -f1)" "$POOLN_SHA" "n: the seeded bytes are the pool's, not a default"
JSONN="$(node "$SCRIPT" --parent "$PARENT" --json-source 2>/dev/null)"
case "$JSONN" in *'"source":"env"'*) : ;; *) fail "n: --json-source reports source env for a pool config dir: $JSONN" ;; esac
rm -rf "$(printf '%s' "$JSONN" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).dir))')" "$SHOTN"
rm -rf "$POOLN"
# restore the file baseline for any later case
export CLAUDE_CONFIG_DIR="$REAL"

# o. login-copy refusal removes only the dir this run just created: a
# pre-existing sibling claude-config-* (a previous run's leftover) must
# survive, and the fresh one must be gone. Near-expiry source (1 min) with a
# 3600 s budget refuses in single-shot and --exec alike; the child never runs.
EXPIRY_SOON="$(node -e 'process.stdout.write(String(Date.now() + 60000))')"
printf '{"claudeAiOauth":{"accessToken":"FAKE-ACCESS-NOT-REAL","refreshToken":"FAKE-REFRESH-NOT-REAL","expiresAt":%s}}\n' "$EXPIRY_SOON" > "$REAL/.credentials.json"
chmod 600 "$REAL/.credentials.json"
export CLAUDE_CONFIG_DIR="$REAL"
reset_parent
mkdir -p "$PARENT/claude-config-sibling"
printf '%s\n' '{"fake":"FAKE-sibling"}' > "$PARENT/claude-config-sibling/.credentials.json"
node "$SCRIPT" --parent "$PARENT" --hard-seconds 3600 >/dev/null 2>"$TEST_TMP/o.err"
assert_eq "$?" "2" "o: single-shot refuses a near-expiry login"
assert_eq "$(left)" "1" "o: single-shot refusal leaves only the pre-existing sibling"
assert_file_exists "$PARENT/claude-config-sibling/.credentials.json" "o: single-shot refusal does not touch the sibling dir"
assert_contains "$(cat "$TEST_TMP/o.err")" "到期" "o: single-shot refusal names the expiry time"
reset_parent
mkdir -p "$PARENT/claude-config-sibling"
printf '%s\n' '{"fake":"FAKE-sibling"}' > "$PARENT/claude-config-sibling/.credentials.json"
rm -f "$TEST_TMP/o-child-ran"
printf '#!/bin/sh\nprintf ran > "%s"\n' "$TEST_TMP/o-child-ran" > "$TEST_TMP/o-child.sh"
chmod +x "$TEST_TMP/o-child.sh"
node "$SCRIPT" --parent "$PARENT" --hard-seconds 3600 --exec -- "$TEST_TMP/o-child.sh" >/dev/null 2>"$TEST_TMP/o-exec.err"
assert_eq "$?" "2" "o: --exec refuses a near-expiry login"
assert_file_absent "$TEST_TMP/o-child-ran" "o: --exec refusal never starts the child"
assert_eq "$(left)" "1" "o: --exec refusal leaves only the pre-existing sibling"
assert_file_exists "$PARENT/claude-config-sibling/.credentials.json" "o: --exec refusal does not touch the sibling dir"
rm -rf "$PARENT"/claude-config-*

# p. --hard-seconds bounds the child's lifetime in --exec: a 30 s child with a
# 1 s budget is stopped by the wrapper itself (exit 124, dir removed), not left
# to run past the deadline.
# o left $REAL holding a near-expiry login; restore the fake baseline so
# p/q see a non-login-copy source again (same restore pattern as after n).
printf '%s\n' '{"fake":"FAKE-token"}' > "$REAL/.credentials.json"
export CLAUDE_CONFIG_DIR="$REAL"
reset_parent
_p_start="$(date +%s)"
node "$SCRIPT" --parent "$PARENT" --hard-seconds 1 --exec -- sleep 30 >/dev/null 2>"$TEST_TMP/p.err"
_p_rc=$?
_p_elapsed=$(( $(date +%s) - _p_start ))
assert_eq "$_p_rc" "124" "p: --exec exits 124 at the --hard-seconds deadline"
assert_eq "$(left)" "0" "p: seeded dir removed at the deadline"
if [ "$_p_elapsed" -gt 10 ]; then fail "p: deadline enforcement took ${_p_elapsed}s (budget 1s)"; fi

# q. the token reaches the child only via the inherited environment: the
# wrapper's own command line (what ps shows) must not carry it, and neither
# may the child's argv.
reset_parent
_Q_SEEN="$TEST_TMP/q-seen"
rm -f "$_Q_SEEN"
CLAUDE_CODE_OAUTH_TOKEN=fake-token-for-test node "$SCRIPT" --parent "$PARENT" --exec -- bash -c 'printf "env=%s\n" "${CLAUDE_CODE_OAUTH_TOKEN-}" > "$1"; tr "\0" " " < "/proc/$PPID/cmdline" >> "$1"; printf "\nself=" >> "$1"; tr "\0" " " < "/proc/$$/cmdline" >> "$1"' _ "$_Q_SEEN" >/dev/null 2>&1
assert_eq "$?" "0" "q: --exec child exits 0"
assert_eq "$(sed -n '1p' "$_Q_SEEN")" "env=fake-token-for-test" "q: child receives the token through its environment"
assert_eq "$(tail -n +2 "$_Q_SEEN" | grep -c fake-token-for-test || true)" "0" "q: wrapper and child command lines do not carry the token"
assert_eq "$(left)" "0" "q: no claude-config-* dir left"

finalize_test
