# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# resolve-review-loop-consult-discuss-switch.test.sh — D6 acceptance surface
# (docs/plans/_archive/2026/08/2026-08-28-consult-discuss-qualification.md § D6). Covers the
# eight D6 assertions (1-4b, 5-7) plus concrete mirror parity. Assertion 6
# ("behavioral parity through the real wrapper entry points") drives
# scripts/dispatch-consult.sh (D8) and scripts/dispatch-discuss.js (D9)
# directly against a fail-hard shadow dispatch-author.sh, now that both Wave-2
# wrappers exist.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/hooks/tests/lib/resolve-legacy-fixture.sh"
JS_MODULE="$REPO_ROOT/src/engine/resolve-review-loop.js"
SHIPPED_TEMPLATE="$REPO_ROOT/project-config-template/review-loop-config.md"
export REPO_ROOT

# Hermetic, SHARED ambient state for every resolve in this file (default-off
# parity must not depend on the host machine's real ~/.autopilot state, or on
# ordering/caching side effects between the OLD and NEW resolve calls below).
unset REVIEW_LOOP_CONFIG_OVERRIDE
CAP_DIR="$TEST_TMP/engine-capability-shared"
SCORECARD_DIR="$TEST_TMP/engine-scorecard-shared"
mkdir -p "$CAP_DIR" "$SCORECARD_DIR"
export ENGINE_CAPABILITY_DIR="$CAP_DIR"
export ENGINE_SCORECARD_DIR="$SCORECARD_DIR"
unset ENGINE_CAPABILITY_FILE
# The resolver's `auto` knobs read ~/.autopilot/topology.json by default — host state.
# Pin it to a path that never exists so every resolve below sees the same (absent)
# topology on every machine; cases that need a topology pass their own.
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-such-topology.json"

json_get() { # json key -> raw json value
  local json="$1" key="$2"
  export JSON_VALUE="$json"
  node - "$key" <<'NODE'
const payload = process.env.JSON_VALUE || '';
const key = process.argv[2];
if (!payload) process.exit(0);
const parsed = JSON.parse(payload);
const value = parsed && parsed[key];
if (value === undefined) process.exit(0);
process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value));
NODE
  unset JSON_VALUE
}

# ── fixture: PRE-D6 resolver + shipped template, from a PINNED commit ──────
# resolve-review-loop.sh shells out to sibling scripts by $SCRIPT_DIR-relative
# path (e.g. engine-capability-state.js for brain_seat status) — copying ONLY
# the lib/ files it directly sources would leave those siblings missing,
# making brain_seat/capability_warnings resolve through the "probe
# unavailable" fallback instead of the real probe and manufacturing a fake
# parity failure that has nothing to do with D6. Copy the WHOLE scripts/ tree
# (confirmed unchanged vs the pre-D6 baseline except resolve-review-loop.sh
# itself — git status shows no other script file modified) so every sibling
# is present and identical to what the NEW resolver uses, then overwrite just
# resolve-review-loop.sh with the genuine pre-D6 content. This isolates the
# comparison to exactly the one file D6 changed.
#
# The pre-D6 baseline is NOT re-derived from `origin/develop` on every run —
# that ref is moving: once this branch merges, origin/develop itself carries
# D6, and a post-merge re-run of this test would diff the new resolver
# against itself, silently testing nothing (cross-family review finding,
# 2026-08-28). It is also not fetch-guaranteed in a shallow checkout, and the
# prior `git show ... 2>/dev/null` swallowed any such failure, letting an
# empty "old" file diff falsely clean or falsely fail. Instead, the baseline
# is a pair of golden fixture files checked in alongside this test, generated
# ONCE from the actual pre-D6 commit and frozen permanently:
#   git show 308529c15dadb9689689adf3db366a81a048ffaa:scripts/resolve-review-loop.sh \
#     > hooks/tests/fixtures/pre-consult-discuss-resolve-review-loop.sh
#   git show 308529c15dadb9689689adf3db366a81a048ffaa:project-config-template/review-loop-config.md \
#     > hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md
# 308529c15dadb9689689adf3db366a81a048ffaa is this branch's parent commit
# immediately before D6 landed (95bf81bf~1), which at authorship time also
# equals `git merge-base origin/develop HEAD` — i.e. the frozen fork point,
# not a moving branch tip.
OLD_FIXTURE_SCRIPT="$REPO_ROOT/hooks/tests/fixtures/pre-consult-discuss-resolve-review-loop.sh"
OLD_FIXTURE_TEMPLATE="$REPO_ROOT/hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md"
if [ ! -s "$OLD_FIXTURE_SCRIPT" ]; then
  echo "FATAL: pinned pre-D6 baseline fixture missing or empty: $OLD_FIXTURE_SCRIPT" >&2
  exit 1
fi
if [ ! -s "$OLD_FIXTURE_TEMPLATE" ]; then
  echo "FATAL: pinned pre-D6 baseline fixture missing or empty: $OLD_FIXTURE_TEMPLATE" >&2
  exit 1
fi

OLD_ROOT="$TEST_TMP/pre-d6-baseline"
mkdir -p "$OLD_ROOT"
cp -R "$REPO_ROOT/scripts" "$OLD_ROOT/scripts"
cp -R "$REPO_ROOT/src" "$OLD_ROOT/src"
cp "$OLD_FIXTURE_SCRIPT" "$OLD_ROOT/scripts/resolve-review-loop.sh"
chmod +x "$OLD_ROOT/scripts/resolve-review-loop.sh"
cp "$OLD_FIXTURE_TEMPLATE" "$OLD_ROOT/old-template.md"
OLD_SCRIPT="$OLD_ROOT/scripts/resolve-review-loop.sh"
OLD_TEMPLATE="$OLD_ROOT/old-template.md"

assert_file_exists "$OLD_SCRIPT" "pinned pre-D6 resolve-review-loop.sh staged for parity baseline"
assert_file_exists "$OLD_TEMPLATE" "pinned pre-D6 shipped template staged for parity baseline"

OLD_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$OLD_TEMPLATE" bash "$OLD_SCRIPT" 2>/dev/null)"; OLD_EXIT=$?
NEW_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" bash "$SCRIPT" 2>/dev/null)"; NEW_EXIT=$?
assert_eq "0" "$OLD_EXIT" "pinned pre-D6 resolver exits 0 on the old shipped template"
assert_eq "0" "$NEW_EXIT" "this branch's resolver exits 0 on the shipped template"

# For the byte-for-byte KEY/VALUE parity comparison (1-3), resolve the OLD
# (pinned pre-D6) resolver against the SAME physical config file as the NEW
# resolver. The old resolver has no case arm for consult_dispatch/discuss_dispatch,
# so it silently ignores those two extra lines exactly as it would for any field
# it doesn't know about; using the same file eliminates an incidental config_path
# difference that would otherwise be an artifact of comparing two different
# physical files, not a real behavioral difference. OLD_JSON (resolved against
# OLD_TEMPLATE, the genuine pre-widening file) is kept for the migration-negative
# (§5) below.
#
# That shared file is the shipped template with TWO lines rewritten: since
# 2026-09-04 (31c22802) the template ships `plan_review: auto` and
# `implementer_ladder: auto`, values the frozen pre-D6 resolver rejects outright
# (`invalid plan_review (must be on|off)`, `invalid implementer_ladder item`), so
# feeding it the shipped template verbatim yields an EMPTY old output and a parity
# check that compares nothing (that is how this assertion sat red on develop from
# 2026-09-04 to 2026-09-07). `plan_review: off` and an empty ladder are values both
# resolvers accept and resolve identically (no plan seat, `[]`). Every other line is
# byte-identical.
PARITY_TEMPLATE="$OLD_ROOT/parity-template.md"
# consult_dispatch is also pinned to `off` here: with `auto` the NEW resolver fills
# consult_engine/effort/runner/endpoint from the host topology (the D6 feature), which
# would make the byte-parity below host-dependent. "auto is live" is asserted on the
# shipped-template output (NEW_JSON) further down and by the dispatch-consult
# transport checks, so nothing is lost by turning it off for the parity file.
# hetero_review is pinned `off` for the same reason: under `auto` with no qualified
# reviewer_ladder (absent topology — now pinned above, formerly whatever the host had)
# the NEW resolver appends a "hetero_review auto: … stays native" capability_warnings
# line the pre-D6 resolver never emits, so capability_warnings drifted on any host
# without a topology file. `off` only sets hetero_review_resolved_from (an added key)
# and emits no warning; nothing about hetero auto is lost (resolve-review-loop.test.sh
# covers its four topology states).
# the template's fenced brain_seat_identity_file example is not a pin any more (roster-overlay.js REPO_ONLY_KEYS); the frozen resolver still reads it as one, so the line is dropped from the parity copy.
sed -e 's/^- plan_review: auto$/- plan_review: off/' -e 's/^- implementer_ladder: auto$/- implementer_ladder:/' -e 's/^- consult_dispatch: auto$/- consult_dispatch: off/' -e 's/^- hetero_review: auto$/- hetero_review: off/' -e '/^- brain_seat_identity_file:/d' "$SHIPPED_TEMPLATE" > "$PARITY_TEMPLATE"
assert_contains "$(cat "$PARITY_TEMPLATE")" "- hetero_review: off" "parity template pins hetero_review: off (no host-dependent native-fallback warning)"
assert_contains "$(cat "$PARITY_TEMPLATE")" "- plan_review: off" "parity template carries plan_review: off (a value the frozen resolver can parse)"
assert_not_contains "$(cat "$PARITY_TEMPLATE")" "- implementer_ladder: auto" "parity template drops implementer_ladder: auto (the frozen resolver has no auto expansion)"
OLD_JSON_PARITY="$(REVIEW_LOOP_CONFIG_OVERRIDE="$PARITY_TEMPLATE" bash "$OLD_SCRIPT" 2>/dev/null)"; OLD_PARITY_EXIT=$?
NEW_JSON_PARITY="$(REVIEW_LOOP_CONFIG_OVERRIDE="$PARITY_TEMPLATE" bash "$SCRIPT" 2>/dev/null)"; NEW_PARITY_EXIT=$?
assert_eq "0" "$OLD_PARITY_EXIT" "pinned pre-D6 resolver exits 0 on the parity template"
assert_eq "0" "$NEW_PARITY_EXIT" "this branch's resolver exits 0 on the parity template"
export OLD_JSON OLD_JSON_PARITY NEW_JSON NEW_JSON_PARITY
PARITY_OUT="$(node <<'NODE'
const oldJson = JSON.parse(process.env.OLD_JSON_PARITY);
const newJson = JSON.parse(process.env.NEW_JSON_PARITY);
const problems = [];

// (2) every key present in the OLD output is present in the NEW output with a
// byte-identical value (the parity template pins consult_dispatch: off, so the
// consult seat fields are '' on both sides on every host).
// qc_panel / qc_panel_seats moved on purpose after the pre-D6 pin (three seats: gpt-6.1-sol at low, claude-opus-5-5,
// gemini-4-argon-high; now four seats: gpt-6-astra low, gpt-6.1-sol high, GLM-5.3 via glm (glmback 2026-11-09, after sol), gemini-4-neon-high (01MAPY2SXRVQSA1C3FJ4W1CZZQ, was carbon-high): they are not compared with the old output but
// asserted against the exact new values below (same values resolve-review-loop-b pins).
// reviewer_effort moved on purpose (2026-11-09, the roster loop reviewer is the local qwen at effort `default`,
// a value the frozen resolver does not accept): asserted against the exact new value, not the old output.
// on_engine_unavailable moved on purpose (PM 01M7AHAM, 2026-11-13: the global default is cloud-fallback,
// retreating along pace-roles priority.implementer): asserted against the exact new value.
// implementer_family moved on purpose (2026-12-27: the default implementer engine is now glimmer-1.5,
// family meta; the frozen pre-D6 resolver still emits the pre-glimmer `unknown`): asserted against
// the exact new value, not the old output.
const INTENTIONAL_DEFAULT_MOVE = new Set(['qc_panel', 'qc_panel_seats', 'reviewer_effort', 'on_engine_unavailable', 'implementer_family']);
for (const [key, oldVal] of Object.entries(oldJson)) {
  if (!(key in newJson)) { problems.push(`missing-in-new:${key}`); continue; }
  if (INTENTIONAL_DEFAULT_MOVE.has(key)) {
    const want = key === 'reviewer_effort' ? 'default' : key === 'on_engine_unavailable' ? 'cloud-fallback' : key === 'implementer_family' ? 'meta' : key === 'qc_panel'
      ? ['gpt-6-astra', 'gpt-6.1-sol', 'GLM-5.3', 'gemini-4-neon-high']
      : [{role:'qc',runner:'codex',model:'gpt-6-astra',effort:'low',endpoint:null,family:'openai'},
         {role:'qc',runner:'codex',model:'gpt-6.1-sol',effort:'medium',endpoint:null,family:'openai'},
         {role:'qc',runner:'anthropic-compatible',model:'GLM-5.3',effort:'high',endpoint:'glm',family:'zhipu'},
         {role:'qc',runner:'agy',model:'gemini-4-neon-high',effort:'high',endpoint:null,family:'google'}];
    if (JSON.stringify(newJson[key]) !== JSON.stringify(want)) problems.push(`new-value-drift:${key}`);
    continue;
  }
  const newVal = newJson[key];
  if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
    problems.push(`value-drift:${key}`);
  }
}

// (3) the only added keys are exactly consult_dispatch, discuss_dispatch, and
// the D6/D5-integration provenance/switch fields that ride along with them.
const oldKeys = new Set(Object.keys(oldJson));
const addedKeys = Object.keys(newJson).filter((k) => !oldKeys.has(k)).sort();
const expectedAdded = [
  'consult_dispatch', 'consult_resolved_from',
  'discuss_dispatch',
  'hetero_review', 'hetero_review_resolved_from',
  // implementer-ladder start-rung judgment flag (emitted unconditionally since the
  // ladder shipped; the frozen pre-D6 resolver never emits it)
  'ladder_start_rung_judgment',
  'plan_review_resolved_from',
  // unknown-escalation ladder knob (v2.36.15, plan 2026-09-07-unknown-escalation-ladder P2)
  'unknown_escalation', 'unknown_budget_u1', 'unknown_budget_u2', 'unknown_budget_u3', 'unknown_resolved_from',
  // plan-chair same-family mark (33987513, 2026-09-13, v2.36.33)
  'plan_review_same_family_as_depth0',
  // blind-review packet deny extension (3d6b4c02, 2026-09-18)
  'review_packet_deny_extra',
  // in-loop review station selector (316c1d4b, 2026-09-18)
  'in_rail_review',
  // reviewer fresh-session switch (BL-0111, 2026-10-13)
  'review_fresh_context',
  // roster overlay (rosterssot): the repo override groups in force
  'roster_overrides',
  // reviewer-seat cloud retreat (PM 01M726SXVB, 2026-11-10)
  'reviewer_on_engine_unavailable',
  'reviewer_cloud_fallback_rung',
].sort();
if (JSON.stringify(addedKeys) !== JSON.stringify(expectedAdded)) {
  problems.push(`unexpected-added-keys:${addedKeys.join(',')}`);
}
// The default-value checks read the SHIPPED template's output (NEW_JSON), not the
// parity file, which pins consult_dispatch to off on purpose.
const shippedJson = JSON.parse(process.env.NEW_JSON);
if (shippedJson.consult_dispatch !== 'auto') problems.push('consult_dispatch-not-auto');
if (shippedJson.discuss_dispatch !== 'off') problems.push('discuss_dispatch-not-off');

console.log(problems.length === 0 ? 'parity-ok' : problems.join('\n'));
NODE
)"
assert_eq "parity-ok" "$PARITY_OUT" "default-off parity: pre-existing keys byte-identical, only consult_dispatch/discuss_dispatch added (consult_dispatch auto, discuss_dispatch off)"

# ── 4. Per-fixture parity across Population A ───────────────────────────────
# Population A — complete roster objects passed to validateReviewLoopConfig
# (fail-closed JS validator). The extractor is two real greps, re-run here so a
# newly added roster object fails loudly instead of silently widening the
# population. Pinned inventory (verified against the live repo at D6
# authorship, 2026-08-28):
#   direct validateReviewLoopConfig callers:
#     hooks/tests/contract-parity.test.sh, hooks/tests/autopilot-engine.test.sh
#   complete JSON roster literals (git grep -l '"reviewer_engine"' -- hooks/ evals/):
#     hooks/tests/autopilot-cli.test.sh, hooks/tests/resolve-review-loop.test.sh,
#     hooks/tests/review-loop-runner.test.sh,
#     evals/clean/11-review-loop-tier-fields.diff (+ .expected.json + codex mirrors)
#
# RECOUNTED 2026-08-28 (round-2 cross-family review, tuple-integrity fix):
# round-1 (54270a1f) added hooks/tests/fixtures/pre-consult-discuss-resolve-review-loop.sh,
# a frozen pre-D6 baseline copy of resolve-review-loop.sh whose printf'd JSON
# construction literally contains the string "reviewer_engine" — it also
# matches this grep, same false-positive class as the evals diff above (a
# frozen historical/pinned copy, never itself fed through
# validateReviewLoopConfig as a live literal). Raw bound moves 6 -> 7.
#
# RECOUNTED AGAIN 2026-08-28 (D7 landing, Wave 2): D7's own gate test added
# hooks/tests/fixtures/pre-d7-resolve-review-loop.sh, the SAME frozen-baseline
# class as the pre-D6 fixture above (a pinned pre-D7 copy of
# resolve-review-loop.sh whose printf'd JSON construction literally contains
# "reviewer_engine" — never fed through validateReviewLoopConfig as a live
# literal). Raw bound moves 7 -> 8.
#
# RECOUNTED AGAIN: hooks/tests/hetero-review-loop.test.sh was added and matches
# the Population A extractor. Raw bound moves 8 -> 9.
#
# NOTE ON evals/clean/11-review-loop-tier-fields.diff: this file is a FROZEN
# git-diff snapshot of a 2026 v2.32.23 commit (schema state that predates even
# consult_engine/discuss_engine), consumed ONLY by scripts/calibration.sh's
# clean-corpus stub-pattern scan (completeness-scan.sh) — never parsed as a
# live roster object, never fed through validateReviewLoopConfig. The raw grep
# still matches it (its text contains the literal string "reviewer_engine"
# inside an old schema hunk), exactly the false-positive class the plan itself
# names for Population B's blanket grep. Verified: `grep -rln
# '11-review-loop-tier-fields' hooks/ scripts/ evals/` names only
# scripts/calibration.sh (clean-set runner) plus its own result artifacts —
# no consumer runs it through the schema validator. Editing its diff hunks to
# inject unrelated fields would corrupt a historical diff for no functional
# gain, so it is EXCLUDED from the per-object parity/migration-negative subset
# below while still being counted in the raw pinned bound.
# Excluded from every population grep below: this test file itself. Its own
# fixture strings/comments legitimately contain "reviewer_engine:",
# "consult_dispatch:" etc., and once committed a naive git-grep would count
# itself as a 27th population member, permanently breaking the pinned counts.
SELF="hooks/tests/resolve-review-loop-consult-discuss-switch.test.sh"
# RED at 78840430 (old exact-count pins, a harmless tracked fixture containing `- reviewer_engine: x` added in a scratch worktree):
#   FAIL [resolve-review-loop-consult-discuss-switch] Population B file bound is pinned at 46 ...  -> 59 passed, 1 failed
# New invariants: same fixture unlisted -> FAIL naming hooks/tests/zz-harmless-fixture.test.sh; pinned or allowlisted -> PASS 60 assertions.
# Population A: INVARIANT, not a count. Every file the extractor matches must be a
# named member of this reviewed allowlist (path|reason). A new matching file FAILS
# with its path named until someone reviews it and adds a line here (it must either
# feed a complete roster object through validateReviewLoopConfig and be widened with
# the consult/discuss keys, or be a frozen/derived false positive). Adding a member
# never requires editing a number.
POP_A_ALLOW='evals/clean/11-review-loop-tier-fields.diff|frozen v2.32.23 diff snapshot, clean-corpus scan input only (see NOTE above)
hooks/tests/autopilot-cli.test.sh|builds its roster via the live CLI, inherits parity
hooks/tests/autopilot-engine.test.sh|validPayload JS literal, widened and asserted above
hooks/tests/contract-parity.test.sh|direct validateReviewLoopConfig caller on live resolver output
hooks/tests/fixtures/pre-consult-discuss-resolve-review-loop.sh|frozen pre-D6 resolver copy (printf literal)
hooks/tests/fixtures/pre-d7-resolve-review-loop.sh|frozen pre-D7 resolver copy (printf literal)
hooks/tests/lib/hetero-review-loop-prelude.sh|shared prelude of the hetero-review-loop part suites: matches the JSON-literal extractor, roster built via live resolver
hooks/tests/pace-default-dispatch.test.sh|reviewer-retreat fixture only; partial resolver output is not a complete roster or validateReviewLoopConfig input
hooks/tests/resolve-review-loop-a.test.sh|resolver shard, quoted "reviewer_engine" literals
hooks/tests/resolve-review-loop-b.test.sh|resolver shard, quoted "reviewer_engine" literals and EXPECTED_KEYS
hooks/tests/review-loop-runner.test.sh|payload JS literal, widened and asserted above'
# Frozen eval pack copies (evals/skill-onoff/packs/*/scripts/resolve-review-loop.sh) are byte-checked
# evidence inputs (scripts/check-guidance-eval.js), not roster consumers: excluded from the scan.
POP_A_MATCHED="$(
  { git -C "$REPO_ROOT" grep -l "validateReviewLoopConfig" -- hooks/ ":!$SELF" 2>/dev/null;
    git -C "$REPO_ROOT" grep -l '"reviewer_engine"' -- hooks/ evals/ ":!$SELF" ":!evals/skill-onoff/packs/" 2>/dev/null; } \
    | sort -u
)"
POP_A_UNLISTED="$(printf '%s\n' "$POP_A_MATCHED" | grep -vxF -f <(printf '%s\n' "$POP_A_ALLOW" | cut -d'|' -f1) | grep -v '^$')"
assert_eq "" "$POP_A_UNLISTED" "Population A: every extractor match is a named member of POP_A_ALLOW (an unlisted path above is a new roster consumer needing consult/discuss review)"
# Reverse: an allowlisted file that still exists but no longer matches the extractor
# is a stale entry. A path absent from the tree is tolerated (member landing on another branch).
POP_A_STALE=""
while IFS='|' read -r p _; do
  [ -f "$REPO_ROOT/$p" ] || continue
  grep -qxF "$p" <<<"$POP_A_MATCHED" || POP_A_STALE="$POP_A_STALE $p"
done <<< "$POP_A_ALLOW"
assert_eq "" "$POP_A_STALE" "Population A: no allowlisted file exists without matching the extractor (stale entries listed)"

# Per-object parity subset: files whose roster literal is genuinely fed through
# validateReviewLoopConfig, either directly (JS payload) or via the live
# resolver/CLI (which always carries current fields). For the three
# hand-maintained JS-literal fixtures, parity means the literal itself was
# widened with the two new keys (both "off") — checked structurally here;
# hooks/tests/autopilot-engine.test.sh additionally re-asserts this at runtime
# via its own fixture_field_drift guard (REVIEW_LOOP_FIELDS vs literal keys).
assert_contains "$(cat "$REPO_ROOT/hooks/tests/autopilot-engine.test.sh")" \
  $'  consult_dispatch: \'off\',\n  consult_resolved_from: \'off\',\n  discuss_dispatch: \'off\',' \
  "autopilot-engine.test.sh validPayload literal carries consult_dispatch/consult_resolved_from/discuss_dispatch: off"
assert_contains "$(cat "$REPO_ROOT/hooks/tests/review-loop-runner.test.sh")" \
  $'  consult_dispatch: \'off\',\n  consult_resolved_from: \'off\',\n  discuss_dispatch: \'off\',' \
  "review-loop-runner.test.sh payload literal carries consult_dispatch/consult_resolved_from/discuss_dispatch: off"
assert_contains "$(cat "$REPO_ROOT/hooks/tests/resolve-review-loop-b.test.sh")" \
  '"discuss_endpoint":"consult_dispatch":"consult_resolved_from":"discuss_dispatch":"unknown_escalation":"unknown_budget_u1":"unknown_budget_u2":"unknown_budget_u3":"unknown_resolved_from":"allow_same_runner_dual_seat"' \
  "resolve-review-loop-b.test.sh EXPECTED_KEYS pins consult_dispatch/consult_resolved_from/discuss_dispatch in schema order"

# contract-parity.test.sh and autopilot-cli.test.sh build their roster object
# by calling the LIVE resolver/CLI (never a static literal), so they inherit
# parity by construction; assert the real call-site wiring directly (per
# review-log repair [2]: "D6 fixture enumeration + real call-site smoke").
CLI_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" node "$REPO_ROOT/bin/autopilot.js" engine review-loop 2>&1)"; CLI_EXIT=$?
assert_eq "0" "$CLI_EXIT" "engine review-loop CLI (autopilot-cli.test.sh's real call site) exits 0 on the shipped template"
assert_contains "$CLI_OUT" '"consult_dispatch": "auto"' "engine review-loop CLI surfaces consult_dispatch: auto"
assert_contains "$CLI_OUT" '"discuss_dispatch": "off"' "engine review-loop CLI surfaces discuss_dispatch: off"
CONTRACT_PARITY_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" bash "$SCRIPT")"
export CONTRACT_PARITY_JSON
CONTRACT_PARITY_OUT="$(node -e '
const path = require("path");
const { validateReviewLoopConfig } = require(path.join(process.env.REPO_ROOT, "src", "engine", "resolve-review-loop.js"));
try {
  validateReviewLoopConfig(JSON.parse(process.env.CONTRACT_PARITY_JSON));
  console.log("validated-ok");
} catch (e) {
  console.log("validate-failed:" + e.message);
}
')"
assert_eq "validated-ok" "$CONTRACT_PARITY_OUT" "contract-parity.test.sh's real validateReviewLoopConfig call site accepts the widened live output"

# ── Population B — shell-resolved partial roster configs (default-off only) ─
# RECOUNTED 2026-08-28 (round-2, tuple-integrity fix): round-1 (54270a1f) also
# added hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md, a
# frozen pre-D6 shipped-template copy whose `- reviewer_engine: ...` line
# matches this same grep — same frozen-fixture false-positive class as above.
# Bound moves 26 -> 27.
# RECOUNTED 2026-08-30 (rail-fix unit): commit b0778bd9 ("fix(campaign): bridge
# builds the digest-bound boundary receipt the reducer requires") added
# hooks/tests/campaign-boundary-receipt-e2e.test.sh, whose bridge-fixture
# roster literal carries a genuine `reviewer_engine: 'fixture-reviewer',` line
# — a real Population B member (not a frozen-fixture false positive). Bound
# moves 27 -> 28.
# RECOUNTED 2026-09-24 (node-call consolidation): resolve-dispatch-topology.test.sh
# Case 17 now pins the topology `judge` against a partial roster config carrying
# `- reviewer_engine: judge-engine-17` (no consult/discuss key) — a genuine
# Population B member. Bound moves 40 -> 41. Same change adds
# resolve-review-loop-pins-per-role.test.sh, whose two-role pin fixture config
# carries `- reviewer_engine: cur-rev` (no consult/discuss key) — also a genuine
# member. Bound moves 41 -> 42.
# RECOUNTED 2026-09-24 (w1b row 122 residue-mission fixture): commit 1b2e2485
# added hooks/tests/dispatch-lifecycle-residue-mission.test.sh, whose roster
# fixture carries a genuine `- reviewer_engine: claude-opus` line — a real
# Population B member (cleanroom/rail behavior, not a frozen-fixture false
# positive and not this suite). Bound moves 42 -> 43.
# 2026-10-03: the exact-count pins that lived here (A raw 10, B 46, explicit-switch 8) were replaced by the
# named-member invariants below; the RECOUNTED history above explains what each count guarded.
# Population B: INVARIANT, not a count. Every file matching 'reviewer_engine:' under hooks/
# must either (a) pin consult_dispatch/discuss_dispatch explicitly (a `- consult_dispatch:` or
# `- discuss_dispatch:` roster line, so it never rides a changed default), or (b) be a named
# member of POP_B_DEFAULT_ALLOW (path|reason) — reviewed as resolving via the default. A new
# matching file that does neither FAILS with its path named; adding a compliant or listed
# file never requires editing a number.
POP_B_DEFAULT_ALLOW='hooks/tests/fixtures/review-loop-roster.pre-ssot-2026-11-06.md|frozen copy of the old built-in roster, used as a fixture roster; switches ride it on purpose
hooks/tests/resolve-review-loop-roster-overlay.test.sh|overlay fixtures that test the roster itself; the switches ride the roster on purpose
hooks/tests/plan-review-roster-admission.test.sh|only greps a config for a roster-shaped reviewer_engine line to decide whether to hand it over as the roster; consult/discuss not involved
hooks/tests/autopilot-cli.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/endpoints-cli.test.sh|partial roster override fixture for endpoint resolution (reviewer/implementer seats only); consult/discuss not tested
hooks/tests/rail-stage-writers.test.sh|in-process roster object literal for a stage-writer campaign fixture, never resolved from config; consult/discuss not involved
hooks/tests/autopilot-engine-boundary-resume.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/autopilot-engine-park-reserve.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/autopilot-engine-repair-branch.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/autopilot-engine-wall-expiry.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/autopilot-engine.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/engine-diff-lifetime.test.sh|in-process roster object literal for a temp-dir lifetime fixture, never resolved from config; consult/discuss not involved
hooks/tests/calendar-teeth-negative.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/campaign-boundary-receipt-e2e.test.sh|bridge-fixture roster literal
hooks/tests/campaign-dispatch-projection.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/campaign-intake-rejection-release.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/campaign-repair-engine-at-file-cap.test.sh|in-process roster object literal for an engine fixture, never resolved from config; consult/discuss not involved
hooks/tests/campaign-repair-at-file-cap.test.sh|in-process roster object literal for a seat-resume fixture, never resolved from config; consult/discuss not involved
hooks/tests/campaign-repair-revert-monotonic.test.sh|in-process roster object literal for a repair-revert fixture, never resolved from config; consult/discuss not involved
hooks/tests/campaign-resume-reviewing-phase.test.sh|in-process roster object literal for a seat-resume fixture, never resolved from config; consult/discuss not involved
hooks/tests/campaign-control-current-state.test.sh|in-process roster object literal handed to an injected-intake engine fixture, never resolved from config; consult/discuss not involved
hooks/tests/contract-parity.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/controller-boundary-budget-bridge.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/controller-execution-independent.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/decision-ledger-engine-adjudicate.test.sh|in-process roster object literal for an engine fixture, never resolved from config; consult/discuss not involved
hooks/tests/dispatch-contract-artifact.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/dispatch-detach.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/dispatch-detached-campaign-authority.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/dispatch-hetero-contract.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/engine-lifecycle-observation.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/final-panel-kimi-agy-intake.test.sh|kimi/agy final-panel intake fixture roster (lands with the in-flight release)
hooks/tests/final-panel-seat-resume.test.sh|in-process roster object literal for a seat-resume fixture, never resolved from config; consult/discuss not involved
hooks/tests/lib/final-panel-seat-xproc-driver.js|in-process roster object literal for a seat-resume fixture, never resolved from config; consult/discuss not involved
hooks/tests/lib/review-candidate-driver.js|in-process roster object literal built from seat fixtures for a review-candidate fixture, never resolved from config; consult/discuss not involved
hooks/tests/review-candidate.test.sh|in-process roster object literals passed straight to the candidate builder, never resolved from config; consult/discuss not involved
hooks/tests/lib/boundary-resume-terminal-driver.js|in-process roster object literal for a seat-resume fixture, never resolved from config; consult/discuss not involved
hooks/tests/fixtures/implementation-campaign/probe-red-baseline.js|campaign probe fixture roster literal
hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md|frozen pre-D6 shipped-template copy
hooks/tests/fixtures/review-loop-config.frozen-2026-09-13.md|frozen 2026-09-13 review-loop config fixture
hooks/tests/implementation-campaign-dogfood.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/implementation-campaign-routing.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/implementation-campaign-state-snapshot-contract.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/implementation-campaign-state.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/lib.sh|write_d4_strict_roster_fixture helper roster
hooks/tests/managed-rail-core-engine.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/mission-routing-campaign-bridge.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/mission-runtime-v2.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/p6d-gates-manifest.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/provider-readiness-consumer.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/qc-panel-honesty.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/resolve-dispatch-topology.test.sh|Case 17 partial roster pinning the topology judge
hooks/tests/resolve-review-loop-a.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/resolve-review-loop-b.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/resolve-review-loop-d.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/resolve-review-loop-pins-per-role.test.sh|two-role pin fixture config
hooks/tests/resolve-review-loop-standing-pin.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/review-loop-runner.test.sh|partial roster fixture, resolves consult/discuss via the default
hooks/tests/cloud-fallback.test.sh|reviewer-seat config fixtures for the cloud-fallback rung; consult/discuss not involved
hooks/tests/cloud-optin-gate.test.sh|consult_dispatch pinned on inside a single-line printf (the anchored POP_B_PINNED grep cannot see it); discuss_dispatch rides the off default; cloud-fallback opt-in fixture whose own subject is the cloud opt-in gate
hooks/tests/dispatch-git-env.test.sh|heredoc roster fixture pinned to two fixture seats (reviewer/implementer only); consult/discuss not involved
hooks/tests/resolve-review-loop-agy-carbon-default.test.sh|reviewer-seat roster fixtures testing the default carbon-high pick and its fallback rung; consult/discuss not involved
hooks/tests/resolve-review-loop-agy-carbon-policy.test.sh|reviewer-seat config fixtures for the carbon reviewer policy default; consult/discuss not involved
hooks/tests/hetero-endpoint-fallback.test.sh|in-process roster object literal for an endpoint-fallback review-loop fixture, never resolved from config; consult/discuss not involved'
POP_B_MATCHED="$(git -C "$REPO_ROOT" grep -l 'reviewer_engine:' -- hooks/ ":!$SELF" 2>/dev/null | sort -u)"
POP_B_PINNED="$(git -C "$REPO_ROOT" grep -lE '^\s*-\s*(consult|discuss)_dispatch\s*:' -- hooks/ ":!$SELF" 2>/dev/null | sort -u)"
POP_B_UNREVIEWED=""
while IFS= read -r p; do
  [ -n "$p" ] || continue
  grep -qxF "$p" <<<"$POP_B_PINNED" && continue
  printf '%s\n' "$POP_B_DEFAULT_ALLOW" | cut -d'|' -f1 | grep -qxF "$p" && continue
  POP_B_UNREVIEWED="$POP_B_UNREVIEWED $p"
done <<< "$POP_B_MATCHED"
assert_eq "" "$POP_B_UNREVIEWED" "Population B: every 'reviewer_engine:' file pins the switches explicitly or is a named POP_B_DEFAULT_ALLOW member (unreviewed paths listed)"
POP_B_STALE=""
while IFS='|' read -r p _; do
  # Same universe as POP_B_MATCHED (git grep sees tracked files only): an entry is stale only if it
  # is TRACKED and does not match. A file that merely exists on disk (untracked, mid-rename, not yet
  # added by a parallel hand) is outside the grep's view, so calling it stale is a false red (BL-0104).
  git -C "$REPO_ROOT" ls-files --error-unmatch -- "$p" >/dev/null 2>&1 || continue
  grep -qxF "$p" <<<"$POP_B_MATCHED" || POP_B_STALE="$POP_B_STALE $p"
done <<< "$POP_B_DEFAULT_ALLOW"
assert_eq "" "$POP_B_STALE" "Population B: no allowlisted file exists without matching 'reviewer_engine:' (stale entries listed)"
# Markdown-list-style declaration only (`- consult_dispatch: on`) — NOT a bare
# substring match, which would also hit Population A's JS object-literal keys
# (`consult_dispatch: 'off',`, no leading dash) that legitimately reference the
# same field name for an unrelated reason (already covered above).
# EXCLUDED (Wave 2, D8/D9 landing): hooks/tests/dispatch-consult.test.sh and
# hooks/tests/dispatch-discuss.test.sh legitimately carry their own
# `- consult_dispatch: on` / `- discuss_dispatch: on` roster fixtures — those
# wrappers' OWN acceptance tests exercising the switch-on path, not a member
# of "Population B" (pre-existing, unrelated hooks/ roster configs that
# should all still resolve to the off default). Same false-positive class as
# SELF's own exclusion above.
# EXCLUDED (R9 reconciliation, docs/BACKLOG.md follow-up to plan §6 R9/§8
# ruling 7): hooks/tests/resolve-review-loop-role-admission.test.sh's own §8
# scoped-exception fixture carries a genuine `- consult_dispatch: on` roster
# to prove D7 admits a role-qualified cursor consult seat while the SAME row
# still leaves a different role list-gated — that file's own acceptance test
# for the switch-on path, not a member of "Population B" either.
# RECOUNTED (integration pass 1): three mini-repo fixtures were repinned to set
# consult_dispatch/discuss_dispatch explicitly (hooks/tests/dispatch-author-
# contract.test.sh, hooks/tests/dispatch-consult-hermetic.test.sh, hooks/tests/
# dispatch-contract.test.sh) — everything else in Population B still resolves
# through the default (now auto for consult_dispatch, off for discuss_dispatch).
# RECOUNTED (2026-09-11, plan P2b): hooks/tests/dispatch-contract-pin.test.sh
# joins both counts — its mini-repo rosters carry genuine `- reviewer_engine:`
# lines and pin consult_dispatch/discuss_dispatch off, exactly like the
# dispatch-contract.test.sh fixture it was modelled on. 28 -> 29 and 3 -> 4.
# RECOUNTED (2026-09-12, plan P3): hooks/tests/pending-revocation-fold.test.sh
# joins both counts for the same reason. Delta enumerated against origin/develop
# rather than inferred from the failure: the file-level diff of the Population B
# grep is exactly this one new path. 29 -> 30 and 4 -> 5.
# RECOUNTED (2026-09-23, CI repair): delta enumerated as a set difference against
# 304fc40a (the last recount) — exactly these ten paths, none of which sets
# consult_dispatch/discuss_dispatch (the explicit-switch count below stays 5):
#   autopilot-engine-boundary-resume (72d4d1be), autopilot-engine-park-reserve (8c622ee5),
#   autopilot-engine-repair-branch (6241e12e), autopilot-engine-wall-expiry (6fbf1084),
#   campaign-intake-rejection-release (9fb2178b), implementation-campaign-state-snapshot-
#   contract (6490815c), managed-rail-core-engine (620ef6ed), resolve-review-loop-standing-
#   pin (d2bdccba), lib.sh (write_d4_strict_roster_fixture, 607bbf9f), and the frozen
#   fixture fixtures/review-loop-config.frozen-2026-09-13.md (86c168c5, frozen-fixture
#   false-positive class). 30 -> 40; 5 unchanged.
# RECOUNTED (2026-09-23, same CI repair, second count only): hooks/tests/context-window.test.sh's
# hermetic resolver roster (5eb415e4) pins `- consult_dispatch: off` so the auto-knob
# native-fallback warning cannot mask its window-warning assertions. It has no
# `reviewer_engine:` line (not a Population B file) but the explicit-switch grep below is
# file-wide, so it counts. 5 -> 6.
# RECOUNTED (2026-09-24, w1b row 122): the same dispatch-lifecycle-residue-
# mission.test.sh fixture also sets `- consult_dispatch: off` and
# `- discuss_dispatch: off` (counts once as a file). 6 -> 7.
# RECOUNTED (2026-10-03, wave-B row 4): hooks/tests/dispatch-author-va-pin.test.sh carries
# a genuine `- reviewer_engine: claude-opus` roster line (Population B 45 -> 46) and also
# sets `- consult_dispatch: off` / `- discuss_dispatch: off` (counts once). 7 -> 8.
DISPATCH_CONSULT_TEST="hooks/tests/dispatch-consult.test.sh"
DISPATCH_DISCUSS_TEST="hooks/tests/dispatch-discuss.test.sh"
ROLE_ADMISSION_TEST="hooks/tests/resolve-review-loop-role-admission.test.sh"
# Explicit-switch pinning is now part of the Population B invariant above (a file that pins is compliant); no count remains.

# ── 4b. Schema three-way equality ───────────────────────────────────────────
SCHEMA_3WAY_OUT="$(node <<'NODE'
const path = require('path');
const schema = require(path.join(process.env.REPO_ROOT, 'schemas', 'review-loop-contract.schema.json'));
const propertyKeys = new Set(Object.keys(schema.properties));
const fieldOrder = new Set(schema['x-field-order']);
const required = new Set(schema.required);
const ALWAYS_ON_EXCEPTIONS = new Set(['brain_seat']);
// Declared in properties only, emitted conditionally (cn_models: only when set
// to deny; model_source: only when a hub route-table override/default rerouted
// the reviewer) — same set as scripts/check-contract-schema.js.
const CONDITIONAL_PROPERTIES = new Set(['cn_models', 'model_source']);
const problems = [];
for (const k of propertyKeys) if (!fieldOrder.has(k) && !CONDITIONAL_PROPERTIES.has(k)) problems.push(`props-not-in-order:${k}`);
for (const k of CONDITIONAL_PROPERTIES) if (!propertyKeys.has(k) || fieldOrder.has(k) || required.has(k)) problems.push(`conditional-field-misplaced:${k}`);
for (const k of fieldOrder) if (!propertyKeys.has(k)) problems.push(`order-not-in-props:${k}`);
for (const k of fieldOrder) {
  if (ALWAYS_ON_EXCEPTIONS.has(k)) continue;
  if (!required.has(k)) problems.push(`order-not-required:${k}`);
}
for (const k of required) {
  if (!fieldOrder.has(k) || ALWAYS_ON_EXCEPTIONS.has(k)) problems.push(`required-not-always-on:${k}`);
}
if (!propertyKeys.has('consult_dispatch') || !required.has('consult_dispatch')) problems.push('consult_dispatch-not-three-way');
if (!propertyKeys.has('discuss_dispatch') || !required.has('discuss_dispatch')) problems.push('discuss_dispatch-not-three-way');
console.log(problems.length === 0 ? 'three-way-ok' : problems.join('\n'));
NODE
)"
assert_eq "three-way-ok" "$SCHEMA_3WAY_OUT" "schema properties == x-field-order == required for the always-on field set, incl. consult_dispatch/discuss_dispatch"

CONTRACT_SCHEMA_OUT="$(node "$REPO_ROOT/scripts/check-contract-schema.js" 2>&1)"; CONTRACT_SCHEMA_EXIT=$?
assert_eq "0" "$CONTRACT_SCHEMA_EXIT" "check-contract-schema.js exits 0 on canonical schema/shell"
assert_contains "$CONTRACT_SCHEMA_OUT" "three-way equality" "check-contract-schema.js runs the three-way equality assertion"

# ── 5. Migration negative ───────────────────────────────────────────────────
# A pre-widening roster JSON (resolved by the pinned pre-D6 commit's OWN resolver against
# its own template — genuinely lacks consult_dispatch/discuss_dispatch) fed to
# the NEW src/engine/resolve-review-loop.js must fail loudly naming the
# missing field, never a silent pass, never a default-filled success.
export OLD_JSON
MIGRATION_OUT="$(node <<'NODE'
const path = require('path');
const { validateReviewLoopConfig } = require(path.join(process.env.REPO_ROOT, 'src', 'engine', 'resolve-review-loop.js'));
const oldJson = JSON.parse(process.env.OLD_JSON);
try {
  validateReviewLoopConfig(oldJson);
  console.log('SILENTLY-PASSED');
} catch (e) {
  console.log(e.message);
}
NODE
)"
# The validator reports the FIRST missing field in its check order; fields added
# after D6 (ladder_start_rung_judgment, v2.36.x) are checked before consult_dispatch,
# so the named field moves as the contract grows. The property under test is
# "fails loudly naming a missing field" — never which one comes first. That
# consult_dispatch itself is still required is pinned field-specifically by the
# three-way schema check above (`required.has('consult_dispatch')`).
assert_contains "$MIGRATION_OUT" "missing field: " "pre-widening roster JSON fails loudly, naming a missing field"
assert_not_contains "$MIGRATION_OUT" "SILENTLY-PASSED" "migration negative never silently passes"

# ── 6. Behavioral parity through the real wrapper entry points ─────────────
# scripts/dispatch-consult.sh (D8) and scripts/dispatch-discuss.js (D9) have
# now landed (Wave 2 of docs/plans/_archive/2026/08/2026-08-28-consult-discuss-qualification.md).
# Both wrappers own switch resolution themselves (round-2 finding [6]), so
# there is a real entry point to drive here: invoke each directly, with the
# shipped template, against a fail-hard shadow dispatch-author.sh that records
# an invocation marker and exits 99 if ever spawned.
#   consult: the shipped template says consult_dispatch: auto, and since
#   2026-09-07 (unknown-escalation ladder P2, G1 R5) a resolved `auto` is LIVE —
#   the previous guard accepted only the literal `on`, so the shipped default
#   never dispatched. With an empty topology ladder the resolver falls back to
#   claude-native, and the rail must reach the transport (marker present, then
#   exit non-zero because the shadow fails hard). It must NOT refuse switch_off.
#   discuss: discuss_dispatch stays off in the template ⇒ exits non-zero BEFORE
#   any transport spawn.
SHADOW_AUTHOR_MARKER="$TEST_TMP/step6-shadow-invoked"
SHADOW_AUTHOR_BIN="$TEST_TMP/step6-shadow-dispatch-author.sh"
cat > "$SHADOW_AUTHOR_BIN" <<EOF
#!/usr/bin/env bash
echo "SHADOW INVOKED" >> "$SHADOW_AUTHOR_MARKER"
exit 99
EOF
chmod +x "$SHADOW_AUTHOR_BIN"

STEP6_Q="$TEST_TMP/step6-question.txt"
printf 'a bounded question\n' > "$STEP6_Q"
STEP6_ARTIFACT="$TEST_TMP/step6-artifact.diff"
printf 'diff --git a/x b/x\n+line\n' > "$STEP6_ARTIFACT"
STEP6_TOPO_EMPTY="$TEST_TMP/step6-topology-empty.json"
printf '%s\n' '{ "schema_version": 1, "generated_at": "2026-09-07T00:00:00.000Z", "host": "test-host", "consult_ladder": [] }' > "$STEP6_TOPO_EMPTY"
CONSULT_STDOUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" AUTOPILOT_TOPOLOGY_FILE="$STEP6_TOPO_EMPTY" "$REPO_ROOT/scripts/dispatch-consult.sh" \
  --question-file "$STEP6_Q" --artifact "$STEP6_ARTIFACT" --dispatch-author-bin "$SHADOW_AUTHOR_BIN" 2>/dev/null)"
CONSULT_EXIT=$?
assert_neq "0" "$CONSULT_EXIT" "shipped-template dispatch-consult.sh exits non-zero against the fail-hard shadow"
assert_not_contains "$CONSULT_STDOUT" '"status": "switch_off"' "shipped-template (consult_dispatch auto) is LIVE — never refused as switch_off (G1 R5 guard fix)"
assert_file_exists "$SHADOW_AUTHOR_MARKER" "dispatch-consult.sh with the shipped template reaches the transport (auto is live)"
rm -f "$SHADOW_AUTHOR_MARKER"

STEP6_BUNDLE="$TEST_TMP/step6-bundle.json"
cat > "$STEP6_BUNDLE" <<'JSON'
{"round_id":"r1","question":"a bounded question","transcript":[],
 "artifacts":[{"id":"a1","kind":"diff","text":"diff --git a/x b/x\n+line"}],
 "axes":[{"id":"ax1","claim_vector":["c1"]}],"taken_axes":[]}
JSON
DISCUSS_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" node "$REPO_ROOT/scripts/dispatch-discuss.js" \
  --bundle-file "$STEP6_BUNDLE" --dispatch-author-bin "$SHADOW_AUTHOR_BIN" 2>&1 >/dev/null)"
DISCUSS_EXIT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" node "$REPO_ROOT/scripts/dispatch-discuss.js" \
  --bundle-file "$STEP6_BUNDLE" --dispatch-author-bin "$SHADOW_AUTHOR_BIN" >/dev/null 2>&1; echo $?)"
assert_neq "0" "$DISCUSS_EXIT" "shipped-template (discuss_dispatch off) dispatch-discuss.js exits non-zero"
assert_contains "$DISCUSS_OUT" "discuss_dispatch" "dispatch-discuss.js off-path message names discuss_dispatch"
assert_file_absent "$SHADOW_AUTHOR_MARKER" "dispatch-discuss.js with the shipped template never spawns the shadow transport"

# ── 7. Exit codes unchanged across existing admission fixtures ─────────────
EXIT_TEMPLATE_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$SHIPPED_TEMPLATE" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_eq "0" "$EXIT_TEMPLATE_JSON" "shipped-template resolve exit code unchanged (0)"

BAD_ENUM_CFG="$TEST_TMP/bad-enum.md"
printf -- '- allow_same_runner_dual_seat: not-a-real-value\n' > "$BAD_ENUM_CFG"
REVIEW_LOOP_CONFIG_OVERRIDE="$BAD_ENUM_CFG" bash "$SCRIPT" >/dev/null 2>&1
assert_eq "3" "$?" "pre-existing invalid-enum admission fixture (allow_same_runner_dual_seat) still exits 3, unchanged"

DUAL_SEAT_CFG="$TEST_TMP/dual-seat.md"
printf -- '- implementer_runner: codex\n- allow_same_runner_dual_seat: off\n' > "$DUAL_SEAT_CFG"
REVIEW_LOOP_CONFIG_OVERRIDE="$DUAL_SEAT_CFG" bash "$SCRIPT" >/dev/null 2>&1
assert_eq "3" "$?" "pre-existing dual-seat admission fixture still exits 3, unchanged"

HELP_EXIT="$(bash "$SCRIPT" --help >/dev/null 2>&1; echo $?)"
assert_eq "0" "$HELP_EXIT" "--help exit code unchanged (0)"

BOGUS_EXIT="$(bash "$SCRIPT" --bogus x >/dev/null 2>&1; echo $?)"
assert_eq "2" "$BOGUS_EXIT" "unknown-flag exit code unchanged (2)"

# Explicit unknown value on the new switches is exit 3 (D6 design: fail-closed).
BAD_CONSULT_CFG="$TEST_TMP/bad-consult-dispatch.md"
printf -- '- consult_dispatch: maybe\n' > "$BAD_CONSULT_CFG"
REVIEW_LOOP_CONFIG_OVERRIDE="$BAD_CONSULT_CFG" bash "$SCRIPT" >/dev/null 2>&1
assert_eq "3" "$?" "explicit invalid consult_dispatch value exits 3"
BAD_DISCUSS_CFG="$TEST_TMP/bad-discuss-dispatch.md"
printf -- '- discuss_dispatch: maybe\n' > "$BAD_DISCUSS_CFG"
REVIEW_LOOP_CONFIG_OVERRIDE="$BAD_DISCUSS_CFG" bash "$SCRIPT" >/dev/null 2>&1
assert_eq "3" "$?" "explicit invalid discuss_dispatch value exits 3"

# ── Mirror parity, made concrete ────────────────────────────────────────────
CODEX_SCHEMA="$REPO_ROOT/platforms/codex/plugin/schemas/review-loop-contract.schema.json"
CODEX_SHELL="$REPO_ROOT/platforms/codex/plugin/scripts/resolve-review-loop.sh"
CODEX_TEMPLATE="$REPO_ROOT/platforms/codex/plugin/project-config-template/review-loop-config.md"
assert_file_exists "$CODEX_SCHEMA" "codex mirror schema exists"
assert_file_exists "$CODEX_SHELL" "codex mirror resolver exists"

MIRROR_SCHEMA_OUT="$(node <<'NODE'
const path = require('path');
const canonical = require(path.join(process.env.REPO_ROOT, 'schemas', 'review-loop-contract.schema.json'));
const mirror = require(path.join(process.env.REPO_ROOT, 'platforms', 'codex', 'plugin', 'schemas', 'review-loop-contract.schema.json'));
const problems = [];
for (const field of ['consult_dispatch', 'discuss_dispatch']) {
  const cProp = canonical.properties[field];
  const mProp = mirror.properties[field];
  if (!mProp) { problems.push(`missing-in-mirror:${field}`); continue; }
  if (JSON.stringify([...cProp.enum].sort()) !== JSON.stringify([...(mProp.enum || [])].sort())) {
    problems.push(`enum-drift:${field}`);
  }
  if (canonical['x-field-order'].indexOf(field) !== mirror['x-field-order'].indexOf(field)) {
    problems.push(`field-order-position-drift:${field}`);
  }
  if (canonical.required.indexOf(field) !== mirror.required.indexOf(field)) {
    problems.push(`required-position-drift:${field}`);
  }
}
console.log(problems.length === 0 ? 'mirror-schema-ok' : problems.join('\n'));
NODE
)"
assert_eq "mirror-schema-ok" "$MIRROR_SCHEMA_OUT" "codex mirror schema carries both fields with identical enum, x-field-order position, and required position"

CODEX_MIRROR_3WAY_OUT="$(node "$REPO_ROOT/platforms/codex/plugin/scripts/check-contract-schema.js" 2>&1)"; CODEX_MIRROR_3WAY_EXIT=$?
assert_eq "0" "$CODEX_MIRROR_3WAY_EXIT" "codex mirror check-contract-schema.js exits 0 (same three-way equality check, run against the mirror)"

CODEX_SHELL_JSON="$(REVIEW_LOOP_CONFIG_OVERRIDE="$CODEX_TEMPLATE" bash "$CODEX_SHELL" 2>/dev/null)"; CODEX_SHELL_EXIT=$?
assert_eq "0" "$CODEX_SHELL_EXIT" "codex mirror resolver exits 0 on its own shipped template"
assert_eq "auto" "$(json_get "$CODEX_SHELL_JSON" consult_dispatch)" "codex mirror resolver emits consult_dispatch: auto on the shipped template"
assert_eq "off" "$(json_get "$CODEX_SHELL_JSON" discuss_dispatch)" "codex mirror resolver emits discuss_dispatch: off on the shipped template"

# ── 8. Switch-on requires a non-empty seat tuple (tuple integrity, not D7 ───
# qualification) — cross-family review finding, round 2, 2026-08-28: both
# switches previously accepted `on` with a wholly-empty seat tuple, silently
# no-op'ing an enabled rail. Plan §4 D6: "On + an empty seat tuple ⇒ exit 3".
ON_EMPTY_CONSULT_CFG="$TEST_TMP/on-empty-consult.md"
printf -- '- consult_dispatch: on\n' > "$ON_EMPTY_CONSULT_CFG"
ON_EMPTY_CONSULT_ERR="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_EMPTY_CONSULT_CFG" bash "$SCRIPT" 2>&1 >/dev/null)"
ON_EMPTY_CONSULT_EXIT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_EMPTY_CONSULT_CFG" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_eq "3" "$ON_EMPTY_CONSULT_EXIT" "consult_dispatch=on with a wholly-empty consult seat tuple exits 3"
assert_contains "$ON_EMPTY_CONSULT_ERR" "consult_dispatch=on requires consult_engine, consult_runner, and consult_effort" \
  "consult_dispatch=on + empty tuple error names the switch and the missing seat fields"

ON_EMPTY_DISCUSS_CFG="$TEST_TMP/on-empty-discuss.md"
printf -- '- discuss_dispatch: on\n' > "$ON_EMPTY_DISCUSS_CFG"
ON_EMPTY_DISCUSS_ERR="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_EMPTY_DISCUSS_CFG" bash "$SCRIPT" 2>&1 >/dev/null)"
ON_EMPTY_DISCUSS_EXIT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_EMPTY_DISCUSS_CFG" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_eq "3" "$ON_EMPTY_DISCUSS_EXIT" "discuss_dispatch=on with a wholly-empty discuss seat tuple exits 3"
assert_contains "$ON_EMPTY_DISCUSS_ERR" "discuss_dispatch=on requires discuss_engine, discuss_runner, and discuss_effort" \
  "discuss_dispatch=on + empty tuple error names the switch and the missing seat fields"

# Partial tuple (engine set, runner/effort still empty) + switch on must also
# exit 3 — caught earlier by the pre-existing wholly-empty-or-full tuple
# self-consistency check (line ~437-455), which fires before the new
# switch-on check is ever reached for a partial (as opposed to wholly-empty)
# tuple. Different message, same fail-closed outcome — not just the
# wholly-empty case silently passing.
ON_PARTIAL_CONSULT_CFG="$TEST_TMP/on-partial-consult.md"
printf -- '- consult_engine: gpt-5.6\n- consult_dispatch: on\n' > "$ON_PARTIAL_CONSULT_CFG"
ON_PARTIAL_CONSULT_ERR="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_PARTIAL_CONSULT_CFG" bash "$SCRIPT" 2>&1 >/dev/null)"
ON_PARTIAL_CONSULT_EXIT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_PARTIAL_CONSULT_CFG" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_eq "3" "$ON_PARTIAL_CONSULT_EXIT" "consult_dispatch=on with only consult_engine set (runner/effort empty) exits 3"
assert_contains "$ON_PARTIAL_CONSULT_ERR" "consult tuple must be wholly empty or include engine, runner, and effort" \
  "consult_dispatch=on + partial tuple error names the consult tuple integrity requirement"

# ── 9. Switch-on with a fully-populated seat tuple resolves fine at the ────
# tuple-integrity layer (D7's role-qualification gate — role evidence or a
# matching operator override — now DOES exist and DOES run for this seat;
# an unexpired override isolates the tuple-integrity assertion from D7's own
# admission matrix, which hooks/tests/resolve-review-loop-consult-discuss-
# gate.test.sh covers case-by-case).
ON_FULL_OVR="$TEST_TMP/on-full-override.json"
cat > "$ON_FULL_OVR" <<'JSON'
{"schema":1,"overrides":[
  {"engine":"gpt-5.6","runner":"codex","role":"consult","reason":"tuple-integrity fixture","operator":"cookys","expires":"2099-01-01"},
  {"engine":"gpt-5.6","runner":"codex","role":"discuss","reason":"tuple-integrity fixture","operator":"cookys","expires":"2099-01-01"}
]}
JSON

ON_FULL_CONSULT_CFG="$TEST_TMP/on-full-consult.md"
printf -- '- consult_engine: gpt-5.6\n- consult_runner: codex\n- consult_effort: high\n- consult_dispatch: on\n' > "$ON_FULL_CONSULT_CFG"
ON_FULL_CONSULT_JSON="$(AUTOPILOT_QUALIFICATION_OVERRIDE="$ON_FULL_OVR" REVIEW_LOOP_CONFIG_OVERRIDE="$ON_FULL_CONSULT_CFG" bash "$SCRIPT" 2>/dev/null)"; ON_FULL_CONSULT_EXIT=$?
assert_eq "0" "$ON_FULL_CONSULT_EXIT" "consult_dispatch=on with a fully-populated consult seat tuple + override does not exit 3 at the tuple-integrity layer"
assert_eq "on" "$(json_get "$ON_FULL_CONSULT_JSON" consult_dispatch)" "fully-populated consult_dispatch=on resolves with consult_dispatch: on in the output"

ON_FULL_DISCUSS_CFG="$TEST_TMP/on-full-discuss.md"
printf -- '- discuss_engine: gpt-5.6\n- discuss_runner: codex\n- discuss_effort: high\n- discuss_dispatch: on\n' > "$ON_FULL_DISCUSS_CFG"
ON_FULL_DISCUSS_JSON="$(AUTOPILOT_QUALIFICATION_OVERRIDE="$ON_FULL_OVR" REVIEW_LOOP_CONFIG_OVERRIDE="$ON_FULL_DISCUSS_CFG" bash "$SCRIPT" 2>/dev/null)"; ON_FULL_DISCUSS_EXIT=$?
assert_eq "0" "$ON_FULL_DISCUSS_EXIT" "discuss_dispatch=on with a fully-populated discuss seat tuple + override does not exit 3 at the tuple-integrity layer"
assert_eq "on" "$(json_get "$ON_FULL_DISCUSS_JSON" discuss_dispatch)" "fully-populated discuss_dispatch=on resolves with discuss_dispatch: on in the output"

# Without the override (and without a qualification row), the SAME
# fully-populated tuple now correctly exits 3 — the D7 vacuum this plan
# closes (plan §0a): switch on + no evidence + no override refuses for
# EVERY runner, not only the declarative UNQUALIFIED_RUNNERS list.
ON_FULL_CONSULT_NOEVIDENCE_EXIT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$ON_FULL_CONSULT_CFG" bash "$SCRIPT" >/dev/null 2>&1; echo $?)"
assert_eq "3" "$ON_FULL_CONSULT_NOEVIDENCE_EXIT" "consult_dispatch=on with a fully-populated tuple but NO evidence and NO override exits 3 (D7's vacuum-closing gate)"

# ── 10. JS validator mirrors the same switch-on ⇒ tuple check ──────────────
export ON_FULL_CONSULT_JSON
JS_ON_EMPTY_OUT="$(node <<'NODE'
const path = require('path');
const { validateReviewLoopConfig } = require(path.join(process.env.REPO_ROOT, 'src', 'engine', 'resolve-review-loop.js'));
const base = JSON.parse(process.env.ON_FULL_CONSULT_JSON);
base.consult_dispatch = 'on';
base.consult_engine = '';
base.consult_runner = '';
base.consult_effort = '';
try {
  validateReviewLoopConfig(base);
  console.log('SILENTLY-PASSED');
} catch (e) {
  console.log(e.message);
}
NODE
)"
assert_contains "$JS_ON_EMPTY_OUT" "consult_dispatch=on" "JS validator rejects consult_dispatch=on with an emptied-out consult tuple, naming the switch"
assert_not_contains "$JS_ON_EMPTY_OUT" "SILENTLY-PASSED" "JS validator never silently accepts consult_dispatch=on with an empty tuple"

JS_ON_FULL_OUT="$(node <<'NODE'
const path = require('path');
const { validateReviewLoopConfig } = require(path.join(process.env.REPO_ROOT, 'src', 'engine', 'resolve-review-loop.js'));
const value = JSON.parse(process.env.ON_FULL_CONSULT_JSON);
try {
  validateReviewLoopConfig(value);
  console.log('validated-ok');
} catch (e) {
  console.log('validate-failed:' + e.message);
}
NODE
)"
assert_eq "validated-ok" "$JS_ON_FULL_OUT" "JS validator accepts the real fully-populated consult_dispatch=on resolver output"

# ── 9. BL-0230: when the qc panel consumes the whole consult ladder, the native
# fallback warning must NAME the excluded engines (and why), so the asker can see
# which families were skipped and declare a consult seat. The panel member is never
# reused as the consult seat.
# RED at 0b04208d6c648da760c4ec8b993ce0976317513c: warning is the generic
# "no qualified consult seat on this host after qc_panel exclusion" with no engine named.
BL0230_TOPO="$TEST_TMP/bl0230-topology.json"
cat > "$BL0230_TOPO" <<'JSON'
{ "schema_version": 1, "generated_at": "2026-10-23T00:00:00.000Z", "host": "test-host",
  "consult_ladder": [
    { "rung": "gemini-flash/high@agy", "engine": "gemini-flash", "effort": "high", "runner": "agy", "family": "google", "endpoint": "", "role_source": "consult" }
  ] }
JSON
BL0230_CFG="$TEST_TMP/bl0230-cfg.md"
cat > "$BL0230_CFG" <<'EOF'
consult_dispatch: auto
qc_panel: gemini-flash
qc_panel_runners: agy
qc_panel_efforts: high
qc_panel_endpoints: @none
EOF
BL0230_OUT="$(REVIEW_LOOP_CONFIG_OVERRIDE="$BL0230_CFG" AUTOPILOT_TOPOLOGY_FILE="$BL0230_TOPO" bash "$SCRIPT" 2>/dev/null)"
BL0230_WARN="$(json_get "$BL0230_OUT" capability_warnings)"
assert_eq "native-fallback" "$(json_get "$BL0230_OUT" consult_resolved_from)" "BL-0230: fully-consumed ladder still falls back to native (qc seat never doubles as consult)"
assert_contains "$BL0230_WARN" "excluded:" "BL-0230: fallback warning has an excluded list"
assert_contains "$BL0230_WARN" "gemini-flash/high@agy (qc_panel member)" "BL-0230: fallback warning names the excluded engine and why"

finalize_test
