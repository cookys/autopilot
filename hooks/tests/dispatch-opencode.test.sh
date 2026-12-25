# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-hetero --runner opencode integration test (v2.35.12).
#
# The opencode rail is grok-shaped: EDIT-ONLY directive prepended, prompt via
# STDIN, `opencode run --dir <wt> --pure -m <model> --format json`, wrapper commits, verdict
# from git artifacts. Only the binary is stubbed; the real dispatch-hetero.sh runs.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"
RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"
export DISPATCH_QUIET=1
ARGV_LOG="$TEST_TMP/argv.log"
STDIN_LOG="$TEST_TMP/stdin.log"
ENV_LOG="$TEST_TMP/env.log"
# Fake HOME + TMPDIR for the whole suite (same pattern as dispatch-hetero-opencode-seal.test.sh):
# the fake engines write their opencode.db exactly where the effective XDG_DATA_HOME points
# (falling back to the home data dir, like the real CLI), so nothing may ever reach the
# operator's real home, and the per-run data home (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK)
# must land under this TMPDIR, where the assertions can see it.
OC_HOME="$TEST_TMP/home"
OC_TMP="$TEST_TMP/tmp"
mkdir -p "$OC_HOME/.local/share/opencode" "$OC_TMP"
printf '%s\n' '{"opencode-go":{"type":"api","key":"FAKE-OC-API-KEY-NOT-REAL"}}' > "$OC_HOME/.local/share/opencode/auth.json"
export HOME="$OC_HOME"
export TMPDIR="$OC_TMP"
unset XDG_DATA_HOME

# Stub opencode: records argv + stdin, honors --dir, writes a file (committed path).
STUB_OK="$TEST_TMP/opencode-ok"
cat > "$STUB_OK" <<__EOF1
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo 1.19.2; exit 0; fi
printf '%s\n' "\$*" > "$ARGV_LOG"
cat > "$STDIN_LOG"
# The real opencode keeps its writable state (opencode.db + snapshot/) under
# \$XDG_DATA_HOME/opencode, falling back to the home data dir — simulate that, and log the
# effective locations (XDG_DATA_HOME must be the per-run data home, never the home data dir).
dbhome="\${XDG_DATA_HOME:-\$HOME/.local/share}/opencode"
mkdir -p "\$dbhome/snapshot"
printf 'db' > "\$dbhome/opencode.db"
printf 'x' > "\$dbhome/snapshot/s1"
printf 'XDG_DATA_HOME=%s\nHOME=%s\nDB_DIR=%s\n' "\${XDG_DATA_HOME:-UNSET}" "\${HOME:-UNSET}" "\$dbhome" > "$ENV_LOG"
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
[ -n "\$dir" ] || { echo "no --dir" >&2; exit 9; }
printf '%s\n' '{"type":"step_start","timestamp":1}'
printf '%s\n' '{"type":"tool_use","part":{"tool":"write","state":{"status":"completed"}}}'
echo opencode-edited > "\$dir/oc_out.txt"
printf '%s\n' '{"type":"step_finish","part":{"reason":"stop","tokens":{"total":100,"input":50,"output":20,"reasoning":10,"cache":{"write":0,"read":20}}}}'
__EOF1
chmod +x "$STUB_OK"

# Stub opencode: no edit, exit 0 (no_op).
STUB_NOOP="$TEST_TMP/opencode-noop"
cat > "$STUB_NOOP" <<'__EOF2'
#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo 1.19.2; exit 0; }
cat >/dev/null
printf '%s\n' '{"type":"text","part":{"text":"nothing to do"}}'
__EOF2
chmod +x "$STUB_NOOP"

# Stub opencode: exits non-zero. Writes its db first (a failed run still leaves its
# writable state behind — the rail must reap the per-run data home, not the home data dir).
STUB_FAIL="$TEST_TMP/opencode-fail"
cat > "$STUB_FAIL" <<'__EOF3'
#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo 1.19.2; exit 0; }
cat >/dev/null
dbhome="${XDG_DATA_HOME:-$HOME/.local/share}/opencode"
mkdir -p "$dbhome/snapshot"
printf 'db' > "$dbhome/opencode.db"
echo "provider error" >&2
exit 1
__EOF3
chmod +x "$STUB_FAIL"

# Stub opencode: writes its db, then hangs (timeout scenario: the watchdog kills it).
STUB_HANG="$TEST_TMP/opencode-hang"
cat > "$STUB_HANG" <<__EOFH
#!/usr/bin/env bash
[ "\$1" = "--version" ] && { echo 1.19.2; exit 0; }
cat >/dev/null
dbhome="\${XDG_DATA_HOME:-\$HOME/.local/share}/opencode"
mkdir -p "\$dbhome/snapshot"
printf 'db' > "\$dbhome/opencode.db"
sleep 60
__EOFH
chmod +x "$STUB_HANG"

# 1) committed path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-ok --prompt-file "$PROMPT" --opencode-bin "$STUB_OK" --context-window off 2>&1)"
RC=$?
assert_eq "0" "$RC" "opencode committed path exit 0"
assert_contains "$OUT" '"status": "committed"' "opencode committed status"
assert_contains "$OUT" '"runner": "opencode"' "opencode runner in final JSON"
assert_contains "$OUT" '"model": "opencode-go/muse-spark-1.3-contributor"' "model id passed through verbatim"
OUT_JSON="$(printf '%s\n' "$OUT" | grep '^{ "status"' | tail -1)"
assert_contains "$OUT_JSON" '"files_changed": 1' "one file committed by the wrapper"
# argv contract: run --dir <wt> --pure -m <model> --format json
ARGV="$(cat "$ARGV_LOG")"
assert_contains "$ARGV" 'run --dir ' "argv starts with run --dir"
assert_contains "$ARGV" ' --pure ' "argv carries --pure (no external plugins)"
assert_contains "$ARGV" ' -m opencode-go/muse-spark-1.3-contributor ' "argv carries -m <model>"
assert_contains "$ARGV" ' --format json' "argv carries --format json"
assert_not_contains "$ARGV" ' --variant' "no --effort given: no --variant is sent by default (never xhigh)"
# prompt via STDIN with the EDIT-ONLY directive prepended, task text intact
STDIN="$(cat "$STDIN_LOG")"
assert_contains "$STDIN" 'HARNESS DIRECTIVE' "STDIN prompt carries the EDIT-ONLY directive"
assert_contains "$STDIN" 'Do NOT
git commit' "directive forbids committing"
assert_contains "$STDIN" 'update repo file' "STDIN prompt carries the task text"
# the commit landed on the branch, HEAD of the caller repo untouched
assert_eq "base" "$(git -C "$SBX" log -1 --format=%s)" "caller HEAD untouched"
assert_eq "opencode-edited" "$(git -C "$SBX" show feat/oc-ok:oc_out.txt)" "edited file is on the dispatch branch"
RUN_ID="$(printf '%s' "$OUT_JSON" | sed -n 's/.*"run_id": "\([^"]*\)".*/\1/p')"
assert_file_exists "$RUNS_DIR/$RUN_ID.manifest.json" "opencode run manifest written"
assert_contains "$(cat "$RUNS_DIR/$RUN_ID.manifest.json")" '"runner": "opencode"' "manifest runner provenance"
assert_contains "$(cat "$RUNS_DIR/$RUN_ID.manifest.json")" '"log_format": "plain"' "manifest log_format plain (usage parsing is a follow-up)"

# 1b) effort → --variant: pass-through for provider-known tiers, max clamped to xhigh
for e in low medium high; do
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --effort "$e" --branch "feat/oc-eff-$e" --prompt-file "$PROMPT" --opencode-bin "$STUB_OK" --context-window off 2>&1)"
  assert_contains "$(cat "$ARGV_LOG")" " --variant $e " "--effort $e is forwarded as --variant $e"
done
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --effort max --branch feat/oc-eff-max --prompt-file "$PROMPT" --opencode-bin "$STUB_OK" --context-window off 2>&1)"
assert_contains "$(cat "$ARGV_LOG")" ' --variant xhigh ' "--effort max is clamped to --variant xhigh (provider has no max)"
assert_not_contains "$(cat "$ARGV_LOG")" ' --variant max ' "max never reaches opencode (it would fall through to the provider default silently)"

# 1b') --effort default: opencode-go models with no effort tier (beam-free, longcat-2.0) take no
# --variant; the request then carries no reasoning_effort at all
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --effort default --branch feat/oc-eff-default --prompt-file "$PROMPT" --opencode-bin "$STUB_OK" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "committed"' "opencode --effort default is accepted (not precondition_failed)"
assert_not_contains "$(cat "$ARGV_LOG")" '--variant' "opencode --effort default sends no --variant"
assert_contains "$(cat "$ARGV_LOG")" ' -m opencode-go/muse-spark-1.3-contributor ' "opencode --effort default still carries -m <model>"

# 1c) opencode 2.x: --dir/--pure/--variant are gone; the plan is `run --standalone -m model#variant
# --format json` with the worktree as cwd (lib/opencode-containment.js `plan --profile implement`)
STUB_V2="$TEST_TMP/opencode-v2"
cat > "$STUB_V2" <<__EOFV2
#!/usr/bin/env bash
if [ "\$1" = "--version" ]; then echo v2.0.32; exit 0; fi
# v2 credentials live in opencode.db under the effective XDG_DATA_HOME; the plan stages
# them through export (real env) -> import (staged env), like the real CLI.
if [ "\$1" = "auth" ] && [ "\$2" = "export" ]; then printf '{"credential":"FAKE-V2-CRED-NOT-REAL"}'; exit 0; fi
if [ "\$1" = "auth" ] && [ "\$2" = "import" ]; then
  mkdir -p "\${XDG_DATA_HOME}/opencode"
  cp "\$4" "\${XDG_DATA_HOME}/opencode/imported.json"
  exit 0
fi
printf '%s\n' "\$*" > "$ARGV_LOG"
pwd > "$ARGV_LOG.cwd"
cat > "$STDIN_LOG"
dbhome="\${XDG_DATA_HOME:-\$HOME/.local/share}/opencode"
mkdir -p "\$dbhome/snapshot"
printf 'db' > "\$dbhome/opencode.db"
printf 'x' > "\$dbhome/snapshot/s1"
printf 'XDG_DATA_HOME=%s\nHOME=%s\nDB_DIR=%s\n' "\${XDG_DATA_HOME:-UNSET}" "\${HOME:-UNSET}" "\$dbhome" > "$ENV_LOG"
echo opencode-v2-edited > oc_v2_out.txt
printf '%s\n' '{"type":"step_start","timestamp":1}'
__EOFV2
chmod +x "$STUB_V2"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --effort max --branch feat/oc-v2 --prompt-file "$PROMPT" --opencode-bin "$STUB_V2" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "committed"' "opencode v2 committed path"
assert_eq "run --standalone -m opencode-go/muse-spark-1.3-contributor#xhigh --format json" "$(cat "$ARGV_LOG")" "opencode v2 argv: --standalone, model#variant (max->xhigh), no --dir/--pure/--variant"
assert_contains "$(cat "$ARGV_LOG.cwd")" "feat-oc-v2" "opencode v2 runs with the worktree as cwd"
assert_contains "$(cat "$STDIN_LOG")" 'HARNESS DIRECTIVE' "opencode v2 prompt still travels on stdin"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --effort default --branch feat/oc-v2-default --prompt-file "$PROMPT" --opencode-bin "$STUB_V2" --context-window off 2>&1)"
assert_eq "run --standalone -m opencode-go/muse-spark-1.3-contributor --format json" "$(cat "$ARGV_LOG")" "opencode v2 --effort default: bare model id, no #variant"
STUB_V9="$TEST_TMP/opencode-v9"
printf '#!/usr/bin/env bash\n[ "$1" = "--version" ] && { echo 9.0.1; exit 0; }\nexit 0\n' > "$STUB_V9"; chmod +x "$STUB_V9"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/x --branch feat/oc-v9 --prompt-file "$PROMPT" --opencode-bin "$STUB_V9" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "precondition_failed"' "opencode unknown major fails closed before spend"
assert_contains "$OUT" 'unsupported opencode version' "opencode unknown major names the version"

# 2) no_op path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-noop --prompt-file "$PROMPT" --opencode-bin "$STUB_NOOP" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "no_op"' "no edit → no_op"
assert_contains "$OUT" '"runner": "opencode"' "no_op keeps runner provenance"

# 3) failure path
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-fail --prompt-file "$PROMPT" --opencode-bin "$STUB_FAIL" --context-window off 2>&1)"
RC=$?
# same classification every rail gives a nonzero exit with no commit: question_suspected
assert_contains "$OUT" '"status": "question_suspected"' "nonzero exit + no edit → question_suspected (worktree kept)"
assert_not_contains "$OUT" '"status": "committed"' "failure path is not committed"
[ "$RC" -ne 0 ] && assert_eq ok ok "failure path exits nonzero" || fail "failure path exited 0"

# 4) preconditions: missing binary; auto never selects opencode; --model required
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/x --branch feat/oc-nobin --prompt-file "$PROMPT" --opencode-bin "$TEST_TMP/does-not-exist" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "precondition_failed"' "missing opencode binary fails closed"
assert_contains "$OUT" 'opencode binary not found' "missing binary names the fix"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner auto --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-auto --prompt-file "$PROMPT" --agy-bin "$TEST_TMP/does-not-exist" --context-window off 2>&1)"
assert_not_contains "$OUT" '"runner": "opencode"' "auto never routes a provider/model id to opencode"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner bogus --model x --branch feat/oc-enum --prompt-file "$PROMPT" 2>&1)"
assert_contains "$OUT" 'pi|cursor|opencode' "runner enum error names opencode"

# 5) Per-run data home (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK): the fake engines write
# opencode.db + snapshot/ exactly where the effective XDG_DATA_HOME points (falling back to
# the home data dir, like the real CLI). The plan must stage a per-run data home under the
# temp root (mktemp -t -> this suite's TMPDIR) and reap it on complete / engine failure /
# timeout; HOME is not overridden and the home data dir must never receive a db.
oc_plan_residue() { find "$OC_TMP" -maxdepth 1 -name 'dispatch-hetero-opencode-plan-*' -print 2>/dev/null; }
oc_home_db_gone() { [ ! -e "$OC_HOME/.local/share/opencode/opencode.db" ] && [ ! -e "$OC_HOME/.local/share/opencode/snapshot" ]; }

# 5a) complete: the db lands in the per-run data home, the home data dir stays clean
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-data-ok --prompt-file "$PROMPT" --opencode-bin "$STUB_OK" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "committed"' "data home: complete path still commits"
assert_contains "$(cat "$ENV_LOG")" "XDG_DATA_HOME=$OC_TMP/dispatch-hetero-opencode-plan-" "data home: XDG_DATA_HOME is under the temp root"
assert_contains "$(cat "$ENV_LOG")" "HOME=$OC_HOME" "data home: HOME unchanged"
assert_contains "$(cat "$ENV_LOG")" "DB_DIR=$OC_TMP/dispatch-hetero-opencode-plan-" "data home: the engine's db landed in the per-run data home"
oc_home_db_gone && assert_eq ok ok "data home: no opencode.db in the home data dir" || fail "opencode.db leaked into the home data dir"
assert_eq "0" "$(oc_plan_residue | wc -l | tr -d ' ')" "data home: no plan/data dir left after a complete run"

# 5b) engine failure: the data home is reaped as well
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-data-fail --prompt-file "$PROMPT" --opencode-bin "$STUB_FAIL" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "question_suspected"' "data home: failure path still classifies question_suspected"
oc_home_db_gone && assert_eq ok ok "data home (fail): no opencode.db in the home data dir" || fail "opencode.db leaked into the home data dir (failure path)"
assert_eq "0" "$(oc_plan_residue | wc -l | tr -d ' ')" "data home: no plan/data dir left after an engine failure"

# 5c) timeout: the watchdog kill still leaves no data home behind
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-data-to --prompt-file "$PROMPT" --opencode-bin "$STUB_HANG" --context-window off --timeout 3s 2>&1)"
assert_contains "$OUT" '"timed_out": true' "data home: the run is classified as a timeout"
oc_home_db_gone && assert_eq ok ok "data home (timeout): no opencode.db in the home data dir" || fail "opencode.db leaked into the home data dir (timeout path)"
assert_eq "0" "$(oc_plan_residue | wc -l | tr -d ' ')" "data home: no plan/data dir left after a timeout"

# 5d) v2: the same isolation (the export/import stages into the data home, db never in the home)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-data-v2 --prompt-file "$PROMPT" --opencode-bin "$STUB_V2" --context-window off 2>&1)"
assert_contains "$OUT" '"status": "committed"' "data home (v2): complete path still commits"
assert_contains "$(cat "$ENV_LOG")" "XDG_DATA_HOME=$OC_TMP/dispatch-hetero-opencode-plan-" "data home (v2): XDG_DATA_HOME is under the temp root"
oc_home_db_gone && assert_eq ok ok "data home (v2): no opencode.db in the home data dir" || fail "opencode.db leaked into the home data dir (v2)"
assert_eq "0" "$(oc_plan_residue | wc -l | tr -d ' ')" "data home (v2): no plan/data dir left"

finalize_test
