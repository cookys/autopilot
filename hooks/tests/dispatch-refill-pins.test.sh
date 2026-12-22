# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-refill-pins.test.sh — the pre-claim classifier + pinned inputs (refill-unification
# step 3, 釘住輸入) in scripts/dispatch-refill.sh.
#   A. ref_missing: the classifier candidate pins base+approved_sha; the pins ride through
#      ticket-run and the rail refuses with {"status":"blocked","reason":"ref_missing",
#      "model_calls":0} (the fake ticket-run replays dispatch-hetero's approved-sha check),
#      rc 1 — nothing dispatched.
#   B. ref_moved: the pin's approved_sha does not match the base's tip → ref_moved, rc 1.
#   C. engine_unavailable: the spec names an engine the resolver cannot resolve → blocked with
#      model_calls=0, nothing dispatched, no lock claimed; the local engine is never the silent
#      substitution.
#   D. triage hold: hold — no dispatch, no claim (the fake fleet's args file records no
#      `lock acquire` at all), no lease, no admission row.
#   E. disabled keeps the current path: the ticket is dispatched exactly as if no classifier
#      existed (ticket-body brief, no pins).
#   F. 01M9YW3Q7H regression: the candidate spec pins engine_req=cursor-grok-4.7-low. A resolver
#      that answers EVERY engine request with the local qwen4-a3b seat (the silent-substitution
#      shape) must be caught: the dispatch is blocked engine_unavailable, never local qwen4-a3b.
#      RED (negative control): a mutant with the engine_req handling removed falls to the default
#      seat and dispatches the local engine — F's assertions go RED on the mutant. The mutant
#      file lives in hooks/tests/ (the same dir as the tested script); a trap deletes it.
#   G. invalid classifier (non-JSON / crash): hold + report; the ticket text is never
#      substituted for a classification.
#   H. route: non-implementation class logs route + spec.consumer_owner, dispatches nothing.
#   I. no classifier configured: the current path runs with no classifier call at all.
#   J. unset + body 「引擎需求：cursor」: the local-only gate holds — the body is NOT parsed, the
#      dispatch rides the local seat, and the resolver is never asked for the named engine.
#   K. disabled + body 「引擎需求：cursor」: same as J — action=disabled keeps the local-only
#      path untouched (no body parse, local seat rides).
#   RED (negative control, J/K): a mutant with the candidate gate removed runs the step-3 engine
#      block on the unset/disabled paths too: it parses the body, asks the resolver for cursor,
#      and blocks engine_unavailable — J's and K's assertions go RED on the mutant.
# Sandbox HOME, fake fleet, fake ticket-run stub, fake classifier, fake resolver. Every path is
# hardcoded to the fixture's own dirs — no ambient environment decides anything.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

SEAT_NAME="ns/courier/test--claude"
# The regression id (fleet task 01M9YW3Q7H's shape): 26 chars, Crockford base32 (no I/L/O/U).
ID_YW="01M9YW3Q7H00000000000000AB"

STATE="$TEST_TMP/home/.autopilot/state"
export AUTOPILOT_STATE_DIR="$STATE"
mkdir -p "$STATE"
LEASE_DIR="$STATE/refill-leases"
ADMISSION="$STATE/refill-admission.jsonl"

# The resolver stubs below answer the local seat as cc-shim on endpoint qwen4_35b_local. The
# unset/disabled path's local-only gate resolves that endpoint NAME through the CN gate, which
# needs AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL to see a local host (a loopback URL resolves
# local; an unresolved name does not). Without this the gate would reject the fixture's own
# local seat and every disabled/unset dispatch case would read no_local_engine. The step-3
# change had removed the gate entirely, so the suite never needed this; restoring the gate on
# the unset/disabled path brings it back. A loopback port that is never dialed.
export AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL="http://127.0.0.1:9"

# ---- the counting ticket-run stub -------------------------------------------------------------------------------
# One line per call into $TICKET_RUN_ARGS_FILE; the brief is snapshotted before the parent's
# cleanup trap deletes it. It is ALSO the ref-pinning stand-in (cases A/B): it replays
# dispatch-hetero.sh's approved-sha check literally —
#   git rev-parse --verify --end-of-options "<BASE>^{commit}" empty → ref_missing, rc 1
#   tip != approved sha                                                → ref_moved,   rc 1
#   otherwise                                                          → dispatch,   rc 0
: > "$TICKET_RUN_ARGS_FILE"
cat > "$FAKE_TICKET_RUN" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$TICKET_RUN_ARGS_FILE"
out=""; brief=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--out" ] && out="\$a"
  [ "\$prev" = "--brief" ] && brief="\$a"
  prev="\$a"
done
[ -n "\$brief" ] && [ -n "\${TICKET_RUN_BRIEF_SNAPSHOT:-}" ] && cp "\$brief" "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null
# The ref-pinning check: --approved-sha with a --base whose commit cannot be resolved, or whose
# tip moved off the approved sha, blocks the run BEFORE any model call (model_calls=0).
base=""; sha=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--base" ] && base="\$a"
  [ "\$prev" = "--approved-sha" ] && sha="\$a"
  prev="\$a"
done
if [ -n "\$sha" ]; then
  resolved=""
  [ -n "\$base" ] && resolved=\$(git -C "$WORK" rev-parse --verify --end-of-options "\${base}^{commit}" 2>/dev/null)
  if [ -z "\$resolved" ]; then
    [ -n "\$out" ] && printf '%s\n' '{"status":"blocked","reason":"ref_missing","model_calls":0}' > "\$out"
    exit 1
  fi
  if [ "\$resolved" != "\$sha" ]; then
    [ -n "\$out" ] && printf '%s\n' '{"status":"blocked","reason":"ref_moved","model_calls":0}' > "\$out"
    exit 1
  fi
fi
[ -n "\$out" ] && printf '{"terminal":"merged"}\n' > "\$out"
exit 0
EOF
chmod +x "$FAKE_TICKET_RUN"

# ---- the fake resolver -------------------------------------------------------------------------------------------
# The fixture exports DISPATCH_REFILL_RESOLVE_DISPATCH pointing at this file; the behaviour is a
# mode file, so a case can make the resolver answer or refuse an --engine request:
#   resolve_mode "local_for_everything" answers ANY --engine request with the local qwen4-a3b
#     seat (the silent-substitution shape case F must catch);
#   otherwise --engine requests are refused (rc 1, unknown engine — like the shipped resolver)
#     and the default role request answers with the local seat.
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
m="\$(cat "$FLEET_MODE_DIR/resolve_mode" 2>/dev/null)"
eng=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--engine" ] && eng="\$a"
  prev="\$a"
done
if [ "\$m" = "local_for_everything" ]; then
  printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
  exit 0
fi
if [ -n "\$eng" ]; then
  printf 'resolve-dispatch: unknown implementer engine: %s\n' "\$eng" >&2
  exit 1
fi
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"

# ---- the fake classifiers ---------------------------------------------------------------------------------------
# Hardcoded small JSON-output scripts: one per decision shape. Each records its argv so a case
# can assert the contract (D appends --seat <seat> --task <id>). The commands are literal paths
# under $TEST_TMP — the decision is the fixture's, never the ambient environment's.
CLF_DIR="$TEST_TMP/classifiers"; mkdir -p "$CLF_DIR"
CLF_SEE="$CLF_DIR/see.txt"
clf() { # <name> <json-line> — prints the classifier script path
  local f="$CLF_DIR/$1.sh"
  {
    printf '#!/usr/bin/env bash\n'
    printf 'printf "%%s\\n" "$*" >> %q\n' "$CLF_SEE"
    printf 'printf "%%s\\n" %q\n' "$2"
  } > "$f"
  chmod +x "$f"
  printf '%s' "$f"
}
CLF_TRIAGE="$(clf triage '{"action":"triage"}')"
CLF_DISABLED="$(clf disabled '{"action":"disabled"}')"
CLF_ROUTE="$(clf route '{"action":"route","spec":{"route":"fleet-measure","consumer_owner":"Fleet measurement review"}}')"
CLF_BROKEN="$(clf broken 'not json at all')"
# The crash classifier exits non-zero WITHOUT printing (the invalid-output half of the contract).
printf '#!/usr/bin/env bash\nexit 3\n' > "$CLF_DIR/crash.sh"
chmod +x "$CLF_DIR/crash.sh"
CLF_CRASH="$CLF_DIR/crash.sh"

candidate_spec() { # <task> <base> <brief> [extra spec fields]
  printf '{"task":"%s","class":"IMPL","spec_revision":"r1","role":"implementer","route":"autopilot","base":"%s","brief":"%s","verification":"npm test"%s}' \
    "$1" "$2" "$3" "$4"
}
CLF_CAND_OK="$(clf cand_ok "{\"action\":\"candidate\",\"spec\":$(candidate_spec "$ID_B" develop 'Pinned brief: implement the fixture thing.' '')}")"
CLF_CAND_SHA="$(clf cand_sha "{\"action\":\"candidate\",\"spec\":$(candidate_spec "$ID_B" '01M9YW3Q7H00000000000000AB' 'Pinned brief: implement the fixture thing.' ',"approved_sha":"deadbeefdeadbeefdeadbeefdeadbeefdeadbe"')}")"
CLF_CAND_MOVED="$(clf cand_moved "{\"action\":\"candidate\",\"spec\":$(candidate_spec "$ID_B" develop 'Pinned brief: implement the fixture thing.' ',"approved_sha":"0000000000000000000000000000000000000000"')}")"
CLF_CAND_ENGINE="$(clf cand_engine "{\"action\":\"candidate\",\"spec\":$(candidate_spec "$ID_YW" develop 'Pinned brief: the grok regression ticket.' ',"engine_req":"cursor-grok-4.7-low"')}")"

# The seam the fixture does NOT set: the classifier command. Pin it at a literal script path;
# D appends --seat <seat> --task <id> to it.
use_classifier() { export AUTOPILOT_REFILL_CLASSIFY="$1 --seat __SEAT__ --task __TASK__"; }
no_classifier() { export AUTOPILOT_REFILL_CLASSIFY=""; }

# setup_pins: the fixture's queue + a pinned-eligible show row, an empty lease store, and a clean
# record of the stub's calls / the fleet's invocations / the classifier's argv.
setup_pins() { # <resolve-mode>
  setup_fleet
  printf '{"title":"second priority","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
  clear_lease_store
  printf '%s\n' "$1" > "$FLEET_MODE_DIR/resolve_mode"
  : > "$TICKET_RUN_ARGS_FILE"
  rm -f "$TICKET_RUN_BRIEF_SNAPSHOT" "$CLF_SEE"
}

# ---- case A: ref_missing — the pins ride the dispatch; the rail blocks before any model call --------------------
# The stub replays dispatch-hetero's approved-sha check: an unresolvable base ref blocks with
# {"status":"blocked","reason":"ref_missing","model_calls":0} written to the run's --out, rc 1.
# D's foreground contract returns the run's rc, so D exits 1. The blocked verdict is the RUN's
# output file — not D's stdout — and the run's lease record ends at stage=recovery (never done).
setup_pins ""
use_classifier "$CLF_CAND_SHA"
out_a="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_a=$?
assert_eq "$rc_a" "1" "caseA: the ref_missing run exits 1 (the rail blocked)"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseA: ticket-run was called exactly once (the pins rode the dispatch)"
args_a="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_contains "$args_a" "--base 01M9YW3Q7H00000000000000AB" "caseA: the spec base reached ticket-run"
assert_contains "$args_a" "--approved-sha deadbeefdeadbeefdeadbeefdeadbeefdeadbe" "caseA: the spec approved_sha reached ticket-run"
assert_contains "$(cat "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" 2>/dev/null)" '"reason":"ref_missing"' "caseA: the run's --out carries the ref_missing verdict"
assert_contains "$(cat "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" 2>/dev/null)" '"model_calls":0' "caseA: the blocked run reports model_calls=0"
brief_a="$(cat "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null || true)"
assert_contains "$brief_a" "Pinned brief: implement the fixture thing." "caseA: the spec brief IS the brief (the ticket text is never substituted)"
assert_not_contains "$brief_a" "do the thing" "caseA: the ticket body is absent from a pinned brief"
# The blocked run's lease record ends at stage=recovery (the foreground cleanup's non-zero path),
# never stage=done — a blocked run is not a completed run.
assert_not_contains "$(node -e '
  const fs=require("fs");
  try { process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).stage); }
  catch { process.stdout.write("no-record"); }' "$LEASE_DIR/$ID_B.json" 2>/dev/null)" "done" "caseA: the blocked run's lease record is not stage=done"

# ---- case B: ref_moved — the pin's sha does not match the base's tip ---------------------------------------------
setup_pins ""
use_classifier "$CLF_CAND_MOVED"
out_b="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_b=$?
assert_eq "$rc_b" "1" "caseB: the ref_moved run exits 1 (the rail blocked)"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseB: ticket-run was called exactly once (the pins rode the dispatch)"
assert_contains "$(cat "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" 2>/dev/null)" '"reason":"ref_moved"' "caseB: the run's --out carries the ref_moved verdict"
assert_contains "$(cat "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.json" 2>/dev/null)" '"model_calls":0' "caseB: the blocked run reports model_calls=0"

# ---- case C: engine_unavailable — a named engine the resolver cannot resolve -------------------------------------
setup_pins ""
use_classifier "$CLF_CAND_ENGINE"   # engine_req=cursor-grok-4.7-low; the resolver refuses --engine
out_c="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_c=$?
assert_eq "$rc_c" "1" "caseC: engine_unavailable exits 1"
assert_contains "$out_c" "blocked reason=engine_unavailable" "caseC: the block names engine_unavailable"
assert_contains "$out_c" "model_calls=0" "caseC: the block reports model_calls=0"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "caseC: nothing was dispatched (the local engine was never substituted)"
assert_file_absent "$LEASE_DIR/$ID_B.json" "caseC: the blocked dispatch wrote no live lease record"

# ---- case D: triage — hold, nothing dispatched, nothing claimed ---------------------------------------------------
setup_pins ""
use_classifier "$CLF_TRIAGE"
out_d="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_d=$?
assert_eq "$rc_d" "0" "caseD: the triage hold exits 0 (a hold is not an error)"
assert_contains "$out_d" "refill: hold task=$ID_B" "caseD: the hold line names the ticket"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "caseD: nothing was dispatched"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire" "caseD: the hold claimed no lock (a hold never consumes the slot cap)"
assert_file_absent "$LEASE_DIR/$ID_B.json" "caseD: the hold wrote no lease record"
assert_file_absent "$ADMISSION" "caseD: the hold wrote no admission row"
# The contract shape: D appended --seat <seat> --task <id> to the classifier command.
assert_contains "$(cat "$CLF_SEE" 2>/dev/null || true)" "--seat $SEAT_NAME --task $ID_B" "caseD: the classifier was called with --seat and --task"

# ---- case E: disabled — the current path is untouched ----------------------------------------------------------------
setup_pins ""
use_classifier "$CLF_DISABLED"
out_e="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_e=$?
assert_eq "$rc_e" "0" "caseE: the disabled decision keeps the current path (exit 0)"
assert_contains "$out_e" "refill: foreground task=$ID_B" "caseE: the ticket was dispatched as before"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseE: ticket-run was called exactly once"
args_e="$(cat "$TICKET_RUN_ARGS_FILE")"
assert_not_contains "$args_e" "--approved-sha" "caseE: no pin rode a disabled decision"
assert_not_contains "$args_e" "--base" "caseE: no base pin rode a disabled decision"
brief_e="$(cat "$TICKET_RUN_BRIEF_SNAPSHOT" 2>/dev/null || true)"
assert_contains "$brief_e" "do the thing" "caseE: the brief is the ticket body (the current path)"

# ---- case F: 01M9YW3Q7H regression — engine_req is never silently substituted --------------------------------------
# The candidate pins engine_req=cursor-grok-4.7-low; the resolver REFUSES the named engine (rc 1,
# unknown engine — the shape this host's resolve-dispatch has for grok/cursor). D must block with
# engine_unavailable and NEVER ride the default (local qwen4-a3b) seat instead: the pin decided
# the engine, and a different engine is the silent substitution the spec forbids.
# RED (negative control) below: a mutant with the engine_req handling removed falls to the default
# seat and dispatches the local engine — F's assertions go RED on the mutant.
setup_pins ""
use_classifier "$CLF_CAND_ENGINE"
out_f="$(run_refill --foreground --task "$ID_YW" 2>&1)"; rc_f=$?
assert_eq "$rc_f" "1" "caseF: the engine_req pin exits 1 when the engine cannot be resolved"
assert_contains "$out_f" "blocked reason=engine_unavailable" "caseF: the block names engine_unavailable"
assert_contains "$out_f" "model_calls=0" "caseF: the block reports model_calls=0"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "caseF: nothing was dispatched (the resolved result is NOT local qwen4-a3b)"
assert_not_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "qwen4-a3b" "caseF: the local qwen4-a3b seat never rode the dispatch"

# The decision order, proven on the resolver's own argv: the spec's engine_req reaches
# resolve-dispatch as --engine BEFORE anything else is considered. This resolver answers every
# request with the local seat (the substitution shape): with the engine_req handling D asks for
# the pinned engine; the mutant below (handling removed) never does — its argv has no --engine.
setup_pins ""
use_classifier "$CLF_CAND_ENGINE"
RESOLVER_SEE="$TEST_TMP/resolver-see.txt"; : > "$RESOLVER_SEE"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RESOLVER_SEE"
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
run_refill --foreground --task "$ID_YW" >/dev/null 2>&1 || true
assert_contains "$(cat "$RESOLVER_SEE" 2>/dev/null || true)" "--engine cursor-grok-4.7-low" "caseF: the resolver was asked for the pinned engine"

# ---- case G: invalid classifier output — hold + report, never substitute -------------------------------------------
setup_pins ""
use_classifier "$CLF_BROKEN"
out_g="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_g=$?
assert_eq "$rc_g" "1" "caseG: invalid JSON holds with exit 1"
assert_contains "$out_g" "classifier unavailable" "caseG: the hold reports the classifier error"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "caseG: nothing was dispatched"

setup_pins ""
use_classifier "$CLF_CRASH"
out_g2="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_g2=$?
assert_eq "$rc_g2" "1" "caseG2: a crashed classifier holds with exit 1"
assert_contains "$out_g2" "classifier unavailable" "caseG2: the hold reports the classifier error"

# ---- case H: route — non-implementation class logs route + consumer_owner, dispatches nothing ------------------------
setup_pins ""
use_classifier "$CLF_ROUTE"
out_h="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_h=$?
assert_eq "$rc_h" "0" "caseH: the route decision exits 0"
assert_contains "$out_h" "refill: route task=$ID_B" "caseH: the route line names the ticket"
assert_contains "$out_h" "route=fleet-measure" "caseH: the route line carries the route"
assert_contains "$out_h" "consumer_owner=Fleet measurement review" "caseH: the route line carries the consumer owner"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "caseH: nothing was dispatched"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire" "caseH: the route decision claimed no lock"

# ---- case I: no classifier configured — the current path runs with no classifier call -------------------------------
setup_pins ""
no_classifier
out_i="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_i=$?
assert_eq "$rc_i" "0" "caseI: with no classifier the current path runs (exit 0)"
assert_contains "$out_i" "refill: foreground task=$ID_B" "caseI: the ticket was dispatched"
assert_file_absent "$CLF_SEE" "caseI: the classifier was never called"

# ---- case J: unset + body 「引擎需求：cursor」 — the local-only gate holds ------------------------------------------
# The unset path (no AUTOPILOT_REFILL_CLASSIFY) must stay the pre-step-3 local-only gate even
# when the ticket body names an engine: the body is NOT parsed, the resolver is NEVER asked for
# the named engine, and the dispatch rides the local seat. A remote answer from the resolver is
# refused with reason=no_local_engine (the queue shape); this case proves the positive half —
# the body's cursor line changes nothing on the unset path.
setup_pins ""
printf '{"title":"second priority","body":"do the thing\\n引擎需求：cursor","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
no_classifier
RESOLVER_SEE_J="$TEST_TMP/resolver-see-j.txt"; : > "$RESOLVER_SEE_J"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RESOLVER_SEE_J"
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
out_j="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_j=$?
assert_eq "$rc_j" "0" "caseJ: the unset path with a body engine line still dispatches (exit 0)"
assert_contains "$out_j" "refill: foreground task=$ID_B" "caseJ: the ticket was dispatched on the local seat"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseJ: ticket-run was called exactly once"
assert_not_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "cursor" "caseJ: the body's cursor line never reached the dispatch"
assert_not_contains "$(cat "$RESOLVER_SEE_J" 2>/dev/null || true)" "--engine" "caseJ: the resolver was never asked for the body's engine (the body is not parsed)"

# ---- case K: disabled + body 「引擎需求：cursor」 — action=disabled keeps the local-only path -------------------------
# Same contract as J, on the disabled decision: the classifier answered, the answer is
# `disabled`, and the path must be the pre-step-3 local-only gate — no body parse, local seat.
setup_pins ""
printf '{"title":"second priority","body":"do the thing\\n引擎需求：cursor","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
use_classifier "$CLF_DISABLED"
RESOLVER_SEE_K="$TEST_TMP/resolver-see-k.txt"; : > "$RESOLVER_SEE_K"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RESOLVER_SEE_K"
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
out_k="$(run_refill --foreground --task "$ID_B" 2>&1)"; rc_k=$?
assert_eq "$rc_k" "0" "caseK: the disabled decision with a body engine line still dispatches (exit 0)"
assert_contains "$out_k" "refill: foreground task=$ID_B" "caseK: the ticket was dispatched on the local seat"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseK: ticket-run was called exactly once"
assert_not_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "cursor" "caseK: the body's cursor line never reached the dispatch"
assert_not_contains "$(cat "$RESOLVER_SEE_K" 2>/dev/null || true)" "--engine" "caseK: the resolver was never asked for the body's engine (the body is not parsed)"

# ---- RED (negative control): the engine_req handling removed → the mutant substitutes the local seat ---------------
# The mutant drops the spec.engine_req branch, so the decision falls to the ticket body's engine
# line (absent here) and then to the DEFAULT seat. The resolver here answers EVERY request with
# the local qwen4-a3b seat (the substitution shape), so the mutant dispatches the local engine for
# a ticket that pinned cursor-grok-4.7-low: case F's "nothing was dispatched" / "never qwen4-a3b"
# assertions are RED on the mutant, proving the engine_req handling is load-bearing. The mutant
# FILE lives in hooks/tests/ (the same dir as the tested script); the trap deletes it on every
# exit path. It RUNS through a symlink tree under $TEST_TMP (scripts/ → the real scripts/, with
# the mutant replacing dispatch-refill.sh) so the mutant's SELF_DIR resolves check-fleet-task-merged.js
# and lib/ exactly like the real script — a mutant run in place from hooks/tests/ would fail the
# merged-check on a missing CHECK_MERGED_JS and never reach the engine decision at all.
MUT_FILE="$REPO_ROOT/hooks/tests/.dispatch-refill-pins-mutant.sh"
MUT_RUN_DIR="$TEST_TMP/mutant-scripts"
cleanup_mutant() { rm -f "$MUT_FILE"; rm -rf "$MUT_RUN_DIR"; }
trap cleanup_mutant EXIT
sed_mutant "$SCRIPT" "$MUT_FILE" \
  's|REFILL_ENGINE_REQ="\$spec_engine_req"|REFILL_ENGINE_REQ=""|' \
  || fail "caseF-red: could not build the engine_req-free mutant"
mkdir -p "$MUT_RUN_DIR"
ln -s "$REPO_ROOT/scripts" "$MUT_RUN_DIR/scripts"
ln -s "$REPO_ROOT/hooks" "$MUT_RUN_DIR/hooks"
# The mutant replaces the real dispatch-refill.sh inside the run tree: a copy of the mutant in a
# scripts/ dir of its own, with every other script symlinked from the real tree.
rm -f "$MUT_RUN_DIR/scripts"
mkdir -p "$MUT_RUN_DIR/scripts"
for f in "$REPO_ROOT/scripts"/*; do
  ln -s "$f" "$MUT_RUN_DIR/scripts/$(basename "$f")"
done
rm -f "$MUT_RUN_DIR/scripts/dispatch-refill.sh"
cp "$MUT_FILE" "$MUT_RUN_DIR/scripts/dispatch-refill.sh"

setup_pins ""
use_classifier "$CLF_CAND_ENGINE"
RESOLVER_SEE="$TEST_TMP/resolver-see.txt"; : > "$RESOLVER_SEE"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RESOLVER_SEE"
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
out_f_mut="$(bash "$MUT_RUN_DIR/scripts/dispatch-refill.sh" --seat "$SEAT_NAME" --task "$ID_YW" --repo-root "$WORK" --foreground 2>&1)"; rc_f_mut=$?
assert_eq "$rc_f_mut" "0" "caseF-red: the engine_req-free mutant dispatched (case F's assertions go RED on it)"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "1" "caseF-red: the mutant called ticket-run once (the local seat rode the dispatch)"
args_f_mut="$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)"
assert_contains "$args_f_mut" "qwen4-a3b" "caseF-red: the mutant substituted the local qwen4-a3b seat (the silent substitution the pin forbids)"
assert_not_contains "$(cat "$RESOLVER_SEE" 2>/dev/null || true)" "--engine" "caseF-red: the mutant never asked the resolver for the pinned engine (case F's --engine assertion is RED on it)"
cleanup_mutant
trap - EXIT

# ---- RED (negative control): the candidate gate removed → J's and K's assertions go RED -------------------------------
# The mutant flips the step-3 gate from `classify_action = candidate` to always-run, so the
# unset/disabled paths parse the ticket body's engine line too. On a body naming cursor, the
# mutant asks the resolver for --engine cursor; with the substitution resolver below (answers
# EVERY request with the local seat) the mutant dispatches, so case J's and K's "the resolver was
# never asked for the body's engine" assertions are RED on the mutant — proving the candidate
# gate is load-bearing. Same run-tree construction as the caseF-red mutant above.
MUT_GATE_FILE="$REPO_ROOT/hooks/tests/.dispatch-refill-pins-gate-mutant.sh"
MUT_GATE_RUN_DIR="$TEST_TMP/mutant-gate-scripts"
cleanup_gate_mutant() { rm -f "$MUT_GATE_FILE"; rm -rf "$MUT_GATE_RUN_DIR"; }
trap cleanup_gate_mutant EXIT
sed_mutant "$SCRIPT" "$MUT_GATE_FILE" \
  's|if \[ "\${classify_action:-}" = "candidate" \]; then|if true; then|' \
  || fail "caseJK-red: could not build the gate-free mutant"
mkdir -p "$MUT_GATE_RUN_DIR"
mkdir -p "$MUT_GATE_RUN_DIR/scripts"
for f in "$REPO_ROOT/scripts"/*; do
  ln -s "$f" "$MUT_GATE_RUN_DIR/scripts/$(basename "$f")"
done
rm -f "$MUT_GATE_RUN_DIR/scripts/dispatch-refill.sh"
cp "$MUT_GATE_FILE" "$MUT_GATE_RUN_DIR/scripts/dispatch-refill.sh"

# The substitution resolver (case F's shape): answers EVERY request with the local qwen4-a3b
# seat. The gate-free mutant asks for the body's cursor engine and rides the answer; the real
# script never asks (the body is not parsed on the unset/disabled paths).
setup_pins ""
printf '{"title":"second priority","body":"do the thing\\n引擎需求：cursor","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
no_classifier
RESOLVER_SEE_JM="$TEST_TMP/resolver-see-jm.txt"; : > "$RESOLVER_SEE_JM"
cat > "$DISPATCH_REFILL_RESOLVE_DISPATCH" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$RESOLVER_SEE_JM"
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
EOF
chmod +x "$DISPATCH_REFILL_RESOLVE_DISPATCH"
out_jm="$(bash "$MUT_GATE_RUN_DIR/scripts/dispatch-refill.sh" --seat "$SEAT_NAME" --repo-root "$WORK" --task "$ID_B" --foreground 2>&1)"; rc_jm=$?
# RED: the gate-free mutant asked the resolver for the body's engine — the local-only gate is gone.
assert_eq "$rc_jm" "0" "caseJK-red: the gate-free mutant dispatched (J's/K's assertions go RED on it)"
assert_contains "$(cat "$RESOLVER_SEE_JM" 2>/dev/null || true)" "--engine cursor" "caseJK-red: the mutant asked the resolver for the body's engine (case J's/K's --engine assertion is RED on it)"
cleanup_gate_mutant
trap - EXIT

finalize_test