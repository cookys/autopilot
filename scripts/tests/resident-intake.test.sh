#!/usr/bin/env bash
# Deliverable 1: replayable intake snapshot. Isolated HOME, stub fleet, no live courier.
# Covers the four buckets, rank order, same-rank stability, and evidence on every
# read-only model input. Negative: missing commit, unreadable live version, unre-readable
# revision, and a non-a3b route are not success and do not dispatch.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SWEEP="${RESIDENT_INTAKE_SWEEP:-$REPO_ROOT/scripts/refill-sweep.sh}"
DISPATCH="${RESIDENT_INTAKE_DISPATCH_SCRIPT:-$REPO_ROOT/scripts/dispatch-ticket.sh}"
TICKET_RUN="${RESIDENT_INTAKE_TICKET_RUN:-$REPO_ROOT/scripts/ticket-run.sh}"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"
FAKE="$TEST_TMP/fake"
mkdir -p "$FAKE"
CALLS="$TEST_TMP/calls"
: > "$CALLS"
export CALLS

# Crockford ULID alphabet only (no I, L, O, U).
ID_RECEIPT=01ARCVRECE0PT0000000000000
ID_MERGED=01MERGEDWA1T0000000000000A
ID_READBACK=01READBACKPEND00000000000A
ID_A3B=01A3BPATH0000000000000000A
ID_START_B=01STARTABEEBBB00000000000B
ID_UNDECIDED=01XNDEC1DABLE000000000000A
ID_BADVER=01VERS10NXREAD00000000000A
ID_NOCOMMIT=01M1SS1NGC0MM1T0000000000A
ID_NOLIVE=01GAPX1VE0000000000000000A
ID_NOTA3B=01N0TA3BR0VTE000000000000A

ev() { # source at id
  printf '{"source":"%s","at":"2026-12-17T00:00:00Z","id":"%s"}' "$1" "$2"
}
commits() {
  printf '{"source":"git","at":"2026-12-17T00:00:01Z","ids":["%s"]}' "$1"
}

cat > "$FAKE/fleet" <<FLEET
#!/usr/bin/env bash
case "\$1 \$2" in
  'tasks --assignee') cat "$FAKE/queue" ;;
  'task show') cat "$FAKE/show-\$3" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE/fleet"

cat > "$FAKE/resolve" <<'RESOLVE'
#!/usr/bin/env bash
if [ "$RESIDENT_INTAKE_TASK" = "$EXPECT_A3B" ]; then
  printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
  exit 0
fi
printf '%s\n' '{"runner":"grok","model":"grok-4.7","endpoint":""}'
exit 0
RESOLVE
chmod +x "$FAKE/resolve"

cat > "$FAKE/dispatch" <<'DISPATCH'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
if [ "${DISPATCH_TICKET_REQUIRE_A3B:-}" != 1 ]; then
  echo "dispatch stub: missing a3b requirement" >&2
  exit 9
fi
exit 0
DISPATCH
chmod +x "$FAKE/dispatch"

export RESIDENT_INTAKE_RESOLVE="$FAKE/resolve"
export RESIDENT_INTAKE_DISPATCH="$FAKE/dispatch"
export RESIDENT_INTAKE_CALLS="$CALLS"
export EXPECT_A3B="$ID_A3B"

# Input order is intentionally not rank order, and the two startable ids are reversed.
node -e '
const fs = require("fs");
const [out, ids] = [process.argv[1], JSON.parse(process.argv[2])];
const ev = (source, at, id) => ({ source, at, id });
const commits = (id) => ({ source: "git", at: "2026-12-17T00:00:01Z", ids: [id] });
const live = { source: "origin/develop", at: "2026-12-17T00:00:02Z", id: "abc123def4567890" };
const base = (id, extra) => Object.assign({
  task_id: id, body: "body " + id, done_when: ["done " + id],
  evidence: { ticket: ev("fleet task show", "2026-12-17T00:00:00Z", id), commits: commits("c0" + id.slice(0, 8)), live },
}, extra);
const rows = [
  base(ids.startB, { work: "readonly", startable: true }),
  base(ids.a3b, { work: "implement", startable: true, revision: "rev-a3b", revision_reread: "rev-a3b" }),
  base(ids.undecided, { work: "readonly", startable: true, awaiting_receipt: true }),
  base(ids.badver, { work: "readonly", startable: true, revision: "rev-1", revision_reread: "rev-2" }),
  base(ids.nocommit, { work: "readonly", awaiting_receipt: true, evidence: { ticket: ev("fleet task show", "2026-12-17T00:00:00Z", ids.nocommit), live } }),
  base(ids.nolive, { work: "readonly", dispatched: true, readback: "pending", evidence: { ticket: ev("fleet task show", "2026-12-17T00:00:00Z", ids.nolive), commits: commits("c0live"), live: { readable: false } } }),
  base(ids.nota3b, { work: "implement", startable: true }),
  base(ids.readback, { work: "readonly", dispatched: true, readback: "pending", revision: "rev-rb", revision_reread: "rev-rb" }),
  base(ids.merged, { work: "readonly", merged: true, writeback: "pending", revision: "rev-m", revision_reread: "rev-m" }),
  base(ids.receipt, { work: "readonly", awaiting_receipt: true }),
];
fs.writeFileSync(out, JSON.stringify(rows));
' "$FAKE/queue" "$(node -e 'process.stdout.write(JSON.stringify({receipt:process.argv[1],merged:process.argv[2],readback:process.argv[3],a3b:process.argv[4],startB:process.argv[5],undecided:process.argv[6],badver:process.argv[7],nocommit:process.argv[8],nolive:process.argv[9],nota3b:process.argv[10]}))' "$ID_RECEIPT" "$ID_MERGED" "$ID_READBACK" "$ID_A3B" "$ID_START_B" "$ID_UNDECIDED" "$ID_BADVER" "$ID_NOCOMMIT" "$ID_NOLIVE" "$ID_NOTA3B")"

run_snap() {
  bash "$SWEEP" --intake-snapshot --seat alpha --run-id run-fixed-1 --repo-root "$REPO_ROOT"
}
out="$(run_snap)"
rc=$?
assert_eq "$rc" "0" "intake snapshot exits 0"
printf '%s\n' "$out" > "$TEST_TMP/snap.json"

classes="$(node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8"); const j=JSON.parse(s); process.stdout.write(j.ordered.map(r=>r.class).join(","))' "$TEST_TMP/snap.json")"
assert_eq "$classes" "awaiting_receipt,merged_unwritten,dispatched_readback,startable,startable" "four buckets then the same-rank pair"

ids="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.ordered.map(r=>r.task_id).join(","))' "$TEST_TMP/snap.json")"
assert_eq "$ids" "$ID_RECEIPT,$ID_MERGED,$ID_READBACK,$ID_A3B,$ID_START_B" "rank order then stable task id"

# Reverse the queue and require the same ordered ids.
node -e 'const fs=require("fs"); const p=process.argv[1]; const a=JSON.parse(fs.readFileSync(p,"utf8")); a.reverse(); fs.writeFileSync(p, JSON.stringify(a));' "$FAKE/queue"
out2="$(run_snap)"
printf '%s\n' "$out2" > "$TEST_TMP/snap2.json"
ids2="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.ordered.map(r=>r.task_id).join(","))' "$TEST_TMP/snap2.json")"
assert_eq "$ids2" "$ids" "same-rank order is stable across input order"
ver1="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.ordered.map(r=>r.task_id+"="+r.version).join(","))' "$TEST_TMP/snap.json")"
ver2="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(j.ordered.map(r=>r.task_id+"="+r.version).join(","))' "$TEST_TMP/snap2.json")"
assert_eq "$ver1" "$ver2" "evidence snapshot versions are replayable"
assert_contains "$ver1" "$ID_MERGED=rev-m" "re-readable revision is the version"
assert_contains "$out" '"run_id":"run-fixed-1"' "run id is fixed"

node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (!j.readonly_model_inputs.length) process.exit(2);
for (const row of j.readonly_model_inputs) {
  if (!row.evidence || !row.instruction) process.exit(3);
  if (!/Do not invent evidence/.test(row.instruction)) process.exit(4);
  if (!Object.prototype.hasOwnProperty.call(row.evidence, "commits")) process.exit(5);
  if (!Object.prototype.hasOwnProperty.call(row.evidence, "live")) process.exit(6);
  if (!Object.prototype.hasOwnProperty.call(row.evidence, "ticket")) process.exit(7);
}
const bad = j.readonly_model_inputs.filter((r) => r.success !== true && r.success !== false);
if (bad.length) process.exit(8);
const gaps = j.readonly_model_inputs.filter((r) => r.task_id === process.argv[2] || r.task_id === process.argv[3]);
if (gaps.length !== 2 || gaps.some((r) => r.success !== false)) process.exit(9);
' "$TEST_TMP/snap.json" "$ID_NOCOMMIT" "$ID_NOLIVE"
assert_eq "$?" "0" "every read-only model input carries evidence and gaps are not success"

assert_contains "$out" '"reason":"missing_commit"' "missing commit is an exception"
assert_contains "$out" '"reason":"live_unreadable"' "unreadable live version is an exception"
assert_contains "$out" '"reason":"version_unreadable"' "unre-readable revision is an exception"
assert_contains "$out" '"reason":"not_a3b"' "non-a3b route is an exception"
assert_contains "$out" '"reason":"status_undecidable"' "ambiguous status is an exception"
assert_not_contains "$ids" "$ID_NOCOMMIT" "missing commit is not ordered as success"
assert_not_contains "$ids" "$ID_NOLIVE" "unreadable live version is not ordered as success"
assert_not_contains "$ids" "$ID_NOTA3B" "non-a3b ticket is not ordered as startable work"
assert_not_contains "$ids" "$ID_BADVER" "unre-readable version is not ordered"
assert_contains "$(cat "$CALLS")" "$ID_A3B" "a3b implement path calls dispatch-ticket"
assert_not_contains "$(cat "$CALLS")" "$ID_NOTA3B" "non-a3b route does not dispatch"
assert_contains "$out" '"via":"dispatch-ticket"' "implement path records the dispatch-ticket entry"
assert_contains "$out" '"ticket_run_required":true' "implement path requires ticket-run"

# Existing dispatch-ticket entry: non-a3b refuses before ticket-run.
cat > "$FAKE/fleet-one" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'task show') printf '%s\n' '{"title":"t","body":"b","repo":"autopilot","done_when":["item"]}' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE/fleet-one"
cat > "$FAKE/resolve-grok" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"grok","model":"grok-4.7","endpoint":""}'
RESOLVE
chmod +x "$FAKE/resolve-grok"
cat > "$FAKE/resolve-a3b" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local"}'
RESOLVE
chmod +x "$FAKE/resolve-a3b"
MARKER="$TEST_TMP/ticket-run-invoked"
rm -f "$MARKER"
cat > "$FAKE/ticket-run" <<'RUN'
#!/usr/bin/env bash
printf 'invoked\n' >> "$MARKER"
exit 0
RUN
chmod +x "$FAKE/ticket-run"
set +e
neg="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-one" DISPATCH_TICKET_RESOLVE_DISPATCH="$FAKE/resolve-grok" DISPATCH_TICKET_TICKET_RUN="$FAKE/ticket-run" DISPATCH_TICKET_REQUIRE_A3B=1 HOME="$HOME" AUTOPILOT_HOME="$AUTOPILOT_HOME" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-neg" bash "$DISPATCH" "$ID_NOTA3B" --dry-run --repo-root "$REPO_ROOT" 2>"$TEST_TMP/neg.err")"
neg_rc=$?
set -e
assert_eq "$neg_rc" "3" "dispatch-ticket refuses a non-a3b route"
assert_file_absent "$MARKER" "non-a3b dispatch-ticket does not start ticket-run"
assert_contains "$(cat "$TEST_TMP/neg.err")" "not a3b" "refusal names the a3b gate"

rm -f "$MARKER"
set +e
pos="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-one" DISPATCH_TICKET_RESOLVE_DISPATCH="$FAKE/resolve-a3b" DISPATCH_TICKET_TICKET_RUN="$FAKE/ticket-run" DISPATCH_TICKET_REQUIRE_A3B=1 HOME="$HOME" AUTOPILOT_HOME="$AUTOPILOT_HOME" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-pos" bash "$DISPATCH" "$ID_A3B" --dry-run --repo-root "$REPO_ROOT" 2>"$TEST_TMP/pos.err")"
pos_rc=$?
set -e
assert_eq "$pos_rc" "0" "dispatch-ticket accepts an a3b route"
assert_contains "$pos" "ticket-run" "a3b dry-run names the ticket-run entry"
assert_file_absent "$MARKER" "dry-run does not start ticket-run"

# Boundary: runner "codex-a" + model "3b" contains no a3b field. Pasting the
# fields together matches *[Aa]3[Bb]*; isA3b() joins with newlines and does not.
cat > "$FAKE/resolve-split" <<'RESOLVE'
#!/usr/bin/env bash
printf '%s\n' '{"runner":"codex-a","model":"3b","endpoint":""}'
RESOLVE
chmod +x "$FAKE/resolve-split"
rm -f "$MARKER"
set +e
split="$(AUTOPILOT_FLEET_BIN="$FAKE/fleet-one" DISPATCH_TICKET_RESOLVE_DISPATCH="$FAKE/resolve-split" DISPATCH_TICKET_TICKET_RUN="$FAKE/ticket-run" DISPATCH_TICKET_REQUIRE_A3B=1 HOME="$HOME" AUTOPILOT_HOME="$AUTOPILOT_HOME" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-split" bash "$DISPATCH" "$ID_NOTA3B" --dry-run --repo-root "$REPO_ROOT" 2>"$TEST_TMP/split.err")"
split_rc=$?
set -e
assert_eq "$split_rc" "3" "dispatch-ticket refuses a runner/model split that only matches when pasted"
assert_file_absent "$MARKER" "split-boundary dispatch-ticket does not start ticket-run"
assert_contains "$(cat "$TEST_TMP/split.err")" "not a3b" "split-boundary refusal names the a3b gate"

brief="$TEST_TMP/brief.md"
printf 'brief\n' > "$brief"
set +e
TICKET_RUN_REQUIRE_A3B=1 bash "$TICKET_RUN" --brief "$brief" --fleet-task "$ID_NOTA3B" --branch feat/test-intake --repo-root "$REPO_ROOT" --impl-runner grok --impl-model grok-4.7 --dry-run >"$TEST_TMP/tr.out" 2>"$TEST_TMP/tr.err"
tr_rc=$?
set -e
# The refusal must happen before any state write. HOME is the sandbox; the command
# itself is the real ticket-run.
assert_eq "$tr_rc" "3" "ticket-run refuses a non-a3b implementer"
assert_contains "$(cat "$TEST_TMP/tr.err")" "not a3b" "ticket-run refusal names the gate"

set +e
TICKET_RUN_REQUIRE_A3B=1 bash "$TICKET_RUN" --brief "$brief" --fleet-task "$ID_NOTA3B" --branch feat/test-intake --repo-root "$REPO_ROOT" --impl-runner codex-a --impl-model 3b --dry-run >"$TEST_TMP/tr-split.out" 2>"$TEST_TMP/tr-split.err"
tr_split_rc=$?
set -e
assert_eq "$tr_split_rc" "3" "ticket-run refuses a runner/model split that only matches when pasted"
assert_contains "$(cat "$TEST_TMP/tr-split.err")" "not a3b" "ticket-run split-boundary refusal names the gate"

finalize_test
