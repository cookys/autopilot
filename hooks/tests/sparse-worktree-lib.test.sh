# fast-gate: full-only (drives the real foreman rail with a stub kimi; well over the fast cap)
# isolation-exempt: 會起派工沙箱（foreman 的 worker 沙箱需真 bwrap，隔離裡開不了第二層），同 dispatch-foreman
#!/usr/bin/env bash
# sparse-worktree-lib.test.sh — lib/sparse-worktree.sh (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K):
# dispatch-foreman.sh and lane-pipe/rewt.sh open worktrees thin under the repo's
# sparse_exclude_dirs, the same policy as dispatch-hetero.sh.
#
#   (a) unit: the shared parser returns the configured exclusions; a deliberately broken
#       config (negative control) prints exactly one stderr warning line and yields []
#       (full checkout, tree creation proceeds); configured=0 never reads the config
#   (b) rewt.sh, unconfigured repo → the excluded-candidate directory is present (full tree)
#   (c) rewt.sh, configured → the excluded directory is NOT expanded, every other file is
#       present, `git status` clean
#   (d) dispatch-foreman.sh, unconfigured repo → full tree on the retained worktree
#   (e) dispatch-foreman.sh, configured → same three assertions as (c)
# Sandbox everything: throwaway repo, stub engines, no network, no live LLM.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
export AUTOPILOT_KIMI_LOCAL_ALLOW=1      # test-only: fake kimi binary
export AUTOPILOT_TEST_CN_GATE_OFF=1      # cn-model gate: the dispatch carries no Size/Role/Scope
export AUTOPILOT_FOREMAN_ALLOW_KIMI=1    # 01M9K9EM79: kimi foreman gate exception
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_$_i" "GIT_CONFIG_VALUE_$_i" 2>/dev/null || true
done
unset _i
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hosts without unprivileged user namespaces cannot run the bwrap deny sandbox; the rail's
# documented override keeps this suite about the sparse policy (same probe as dispatch-foreman.test.sh).
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

LIB="$REPO_ROOT/scripts/lib/sparse-worktree.sh"
FOREMAN="$REPO_ROOT/scripts/dispatch-foreman.sh"

# ============================================ (a) unit: the shared reader and parser
U="$TEST_TMP/unit-repo"; mkdir -p "$U/big" "$U/.claude"
printf 'x\n' > "$U/big/f1"; printf 'x\n' > "$U/keep.txt"
. "$LIB"
assert_eq "$(sparse_config_configured "$U" ".claude/dispatch-config.md" && echo yes || echo no)" "no" \
  "a: repo without the key is not configured"
assert_eq "$(sparse_excluded_dirs_parse "$U" /dev/null '[]' ".claude/dispatch-config.md" 0 t)" "[]" \
  "a: configured=0 yields [] without reading the config"
printf 'sparse_exclude_dirs: ["big"]\n' > "$U/.claude/dispatch-config.md"
assert_eq "$(sparse_config_configured "$U" ".claude/dispatch-config.md" && echo yes || echo no)" "yes" \
  "a: repo with the key is configured"
assert_eq "$(sparse_excluded_dirs_parse "$U" /dev/null '[]' ".claude/dispatch-config.md" 1 t)" '["big"]' \
  "a: parse returns the configured directory"
# negative control: a deliberately broken config is shown red before green — one stderr
# line, full checkout, and the tree creation still proceeds (rc 0).
printf 'sparse_exclude_dirs: oops\n' > "$U/.claude/dispatch-config.md"
NEG_JSON="$(sparse_excluded_dirs_parse "$U" /dev/null '[]' ".claude/dispatch-config.md" 1 t 2>"$TEST_TMP/neg.err")"
assert_eq "$NEG_JSON" "[]" "a: negative control — broken config yields [] (full checkout)"
assert_contains "$(cat "$TEST_TMP/neg.err")" "warning: invalid sparse_exclude_dirs; using full checkout" \
  "a: negative control prints the fallback warning"
assert_eq "$(grep -c . "$TEST_TMP/neg.err")" "1" "a: negative control prints exactly one stderr line"
printf 'sparse_exclude_dirs: ["big"]\n' > "$U/.claude/dispatch-config.md"

# ============================================ fixture repo (sandbox only)
SBX="$TEST_TMP/repo"; mkdir -p "$SBX/big"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
printf 'keep\n' > "$SBX/keep.txt"
printf 'big1\n' > "$SBX/big/f1"
printf 'big2\n' > "$SBX/big/f2"
git -C "$SBX" add -A && git -C "$SBX" commit -qm base
# a separate dispatch clone: rewt.sh fetches the lane branch from it
CLONE="$TEST_TMP/clone"; git clone -q "$SBX" "$CLONE"
git -C "$CLONE" config user.email t@t; git -C "$CLONE" config user.name t
git -C "$CLONE" switch -qc fix/full
git -C "$CLONE" commit -q --allow-empty -m lane-full

LANE_CFG="$TEST_TMP/lane-pipe.env"
mkdir -p "$TEST_TMP/state" "$TEST_TMP/wts"
cat > "$LANE_CFG" <<EOF
STATE=$TEST_TMP/state
REPO=$SBX
HETERO_CLONE=$CLONE
WORKTREE_ROOT=$TEST_TMP/wts
BASE=develop
EOF
run_rewt() { # <name> <branch> → RC, OUT
  OUT="$(LANE_PIPE_CONFIG="$LANE_CFG" bash "$REPO_ROOT/scripts/lane-pipe/rewt.sh" "$1" "$2" 2>"$TEST_TMP/rewt-$1.err")"; RC=$?
}

# ============================================ (b) rewt.sh, unconfigured repo → full tree
run_rewt wt-full fix/full
assert_eq "$RC" "0" "b: unconfigured rewt succeeds: $(cat "$TEST_TMP/rewt-wt-full.err" 2>/dev/null)"
WTFULL="${OUT#*|}"
assert_eq "$OUT" "wt-full|$WTFULL" "b: rewt prints name|path"
assert_file_exists "$WTFULL/keep.txt" "b: unconfigured tree has the top-level file"
assert_file_exists "$WTFULL/big/f1" "b: unconfigured tree is a FULL checkout (big/ present)"
assert_eq "$(git -C "$WTFULL" status --porcelain)" "" "b: unconfigured tree is clean"

# ============================================ (d) foreman, unconfigured repo → full tree
# The kimi stub: escalate keeps the worktree (a completed run removes it), same harness
# as dispatch-foreman.test.sh.
STUBDIR="$TEST_TMP/bin"; mkdir -p "$STUBDIR"
cat > "$STUBDIR/kimi" <<'STUB'
#!/usr/bin/env bash
n=0; while [ -e "$KIMI_STUB_DIR/argv.$n" ]; do n=$((n+1)); done
printf '%s\n' "$@" > "$KIMI_STUB_DIR/argv.$n"
echo '{"role":"meta","type":"system.version","version":"0.41.0"}'
call() { printf '{"role":"assistant","tool_calls":[{"type":"function","id":"t%s","function":{"name":"Bash","arguments":"{\\"command\\":\\"%s\\"}"}}]}\n' "$1" "$2"; printf '{"role":"tool","tool_call_id":"t%s","content":"ok"}\n' "$1"; }
finish() { printf '{"role":"assistant","content":"DONE"}\n{"role":"meta","type":"session.resume_hint","session_id":"session_sparse_%s","command":"kimi -r x","content":"x"}\n' "$n"; }
case "$KIMI_STUB_MODE" in
  escalate) call 1 "echo q"; printf 'Question: which unit first?\n' > "$KIMI_STUB_REPORT_DIR/ESCALATION.md"; finish ;;
  *) echo "stub: unknown mode $KIMI_STUB_MODE" >&2; exit 9 ;;
esac
STUB
chmod +x "$STUBDIR/kimi"
RUNS="$TEST_TMP/runs"; mkdir -p "$RUNS"
N=0
run_foreman() { # <run-id> → RC, OUT, RD, SD (escalate mode: the worktree is retained)
  N=$((N+1)); SD="$TEST_TMP/stub.$N"; mkdir -p "$SD"; RD="$RUNS/$1"
  OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" \
    KIMI_STUB_MODE=escalate KIMI_STUB_DIR="$SD" KIMI_STUB_REPORT_DIR="$RD" \
    bash "$FOREMAN" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id "$1" --run-dir "$RD" --poll 0.2 \
    2>"$TEST_TMP/stderr.$N")"; RC=$?
}
field() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=j[process.argv[1]];process.stdout.write(v===undefined?"<undef>":(typeof v==="object"?JSON.stringify(v):String(v)));})' "$2"; }
BRIEF="$TEST_TMP/brief.md"; PLAN="$TEST_TMP/plan.md"
echo "brief: do the plan" > "$BRIEF"; echo "plan: one unit" > "$PLAN"

run_foreman foreman-full
assert_eq "$RC" "0" "d: unconfigured foreman run completes: $OUT"
assert_eq "$(field "$OUT" status)" "escalated" "d: escalated (worktree retained)"
WTF="$(field "$OUT" worktree)"
assert_file_exists "$WTF/keep.txt" "d: unconfigured foreman tree has the top-level file"
assert_file_exists "$WTF/big/f1" "d: unconfigured foreman tree is a FULL checkout (big/ present)"
assert_eq "$(git -C "$WTF" status --porcelain)" "" "d: unconfigured foreman tree is clean"

# ============================================ configure the exclusion
mkdir -p "$SBX/.claude"
printf 'sparse_exclude_dirs: ["big"]\n' > "$SBX/.claude/dispatch-config.md"
git -C "$SBX" add .claude/dispatch-config.md && git -C "$SBX" commit -qm sparse-config
git -C "$CLONE" switch -qc fix/sparse
git -C "$CLONE" commit -q --allow-empty -m lane-sparse

# ============================================ (c) rewt.sh, configured → thin tree
run_rewt wt-sparse fix/sparse
assert_eq "$RC" "0" "c: configured rewt succeeds: $(cat "$TEST_TMP/rewt-wt-sparse.err" 2>/dev/null)"
WTSP="${OUT#*|}"
assert_file_exists "$WTSP/keep.txt" "c: thin tree keeps every other file"
[ -e "$WTSP/big" ] && fail "c: excluded directory big/ must not be expanded" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(git -C "$WTSP" status --porcelain)" "" "c: thin tree is clean (excluded file not a deletion)"
assert_eq "$(git -C "$WTSP" ls-files big)" "big/f1
big/f2" "c: excluded files stay tracked in the thin tree"

# ============================================ (e) foreman, configured → thin tree
run_foreman foreman-sparse
assert_eq "$RC" "0" "e: configured foreman run completes: $OUT"
assert_eq "$(field "$OUT" status)" "escalated" "e: escalated (worktree retained)"
WTS="$(field "$OUT" worktree)"
assert_file_exists "$WTS/keep.txt" "e: thin foreman tree keeps every other file"
[ -e "$WTS/big" ] && fail "e: excluded directory big/ must not be expanded" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_eq "$(git -C "$WTS" status --porcelain)" "" "e: thin foreman tree is clean (excluded file not a deletion)"
assert_eq "$(git -C "$WTS" ls-files big)" "big/f1
big/f2" "e: excluded files stay tracked in the thin tree"

finalize_test
