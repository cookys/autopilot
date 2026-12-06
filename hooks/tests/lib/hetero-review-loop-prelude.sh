# Shared fixtures for hetero-review-loop.test.sh and hetero-review-loop-part{2,3,4,5}.test.sh (sourced; $0 is the test).
export AUTOPILOT_TEST_CN_GATE_OFF=1
TEST_NAME="${TEST_NAME:-$(basename "$0" .test.sh)}"
# hetero-review-loop.test.sh — contract test for scripts/hetero-review-loop.js
. "$(dirname "$0")/lib.sh"
# The Fleet-Task precondition asks the fleet: give every collect an open task through a stub, never the real fleet.
HRL_DEFAULT_FLEET="$TEST_TMP/hrl-default-fleet"
printf '#!/bin/sh\necho "{\\"status\\":\\"open\\"}"\n' > "$HRL_DEFAULT_FLEET"; chmod +x "$HRL_DEFAULT_FLEET"
export FLEET_BIN="$HRL_DEFAULT_FLEET" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59

SCRIPT="$REPO_ROOT/scripts/hetero-review-loop.js"

# ─── collect ───

# Set up scratch test environment
SCRATCH_REPO="$TEST_TMP/repo"
mkdir -p "$SCRATCH_REPO/scripts"
(
  cd "$SCRATCH_REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
  echo "second" > file.txt
  git add file.txt
  git commit -q -m "c2"
)

PHASE_BASE=$(git -C "$SCRATCH_REPO" rev-parse HEAD)

# Add another commit on branch 'work' for diff tests
(
  cd "$SCRATCH_REPO"
  git checkout -q -b work
  echo "work changes" >> file.txt
  git add file.txt
  git commit -q -m "c3"
)

mkdir -p "$TEST_TMP/bin"

# Stub dispatch-review.sh
cat << 'STUB_EOF' > "$SCRATCH_REPO/scripts/dispatch-review.sh"
#!/usr/bin/env bash
if [ -n "$LOG_DISPATCH_ARGS" ]; then
  echo "SEAT:$STUB_SEAT_ID ARGS:$*" >> "$LOG_DISPATCH_ARGS"
fi

if [ -n "$SIMULATE_HEAD_MOVE" ]; then
  # Append commit to scratch repo to move head
  echo "moved" >> "$REPO_FOR_TEST/file.txt"
  git -C "$REPO_FOR_TEST" commit -q -am "moved commit"
fi

if [ -n "$STUB_SEAT_ID" ]; then
  VAR="STUB_RESPONSE_${STUB_SEAT_ID}"
  if [ -n "${!VAR}" ]; then
    echo "${!VAR}"
    exit 0
  fi
fi

if [ -n "$STUB_SEAT_RESPONSE" ]; then
  echo "$STUB_SEAT_RESPONSE"
  exit 0
fi

echo '{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'
STUB_EOF
chmod +x "$SCRATCH_REPO/scripts/dispatch-review.sh"
cp "$REPO_ROOT/scripts/check-redispatch-prompt.sh" "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
chmod +x "$SCRATCH_REPO/scripts/check-redispatch-prompt.sh"
cp "$REPO_ROOT/scripts/check-dispatch-suppression.sh" "$SCRATCH_REPO/scripts/check-dispatch-suppression.sh"
chmod +x "$SCRATCH_REPO/scripts/check-dispatch-suppression.sh"

# Point the driver at the stub dispatcher by default (test seam). Individual cases that need a
# different dispatcher (a non-zero-exit stub, or the isolated driver-directory test) override or
# unset this locally and restore it afterward.
export AUTOPILOT_DISPATCH_REVIEW_SCRIPT="$SCRATCH_REPO/scripts/dispatch-review.sh"

# Stub resolve-review-loop.sh
cat << 'RESOLVE_EOF' > "$TEST_TMP/bin/resolve-review-loop.sh"
#!/usr/bin/env bash
if [ "$1" = "--field" ]; then
  case "$2" in
    reviewer_engine) echo "x" ;;
    reviewer_runner) echo "agy" ;;
    reviewer_effort) echo "low" ;;
    reviewer_endpoint) echo "" ;;
    *) echo "" ;;
  esac
  exit 0
fi
echo '{"reviewer_engine": "x", "reviewer_runner": "agy", "reviewer_effort": "low", "reviewer_endpoint": "@none", "qc_panel_seats_complete": true, "qc_panel_seats": [{"role": "qc", "runner": "agy", "model": "x", "effort": "low", "endpoint": null, "family": "unknown"}]}'
RESOLVE_EOF
chmod +x "$TEST_TMP/bin/resolve-review-loop.sh"

LEDGER="$TEST_TMP/ledger"
mkdir -p "$LEDGER"
# A copy of the scripts with ONE guard line removed: pk_mutant <name> <file> <exact old text> <new text>
pk_mutant() {
  local m="$TEST_TMP/mut-$1"
  if [ ! -d "$m" ]; then mkdir -p "$m"; cp -r "$REPO_ROOT/scripts" "$m/scripts"; ln -s "$REPO_ROOT/src" "$m/src"; ln -s "$REPO_ROOT/project-config-template" "$m/project-config-template"; fi
  node -e '
    const fs = require("fs"); const f = process.argv[1], o = process.argv[2], n = process.argv[3];
    const s = fs.readFileSync(f, "utf8"); if (s.split(o).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE: " + o); process.exit(3); }
    fs.writeFileSync(f, s.replace(o, () => n));' "$m/scripts/$2" "$3" "$4" || return 1
  echo "$m"
}

# Shared fixture for every part (the unsplit suite set this once before the finalize cases):
# a known topology plus no inherited resolver override, so a host topology/resolver cannot leak in.
unset AUTOPILOT_REVIEW_LOOP_RESOLVER
# Section setup: helper to write topology for hands-brief test
# The rung's runner must be a real implementer runner. finalize resolves
# hetero_review_resolved_from through resolve-review-loop.sh, and the scratch repo has no
# config, so the shipped template (`implementer_ladder: auto`) expands THIS topology; the
# resolver refuses an auto-expanded rung with an unknown runner by design (43d91832: "a
# stale topology file must not smuggle a bad runner past the resolver"). The former
# "custom-runner" made every finalize below exit 2 before writing a receipt. The engine
# name stays custom so the brief line still proves it came from the topology.
TOPOLOGY_FILE="$TEST_TMP/topology.json"
cat << 'TOPO_EOF' > "$TOPOLOGY_FILE"
{
  "implementer_ladder": [
    {
      "engine": "custom-engine",
      "runner": "opencode",
      "effort": "max"
    }
  ]
}
TOPO_EOF
export AUTOPILOT_TOPOLOGY_FILE="$TOPOLOGY_FILE"
