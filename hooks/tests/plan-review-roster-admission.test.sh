# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# Plan-review roster admission: BL-0108 (stop instead of the silent single-family fallback)
# and BL-0145 (auto-fill seat fallbacks from the topology before the manifest is sealed).
#
# RED/GREEN record (lane a2, 2026-10-14):
#   BL-0108 base: `resolve-review-loop.sh` on a topology without plan_review_panel exits 0,
#     plan_review_resolved_from=native-fallback, opus/high@claude-native, and the only trace is a
#     capability_warnings line; `--field plan_reviewer_engine` prints opus with exit 0.
#   BL-0145 base: a required seat with fallbacks [] whose first attempt returns quota ends the
#     panel as required_seat_transport_exhausted (no substitution is possible).
# Negative controls are asserted below: removing the stop or the fill turns these red.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: seam suites with Chinese-family fixture seats
# Hosts without unprivileged user namespaces cannot run the bwrap Claude-home-deny probe, and
# every seat transport here is fully sequenced, so the gate is exempted (as in agy-pool-defaults.test.sh).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
. "$(dirname "$0")/lib.sh"

RESOLVER="$REPO_ROOT/scripts/resolve-review-loop.sh"
unset REVIEW_LOOP_CONFIG_OVERRIDE ENGINE_CAPABILITY_FILE AUTOPILOT_QUALIFICATION_OVERRIDE ENGINE_CAPABILITY_DIR

# ---------------------------------------------------------------- BL-0108
CFG="$TEST_TMP/review-loop.md"
printf -- '- plan_review: auto\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: auto\n- implementer_engine: gpt-5.3-codex-spark\n- implementer_effort: high\n' > "$CFG"

STALE_TOPO="$TEST_TMP/stale-topology.json"
cat > "$STALE_TOPO" <<'JSON'
{"schema_version":1,
 "reviewer_ladder":[
  {"engine":"gpt-fixture","effort":"max","runner":"codex","family":"openai","endpoint":""},
  {"engine":"minimax-fixture","effort":"high","runner":"cc-shim","family":"minimax","endpoint":""}],
 "consult_ladder":[
  {"engine":"grok-fixture","effort":"xhigh","runner":"grok","family":"xai","endpoint":""},
  {"engine":"gpt-fixture-b","effort":"high","runner":"codex","family":"openai","endpoint":""}]}
JSON

run_resolver() {
  # A config that is a full copy of the shipped template (seat fields outside any override block) is the
  # roster itself in these round trips: hand it to the resolver as the roster, the way production reads it.
  local roster=""
  if [ -n "${CFG_USE:-}" ] && grep -q '^- reviewer_engine:' "$CFG_USE" 2>/dev/null; then roster="$CFG_USE"; fi
  env ${roster:+"REVIEW_LOOP_ROSTER_TEMPLATE=$roster"} AUTOPILOT_TOPOLOGY_FILE="$1" REVIEW_LOOP_CONFIG_OVERRIDE="${CFG_USE:-$CFG}" bash "$RESOLVER" "${@:2}" \
    >"$TEST_TMP/r.out" 2>"$TEST_TMP/r.err"
  R_EXIT=$?; R_OUT="$(cat "$TEST_TMP/r.out")"; R_ERR="$(cat "$TEST_TMP/r.err")"
}

# data-only surfaces stay exit 0 on the same stale topology (hooks read these every session)
run_resolver "$STALE_TOPO"
assert_eq "$R_EXIT" "0" "whole-JSON output on a stale topology stays exit 0"
assert_contains "$R_OUT" '"plan_review_resolved_from": "native-fallback"' "whole JSON still reports native-fallback"
run_resolver "$STALE_TOPO" --field reviewer_engine
assert_eq "$R_EXIT" "0" "a non-plan field on a stale topology stays exit 0"
run_resolver "$STALE_TOPO" --field plan_review_max_generations
assert_eq "$R_EXIT" "0" "a plan-review numeric knob (not a roster field) stays exit 0"

# NEGATIVE CONTROL: the default stop. Base behavior was exit 0 + opus; setting the stop back to
# pass-through turns these red.
run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "stale topology + --field plan_reviewer_engine stops with exit 4 by default"
assert_eq "$R_OUT" "opus" "the stop still prints the field (the value the silent fallback would use)"
for f in plan_review plan_review_resolved_from plan_reviewer_runner plan_deep_reviewer_engine plan_review_same_family_as_depth0; do
  run_resolver "$STALE_TOPO" --field "$f"
  assert_eq "$R_EXIT" "4" "--field $f stops with exit 4"
done
assert_contains "$R_ERR" "gpt-fixture/max@codex [openai]" "stop lists the qualified seats"
assert_contains "$R_ERR" "grok-fixture/xhigh@grok [xai]" "stop lists a second-family seat"
assert_contains "$R_ERR" "recommended: gpt-fixture/max@codex + minimax-fixture/high@cc-shim" \
  "recommendation takes two DISTINCT families (the second openai seat is skipped)"
assert_contains "$R_ERR" "plan_reviewer_engine=gpt-fixture" "stop prints the config values to write"
assert_contains "$R_ERR" "no plan_review_panel key" "stop names the stale-topology cause"

# Round trips on a COPY OF THE FULL SHIPPED TEMPLATE (it carries the keys already, which is where
# an appended duplicate is silently ignored: read_field takes the first match). Each printed
# command must take the same query from exit 4 to exit 0 with no exit 3 on the way.
TEMPLATE="$REPO_ROOT/project-config-template/review-loop-config.md"
run_printed() {  # run_printed <stderr-marker> <config> ; applies the printed command to <config>
  local line cmd
  line="$(printf '%s\n' "$R_ERR" | grep -F "$1" | head -1)"
  cmd="${line#*: }"
  ${PSH:-bash} -c "$cmd"
}

# accept the single-family fallback
ACC="$TEST_TMP/accept.md"; cp "$TEMPLATE" "$ACC"
CFG_USE="$ACC" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "template copy on a stale topology stops"
run_printed "accept the single-family" "$ACC"
CFG_USE="$ACC" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "0" "the printed accept command reaches exit 0 even though the template already has the key"
assert_eq "$R_OUT" "opus" "accepted fallback resolves to opus"
assert_eq "$(grep -cE '^- plan_review_allow_native_fallback' "$ACC")" "1" "exactly one key line after appending"
# the key already present as off (first match wins in read_field): the command must REPLACE, not append
ACC2="$TEST_TMP/accept2.md"
{ printf -- '- plan_review_allow_native_fallback: off\n'; cat "$TEMPLATE"; } > "$ACC2"
CFG_USE="$ACC2" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "an explicit off keeps the stop"
run_printed "accept the single-family" "$ACC2"
CFG_USE="$ACC2" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "0" "the printed command replaces an existing off line (appending would never be read)"
assert_eq "$(grep -cE '^- plan_review_allow_native_fallback' "$ACC2")" "1" "replaced in place, no duplicate"

# write the recommended seats
WR="$TEST_TMP/written.md"; cp "$TEMPLATE" "$WR"
CFG_USE="$WR" run_resolver "$STALE_TOPO" --field plan_review_resolved_from
assert_contains "$R_ERR" "plan_deep_reviewer_runner=cc-shim" "stop prints the deep seat values"
run_printed "write the recommendation" "$WR"
CFG_USE="$WR" run_resolver "$STALE_TOPO" --field plan_review_resolved_from
assert_eq "$R_EXIT" "0" "the printed seat command reaches exit 0 on the full template"
assert_eq "$R_OUT" "config-explicit" "the written seats resolve as config-explicit"
CFG_USE="$WR" run_resolver "$STALE_TOPO"
assert_eq "$R_EXIT" "0" "whole resolve after writing the seats has no exit 3"

# shell-neutral printed command: one node -e one-liner, no dollar/bang/bracket for a shell to expand.
# Run under bash and zsh (zsh parses a dollar-name-bracket as an array subscript and failed the old
# for-loop with rc=1 and no file change); each must take the query from exit 4 to exit 0.
PC="$TEST_TMP/printed-src.md"; cp "$TEMPLATE" "$PC"
CFG_USE="$PC" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
for MARK in "accept the single-family" "write the recommendation"; do
  PLINE="$(printf '%s\n' "$R_ERR" | grep -F "$MARK" | head -1)"; PCMD="${PLINE#*: }"
  assert_contains "$PCMD" "node -e '" "$MARK: printed as a node one-liner"
  case "$PCMD" in *'$'*|*'!'*|*'['*) fail "$MARK: printed command contains a shell-special char" ;; *) echo "PASS: $MARK printed command has no dollar, bang or bracket" ;; esac
done
if command -v zsh >/dev/null 2>&1; then SHELLS="bash zsh"; else SHELLS="bash"; echo "SKIP: zsh not installed, printed-command zsh runs skipped"; fi
for PSH in $SHELLS; do
  case "$PSH" in zsh) PSH="zsh -f" ;; esac
  Z="$TEST_TMP/shell-$$-${PSH// /_}.md"; cp "$TEMPLATE" "$Z"
  CFG_USE="$Z" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  run_printed "write the recommendation" "$Z"
  CFG_USE="$Z" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  assert_eq "$R_EXIT" "0" "[$PSH] printed seat command reaches exit 0"
  Z2="$TEST_TMP/shell2-$$-${PSH// /_}.md"; { printf -- '- PLAN_REVIEW_ALLOW_NATIVE_FALLBACK: off\n- plan_review_allow_native_fallback: off\n'; cat "$TEMPLATE"; } > "$Z2"
  CFG_USE="$Z2" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  run_printed "accept the single-family" "$Z2"
  CFG_USE="$Z2" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  assert_eq "$R_EXIT" "0" "[$PSH] printed accept command reaches exit 0 (case-insensitive, every duplicate replaced)"
  assert_eq "$(grep -ciE '^- plan_review_allow_native_fallback: on' "$Z2")" "2" "[$PSH] both off lines became on"
  # missing config: directory and file are created
  Z3="$TEST_TMP/newdir-$$-${PSH// /_}/sub/review-loop-config.md"
  Z4="$TEST_TMP/shell4-$$-${PSH// /_}.md"; cp "$TEMPLATE" "$Z4"
  CFG_USE="$Z4" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  PLINE="$(printf '%s\n' "$R_ERR" | grep -F "accept the single-family" | head -1)"
  PCMD="${PLINE#*: }"
  ${PSH} -c "${PCMD//$Z4/$Z3}" 2>/dev/null
  assert_eq "$(cat "$Z3" 2>/dev/null)" "- plan_review_allow_native_fallback: on" "[$PSH] missing config file and directory are created"
done
unset PSH
# NEGATIVE CONTROL: the previous bash for-loop + GNU sed command must be red under zsh.
if command -v zsh >/dev/null 2>&1; then
  OLD="$TEST_TMP/old-sed.md"; cp "$TEMPLATE" "$OLD"
  cat > "$TEST_TMP/old-cmd.sh" <<'OLDEOF'
for kv in 'plan_review_allow_native_fallback=on'; do k=${kv%%=*}; v=${kv#*=}; if grep -qiE "^[[:space:]]*-?[[:space:]]*$k[[:space:]]*:" OLDFILE; then sed -i -E "s#^([[:space:]]*-?[[:space:]]*$k[[:space:]]*:).*#\\1 $v#I" OLDFILE; else printf -- '- %s: %s\n' "$k" "$v" >> OLDFILE; fi; done
OLDEOF
  OLDCMD="$(sed "s#OLDFILE#'$OLD'#g" "$TEST_TMP/old-cmd.sh")"
  zsh -f -c "$OLDCMD" >/dev/null 2>&1
  CFG_USE="$OLD" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
  assert_eq "$R_EXIT" "4" "negative control: the old sed command under zsh leaves the stop in place (red)"
fi

# hostile config paths: a single quote and a space in the path. The printed commands must quote them
# (POSIX close-escape-reopen) and run under bash, zsh and dash, then the query returns exit 0.
QDIR="$TEST_TMP/it's a dir"; mkdir -p "$QDIR"
SDIR="$TEST_TMP/spaced dir"; mkdir -p "$SDIR"
PATHSHELLS="bash"
command -v zsh >/dev/null 2>&1 && PATHSHELLS="$PATHSHELLS zsh" || echo "SKIP: zsh not installed, hostile-path zsh runs skipped"
command -v dash >/dev/null 2>&1 && PATHSHELLS="$PATHSHELLS dash" || echo "SKIP: dash not installed, hostile-path sh runs skipped"
for D in "$QDIR" "$SDIR"; do
  for PSH in $PATHSHELLS; do
    HC="$D/cfg-$PSH.md"; cp "$TEMPLATE" "$HC"
    for MARK in "accept the single-family" "write the recommendation"; do
      cp "$TEMPLATE" "$HC"
      CFG_USE="$HC" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
      assert_eq "$R_EXIT" "4" "[$PSH] hostile path ($(basename "$D")): stop before the printed command"
      PSH_RUN="$PSH"; [ "$PSH" = zsh ] && PSH_RUN="zsh -f"
      PSH="$PSH_RUN" run_printed "$MARK" "$HC"
      CFG_USE="$HC" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
      assert_eq "$R_EXIT" "0" "[$PSH] hostile path ($(basename "$D")) '$MARK' command reaches exit 0"
    done
  done
done
unset PSH
# NEGATIVE CONTROL: with the quote escaping removed, the single-quote path must go red.
NC="$TEST_TMP/nc"; mkdir -p "$NC"; cp -r "$REPO_ROOT/scripts" "$NC/scripts"
sed -i 's#replace(/\\x27/g, Q + "\\\\" + Q + Q)#replace(/ZZZ/g, "")#' "$NC/scripts/resolve-review-loop.sh"
if grep -q 'ZZZ' "$NC/scripts/resolve-review-loop.sh"; then
  NCC="$QDIR/nc.md"; cp "$TEMPLATE" "$NCC"
  REVIEW_LOOP_ROSTER_TEMPLATE="$NCC" AUTOPILOT_TOPOLOGY_FILE="$STALE_TOPO" REVIEW_LOOP_CONFIG_OVERRIDE="$NCC" bash "$NC/scripts/resolve-review-loop.sh" --field plan_reviewer_engine >/dev/null 2>"$TEST_TMP/nc.err"
  NCL="$(grep -F 'accept the single-family' "$TEST_TMP/nc.err" | head -1)"
  bash -c "${NCL#*: }" >/dev/null 2>&1
  REVIEW_LOOP_ROSTER_TEMPLATE="$NCC" AUTOPILOT_TOPOLOGY_FILE="$STALE_TOPO" REVIEW_LOOP_CONFIG_OVERRIDE="$NCC" bash "$NC/scripts/resolve-review-loop.sh" --field plan_reviewer_engine >/dev/null 2>&1
  assert_eq "$?" "4" "negative control: without the escaping the quoted-path command breaks and the stop stays"
else
  fail "negative control sed did not apply"
fi

# implementer runner filter: implementer on grok, topology offers only grok => nothing recommended
IMPL="$TEST_TMP/impl.md"
printf -- '- plan_review: auto\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: grok\n- implementer_engine: grok-fixture\n- implementer_effort: high\n- allow_same_runner_dual_seat: off\n' > "$IMPL"
GROK_TOPO="$TEST_TMP/grok-topology.json"
printf '%s' '{"schema_version":1,"consult_ladder":[{"engine":"grok-fixture","effort":"high","runner":"grok","family":"xai","endpoint":""}]}' > "$GROK_TOPO"
CFG_USE="$IMPL" run_resolver "$GROK_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "implementer-runner-only topology still stops"
assert_not_contains "$R_ERR" "grok-fixture/high@grok" "the menu never offers a seat on the implementer runner"
assert_contains "$R_ERR" "none found" "and says no usable seat exists"
# control: with the dual seat explicitly allowed, the implementer-runner seat IS offered
IMPL_ON="$TEST_TMP/impl-on.md"
printf -- '- plan_review: auto\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: grok\n- implementer_engine: grok-fixture\n- implementer_effort: high\n- allow_same_runner_dual_seat: on\n' > "$IMPL_ON"
CFG_USE="$IMPL_ON" run_resolver "$GROK_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "dual seat on: the stop still fires on a panel-less topology"
assert_contains "$R_ERR" "grok-fixture/high@grok" "dual seat on: the implementer-runner seat IS offered in the menu"
# a mixed topology recommends the non-implementer seat only, and the round trip has no exit 3
MIX_TOPO="$TEST_TMP/mix-topology.json"
printf '%s' '{"schema_version":1,"consult_ladder":[{"engine":"grok-fixture","effort":"high","runner":"grok","family":"xai","endpoint":""},{"engine":"gpt-fixture","effort":"max","runner":"codex","family":"openai","endpoint":""}]}' > "$MIX_TOPO"
CFG_USE="$IMPL" run_resolver "$MIX_TOPO" --field plan_reviewer_engine
assert_not_contains "$R_ERR" "grok-fixture/high@grok" "mixed topology: grok seat filtered out"
run_printed "write the recommendation" "$IMPL"
# End to end: only the printed command runs, nothing is added by hand. It must write the override declaration
# for its group (a repo file may hold seat fields only inside a dated override), so the next resolve is not exit 3.
assert_contains "$R_ERR" "override=plan_reviewer" "mixed topology: the printed command carries the plan_reviewer override declaration"
CFG_USE="$IMPL" run_resolver "$MIX_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "0" "mixed topology round trip: no exit 3 after running only the printed command"
assert_eq "$(grep -cE '^- override: plan_reviewer \| until [0-9]{4}-[0-9]{2}-[0-9]{2} \| ' "$IMPL")" "1" "exactly one plan_reviewer override declaration written"
assert_eq "$(grep -cE '^- override: implementer ' "$IMPL")" "1" "the existing implementer override is left alone"
# running the printed command again is idempotent (declaration replaced, not duplicated)
run_printed "write the recommendation" "$IMPL"
assert_eq "$(grep -cE '^- override: plan_reviewer ' "$IMPL")" "1" "second run: still one declaration"

# two seats on a repo stub (not a template copy): both groups get a declaration and the whole resolve has no exit 3
TWO="$TEST_TMP/two-seats.md"; printf -- '- plan_review: auto\n- loop_max_rounds: 5\n' > "$TWO"
CFG_USE="$TWO" run_resolver "$STALE_TOPO" --field plan_reviewer_engine
assert_eq "$R_EXIT" "4" "repo stub on a stale topology stops"
run_printed "write the recommendation" "$TWO"
CFG_USE="$TWO" run_resolver "$STALE_TOPO"
assert_eq "$R_EXIT" "0" "two-seat printed command: whole resolve exits 0 (no exit 3)"
assert_eq "$(grep -cE '^- override: plan_(deep_)?reviewer ' "$TWO")" "2" "one declaration per written group"
assert_contains "$R_OUT" '"plan_review_resolved_from": "config-explicit"' "the written seats resolve as config-explicit"

# no topology at all: still a stop, with the opt-out named
run_resolver "$TEST_TMP/none.json" --field plan_reviewer_runner
assert_eq "$R_EXIT" "4" "absent topology + a plan roster field stops with exit 4"
assert_contains "$R_ERR" "plan_review: off" "no seats: the stop names the explicit opt-out"

# negative control: a topology that DOES carry a panel passes the same flag
GOOD_TOPO="$TEST_TMP/good-topology.json"
cat > "$GOOD_TOPO" <<'JSON'
{"schema_version":1,
 "plan_review_panel":[
  {"engine":"gpt-fixture","effort":"max","runner":"codex","family":"openai","endpoint":""},
  {"engine":"grok-fixture","effort":"xhigh","runner":"grok","family":"xai","endpoint":""}],
 "reviewer_ladder":[],"consult_ladder":[]}
JSON
run_resolver "$GOOD_TOPO" --field plan_review_resolved_from
assert_eq "$R_EXIT" "0" "a topology with plan_review_panel is not stopped"
assert_eq "$R_OUT" "topology" "resolved from topology"

# ---------------------------------------------------------------- BL-0145
PR="$REPO_ROOT/scripts/dispatch-plan-review.js"
PR_REPO="$TEST_TMP/pr-repo"
mkdir -p "$PR_REPO"
git -C "$PR_REPO" init -q
printf '%s\n' '# Plan' 'Slice.' > "$PR_REPO/plan.md"
printf '%s\n' '# Rubric' '- R1: readiness' > "$PR_REPO/rubric.md"
READY="$TEST_TMP/ready.json"; printf '{"verdict":"READY","findings":[]}' > "$READY"
EMPTY="$TEST_TMP/empty.raw"; : > "$EMPTY"
STATE="$TEST_TMP/pr-state"

jf() {
  node -e '
const doc = JSON.parse(process.argv[1]);
const v = process.argv[2].split(".").reduce((a, k) => (a == null ? a : a[k]), doc);
process.stdout.write(v == null ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));
' "$1" "$2" 2>/dev/null
}

# One required seat with fallbacks [] (the hand-written shape the backlog item describes).
mk_manifest() {
  node - "$1" "$2" <<'NODE'
const fs = require('fs');
const [out, logical] = process.argv.slice(2);
fs.writeFileSync(out, JSON.stringify({
  schema_version: 1, artifact_type: 'plan_review_manifest', logical_plan_id: logical,
  minimum_distinct_families: 1, max_attempts_per_seat: 2,
  seats: [{ id: 'architect', runner: 'codex', model: 'gpt-fixture', effort: 'high',
    endpoint: 'default', role: 'architecture', family: 'openai', readiness_status: 'ready',
    qualification_status: 'qualified', required: true, excluded_families: [], fallbacks: [] }],
}, null, 2) + '\n');
NODE
}

# topology with one same-family candidate (openai) and one different-family candidate (xai)
TOPO_OK="$TEST_TMP/pr-topo-ok.json"
cat > "$TOPO_OK" <<'JSON'
{"plan_review_panel":[{"engine":"gpt-other","effort":"high","runner":"codex","family":"openai","endpoint":""}],
 "reviewer_ladder":[],
 "consult_ladder":[{"engine":"grok-fixture","effort":"high","runner":"grok","family":"xai","endpoint":""}]}
JSON
# topology whose ONLY candidate shares the primary's family
TOPO_SAME="$TEST_TMP/pr-topo-same.json"
cat > "$TOPO_SAME" <<'JSON'
{"plan_review_panel":[{"engine":"gpt-other","effort":"high","runner":"codex","family":"openai","endpoint":""}],
 "reviewer_ladder":[],"consult_ladder":[]}
JSON

SEQ="$(node -e '
const [e, r] = process.argv.slice(1);
process.stdout.write(JSON.stringify({
  architect: [{ file: e, classification: "quota" }],
  "auto-fb-architect-1": [{ file: r, classification: "success" }],
}));' "$EMPTY" "$READY")"

run_pr() {  # run_pr <ticket> <manifest> <topology> [extra args]
  local ticket="$1" manifest="$2" topo="$3"
  shift 3
  AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_TOPOLOGY_FILE="$topo" \
  REVIEW_LOOP_CONFIG_OVERRIDE="${PR_CFG:-$CFG}" \
  AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ" \
    node "$PR" --repo-root "$PR_REPO" --plan-file "$PR_REPO/plan.md" --rubric-file "$PR_REPO/rubric.md" \
      --ticket "$ticket" --session-id "s-$ticket" --generation 1 --manifest-file "$manifest" \
      --state-dir "$STATE" --allow-unregistered "$@" >"$TEST_TMP/pr.out" 2>"$TEST_TMP/pr.err"
  PR_EXIT=$?; PR_OUT="$(cat "$TEST_TMP/pr.out")"; PR_ERR="$(cat "$TEST_TMP/pr.err")"
}

# negative control 1: no fill (opt-out) => the quota seat cannot be replaced (the base behavior)
M1="$TEST_TMP/pr-m1.json"; mk_manifest "$M1" prr-nofill
run_pr nofill "$M1" "$TOPO_OK" --no-topology-fallbacks
assert_neq "$PR_EXIT" "0" "opt-out: a required seat out of quota with no fallback fails the panel"
assert_contains "$PR_OUT" "required_seat_transport_exhausted" "opt-out: the panel reason is required_seat_transport_exhausted"
assert_contains "$PR_ERR" "required seat has no fallback" "opt-out: the empty required seat is warned about"

# the fix: topology fills the fallback, the quota seat is substituted
M2="$TEST_TMP/pr-m2.json"; mk_manifest "$M2" prr-fill
run_pr fill "$M2" "$TOPO_OK"
assert_eq "$PR_EXIT" "0" "topology fill: the panel completes after the quota attempt"
assert_eq "$(jf "$PR_OUT" verdict)" "READY" "topology fill: the substitute's verdict is used"
assert_contains "$PR_OUT" "retry_substitution" "topology fill: substitution.reason is retry_substitution"
assert_contains "$PR_OUT" "auto-fb-architect-1" "topology fill: the substitute is the auto-filled seat"
assert_contains "$PR_ERR" "family xai" "topology fill: the xai candidate was chosen, not the openai one"
assert_not_contains "$PR_ERR" "required seat has no fallback" "topology fill: no warning when a fallback exists"
SEALED="$(grep -rl "auto-fb-architect-1" "$STATE" --include=manifest.json | head -1)"
assert_contains "$(cat "$SEALED")" "auto-fb-architect-1" "the filled manifest is the sealed copy (fill happens before the seal)"

# negative control 2: the only candidate shares the primary's family => must NOT be added
M3="$TEST_TMP/pr-m3.json"; mk_manifest "$M3" prr-same
run_pr same "$M3" "$TOPO_SAME"
assert_neq "$PR_EXIT" "0" "same-family-only topology: nothing is substituted"
assert_not_contains "$PR_ERR" "added auto-fb" "same-family-only topology: no fallback is added"
assert_contains "$PR_ERR" "required seat has no fallback" "same-family-only topology: the required seat still warns"

# negative control 3: a candidate on the implementer's own runner is never added (same rule the
# resolver applies to config-declared seats)
IMPL_CFG="$TEST_TMP/impl-grok.md"
printf -- '- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: grok\n- implementer_engine: grok-fixture\n- implementer_effort: high\n- allow_same_runner_dual_seat: off\n' > "$IMPL_CFG"
M4="$TEST_TMP/pr-m4.json"; mk_manifest "$M4" prr-implrunner
PR_CFG="$IMPL_CFG" run_pr implrunner "$M4" "$TOPO_OK"
assert_not_contains "$PR_ERR" "added auto-fb" "implementer-runner candidate (grok) is not added as a fallback"

# the sealed copy survives a topology change: the second call must not report manifest drift
run_pr fill "$M2" "$TOPO_SAME"
assert_not_contains "$PR_ERR" "drifted" "a topology change after the seal is not manifest drift"

# an edited manifest FILE is still drift (identity check unchanged by the fill)
node -e 'const f=process.argv[1];const m=JSON.parse(require("fs").readFileSync(f));m.seats[0].model="gpt-edited";require("fs").writeFileSync(f,JSON.stringify(m,null,2)+"\n")' "$M2"
run_pr fill "$M2" "$TOPO_OK"
assert_contains "$PR_ERR" "drifted" "editing the manifest file after the seal is still refused"

# ---------------------------------------------------------------- codex unavailable (BL-0145 follow-up)
# The primary seat is codex and codex is not installed anywhere (the real dispatch-author.sh answers
# "codex binary not found" as a precondition). That used to break the attempt loop: a precondition does
# not heal on the same pipe, and the fallback was never tried. A missing runner binary is the SEAT being
# unavailable, so the topology fallback (another family, never the implementer's runner) takes over.
NOCODEX="$TEST_TMP/nocodex"
mkdir -p "$NOCODEX/bin" "$NOCODEX/home"
ln -s "$(command -v node)" "$NOCODEX/bin/node"
ln -s "$(command -v git)" "$NOCODEX/bin/git"
TOPO_MIX="$TEST_TMP/pr-topo-mix.json"
cat > "$TOPO_MIX" <<'JSON'
{"plan_review_panel":[{"engine":"gpt-other","effort":"high","runner":"codex","family":"openai","endpoint":""}],
 "reviewer_ladder":[
  {"engine":"grok-fixture","effort":"high","runner":"grok","family":"xai","endpoint":""},
  {"engine":"GLM-5.3","effort":"high","runner":"cc-shim","family":"zhipu","endpoint":"glm"},
  {"engine":"MiniMax-M3.1-Flash","effort":"high","runner":"cc-shim","family":"minimax","endpoint":"minimax"}],
 "consult_ladder":[{"engine":"kimi-code/k3.1-pro","effort":"high","runner":"kimi","family":"moonshot","endpoint":""}]}
JSON
SEQ_NC="$(node -e '
const [r] = process.argv.slice(1);
process.stdout.write(JSON.stringify({ "auto-fb-architect-1": [{ file: r, classification: "success" }] }));' "$READY")"
# the rail may ask the fleet about the task; env -i would reach the real one, so stub it
printf '#!/bin/sh\necho "{\\"status\\":\\"open\\"}"\n' > "$TEST_TMP/fleet-open"; chmod +x "$TEST_TMP/fleet-open"
run_pr_nocodex() {  # run_pr_nocodex <ticket> <manifest> <topology> <config> [script]
  local ticket="$1" manifest="$2" topo="$3" cfg="$4" script="${5:-$PR}"
  env -i AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59 FLEET_BIN="$TEST_TMP/fleet-open" HOME="$NOCODEX/home" PATH="$NOCODEX/bin:/usr/bin:/bin" \
    AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_TOPOLOGY_FILE="$topo" \
    REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ_NC" \
    AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/nocodex-cap" AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/nocodex-acc" \
    node "$script" --repo-root "$PR_REPO" --plan-file "$PR_REPO/plan.md" --rubric-file "$PR_REPO/rubric.md" \
      --ticket "$ticket" --session-id "s-$ticket" --generation 1 --manifest-file "$manifest" \
      --state-dir "$STATE" --allow-unregistered >"$TEST_TMP/pr.out" 2>"$TEST_TMP/pr.err" </dev/null
  PR_EXIT=$?; PR_OUT="$(cat "$TEST_TMP/pr.out")"; PR_ERR="$(cat "$TEST_TMP/pr.err")"
}
mkdir -p "$TEST_TMP/nocodex-cap" "$TEST_TMP/nocodex-acc"

# implementer on grok: the xai ladder entry is skipped (implementer's runner), the next family wins
IMPL_GROK_CFG="$TEST_TMP/impl-grok2.md"
printf -- '- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: grok\n- implementer_engine: grok-fixture\n- implementer_effort: high\n- allow_same_runner_dual_seat: off\n' > "$IMPL_GROK_CFG"
M5="$TEST_TMP/pr-m5.json"; mk_manifest "$M5" prr-nocodex-grok
run_pr_nocodex nocodex-grok "$M5" "$TOPO_MIX" "$IMPL_GROK_CFG"
assert_eq "$PR_EXIT" "0" "codex missing: the panel completes through the topology fallback"
assert_eq "$(jf "$PR_OUT" verdict)" "READY" "codex missing: the fallback seat's verdict is used"
assert_contains "$PR_OUT" "retry_substitution" "codex missing: the seat is substituted on the second attempt"
assert_contains "$PR_ERR" "family zhipu" "codex missing, implementer on grok: GLM-5.3 (zhipu) is chosen"
assert_not_contains "$PR_ERR" "family xai" "codex missing, implementer on grok: the grok (xai) ladder entry is skipped"
assert_not_contains "$PR_ERR" "family openai" "codex missing: no second openai seat is added"

# implementer on kimi: the moonshot entry that leads the ladder is skipped, GLM-5.3 is next
IMPL_KIMI_CFG="$TEST_TMP/impl-kimi.md"
printf -- '- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_runner: kimi\n- implementer_engine: kimi-code/k3.1-pro\n- implementer_effort: high\n- allow_same_runner_dual_seat: off\n' > "$IMPL_KIMI_CFG"
TOPO_KIMI_FIRST="$TEST_TMP/pr-topo-kimifirst.json"
cat > "$TOPO_KIMI_FIRST" <<'JSON'
{"plan_review_panel":[],"reviewer_ladder":[
  {"engine":"kimi-code/k3.1-pro","effort":"high","runner":"kimi","family":"moonshot","endpoint":""},
  {"engine":"GLM-5.3","effort":"high","runner":"cc-shim","family":"zhipu","endpoint":"glm"}],"consult_ladder":[]}
JSON
M6="$TEST_TMP/pr-m6.json"; mk_manifest "$M6" prr-nocodex-implkimi
run_pr_nocodex nocodex-implkimi "$M6" "$TOPO_KIMI_FIRST" "$IMPL_KIMI_CFG"
assert_eq "$PR_EXIT" "0" "codex missing, implementer on kimi: the panel completes"
assert_contains "$PR_ERR" "family zhipu" "codex missing, implementer on kimi: GLM-5.3 is chosen"
assert_not_contains "$PR_ERR" "family moonshot" "codex missing, implementer on kimi: the kimi seat (implementer's runner) is skipped"

# the Kimi seat is reachable: grok implementer, ladder holds only the grok seat and the kimi seat
TOPO_KIMI="$TEST_TMP/pr-topo-kimi.json"
cat > "$TOPO_KIMI" <<'JSON'
{"plan_review_panel":[],"reviewer_ladder":[{"engine":"grok-fixture","effort":"high","runner":"grok","family":"xai","endpoint":""}],
 "consult_ladder":[{"engine":"kimi-code/k3.1-pro","effort":"high","runner":"kimi","family":"moonshot","endpoint":""}]}
JSON
M7="$TEST_TMP/pr-m7.json"; mk_manifest "$M7" prr-nocodex-kimi
run_pr_nocodex nocodex-kimi "$M7" "$TOPO_KIMI" "$IMPL_GROK_CFG"
assert_eq "$PR_EXIT" "0" "codex missing, implementer on grok: the panel completes on the kimi seat"
assert_contains "$PR_ERR" "family moonshot" "codex missing, implementer on grok: the kimi-code/k3.1-pro seat is the fallback"

# NEGATIVE CONTROL: take the availability classification out and the old behaviour returns (the
# precondition breaks the attempt loop, nothing is substituted, the panel fails).
MUTDIR="$TEST_TMP/mut-pr"
mkdir -p "$MUTDIR/scripts"
ln -s "$REPO_ROOT"/scripts/* "$MUTDIR/scripts/" && rm -f "$MUTDIR/scripts/dispatch-plan-review.js"
sed_mutant "$PR" "$MUTDIR/scripts/dispatch-plan-review.js" 's/^        unavailable: runnerAbsent,$/        unavailable: false,/' || fail "mutant not built"
M8="$TEST_TMP/pr-m8.json"; mk_manifest "$M8" prr-nocodex-nc
run_pr_nocodex nocodex-nc "$M8" "$TOPO_MIX" "$IMPL_GROK_CFG" "$MUTDIR/scripts/dispatch-plan-review.js"
assert_neq "$PR_EXIT" "0" "NC: without the availability classification a missing codex fails the panel"
assert_not_contains "$PR_OUT" "retry_substitution" "NC: and no substitution happens"

# NEGATIVE CONTROL 2: with no fallback pool at all (opt-out) the same missing codex also fails
M9="$TEST_TMP/pr-m9.json"; mk_manifest "$M9" prr-nocodex-nofill
env -i AUTOPILOT_TEST_CN_GATE_OFF=1 HOME="$NOCODEX/home" PATH="$NOCODEX/bin:/usr/bin:/bin" AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 \
  AUTOPILOT_TOPOLOGY_FILE="$TOPO_MIX" REVIEW_LOOP_CONFIG_OVERRIDE="$IMPL_GROK_CFG" AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ_NC" \
  AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/nocodex-cap" AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/nocodex-acc" \
  node "$PR" --repo-root "$PR_REPO" --plan-file "$PR_REPO/plan.md" --rubric-file "$PR_REPO/rubric.md" \
    --ticket nocodex-nofill --session-id s-nocodex-nofill --generation 1 --manifest-file "$M9" \
    --state-dir "$STATE" --allow-unregistered --no-topology-fallbacks >"$TEST_TMP/pr.out" 2>"$TEST_TMP/pr.err" </dev/null
assert_neq "$?" "0" "NC2: --no-topology-fallbacks leaves the missing codex unrecoverable"

finalize_test
