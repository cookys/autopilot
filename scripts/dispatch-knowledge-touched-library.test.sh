#!/usr/bin/env bash
# fast-gate: full-only (end-to-end dispatch run)
# suite-timeout-secs: 900
# The dispatch-time lookup now also reads the fleet library; the run's knowledge_touched
# field must still be filled from the target repo's own record (Fleet-Task
# 01MB001WDZ2GFREYMG8AYNV0H9). Throwaway repo, fake codex, fake `fleet`, no network.
LIB_DIR="$(dirname "$0")/../hooks/tests"
. "$LIB_DIR/lib/sealed-fixture.sh"
. "$LIB_DIR/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH EVIDENCE_NOTES_PATH \
  AUTOPILOT_EVIDENCE_NOTES 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

BIN="$TEST_TMP/bin"; mkdir -p "$BIN"
# One fake for both uses: the rail's ticket probe and `fleet library`.
cat > "$BIN/fleet" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = library ]; then
  [ "${2:-}" = touched_marker ] || { echo '[]'; exit 0; }
  echo '[{"question":"note about touched_marker","way":"w","source":"docs/n.md","scope":"","status":"走通","visibility":"機隊","author":"t"}]'
  exit 0
fi
printf '{"status":"open"}\n'
STUB
chmod +x "$BIN/fleet"
export FLEET_BIN="$BIN/fleet" AUTOPILOT_FLEET_BIN="$BIN/fleet"

cat > "$BIN/codex" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n  -s, --sandbox <MODE>\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
case " \$* " in *" exec "*) cat >> "$TEST_TMP/prompt" ;; esac
echo feature > feature.txt
git add -A && git -c user.email=t@t -c user.name=t commit -q -m codex-stub || true
echo feature > feature.txt
git add -A && git -c user.email=t@t -c user.name=t commit -q -m codex-stub || true
EOF
chmod +x "$BIN/codex"

REPO="$TEST_TMP/repo"; mkdir -p "$REPO/.claude/worktrees/knowledge-live/scripts"
git -C "$REPO" init -q -b develop
git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
echo '.claude/' > "$REPO/.gitignore"
# The repo's own record: one past pit, filed under the file it was about.
printf 'feature.txt\tpast pit about the feature file\n' > "$REPO/records.tsv"
git -C "$REPO" add -A; git -C "$REPO" commit -q -m base
git -C "$REPO" update-ref refs/remotes/origin/develop HEAD
# Stand-in for the target repo's lookup: hits only when a file the round really changed
# (the range the rail hands over) is in the record.
cat > "$REPO/.claude/worktrees/knowledge-live/scripts/knowledge-touched.py" <<'PY'
import json, subprocess, sys
q = json.load(sys.stdin)
changed = subprocess.run(["git", "-C", q["repo"], "diff", "--name-only", q["range"]],
                         capture_output=True, text=True, check=True).stdout.split()
rows = [l.split("\t", 1) for l in open(q["repo"] + "/records.tsv").read().splitlines()]
hits = [note for name, note in rows if name in changed]
print(json.dumps({"hits": len(hits), "block": "\n".join(hits)}))
PY

BRIEF="$TEST_TMP/brief.txt"
printf 'add a file for `touched_marker`\nSCOPE: You may create or modify ONLY these paths: feature.txt.\n' > "$BRIEF"

RUNS="$TEST_TMP/runs"; mkdir -p "$RUNS" "$TEST_TMP/wts" "$TEST_TMP/t"
(cd "$REPO" && PATH="$BIN:$PATH" TMPDIR="$TEST_TMP/t" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --effort low --codex-bin "$BIN/codex" \
  --worktree-parent "$TEST_TMP/wts" --context-window off --repo-root "$REPO" --scaffold-tier off \
  --branch feat-touched --prompt-file "$BRIEF" >"$RUNS/out" 2>"$RUNS/err")

manifest_get() { # <dotted-key>
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$(ls "$RUNS"/*.manifest.json | head -n 1)" "$1"
}
assert_contains "$(cat "$TEST_TMP/prompt" 2>/dev/null)" "note about touched_marker" "engine received the library note ($(tail -c 300 "$RUNS/err" | tr '\n' ' '))"
assert_eq "$(manifest_get knowledge_lookup.library)" "attached" "manifest records the library hit"
assert_eq "$(manifest_get knowledge_touched.result)" "hit" "knowledge_touched is still filled"
assert_eq "$(manifest_get knowledge_touched.hits)" "1" "knowledge_touched counts the repo record"
assert_eq "$(manifest_get knowledge_touched.block)" "past pit about the feature file" "knowledge_touched carries the record itself"

finalize_test
