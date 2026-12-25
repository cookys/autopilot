#!/usr/bin/env bash
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans"
for signal in INT TERM; do
  case_dir="$TEST_TMP/$signal"
  mkdir "$case_dir"
  stub="$case_dir/agy"
  cat > "$stub" <<'WORKER'
#!/usr/bin/env bash
set -eu
state="$(dirname "$0")"
git -c user.email=t@t -c user.name=t commit -q --allow-empty -m worker
echo valuable > untracked
pwd -P > "$state/path"
git rev-parse HEAD > "$state/tip"
kill -s "$(basename "$state")" "$(cat "$state/pid")"
WORKER
  chmod +x "$stub"
  make_agy_stub_versioned "$stub"
  branch="fix/abort-$signal"
  run_id="abort-$signal"
  (
    cd "$SBX" || exit 1
    echo "$BASHPID" > "$case_dir/pid"
    exec "$SCRIPT" --branch "$branch" --run-id "$run_id" --prompt-file "$PROMPT" \
      --agy-bin "$stub" --no-verify-tip --no-verify-reason test-stub-scores-own-output
  ) > "$case_dir/output" 2>&1
  rc=$?
  if [[ ! -s "$case_dir/tip" ]]; then
    cat "$case_dir/output" >&2
    fail "$signal worker did not create fixture"
    continue
  fi
  wt="$(cat "$case_dir/path")"
  tip="$(cat "$case_dir/tip")"
  assert_neq "$rc" 0 "$signal interrupted dispatch"
  assert_eq "$(cat "$wt/untracked" 2>/dev/null)" valuable "$signal kept untracked file"
  assert_eq "$(git -C "$SBX" rev-parse --verify "refs/heads/$branch" 2>/dev/null)" "$tip" "$signal kept branch tip"
  assert_contains "$(cat "$case_dir/output")" 'kept=1' "$signal reported retained worktree"
  record="$AUTOPILOT_ORPHAN_STATE_DIR/dispatch-aborts.jsonl"
  node - "$record" "$run_id" "$wt" "$branch" "$tip" "$signal" <<'CHECK'
const fs = require('node:fs');
const [file, run_id, worktree, branch, tip, signal] = process.argv.slice(2);
const rows = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) : [];
const matches = rows.filter(row => row.run_id === run_id);
const expected = { worktree, branch, tip, signal, reason: 'dispatch_interrupted' };
process.exitCode = Number(matches.length !== 1 || Object.entries(expected).some(([k,v]) => matches[0][k] !== v));
CHECK
  assert_eq "$?" 0 "$signal recorded retained worktree"
done
finalize_test
