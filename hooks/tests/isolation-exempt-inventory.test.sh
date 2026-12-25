#!/usr/bin/env bash
# isolation-exempt-inventory.test.sh — the isolation-exempt census: every
# hooks/tests/*.test.sh — every node (//) or shell (#) test under scripts/ —
# and every *.test.js under the hooks and evals trees — carrying an `isolation-exempt:`
# marker in its first 40 lines must be EXACTLY
# the audited list below (the bwrap-needing suites plus the isolation tooling's
# own tests). One extra marker and a suite stops entering the process-space
# isolation without an audit; one missing marker and a suite that needs real
# bwrap turns into a silent no-op inside it. A marker line without a reason is
# NOT honoured by either entry point (isolate-entry.sh and isolate-self.js
# require non-whitespace after the colon), so the census flags it too. Both
# directions fail here.
. "$(dirname "$0")/lib.sh"

TESTS_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$TESTS_DIR/../.." && pwd)"

# Audited exemption list:
#   - the hooks/tests suites (bare names) and scripts/ suites ("scripts/<rel
#     path>") that need a REAL bwrap (they spawn the dispatch / exam / eval /
#     replay sandboxes or inspect bwrap itself; nested bwrap is blocked, so
#     isolation would no-op them);
#   - the isolation tooling's own tests, exempt since this branch introduced
#     the entry points.
# An exemption in a hooks *.test.js would be recorded as "hooks/<rel path>".
EXPECTED_LIST="agy-bind-symlink
agy-print-timeout
agy-stdin-transport
agy-worktree-git-test
campaign-dispatch-projection
child-parent-record
codeforge-collect
codex-effort-cap
codex-plugin-package
dispatch-author
dispatch-author-agy-bin-writable
dispatch-author-agy-timeout
dispatch-author-strict-roster
dispatch-foreman
dispatch-foreman-cgroup
dispatch-hetero-bwrap-pidns
dispatch-hetero-claude-native
dispatch-hetero-claude-native-timeout-seed
dispatch-hetero-codex-readonly
dispatch-hetero-engines-table
dispatch-hetero-exam-sandbox
dispatch-hetero-exam-whitelist
dispatch-hetero-gate-rules
dispatch-hetero-grok-identity
dispatch-hetero-local-busy-minimax
dispatch-hetero-local-sealed-default
dispatch-hetero-opencode-seal
dispatch-hetero-part5
dispatch-hetero-provider-error
dispatch-hetero-remote-sealed
dispatch-hetero-sandbox
dispatch-hetero-sandbox-hide
dispatch-hetero-sandbox-hide-paths
dispatch-hetero-sandbox-notmux
dispatch-hetero-watchdog-followups
dispatch-kimi
dispatch-lifecycle-residue-mission
dispatch-plan-review
dispatch-review-b
dispatch-review-blind-kimi-agy
dispatch-review-c
dispatch-review-head-sha-lock
dispatch-worker-pidns
engine-qualify-a
engine-qualify-b
engine-qualify-badmode
engine-qualify-corpus-version
engine-qualify-headless
engine-qualify-seat-derive
engine-qualify-verdict-stability
engine-qualify-writeboundary
exec-boundary-oracle
evals/rolekit/ab/select-topics.test.js
hetero-bwrap-evidence-notes
hetero-fallback-sandbox-agy
isolate-self
isolated-run
local-model-names
nonclaude-home-deny
nonclaude-home-deny-g4
nonclaude-home-deny-rossock
plan-review-roster-admission
qualify-efgate
qualify-scorecard-vocabulary
review-family-dispatch-guard
review-runner
reviewer-agy-cloud-fallback
reviewer-cloud-fallback
role-kit-rails
scripts/account-rails.test.js
scripts/dispatch-hetero-env-allowlist.test.js
scripts/dispatch-hetero-outbound-scan.test.js
scripts/engine-qualify-brain.test.js
scripts/engine-qualify-consult.test.js
scripts/engine-qualify-discuss.test.js
scripts/engine-qualify-impl-cn.test.js
scripts/engine-qualify-impl-concurrency.test.js
scripts/engine-qualify-impl-hardening.test.js
scripts/engine-qualify-impl.test.js
scripts/engine-qualify-progress.test.js
scripts/engine-qualify-resume.test.js
scripts/engine-qualify-tool-attempt.test.js
scripts/engine-qualify-truncated-locked.test.js
scripts/engine-qualify-usage.test.js
scripts/engine-qualify-va.test.js
scripts/engine-qualify.test.js
scripts/foreman-eval-grader.test.js
scripts/foreman-eval-sandbox-campaign-reset.test.js
scripts/foreman-eval-sandbox.test.js
scripts/foreman-harness-conformance.test.js
scripts/lib/local-sandbox-prune.test.js
scripts/lib/replay-api-proxy.test.js
scripts/lib/replay-sandbox.test.js
scripts/lib/safe-delete.test.js
scripts/pm-replay-dryrun.test.js
scripts/qualification-review-provider-exam-sandbox.test.js
token-seat-inherit
worker-mount-containment"

# scan_exempts <root> <prefix> [ext] — rel paths of test files whose first 40
# lines carry an HONOURED marker (a reason after the colon, `#` or `//` form —
# the same shape isolate-entry.sh and isolate-self.js honour). <prefix> marks
# the tree in the census ("" for hooks/tests, "scripts/" for the scripts tree).
# With <ext> ("sh"|"js") only *.test.<ext> files are scanned.
scan_exempts() { # <root> <prefix> [ext]
  local f ext="${3:-}"
  while IFS= read -r -d '' f; do
    if [ -n "$ext" ] && [ "${f##*.}" != "$ext" ]; then continue; fi
    if head -40 "$f" | grep -q '^\(#[[:space:]]*\|//[[:space:]]*\)isolation-exempt:[[:space:]]*[^[:space:]]'; then
      printf '%s%s\n' "$2" "${f#"$1"/}"
    fi
  done < <(find "$1" \( -name '*.test.sh' -o -name '*.test.js' \) -type f -print0 2>/dev/null | LC_ALL=C sort -z)
}

# scan_reasonless <root> — rel paths of test files whose first 40 lines carry a
# marker line WITHOUT a reason: the author meant to opt out, but neither entry
# point honours the line, so the suite still enters isolation (or, worse, the
# census counts an exemption that does nothing).
scan_reasonless() { # <root>
  local f
  while IFS= read -r -d '' f; do
    if head -40 "$f" | grep -q '^\(#[[:space:]]*\|//[[:space:]]*\)isolation-exempt:[[:space:]]*$'; then
      printf '%s\n' "${f#"$1"/}"
    fi
  done < <(find "$1" \( -name '*.test.sh' -o -name '*.test.js' \) -type f -print0 2>/dev/null | LC_ALL=C sort -z)
}

ACTUAL_LIST=""
for f in "$TESTS_DIR"/*.test.sh; do
  if head -40 "$f" | grep -q '^#[[:space:]]*isolation-exempt:[[:space:]]*[^[:space:]]'; then
    ACTUAL_LIST="${ACTUAL_LIST:+$ACTUAL_LIST
}$(basename "$f" .test.sh)"
  fi
done
ACTUAL_LIST="$(printf '%s\n' "$ACTUAL_LIST" | LC_ALL=C sort)"
# scripts/ tests (node and shell) are scanned too: an exemption there must be
# audited exactly like a hooks/tests one. Same for every *.test.js under the
# whole hooks tree (prefix "hooks/"); the hooks/tests *.test.sh files are
# already counted as bare names, so the hooks scan filters .test.js only.
SCRIPTS_LIST="$(scan_exempts "$REPO_ROOT/scripts" "scripts/")"
HOOKS_JS_LIST="$(scan_exempts "$REPO_ROOT/hooks" "hooks/" js)"
EVALS_JS_LIST="$(scan_exempts "$REPO_ROOT/evals" "evals/" js)"
# Sorted exactly like EXPECTED_SORTED below: comm and the equality compare
# sets, and both inputs must be in the same (LC_ALL=C) order for that.
CENSUS="$(printf '%s\n%s\n%s\n%s' "$ACTUAL_LIST" "$SCRIPTS_LIST" "$HOOKS_JS_LIST" "$EVALS_JS_LIST" | sed '/^$/d' | LC_ALL=C sort)"
EXPECTED_SORTED="$(printf '%s\n' "$EXPECTED_LIST" | LC_ALL=C sort)"

assert_contains "$EXPECTED_SORTED" "isolate-self" "expected list includes the isolation tooling's own test"
assert_eq "$(printf '%s\n' "$EXPECTED_SORTED" | grep -c .)" "98" "expected list: 70 hooks/tests suites + 27 scripts suites + 1 evals suite"

MISSING="$(comm -23 <(printf '%s\n' "$EXPECTED_SORTED") <(printf '%s\n' "$CENSUS"))"
EXTRA="$(comm -13 <(printf '%s\n' "$EXPECTED_SORTED") <(printf '%s\n' "$CENSUS"))"
assert_eq "$MISSING" "" "no audited exemption is missing its marker"
assert_eq "$EXTRA" "" "no unaudited file carries an exemption marker"
assert_eq "$CENSUS" "$EXPECTED_SORTED" "exempt census: actual set equals the audited set"

REASONLESS="$(scan_reasonless "$TESTS_DIR"; scan_reasonless "$REPO_ROOT/scripts"; scan_reasonless "$REPO_ROOT/evals")"
assert_eq "$REASONLESS" "" "every exemption marker carries a reason"

# --- negative controls: each deliberately broken case is shown red ------------
# (a) a marker without a reason: not honoured, and flagged by the census.
NC_NOREASON="$TEST_TMP/nc-noreason"
mkdir -p "$NC_NOREASON"
printf '#!/usr/bin/env bash\n# isolation-exempt:\n. "$(dirname "$0")/lib.sh"\n' > "$NC_NOREASON/fake.test.sh"
assert_neq "$(scan_reasonless "$NC_NOREASON")" "" "negative control: a reason-less marker is flagged"
assert_eq "$(scan_exempts "$NC_NOREASON" "")" "" "negative control: a reason-less marker is not honoured"

# (b) an exemption in a scripts/ test: the scan picks it up, and unregistered
# it turns the census red (CENSUS != EXPECTED).
NC_SCRIPTS="$TEST_TMP/nc-scripts/scripts"
mkdir -p "$NC_SCRIPTS"
printf '#!/usr/bin/env bash\n# isolation-exempt: negative control (unregistered scripts marker)\n' > "$NC_SCRIPTS/fake.test.sh"
NC_HIT="$(scan_exempts "$TEST_TMP/nc-scripts" "")"
assert_eq "$NC_HIT" "scripts/fake.test.sh" "negative control: a scripts/ test marker is scanned"
assert_neq "$(printf '%s\n%s' "$CENSUS" "$NC_HIT")" "$EXPECTED_SORTED" "negative control: an unregistered scripts/ marker turns the census red"

# (c) an exemption in a hooks *.test.js: the js-only scan picks it up (and only
# it — a marked .test.sh next to it stays out), and unregistered it turns the
# census red (CENSUS != EXPECTED).
NC_HOOKS_JS="$TEST_TMP/nc-hooksjs/hooks/tests"
mkdir -p "$NC_HOOKS_JS"
printf '// isolation-exempt: negative control (unregistered hooks test.js marker)\n' > "$NC_HOOKS_JS/fake.test.js"
printf '#!/usr/bin/env bash\n# isolation-exempt: negative control (shell file ignored by the js-only scan)\n' > "$NC_HOOKS_JS/fake-sh.test.sh"
NC_JS_HIT="$(scan_exempts "$TEST_TMP/nc-hooksjs/hooks" "hooks/" js)"
assert_eq "$NC_JS_HIT" "hooks/tests/fake.test.js" "negative control: a hooks .test.js marker is scanned (js only)"
assert_neq "$(printf '%s\n%s' "$CENSUS" "$NC_JS_HIT")" "$EXPECTED_SORTED" "negative control: an unregistered hooks .test.js marker turns the census red"

# Removing the evals entry must make the actual and audited sets differ.
NC_EXPECTED="$(printf '%s\n' "$EXPECTED_SORTED" | grep -vxF 'evals/rolekit/ab/select-topics.test.js')"
assert_neq "$CENSUS" "$NC_EXPECTED" "negative control: removing the evals entry turns the census red"

finalize_test
