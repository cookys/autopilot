#!/usr/bin/env bash
# resolve-review-loop.sh — resolve the per-project review-loop engine roster + loop
# policy → JSON. Turns the hand-typed "/l5 generation-adversarial heterogeneous"
# prompt into DATA consumed by /l5 (ceo-agent level-front-door). Sibling of
# resolve-qc-gate.sh / resolve-doa.sh — same precedence chain.
#
# Usage:
#   scripts/resolve-review-loop.sh                 # emit resolved config JSON
#   scripts/resolve-review-loop.sh --field reviewer_engine   # one raw field (for shell)
#   scripts/resolve-review-loop.sh --check-scorecard --scorecard-scope-file <scope.json>
#     --scorecard-identity-file <identity.json>   # exact evidence-required gate
#   Risk inputs (optional): --source-trust high|low --diff-lines N --protected-path 0|1
#     --oracle-available 0|1 --security-surface 0|1  (drive deterministic review_risk)
#   --check-scorecard  # include scorecard gate signal in output (opt-in, no extra keys by default)
#   --scale-by-capability  # config: density_scaling (on|off). Scale verification density by capability tier and risk. Low/unknown fail-closed upward; high-tier/low-risk caps cheap rounds and emits verify_first.
#   --enforce  # OPT-IN hard gate: exit 3 (still emits JSON/field) when the policy says BLOCK
#              # — a high-risk change whose required cross-family decorrelation is unsatisfied
#              # (e.g. "panel spans 1 distinct famil(y/ies), 2 required").
#              # Default (no --enforce) stays exit-0 data mode like resolve-doa/resolve-qc-gate;
#              # the resolver REPORTS, the caller (depth-0 loop / pre-push) ENFORCES.
#
# Order of precedence (the first existing file is the "repo file"):
#   1. $REVIEW_LOOP_CONFIG_OVERRIDE
#   2. $PWD/.claude/review-loop-config.md          (consuming project's cwd)
#   3. $REPO_ROOT/.claude/review-loop-config.md    (autopilot's own repo, dogfood)
#   4. project-config-template/review-loop-config.md  (the roster itself)
# The template is the only roster (unreadable = exit 3). A repo file is overlaid on it by
# scripts/lib/roster-overlay.js: seat fields belong inside an override block
# (`- override: <group> | until YYYY-MM-DD | <reason>` + the group's whole field set). A group that does
# not qualify is IGNORED, not fatal: that whole group falls back to the roster, one stderr line per group
# names the file, the field names and the fix, and at most 8 such lines are printed. Exit 3 stays for an
# unreadable roster or repo file only. JSON gains roster_overrides: [{group, until, reason}] for the
# overrides that actually applied.
# REVIEW_LOOP_ROSTER_TEMPLATE (TEST-ONLY) replaces the roster file; REVIEW_LOOP_CONFIG_OVERRIDE only chooses the repo-layer file and
# follows the same overlay rules (it never bypasses the roster).
#
# Output: JSON — the authoritative field set lives in schemas/review-loop-contract.schema.json
#   (SSOT; drift-gated by scripts/check-contract-schema.js). Core roster fields:
#   reviewer_* / implementer_* / verification_author_* seats, loop policy
#   (loop_max_rounds, loop_convergence_verdict, spec_review, independent_harness),
#   qc_panel(+aggregation, min_panel_size), risk tier (review_risk, required_review_families,
#   l1_required, cross_family_*), endpoints, fallback ladder + preferences, telemetry
#   (work_domain, domain_source, capability_state_source, quota_*), source / config_path.
# (qc_panel = disjoint-family terminal gate; warns on stderr if the panel shares the
#  implementer family. qc_panel_aggregation: union-on-verified-critical; majority forbidden.
#  review_diff_scope: how much the per-round reviewer reads — full | incremental-mitigated.)
#
#   plan-review roster stop (default, no flag): a `--field` query for a plan-review roster field
#              # (plan_review, plan_review_resolved_from, plan_review_same_family_as_depth0,
#              # plan_reviewer_*, plan_deep_reviewer_*) with plan_review=auto whose roster cannot be
#              # resolved from config or topology (stale topology without plan_review_panel, or no
#              # qualified seat) would silently fall back to opus@claude-native, the depth-0 family.
#              # It exits 4 instead (still prints the field) and lists on stderr the qualified seats,
#              # a recommended pair and the command that writes it. The whole-JSON output and every
#              # other field are unchanged, so hooks keep working. Scripts cannot prompt (agy
#              # sandbox, headless -p): the CALLER asks the owner, or headless applies the
#              # recommended pair and logs a decision. To accept the single-family fallback
#              # deliberately, set `plan_review_allow_native_fallback: on` in the review-loop config.
#
# Exit codes: 0 success / 2 usage / 3 invalid or inconsistent config / 4 plan-review roster
#   incomplete (plan-review roster --field query only; 3 wins when both apply).

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: the fleet model pool owns the agy defaults and renames
# (lib/agy-model-alias.sh: agy_default_model <role>, agy_rename_model <model>). An unreadable lib
# leaves the static slug and no rename in place, so resolution never depends on it.
_AGY_POOL_LIB="$SCRIPT_DIR/lib/agy-model-alias.sh"
if [[ -r "$_AGY_POOL_LIB" ]]; then
  # shellcheck source=lib/agy-model-alias.sh
  . "$_AGY_POOL_LIB"
fi

# Built-in defaults for NON-SEAT knobs only. Seats (reviewer / implementer / verification author /
# qc_panel / consult / discuss) have no built-in values: the roster is
# project-config-template/review-loop-config.md, the only place seats are written, and a repo
# file overlays it through scripts/lib/roster-overlay.js (see "roster overlay" below).
DEF_MAX_ROUNDS="5"
DEF_CONVERGE="SHIP-AS-IS"
DEF_SPEC_REVIEW="on"
DEF_PLAN_REVIEW="auto"
DEF_PLAN_MAX_GENERATIONS="2"
DEF_PLAN_MAX_WALL_SECONDS="7200"
DEF_PLAN_GROWTH_WARN_RATIO="1.25"
DEF_PLAN_GROWTH_STOP_RATIO="1.50"
DEF_HARNESS="on"
# Engines with recorded reviewer calibration/spike evidence (qc_panel: all-calibrated preset;
# a preset list, not the default roster).
QC_ALL_CALIBRATED="gpt-6.1-sol, claude-opus-5-5, gemini-flash, grok-4.7, MiniMax-M3"
DEF_QC_AGG="union-on-verified-critical"
DEF_IN_RAIL_REVIEW="auto"
DEF_PROVIDER_READINESS_RECEIPT_TTL_SECONDS="300"
DEF_PROVIDER_READINESS_FAMILY_CONSTRAINT="different"
# review_diff_scope: how much the per-round reviewer reads.
#   full                  — re-read the whole base..HEAD diff every round (safe; cost
#                           grows O(n) with the accumulating diff). DEFAULT.
#   incremental-mitigated — read prev-round..HEAD, but ALSO re-read the full content of
#                           files touched this round + a standing invariants list, do a
#                           full re-read every few rounds / on critical-path touches, and
#                           ALWAYS a final full base..HEAD review before merge. Cheaper on
#                           long loops; only safe WITH those mitigations (naive
#                           incremental-only misses cross-file regressions). Architect-
#                           reviewed 2026-06-26; pairs with independent_harness running the
#                           FULL suite, not just touched-file tests.
DEF_DIFF_SCOPE="full"
DEF_MIN_PANEL_SIZE="3"
DEF_ON_ENGINE_UNAVAILABLE="cloud-fallback"
# consult_dispatch / discuss_dispatch (v2.34.44+, D6): whether the consult/discuss
# RAIL is live (scripts/dispatch-consult.sh / dispatch-discuss.js), independent of
# whether the seat tuple above is configured. DEFAULT OFF on both — off is today's
# behavior byte-for-byte: the seat stays data a caller may read by hand, no new
# dispatch, no new refusal. The switch-ON qualification gate (role evidence /
# override enforcement) is implemented further below (D7, "the keystone") —
# this field plumbing only defines/reads the switch itself.
DEF_CONSULT_DISPATCH="auto"
DEF_DISCUSS_DISPATCH="off"
# unknown_escalation (unknown-escalation ladder, plan
# project/plans/_archive/2026/09/2026-09-07-unknown-escalation-ladder.md P2): whether
# scripts/probe-unknown.js may recommend and receipt climbs. Same tri-state
# shape as consult_dispatch. DEFAULT auto = ON (owner ruling 2026-09-07: a
# switch, default on in every mode) with budgets 2/1/1; `on` requires the three
# budgets explicitly (exit 3 otherwise); `off` ⇒ capability_warnings line, the
# probe recommends none with reason knob-off. The knob value is never rewritten.
DEF_UNKNOWN_ESCALATION="auto"
DEF_UNKNOWN_BUDGET_U1="2"
DEF_UNKNOWN_BUDGET_U2="1"
DEF_UNKNOWN_BUDGET_U3="1"
DEF_HETERO_REVIEW="auto"
# Board ruling 2026-08-27: dual-seat occupancy by an UNQUALIFIED (override-admitted)
# runner is configurable but DEFAULT CLOSED. See the schema description for why the
# axis is the runner and not the model family.
DEF_ALLOW_DUAL_SEAT="off"
# in-loop reviewer family-conflict policy (engine reviewDiff): fallback = walk the
# cross-family qualified scorecard ladder; block = hard-block (pre-v2.32.25 behavior).
# Garbage → block (fail-closed: the engine treats anything but "fallback" as block).
DEF_ON_FAMILY_CONFLICT="fallback"
# review_fresh_context (BL-0111, owner ruling 2026-10-13): on = a reviewer dispatch that
# would continue an existing provider session is refused at dispatch; off = legal but the
# review receipt is stamped. Garbage -> on (fail-closed: keep the stricter posture).
DEF_REVIEW_FRESH_CONTEXT="on"

# ── UNQUALIFIED RUNNERS (role-admission table) ──────────────────────────────
# A runner listed here is nameable in a roster (its token is in the runner enums)
# but has NO recorded qualification for ANY role. Naming one in a seat is REFUSED
# (exit 3) unless AUTOPILOT_QUALIFICATION_OVERRIDE carries a matching, unexpired
# entry for that engine/runner/role — in which case the seat is admitted, warned
# about on stderr, and recorded in override_admitted_seats.
#
# WHY A DECLARED LIST RATHER THAN A DERIVATION. There is no 1:1 map from runner
# token to harness capability record: cc-shim, anthropic-compatible,
# kimi and pi have no record at all, so "absent record => unqualified" would
# refuse rosters that ship today, and "absent record => qualified" would mean
# DELETING cursor.json opens the gate. The list is therefore explicit AND
# mechanically reconciled: hooks/tests/resolve-review-loop-role-admission.test.sh
# fails if any runner enum token has a capability record with status "unverified"
# and is missing from this list. Same inline-seed-table + same-commit-ritual shape
# as scripts/check-canonical-invariants.sh.
#
# Today the set is exactly {cursor}: src/harness/capabilities/cursor.json is
# status "unverified", tier H0, all eight capability fields "unverified", and
# Phase 5 (Stage-1 implementer qualification) of the cursor-cli-adaptor plan has
# not run. copilot-cli is also "unverified" but is not a runner enum token.
#
# 🔴 This list is NOT a qualification ledger and membership in a runner enum is
# NOT evidence of anything. The enum says "spellable"; this table says "needs an
# operator override to be routed". ADR-0001: an override is a recorded operator
# decision re-derived from the override file on every resolve — never an
# attestation, never tamper-evidence.
UNQUALIFIED_RUNNERS="cursor"

FIELD=""
SOURCE_TRUST=""
CONFIG_PATH=""
DIFF_LINES=0
PROTECTED_PATH=0
VERIFY_STRENGTH_ARG=""
ORACLE_AVAILABLE=1
SECURITY_SURFACE=0
PRIOR_STATUS="none"
ENFORCE=0
CHECK_SCORECARD=0
SCORECARD_SCOPE_FILE=""
SCORECARD_IDENTITY_FILE=""
SCALE_BY_CAPABILITY=0
DWORK_DOMAIN="mixed"
DOMAIN_SOURCE="none"
AUTO_DOMAIN=0
AUTO_RANGE="changed"
CAPABILITY_STATE=""
# Optional: bytes of input the caller intends to feed the resolved seats. When set, the
# resolver reports (never silently rewrites) a seat whose context window cannot hold it.
INPUT_BYTES=0
STORE_PATH=""
NOW_VAL=""
SKILL_MODE_OVERRIDE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --field) FIELD="${2:-}"; shift 2 ;;
    --source-trust) SOURCE_TRUST="${2:-}"; shift 2 ;;
    --diff-lines) DIFF_LINES="${2:-}"; shift 2 ;;
    --protected-path) PROTECTED_PATH="${2:-}"; shift 2 ;;
    --oracle-available) ORACLE_AVAILABLE="${2:-}"; shift 2 ;;
    --prior-status) PRIOR_STATUS="${2:-}"; shift 2 ;;
    --security-surface) SECURITY_SURFACE="${2:-}"; shift 2 ;;
    --capability-state) CAPABILITY_STATE="${2:-}"; shift 2 ;;
    --input-bytes) INPUT_BYTES="${2:-0}"; shift 2 ;;
    --store) STORE_PATH="${2:-}"; shift 2 ;;
    --now) NOW_VAL="${2:-}"; shift 2 ;;
    --skill-mode) SKILL_MODE_OVERRIDE="${2:-}"; shift 2 ;;
    --verify-strength)
      VERIFY_STRENGTH_ARG="${2:-}"
      case "$VERIFY_STRENGTH_ARG" in
        weak|medium|strong|inconclusive) : ;;
        *) echo "invalid --verify-strength: $VERIFY_STRENGTH_ARG (must be weak|medium|strong|inconclusive)" >&2; exit 2 ;;
      esac
      shift 2
      ;;
    --domain)
      DOMAIN_OVERRIDE="${2:-}"
      case "$DOMAIN_OVERRIDE" in
        rust|backend-cli|frontend|docs|mixed) : ;;
        *) echo "invalid --domain: $DOMAIN_OVERRIDE" >&2; exit 2 ;;
      esac
      DWORK_DOMAIN="$DOMAIN_OVERRIDE"
      DOMAIN_SOURCE="explicit"
      shift 2
      ;;
    --auto-domain)
      AUTO_DOMAIN=1
      shift
      if [[ "${1:-}" != --* && "${1:-}" != "" && ( "$1" == *..* || "$1" == *...* ) ]]; then
        AUTO_RANGE="$1"
        shift
      else
        AUTO_RANGE="changed"
      fi
      ;;
    --check-scorecard) CHECK_SCORECARD=1; shift ;;
    --scorecard-scope-file) SCORECARD_SCOPE_FILE="${2:-}"; shift 2 ;;
    --scorecard-identity-file) SCORECARD_IDENTITY_FILE="${2:-}"; shift 2 ;;
    --enforce) ENFORCE=1; shift ;;
    --scale-by-capability) SCALE_BY_CAPABILITY=1; shift ;;
    -h|--help) sed -n '2,56p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

# shellcheck source=lib/json-emit.sh
. "$(dirname "$0")/lib/json-emit.sh"
# shellcheck source=lib/resolve-config.sh
. "$(dirname "$0")/lib/resolve-config.sh"
# shellcheck source=lib/json-fields.sh
. "$(dirname "$0")/lib/json-fields.sh"

# --- locate the config file (4-tier -r ladder) ---
resolve_config_ladder "review-loop-config.md" "REVIEW_LOOP_CONFIG_OVERRIDE" "builtin-default"

# --- roster overlay ---
# The template is the only roster. Unreadable template = exit 3 (no silent built-in values).
# When the ladder picked a repo file, scripts/lib/roster-overlay.js builds the effective config
# (roster groups, with a repo override group replacing the roster's group as a whole; non-seat
# knobs from the repo when written) in a temp file, and CONFIG points at it so every read_field
# below sees the effective view. CONFIG_ORIG stays the file the ladder chose: it is what
# config_path reports and where a relative brain_seat_identity_file resolves.
ROSTER_TEMPLATE="${REVIEW_LOOP_ROSTER_TEMPLATE:-$REPO_ROOT/project-config-template/review-loop-config.md}"  # the env knob is TEST-ONLY
if [[ ! -r "$ROSTER_TEMPLATE" ]]; then
  echo "resolve-review-loop: roster template unreadable: $ROSTER_TEMPLATE" >&2
  exit 3
fi
CONFIG_ORIG="$CONFIG"
# A host topology is a regenerable cache that lives outside the repo; a rung naming a runner
# this checkout no longer knows (retired or unknown) is skipped with one warning instead of
# exit 3 (2026-11-14: a retired runner's rung killed every dispatch-consult). Sets _topo_file to
# a sanitized copy, once per run (no $( ) so the global and the cache survive). Unreadable or
# unparseable input keeps the original path: the readers below already handle that.
TOPO_EFFECTIVE=""
TOPO_SANITIZED_FOR=""
topology_sanitize() {
  if [[ -n "$TOPO_SANITIZED_FOR" && "$TOPO_SANITIZED_FOR" == "$_topo_file" ]]; then _topo_file="$TOPO_EFFECTIVE"; return 0; fi
  local src="$_topo_file"
  [[ -f "$src" ]] || return 0
  trap 'rm -f -- "${ROSTER_EFFECTIVE:-}" "${TOPO_EFFECTIVE:-}"' EXIT
  TOPO_EFFECTIVE="$(mktemp "${TMPDIR:-/tmp}/review-loop-topology.XXXXXX")" || return 0
  if node "$SCRIPT_DIR/lib/topology-runners.js" sanitize "$src" "$TOPO_EFFECTIVE"; then
    TOPO_SANITIZED_FOR="$src"
    _topo_file="$TOPO_EFFECTIVE"
  fi
}

ROSTER_OVERRIDES_JSON="[]"
if [[ -z "$CONFIG" || "$CONFIG" -ef "$ROSTER_TEMPLATE" ]]; then
  CONFIG="$ROSTER_TEMPLATE"
else
  ROSTER_EFFECTIVE=""
  trap 'rm -f -- "${ROSTER_EFFECTIVE:-}"' EXIT
  ROSTER_EFFECTIVE="$(mktemp "${TMPDIR:-/tmp}/review-loop-effective.XXXXXX")" || { echo "resolve-review-loop: cannot create effective config temp file" >&2; exit 3; }
  if ! ROSTER_OVERRIDES_JSON="$(node "$SCRIPT_DIR/lib/roster-overlay.js" --template "$ROSTER_TEMPLATE" --repo "$CONFIG" --out "$ROSTER_EFFECTIVE")"; then
    exit 3
  fi
  CONFIG="$ROSTER_EFFECTIVE"
fi

# A missing runner key may use the built-in default. An explicitly configured
# runner (including an empty value) is an operator decision and must never be
# rewritten to a different transport. Keep this stricter extraction local to
# runner fields so legacy fallback semantics for other fields remain unchanged.
config_has_field() {
  local config_path="$1" key="$2"
  [[ -n "$config_path" && -r "$config_path" ]] || return 1
  config_visible_lines "$config_path" | grep -iE "^[[:space:]]*-?[[:space:]]*${key}[[:space:]]*:" >/dev/null
}

read_explicit_field() {
  local config_path="$1" key="$2"
  config_visible_lines "$config_path" | grep -iE "^[[:space:]]*-?[[:space:]]*${key}[[:space:]]*:" 2>/dev/null \
    | head -1 \
    | sed -E "s/^[[:space:]]*-?[[:space:]]*${key}[[:space:]]*:[[:space:]]*//I" \
    | sed -E 's/[[:space:]]+$//'
}

REV_ENGINE="$(read_explicit_field "$CONFIG" reviewer_engine)"
REV_EFFORT="$(read_explicit_field "$CONFIG" reviewer_effort)"
REV_RUNNER="$(read_explicit_field "$CONFIG" reviewer_runner)"
IMPL_ENGINE="$(read_field "$CONFIG" implementer_engine "")"
IMPL_EFFORT="$(read_field "$CONFIG" implementer_effort "")"
IMPL_RUNNER="$(read_explicit_field "$CONFIG" implementer_runner)"
IMPL_LADDER_RAW="$(read_field "$CONFIG" implementer_ladder "")"
LADDER_START_RUNG_JUDGMENT="$(read_field "$CONFIG" ladder_start_rung_judgment "0")"
[[ "$LADDER_START_RUNG_JUDGMENT" =~ ^[01]$ ]] || LADDER_START_RUNG_JUDGMENT="0"
REV_ENDPOINT="$(read_field "$CONFIG" reviewer_endpoint "")"
REV_LIMITATION="$(read_field "$CONFIG" reviewer_limitation "")"
IMPL_ENDPOINT="$(read_field "$CONFIG" implementer_endpoint "")"
VER_AUTH_PRESENT="$(read_field "$CONFIG" verification_author_present "false")"
VER_AUTH_ENGINE="$(read_field "$CONFIG" verification_author_engine "")"
VER_AUTH_RUNNER="$(read_field "$CONFIG" verification_author_runner "")"
VER_AUTH_EFFORT="$(read_field "$CONFIG" verification_author_effort "")"
VER_AUTH_ENDPOINT="$(read_field "$CONFIG" verification_author_endpoint "")"
# Endpoint names feed dispatch-*.sh --endpoint (→ resolve-endpoint.sh env-var suffix); allow
# [A-Za-z0-9_] only (empty = none). A bad value → "" so it can't inject into the --endpoint
# arg or the emitted JSON (same fail-closed stance as resolve-endpoint.sh's NAME_RE).
[[ -z "$REV_ENDPOINT"  || "$REV_ENDPOINT"  =~ ^[A-Za-z0-9_]+$ ]] || { echo "resolve-review-loop: ignoring invalid reviewer_endpoint (must be [A-Za-z0-9_]): $REV_ENDPOINT" >&2; REV_ENDPOINT=""; }
[[ -z "$IMPL_ENDPOINT" || "$IMPL_ENDPOINT" =~ ^[A-Za-z0-9_]+$ ]] || { echo "resolve-review-loop: ignoring invalid implementer_endpoint (must be [A-Za-z0-9_]): $IMPL_ENDPOINT" >&2; IMPL_ENDPOINT=""; }
[[ -z "$VER_AUTH_ENDPOINT" || "$VER_AUTH_ENDPOINT" =~ ^[A-Za-z0-9_]+$ ]] || { echo "resolve-review-loop: invalid verification_author_endpoint (must be [A-Za-z0-9_]): $VER_AUTH_ENDPOINT" >&2; exit 3; }
# The exact MiniMax diff-only tuple has a recorded false-central-claim limitation.
# Keep calibration telemetry out of capability_warnings: that array is an operational
# dispatch channel. A diagnostic makes every exact-seat resolution non-silent, and
# the exact tuple unconditionally requires the limitation tag. The legacy
# reviewer_limitation_required field is compatibility metadata, never guard authority.
if [[ "$REV_ENGINE" == "MiniMax-M3" && "$REV_RUNNER" == "cc-shim" && "$REV_ENDPOINT" == "minimax" ]]; then
  echo "resolve-review-loop: ADVISORY — MiniMax-M3 diff-only reviewer limitation: 5/6 recorded central claims were false; findings require independent verification." >&2
  if [[ "$REV_LIMITATION" != "minimax-false-central-claim-5-of-6" ]]; then
    echo "resolve-review-loop: MiniMax-M3 cc-shim/minimax reviewer requires reviewer_limitation=minimax-false-central-claim-5-of-6" >&2
    exit 3
  fi
fi
case "$VER_AUTH_PRESENT" in
  true|false) ;;
  *)
    echo "resolve-review-loop: invalid verification_author_present (must be true|false): $VER_AUTH_PRESENT" >&2
    exit 3
    ;;
esac
if [[ "$VER_AUTH_PRESENT" == "false" ]]; then
  if [[ -n "$VER_AUTH_ENGINE" || -n "$VER_AUTH_RUNNER" || -n "$VER_AUTH_EFFORT" || -n "$VER_AUTH_ENDPOINT" ]]; then
    echo "resolve-review-loop: inconsistent verification_author tuple: present=false requires all empty values" >&2
    exit 3
  fi
else
  if [[ -z "$VER_AUTH_ENGINE" || -z "$VER_AUTH_RUNNER" || -z "$VER_AUTH_EFFORT" ]]; then
    echo "resolve-review-loop: incomplete verification_author tuple: present=true requires engine, runner, effort" >&2
    exit 3
  fi
  case "$VER_AUTH_RUNNER" in
    codex|agy|grok|cc-shim|anthropic-compatible|kimi|cursor|opencode) ;;
    *)
      echo "resolve-review-loop: invalid verification_author_runner (must be codex|agy|grok|cc-shim|anthropic-compatible|kimi|cursor|opencode): $VER_AUTH_RUNNER" >&2
      exit 3
      ;;
  esac
  case "$VER_AUTH_EFFORT" in
    default|low|medium|high|xhigh|max) ;;
    *)
      echo "resolve-review-loop: invalid verification_author_effort (must be default|low|medium|high|xhigh|max): $VER_AUTH_EFFORT" >&2
      exit 3
      ;;
  esac
fi
if [[ -n "$CONFIG_ORIG" ]]; then
  if ! CONFIG_DIR="$(cd "$(dirname -- "$CONFIG_ORIG")" 2>/dev/null && pwd -P)"; then
    echo "resolve-review-loop: unable to canonicalize config path from CONFIG: $CONFIG_ORIG" >&2
    exit 3
  fi
  CONFIG_PATH="$CONFIG_DIR/$(basename -- "$CONFIG_ORIG")"
fi
# Risk-tiered low-risk reviewer overlay (ADDITIVE): when BOTH keys are set the caller
# (/l5 /l6 front-door) uses this pair as the LOOP reviewer for computed review_risk=low;
# high risk always uses reviewer_engine/reviewer_effort. Empty = tiering off (unchanged
# behavior). Garbage effort → "" (tiering off), never a bogus effort value — the
# fail-safe direction is "review with the stronger incumbent", not "skip".
REV_ENGINE_LOW_RISK="$(read_field "$CONFIG" reviewer_engine_low_risk "")"
REV_EFFORT_LOW_RISK="$(read_field "$CONFIG" reviewer_effort_low_risk "")"
case "$REV_EFFORT_LOW_RISK" in
  ''|default|low|medium|high|xhigh|max) ;;
  *) echo "resolve-review-loop: ignoring invalid reviewer_effort_low_risk (must be default|low|medium|high|xhigh|max): $REV_EFFORT_LOW_RISK" >&2; REV_EFFORT_LOW_RISK="" ;;
esac
ON_FAMILY_CONFLICT="$(read_field "$CONFIG" on_family_conflict "$DEF_ON_FAMILY_CONFLICT")"
case "$ON_FAMILY_CONFLICT" in
  fallback|block) ;;
  *) echo "resolve-review-loop: invalid on_family_conflict (must be fallback|block): $ON_FAMILY_CONFLICT — using block (fail-closed)" >&2; ON_FAMILY_CONFLICT="block" ;;
esac
REVIEW_FRESH_CONTEXT="$(read_field "$CONFIG" review_fresh_context "$DEF_REVIEW_FRESH_CONTEXT")"
case "$REVIEW_FRESH_CONTEXT" in
  on|off) ;;
  *) echo "resolve-review-loop: invalid review_fresh_context (must be on|off): $REVIEW_FRESH_CONTEXT — using on (fail-closed)" >&2; REVIEW_FRESH_CONTEXT="on" ;;
esac
# Fallback preference lists (v2.32.26): HUMAN-ordered engine ids consulted by the
# engine's family-conflict fallback BEFORE ladder order (every candidate still
# passes all fallback guards). _low_risk applies when computed review_risk=low
# (empty = use the main list). Empty lists = pure ladder order (unchanged).
csv_to_json_array() { # csv -> compact-ish JSON array (qc_panel style ", " sep)
  local _raw="$1" _out="[" _first=1 _p
  IFS=',' read -ra _parts <<< "$_raw"
  for _p in "${_parts[@]}"; do
    _p="$(printf '%s' "$_p" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
    [[ -z "$_p" ]] && continue
    [[ $_first -eq 0 ]] && _out+=", "
    _out+="\"$(json_escape "$_p")\""
    _first=0
  done
  _out+="]"
  [[ "$_out" == "[]" || "$_out" == "[" ]] && _out="[]"
  printf '%s' "$_out"
}
REV_FB_PREF_RAW="$(read_field "$CONFIG" reviewer_fallback_preference "")"
REV_FB_PREF_LOW_RAW="$(read_field "$CONFIG" reviewer_fallback_preference_low_risk "")"
REV_FB_PREF_JSON="$(csv_to_json_array "$REV_FB_PREF_RAW")"
REV_FB_PREF_LOW_JSON="$(csv_to_json_array "$REV_FB_PREF_LOW_RAW")"
MAX_ROUNDS="$(read_field "$CONFIG" loop_max_rounds "$DEF_MAX_ROUNDS")"
CONVERGE="$(read_field "$CONFIG" loop_convergence_verdict "$DEF_CONVERGE")"
SPEC_REVIEW="$(read_field "$CONFIG" spec_review "$DEF_SPEC_REVIEW")"
PLAN_REVIEW="$(read_field "$CONFIG" plan_review "$DEF_PLAN_REVIEW")"
PLAN_ALLOW_NATIVE="$(read_field "$CONFIG" plan_review_allow_native_fallback "off")"
HETERO_REVIEW="$(read_field "$CONFIG" hetero_review "$DEF_HETERO_REVIEW")"
PLAN_REV_ENGINE="$(read_field "$CONFIG" plan_reviewer_engine "")"
PLAN_REV_EFFORT="$(read_field "$CONFIG" plan_reviewer_effort "")"
PLAN_REV_RUNNER="$(read_field "$CONFIG" plan_reviewer_runner "")"
PLAN_REV_ENDPOINT="$(read_field "$CONFIG" plan_reviewer_endpoint "")"
PLAN_DEEP_ENGINE="$(read_field "$CONFIG" plan_deep_reviewer_engine "")"
PLAN_DEEP_EFFORT="$(read_field "$CONFIG" plan_deep_reviewer_effort "")"
PLAN_DEEP_RUNNER="$(read_field "$CONFIG" plan_deep_reviewer_runner "")"
PLAN_DEEP_ENDPOINT="$(read_field "$CONFIG" plan_deep_reviewer_endpoint "")"
CONSULT_ENGINE="$(read_field "$CONFIG" consult_engine "")"
CONSULT_EFFORT="$(read_field "$CONFIG" consult_effort "")"
CONSULT_RUNNER="$(read_field "$CONFIG" consult_runner "")"
CONSULT_ENDPOINT="$(read_field "$CONFIG" consult_endpoint "")"
DISCUSS_ENGINE="$(read_field "$CONFIG" discuss_engine "")"
DISCUSS_EFFORT="$(read_field "$CONFIG" discuss_effort "")"
DISCUSS_RUNNER="$(read_field "$CONFIG" discuss_runner "")"
DISCUSS_ENDPOINT="$(read_field "$CONFIG" discuss_endpoint "")"
CONSULT_DISPATCH="$(read_field "$CONFIG" consult_dispatch "$DEF_CONSULT_DISPATCH")"
DISCUSS_DISPATCH="$(read_field "$CONFIG" discuss_dispatch "$DEF_DISCUSS_DISPATCH")"
UNKNOWN_ESCALATION="$(read_field "$CONFIG" unknown_escalation "$DEF_UNKNOWN_ESCALATION")"
UNKNOWN_BUDGET_U1_RAW="$(read_field "$CONFIG" unknown_budget_u1 "")"
UNKNOWN_BUDGET_U2_RAW="$(read_field "$CONFIG" unknown_budget_u2 "")"
UNKNOWN_BUDGET_U3_RAW="$(read_field "$CONFIG" unknown_budget_u3 "")"
ALLOW_DUAL_SEAT="$(read_field "$CONFIG" allow_same_runner_dual_seat "$DEF_ALLOW_DUAL_SEAT")"
PLAN_MAX_GENERATIONS="$(read_field "$CONFIG" plan_review_max_generations "$DEF_PLAN_MAX_GENERATIONS")"
PLAN_MAX_WALL_SECONDS="$(read_field "$CONFIG" plan_review_max_wall_seconds "$DEF_PLAN_MAX_WALL_SECONDS")"
PLAN_GROWTH_WARN_RATIO="$(read_field "$CONFIG" plan_review_growth_warn_ratio "$DEF_PLAN_GROWTH_WARN_RATIO")"
PLAN_GROWTH_STOP_RATIO="$(read_field "$CONFIG" plan_review_growth_stop_ratio "$DEF_PLAN_GROWTH_STOP_RATIO")"

case "$PLAN_REVIEW" in auto|on|off) ;; *)
  echo "resolve-review-loop: invalid plan_review (must be auto|on|off): $PLAN_REVIEW" >&2
  exit 3
esac
case "$HETERO_REVIEW" in auto|on|off) ;; *)
  echo "resolve-review-loop: invalid hetero_review (must be auto|on|off): $HETERO_REVIEW" >&2
  exit 3
esac
case "$PLAN_REV_RUNNER" in ''|codex|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn) ;; *)
  echo "resolve-review-loop: invalid plan_reviewer_runner: $PLAN_REV_RUNNER" >&2
  exit 3
esac
case "$PLAN_DEEP_RUNNER" in ''|codex|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn) ;; *)
  echo "resolve-review-loop: invalid plan_deep_reviewer_runner: $PLAN_DEEP_RUNNER" >&2
  exit 3
esac
case "$PLAN_REV_EFFORT" in ''|default|low|medium|high|xhigh|max) ;; *)
  echo "resolve-review-loop: invalid plan_reviewer_effort: $PLAN_REV_EFFORT" >&2
  exit 3
esac
case "$PLAN_DEEP_EFFORT" in ''|default|low|medium|high|xhigh|max) ;; *)
  echo "resolve-review-loop: invalid plan_deep_reviewer_effort: $PLAN_DEEP_EFFORT" >&2
  exit 3
esac
[[ -z "$PLAN_REV_ENDPOINT" || "$PLAN_REV_ENDPOINT" =~ ^[A-Za-z0-9_]+$ ]] || {
  echo "resolve-review-loop: invalid plan_reviewer_endpoint: $PLAN_REV_ENDPOINT" >&2
  exit 3
}
[[ -z "$PLAN_DEEP_ENDPOINT" || "$PLAN_DEEP_ENDPOINT" =~ ^[A-Za-z0-9_]+$ ]] || {
  echo "resolve-review-loop: invalid plan_deep_reviewer_endpoint: $PLAN_DEEP_ENDPOINT" >&2
  exit 3
}
# ── consult / discuss seat validation (same tuple discipline as plan_deep_reviewer:
# wholly empty, or engine+runner+effort all present) ───────────────────────────
for _seat in consult discuss; do
  case "$_seat" in
    consult) _s_eng="$CONSULT_ENGINE"; _s_eff="$CONSULT_EFFORT"; _s_run="$CONSULT_RUNNER"; _s_ep="$CONSULT_ENDPOINT" ;;
    discuss) _s_eng="$DISCUSS_ENGINE"; _s_eff="$DISCUSS_EFFORT"; _s_run="$DISCUSS_RUNNER"; _s_ep="$DISCUSS_ENDPOINT" ;;
  esac
  case "$_s_run" in
    ''|codex|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn) ;;
    *) echo "resolve-review-loop: invalid ${_seat}_runner: $_s_run" >&2; exit 3 ;;
  esac
  case "$_s_eff" in
    ''|default|low|medium|high|xhigh|max) ;;
    *) echo "resolve-review-loop: invalid ${_seat}_effort: $_s_eff" >&2; exit 3 ;;
  esac
  [[ -z "$_s_ep" || "$_s_ep" =~ ^[A-Za-z0-9_]+$ ]] || {
    echo "resolve-review-loop: invalid ${_seat}_endpoint: $_s_ep" >&2; exit 3; }
  if [[ -n "$_s_eng" || -n "$_s_run" || -n "$_s_eff" || -n "$_s_ep" ]]; then
    if [[ -z "$_s_eng" || -z "$_s_run" || -z "$_s_eff" ]]; then
      echo "resolve-review-loop: ${_seat} tuple must be wholly empty or include engine, runner, and effort" >&2
      exit 3
    fi
  fi
done

case "$ALLOW_DUAL_SEAT" in
  off|on) ;;
  *)
    echo "resolve-review-loop: invalid allow_same_runner_dual_seat (must be off|on): $ALLOW_DUAL_SEAT" >&2
    exit 3
    ;;
esac

# consult_dispatch / discuss_dispatch (D6 field validation; the switch-ON
# qualification gate over role evidence/overrides lives further below, D7).
case "$CONSULT_DISPATCH" in
  auto|on|off) ;;
  *)
    echo "resolve-review-loop: invalid consult_dispatch (must be auto|on|off): $CONSULT_DISPATCH" >&2
    exit 3
    ;;
esac
case "$DISCUSS_DISPATCH" in
  off|on) ;;
  *)
    echo "resolve-review-loop: invalid discuss_dispatch (must be off|on): $DISCUSS_DISPATCH" >&2
    exit 3
    ;;
esac
case "$UNKNOWN_ESCALATION" in
  auto|on|off) ;;
  *)
    echo "resolve-review-loop: invalid unknown_escalation (must be auto|on|off): $UNKNOWN_ESCALATION" >&2
    exit 3
    ;;
esac
# unknown_escalation budgets: `on` requires all three explicit non-negative
# integers; `auto` fills 2/1/1 for any that are missing; a present value must be
# a non-negative integer under every knob value (a knob-off budget typo is still
# a typo).
_unknown_budget_check() { # name raw default -> prints resolved value or exits 3
  local name="$1" raw="$2" def="$3"
  if [[ -z "$raw" ]]; then
    if [[ "$UNKNOWN_ESCALATION" == "on" ]]; then
      echo "resolve-review-loop: unknown_escalation=on requires $name (a non-negative integer)" >&2
      exit 3
    fi
    printf '%s' "$def"
    return
  fi
  if [[ ! "$raw" =~ ^[0-9]+$ ]]; then
    echo "resolve-review-loop: invalid $name (must be a non-negative integer): $raw" >&2
    exit 3
  fi
  printf '%s' "$raw"
}
UNKNOWN_BUDGET_U1="$(_unknown_budget_check unknown_budget_u1 "$UNKNOWN_BUDGET_U1_RAW" "$DEF_UNKNOWN_BUDGET_U1")" || exit 3
UNKNOWN_BUDGET_U2="$(_unknown_budget_check unknown_budget_u2 "$UNKNOWN_BUDGET_U2_RAW" "$DEF_UNKNOWN_BUDGET_U2")" || exit 3
UNKNOWN_BUDGET_U3="$(_unknown_budget_check unknown_budget_u3 "$UNKNOWN_BUDGET_U3_RAW" "$DEF_UNKNOWN_BUDGET_U3")" || exit 3
case "$UNKNOWN_ESCALATION" in
  on) UNKNOWN_RESOLVED_FROM="explicit" ;;
  off) UNKNOWN_RESOLVED_FROM="off" ;;
  *) UNKNOWN_RESOLVED_FROM="default" ;;
esac

# consult_dispatch/discuss_dispatch=on with an empty seat tuple is a
# misconfiguration, never a silent no-op (plan §4 D6, evidence-discipline §14).
# Tuple-presence only here — the switch-on QUALIFICATION gate over role
# evidence (D7) runs later, once the seat rows exist below.
if [[ "$CONSULT_DISPATCH" == "on" && ( -z "$CONSULT_ENGINE" || -z "$CONSULT_RUNNER" || -z "$CONSULT_EFFORT" ) ]]; then
  echo "resolve-review-loop: consult_dispatch=on requires consult_engine, consult_runner, and consult_effort" >&2
  exit 3
fi
if [[ "$DISCUSS_DISPATCH" == "on" && ( -z "$DISCUSS_ENGINE" || -z "$DISCUSS_RUNNER" || -z "$DISCUSS_EFFORT" ) ]]; then
  echo "resolve-review-loop: discuss_dispatch=on requires discuss_engine, discuss_runner, and discuss_effort" >&2
  exit 3
fi

if [[ "$HETERO_REVIEW" == "on" && ( -z "$REV_ENGINE" || -z "$REV_RUNNER" || -z "$REV_EFFORT" ) ]]; then
  echo "resolve-review-loop: hetero_review=on requires reviewer_engine, reviewer_runner, and reviewer_effort" >&2
  exit 3
fi

if [[ "$PLAN_REVIEW" == "on" && ( -z "$PLAN_REV_ENGINE" || -z "$PLAN_REV_RUNNER" || -z "$PLAN_REV_EFFORT" ) ]]; then
  echo "resolve-review-loop: plan_review=on requires plan_reviewer_engine, plan_reviewer_runner, and plan_reviewer_effort" >&2
  exit 3
fi
if [[ -n "$PLAN_DEEP_ENGINE" || -n "$PLAN_DEEP_RUNNER" || -n "$PLAN_DEEP_EFFORT" || -n "$PLAN_DEEP_ENDPOINT" ]]; then
  if [[ -z "$PLAN_DEEP_ENGINE" || -z "$PLAN_DEEP_RUNNER" || -z "$PLAN_DEEP_EFFORT" ]]; then
    echo "resolve-review-loop: plan_deep_reviewer tuple must be wholly empty or include engine, runner, and effort" >&2
    exit 3
  fi
fi
if ! { [[ "$PLAN_MAX_GENERATIONS" =~ ^[0-9]+$ ]] && [[ "$PLAN_MAX_GENERATIONS" -ge 1 ]] && [[ "$PLAN_MAX_GENERATIONS" -le 2 ]]; }; then
  echo "resolve-review-loop: plan_review_max_generations must be 1 or 2" >&2
  exit 3
fi
if ! { [[ "$PLAN_MAX_WALL_SECONDS" =~ ^[0-9]+$ ]] && [[ "$PLAN_MAX_WALL_SECONDS" -ge 1 ]] && [[ "$PLAN_MAX_WALL_SECONDS" -le 7200 ]]; }; then
  echo "resolve-review-loop: plan_review_max_wall_seconds must be 1..7200" >&2
  exit 3
fi
if ! node -e '
const warn = Number(process.argv[1]);
const stop = Number(process.argv[2]);
process.exit(Number.isFinite(warn) && Number.isFinite(stop) && warn > 0 && warn <= 1.25 && stop > warn && stop <= 1.5 ? 0 : 1);
' "$PLAN_GROWTH_WARN_RATIO" "$PLAN_GROWTH_STOP_RATIO"; then
  echo "resolve-review-loop: plan growth ratios must satisfy 0 < warn <= 1.25 < stop <= 1.50" >&2
  exit 3
fi
SKILL_MODE_REQ="$(read_field "$CONFIG" skill_mode "")"
if [[ -n "${SKILL_MODE_OVERRIDE:-}" ]]; then
  SKILL_MODE_REQ="$SKILL_MODE_OVERRIDE"
fi
[[ -z "$SKILL_MODE_REQ" ]] && SKILL_MODE_REQ="off"
# Enum-validate (config or override could carry arbitrary text, incl. quotes that would break
# the emitted JSON — gpt-5.5 batch3 review). Unknown → safe-default "off", same as other enums.
case "$SKILL_MODE_REQ" in
  off|prompt|native|auto) ;;
  *) SKILL_MODE_REQ="off" ;;
esac

if [[ -z "$CAPABILITY_STATE" ]]; then
  CAPABILITY_STATE="on"
fi
case "$CAPABILITY_STATE" in
  off) ;;
  *) CAPABILITY_STATE="on" ;;
esac
HARNESS="$(read_field "$CONFIG" independent_harness "$DEF_HARNESS")"
QC_PANEL_RAW="$(read_field "$CONFIG" qc_panel "")"
QC_PANEL_METADATA_CONFIGURED="true"
if config_has_field "$CONFIG" qc_panel; then
  QC_PANEL_METADATA_CONFIGURED="false"
  for _qc_metadata_field in qc_panel_runners qc_panel_efforts qc_panel_endpoints; do
    if config_has_field "$CONFIG" "$_qc_metadata_field"; then
      QC_PANEL_METADATA_CONFIGURED="true"
      break
    fi
  done
  QC_PANEL_RUNNERS_RAW="$(read_field "$CONFIG" qc_panel_runners "")"
  QC_PANEL_EFFORTS_RAW="$(read_field "$CONFIG" qc_panel_efforts "")"
  QC_PANEL_ENDPOINTS_RAW="$(read_field "$CONFIG" qc_panel_endpoints "")"
else
  QC_PANEL_RUNNERS_RAW=""
  QC_PANEL_EFFORTS_RAW=""
  QC_PANEL_ENDPOINTS_RAW=""
fi
QC_AGG="$(read_field "$CONFIG" qc_panel_aggregation "$DEF_QC_AGG")"
IN_RAIL_REVIEW="$(read_field "$CONFIG" in_rail_review "$DEF_IN_RAIL_REVIEW")"
PROVIDER_READINESS_RECEIPT_TTL_SECONDS="$(read_field "$CONFIG" provider_readiness_receipt_ttl_seconds "$DEF_PROVIDER_READINESS_RECEIPT_TTL_SECONDS")"
if ! [[ "$PROVIDER_READINESS_RECEIPT_TTL_SECONDS" =~ ^[0-9]+$ ]] \
    || [[ "$PROVIDER_READINESS_RECEIPT_TTL_SECONDS" -lt 1 ]] \
    || [[ "$PROVIDER_READINESS_RECEIPT_TTL_SECONDS" -gt 86400 ]]; then
  PROVIDER_READINESS_RECEIPT_TTL_SECONDS="$DEF_PROVIDER_READINESS_RECEIPT_TTL_SECONDS"
fi
PROVIDER_READINESS_FAMILY_CONSTRAINT="$(read_field "$CONFIG" provider_readiness_fallback_family_constraint "$DEF_PROVIDER_READINESS_FAMILY_CONSTRAINT")"
# Deliberate, recorded escape from strict /l5 byte-equal policy coverage.
# Empty = off (fail-closed, unchanged). Non-empty = the operator's reason, which
# provider-bootstrap surfaces on every derivation and records in the result.
STRICT_L5_POLICY_OVERRIDE="$(read_field "$CONFIG" strict_l5_policy_override "")"
case "$PROVIDER_READINESS_FAMILY_CONSTRAINT" in
  any|different) ;;
  *) PROVIDER_READINESS_FAMILY_CONSTRAINT="$DEF_PROVIDER_READINESS_FAMILY_CONSTRAINT" ;;
esac
DIFF_SCOPE="$(read_field "$CONFIG" review_diff_scope "$DEF_DIFF_SCOPE")"
# review_packet_deny_extra: comma-separated extra packet deny patterns (additive).
# Grammar is a projection of src/runners/review-packet.js otherGlobSyntax; the
# builder's normalizeDenyList is the owner. Empty ⇒ [].
PACKET_DENY_EXTRA_RAW="$(read_field "$CONFIG" review_packet_deny_extra "")"
packet_deny_extra_invalid() {
  local p="$1" _rest _seg
  [[ "$p" == /* ]] && return 0
  [[ -z "$p" ]] && return 0
  [[ "$p" == */ ]] && return 0
  _rest="$p"
  while :; do
    if [[ "$_rest" == */* ]]; then
      _seg="${_rest%%/*}"
      _rest="${_rest#*/}"
    else
      _seg="$_rest"
      _rest=""
    fi
    if [[ "$_seg" == "." || "$_seg" == ".." ]]; then
      return 0
    fi
    if [[ "$_seg" != "**" ]]; then
      if [[ "$_seg" == *"**"* ]]; then
        return 0
      fi
      if [[ "$_seg" == *[\?\[\]\{\}]* ]]; then
        return 0
      fi
    fi
    if [[ -z "$_seg" ]]; then
      return 0
    fi
    [[ -z "$_rest" ]] && break
  done
  return 1
}
PACKET_DENY_EXTRA_JSON="[]"
if [[ -n "$PACKET_DENY_EXTRA_RAW" ]]; then
  PACKET_DENY_EXTRA_JSON="["
  _pde_first=1
  _pde_i=0
  IFS=',' read -ra _PDE_PARTS <<< "$PACKET_DENY_EXTRA_RAW"
  for _pde in "${_PDE_PARTS[@]}"; do
    _pde="$(printf '%s' "$_pde" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
    if packet_deny_extra_invalid "$_pde"; then
      echo "resolve-review-loop: review_packet_deny_extra[${_pde_i}] invalid pattern: ${_pde}" >&2
      exit 3
    fi
    [[ $_pde_first -eq 0 ]] && PACKET_DENY_EXTRA_JSON+=", "
    PACKET_DENY_EXTRA_JSON+="\"$(json_escape "$_pde")\""
    _pde_first=0
    _pde_i=$((_pde_i + 1))
  done
  PACKET_DENY_EXTRA_JSON+="]"
fi
MIN_PANEL_SIZE="$(read_field "$CONFIG" min_panel_size "$DEF_MIN_PANEL_SIZE")"
CN_MODELS="$(read_field "$CONFIG" cn_models "allow")"
case "$CN_MODELS" in allow|deny) ;; *) CN_MODELS="deny" ;; esac
# Fail-safe: must be an integer >= 1, else fall back to the safe default. Standalone —
# NOT coupled to required_review_families (lens diversity != family decorrelation).
if ! { [[ "$MIN_PANEL_SIZE" =~ ^[0-9]+$ ]] && [[ "$MIN_PANEL_SIZE" -ge 1 ]]; }; then
  MIN_PANEL_SIZE="$DEF_MIN_PANEL_SIZE"
fi

ON_ENGINE_UNAVAILABLE="$(read_field "$CONFIG" on_engine_unavailable "$DEF_ON_ENGINE_UNAVAILABLE")"
case "$ON_ENGINE_UNAVAILABLE" in
  ask|solo-fallback|wait-reset|cloud-fallback) ;;
  *)
    echo "resolve-review-loop: ignoring invalid on_engine_unavailable (must be ask|solo-fallback|wait-reset|cloud-fallback): $ON_ENGINE_UNAVAILABLE" >&2
    ON_ENGINE_UNAVAILABLE="$DEF_ON_ENGINE_UNAVAILABLE"
    ;;
esac

DENSITY_SCALING_CFG="$(read_field "$CONFIG" density_scaling "off")"
case "$DENSITY_SCALING_CFG" in on|off) ;; *) DENSITY_SCALING_CFG="off" ;; esac

# Map an engine name → vendor family (for the decorrelation overlap warning).
family_of() {
  local e; e="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  # Same order as familyOfEngine: named vendors, then gemini/bison/flash.
  case "$e" in
    *minimax*|*abab*)                        echo minimax ;;
    *kimi*|*moonshot*)                       echo moonshot ;;
    *glm*|*zhipu*)                           echo zhipu ;;
    *grok*|*composer*)                       echo xai ;;
    *gpt*|*codex*|*o1*|*o3*|*o4*)            echo openai ;;
    *claude*|*opus*|*sonnet*|*haiku*)        echo anthropic ;;
    *qwen*|*qwq*)                            echo alibaba ;;
    *glimmer*|*inkling*)                     echo meta ;;
    *deepseek*)                              echo deepseek ;;
    *longcat*)                               echo meituan ;;
    *beam*)                                  echo reflection ;;
    *qoder*)                                 echo qoder ;;
    *gemini*|*flash*|*bison*)                echo google ;;
    *)                                       echo unknown ;;
  esac
}

# The gemini-flash alias resolves to the fleet model pool's agy reviewer default
# (lib/agy-model-alias.sh agy_default_model reviewer). Rails that accept a gemini-flash[-tier] alias
# still re-query `agy models` before spend and fail closed when the host has no match. This case arm
# is the only copy of the slug.
# Exam/qualification paths (AUTOPILOT_AGY_POOL_RENAME=off) keep the static slug.
normalize_agy_alias() {
  case "$1" in
    gemini-flash)
      if [[ "${AUTOPILOT_AGY_POOL_RENAME:-}" != "off" ]] && declare -F agy_default_model >/dev/null 2>&1; then
        printf '%s' "$(agy_default_model reviewer)"
      else
        printf '%s' 'gemini-4-neon-high'
      fi
      ;;
    *) printf '%s' "$1" ;;
  esac
}

# agy seat with no written retreat (Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ): the general retreat
# rule's first seat of a DIFFERENT family. Candidates come from the same routing-table.json (pace)
# lists the dispatch side walks — reviewer: fallback.reviewer; implementer: priority.implementer
# joined with noncq-pools.json + role_models.implementer — never codex, never a rung that needs an
# endpoint these fields cannot spell. Prints "<model>\t<effort>\t<runner>" for the first candidate
# whose family differs from the seat's (and from a declared verification author, so a synthesized
# rung cannot trip the Famguard below); prints nothing when no other family is available.
agy_cross_family_rung() { # $1 = reviewer|implementer, $2 = seat model
  local _seat_family _va_family _line _model _effort _runner _family
  _seat_family="$(family_of "$2")"
  [[ -n "$_seat_family" && "$_seat_family" != "unknown" ]] || return 0
  _va_family="unknown"
  if [[ "${VER_AUTH_PRESENT:-false}" == "true" ]]; then
    _va_family="$(family_of "${VER_AUTH_ENGINE:-}")"
  fi
  while IFS=$'\t' read -r _model _effort _runner; do
    [[ -n "$_model" && -n "$_effort" && -n "$_runner" ]] || continue
    _family="$(family_of "$_model")"
    [[ "$_family" == "unknown" || "$_family" == "$_seat_family" ]] && continue
    [[ "$_va_family" != "unknown" && "$_family" == "$_va_family" ]] && continue
    printf '%s\t%s\t%s' "$_model" "$_effort" "$_runner"
    return 0
  done < <(node -e '
const fs = require("fs");
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")) || {}; } catch (e) { return {}; } };
const roles = read(process.argv[1]);
const pools = read(process.argv[2]);
const role = process.argv[3];
const pace = (roles && roles.pace) || {};
const EFFORTS = new Set(["default", "low", "medium", "high", "xhigh", "max"]);
const out = [];
const push = (model, effort, runner, runners) => {
  const m = String(model || "").trim();
  const e = String(effort || "high").trim() || "high";
  const r = String(runner || "").trim();
  if (!m || !r || !EFFORTS.has(e) || !runners.has(r)) return;
  if (/[\s@#]/.test(m) || /[\s@#\/]/.test(r) || /[\s@#\/]/.test(e)) return;
  out.push([m, e, r].join("\t"));
};
if (role === "reviewer") {
  const runners = new Set(["agy", "grok", "cursor", "kimi"]);
  const list = (pace.fallback && Array.isArray(pace.fallback.reviewer)) ? pace.fallback.reviewer : [];
  for (const r of list) {
    if (!r || typeof r !== "object" || r.endpoint) continue;
    push(r.model || r.engine, r.effort, r.runner, runners);
  }
} else {
  const runners = new Set(["auto", "agy", "grok", "cc-shim", "pi", "claude-native", "cursor", "opencode", "kimi", "qoderclicn"]);
  const keys = Array.isArray(pace.priority && pace.priority.implementer) ? pace.priority.implementer : [];
  const roleModels = (pace.role_models && pace.role_models.implementer) || {};
  const index = new Map();
  const src = (pools && typeof pools === "object" && !Array.isArray(pools)) ? pools : {};
  for (const [k, v] of Object.entries(src)) {
    if (!v || typeof v !== "object") continue;
    const key = String(v.key || k || "").trim();
    if (key && !index.has(key)) index.set(key, v);
  }
  for (const raw of keys) {
    const k = String(raw || "").trim();
    if (!k || k === "codex") continue;
    const pool = index.get(k);
    if (!pool || pool.endpoint) continue;
    push(roleModels[k] || pool.model, pool.effort, pool.runner, runners);
  }
}
process.stdout.write(out.length ? out.join("\n") + "\n" : "");
' "$SCRIPT_DIR/lib/routing-table.json" "$SCRIPT_DIR/lib/noncq-pools.json" "$1" 2>/dev/null)
  return 0
}

# The reviewer seat is not expanded with the qc_panel loop above. A config that
# writes the alias (or inherits one) must emit the same slug.
REV_ENGINE="$(normalize_agy_alias "$REV_ENGINE")"

# Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: an agy reviewer / implementer seat that names an old model
# is renamed to its live id HERE, before the ladder synthesis, the cloud-fallback rungs and the
# family checks below are computed from it. The announcement goes to stderr only; stdout stays the
# JSON. Exam/qualification paths (AUTOPILOT_AGY_POOL_RENAME=off) never rename, and the "claude via
# agy" seat (agyclaude: an anthropic model on the agy rail) is not an agy pool seat, so it is left
# alone. *_CFG keeps the name the config wrote: the carbon rules below still recognise that seat.
REV_ENGINE_CFG="$REV_ENGINE"
IMPL_ENGINE_CFG="$IMPL_ENGINE"
if [[ "${AUTOPILOT_AGY_POOL_RENAME:-}" != "off" ]] && declare -F agy_rename_model >/dev/null 2>&1; then
  if [[ "$REV_RUNNER" == "agy" && -n "$REV_ENGINE" && "$(family_of "$REV_ENGINE")" == "google" ]]; then
    REV_ENGINE="$(agy_rename_model "$REV_ENGINE")"
  fi
  if [[ "$IMPL_RUNNER" == "agy" && -n "$IMPL_ENGINE" && "$(family_of "$IMPL_ENGINE")" == "google" ]]; then
    IMPL_ENGINE="$(agy_rename_model "$IMPL_ENGINE")"
  fi
fi

# Expand the "all-calibrated" preset to the calibrated 5-family roster if matched exactly (trimmed/case-insensitive)
_qc_panel_norm="$(printf '%s' "$QC_PANEL_RAW" | tr '[:upper:]' '[:lower:]' | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
if [[ "$_qc_panel_norm" == "all-calibrated" ]]; then
  QC_PANEL_RAW="$QC_ALL_CALIBRATED"
fi

# Parse qc_panel (comma list) → trimmed array + a JSON array string.
QC_PANEL=(); QC_PANEL_JSON="["
_first=1
IFS=',' read -ra _parts <<< "$QC_PANEL_RAW"
for _p in "${_parts[@]}"; do
  _p="$(printf '%s' "$_p" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  [[ -z "$_p" ]] && continue
  _p="$(normalize_agy_alias "$_p")"
  QC_PANEL+=("$_p")
  [[ $_first -eq 0 ]] && QC_PANEL_JSON+=", "
  QC_PANEL_JSON+="\"$(json_escape "$_p")\""
  _first=0
done
QC_PANEL_JSON+="]"
[[ ${#QC_PANEL[@]} -eq 0 ]] && QC_PANEL_JSON="[]"

# operator via PM 01M7XHF4: a local/qwen implementer cannot be reviewed by the same family.
# The completed run's seat wins over the configured implementer fields when dispatch exported it.
_excl="$SCRIPT_DIR/lib/local-reviewer-exclusion.js"
if [ -n "${AUTOPILOT_REVIEWED_IMPLEMENTER_RUNNER+x}" ]; then _impl_ex_runner="$AUTOPILOT_REVIEWED_IMPLEMENTER_RUNNER"; else _impl_ex_runner="$IMPL_RUNNER"; fi
if [ -n "${AUTOPILOT_REVIEWED_IMPLEMENTER_ENDPOINT+x}" ]; then _impl_ex_endpoint="$AUTOPILOT_REVIEWED_IMPLEMENTER_ENDPOINT"; else _impl_ex_endpoint="$IMPL_ENDPOINT"; fi
if [ -n "${AUTOPILOT_REVIEWED_IMPLEMENTER_MODEL+x}" ]; then _impl_ex_model="$AUTOPILOT_REVIEWED_IMPLEMENTER_MODEL"; else _impl_ex_model="$IMPL_ENGINE"; fi
if [[ -f "$_excl" ]] && node "$_excl" implementer-is-local --runner "$_impl_ex_runner" --endpoint "$_impl_ex_endpoint" --model "$_impl_ex_model"; then
  _kept_panel=()
  for _m in "${QC_PANEL[@]}"; do
    if node "$_excl" seat-dropped --runner "$_impl_ex_runner" --endpoint "$_impl_ex_endpoint" --model "$_impl_ex_model" --seat-model "$_m"; then
      continue
    fi
    _kept_panel+=("$_m")
  done
  if [[ ${#QC_PANEL[@]} -gt 0 && ${#_kept_panel[@]} -eq 0 ]]; then
    node "$_excl" refusal >&2
    exit 3
  fi
  if [[ ${#_kept_panel[@]} -ne ${#QC_PANEL[@]} ]]; then
    QC_PANEL=("${_kept_panel[@]}")
    QC_PANEL_JSON="["
    _first=1
    for _m in "${QC_PANEL[@]}"; do
      [[ $_first -eq 0 ]] && QC_PANEL_JSON+=", "
      QC_PANEL_JSON+="\"$(json_escape "$_m")\""
      _first=0
    done
    QC_PANEL_JSON+="]"
    [[ ${#QC_PANEL[@]} -eq 0 ]] && QC_PANEL_JSON="[]"
  fi
  _panel_csv=""
  for _m in "${QC_PANEL[@]}"; do
    [[ -n "$_panel_csv" ]] && _panel_csv+=","
    _panel_csv+="$_m"
  done
  _primary_rc=0
  _primary_out="$(node "$_excl" choose-primary --runner "$_impl_ex_runner" --endpoint "$_impl_ex_endpoint" --model "$_impl_ex_model" --seat-model "$REV_ENGINE" --seat-runner "$REV_RUNNER" --seat-endpoint "$REV_ENDPOINT" --panel "$_panel_csv")" || _primary_rc=$?
  if [[ "$_primary_rc" -eq 3 ]]; then
    printf '%s\n' "$_primary_out" >&2
    exit 3
  fi
  if [[ "$_primary_rc" -eq 0 && -n "$_primary_out" ]]; then
    REV_ENGINE="${_primary_out%%$'\n'*}"
    REV_RUNNER="auto"
    REV_ENDPOINT=""
  fi
fi
unset _excl _kept_panel _impl_ex_runner _impl_ex_endpoint _impl_ex_model _panel_csv _primary_out _primary_rc

# Exact QC companion metadata is positional and fail-closed. A model-only
# qc_panel remains valid for the legacy review controller, but readiness cannot
# invent its runner/effort/endpoint and therefore emits complete=false.
QC_PANEL_RUNNERS=()
QC_PANEL_EFFORTS=()
QC_PANEL_ENDPOINTS=()
for _raw_name in QC_PANEL_RUNNERS_RAW QC_PANEL_EFFORTS_RAW QC_PANEL_ENDPOINTS_RAW; do
  _raw_value="${!_raw_name}"
  _parsed=()
  IFS=',' read -ra _raw_parts <<< "$_raw_value"
  for _raw_part in "${_raw_parts[@]}"; do
    _raw_part="$(printf '%s' "$_raw_part" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
    [[ -n "$_raw_part" ]] && _parsed+=("$_raw_part")
  done
  case "$_raw_name" in
    QC_PANEL_RUNNERS_RAW) QC_PANEL_RUNNERS=("${_parsed[@]}") ;;
    QC_PANEL_EFFORTS_RAW) QC_PANEL_EFFORTS=("${_parsed[@]}") ;;
    QC_PANEL_ENDPOINTS_RAW) QC_PANEL_ENDPOINTS=("${_parsed[@]}") ;;
  esac
done

# A model-only panel intentionally has no exact readiness tuples. It remains a
# valid legacy review roster, while explicit companion metadata is validated.
QC_PANEL_SEATS_COMPLETE="$QC_PANEL_METADATA_CONFIGURED"
QC_PANEL_SEATS_JSON="[]"
if [[ "$QC_PANEL_METADATA_CONFIGURED" == "true" \
      && ( ${#QC_PANEL_RUNNERS[@]} -ne ${#QC_PANEL[@]} \
      || ${#QC_PANEL_EFFORTS[@]} -ne ${#QC_PANEL[@]} \
      || ${#QC_PANEL_ENDPOINTS[@]} -ne ${#QC_PANEL[@]} ) ]]; then
  QC_PANEL_SEATS_COMPLETE="false"
  for _qc_array_name in qc_panel_runners qc_panel_efforts qc_panel_endpoints; do
    case "$_qc_array_name" in
      qc_panel_runners) _qc_array_length=${#QC_PANEL_RUNNERS[@]} ;;
      qc_panel_efforts) _qc_array_length=${#QC_PANEL_EFFORTS[@]} ;;
      qc_panel_endpoints) _qc_array_length=${#QC_PANEL_ENDPOINTS[@]} ;;
    esac
    if [[ $_qc_array_length -ne ${#QC_PANEL[@]} ]]; then
      echo "resolve-review-loop: invalid $_qc_array_name length (must equal qc_panel length ${#QC_PANEL[@]}): $_qc_array_length — qc_panel_seats_complete=false, readiness fails closed" >&2
    fi
  done
fi
if [[ "$QC_PANEL_SEATS_COMPLETE" == "true" ]]; then
  for _i in "${!QC_PANEL[@]}"; do
    case "${QC_PANEL_RUNNERS[$_i]}" in
      codex|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn) ;;
      *)
        QC_PANEL_SEATS_COMPLETE="false"
        echo "resolve-review-loop: invalid qc_panel_runners[$_i] (must be codex|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn): ${QC_PANEL_RUNNERS[$_i]:-<empty>} — qc_panel_seats_complete=false, readiness fails closed" >&2
        ;;
    esac
    case "${QC_PANEL_EFFORTS[$_i]}" in
      default|low|medium|high|xhigh|max) ;;
      *)
        QC_PANEL_SEATS_COMPLETE="false"
        echo "resolve-review-loop: invalid qc_panel_efforts[$_i] (must be default|low|medium|high|xhigh|max): ${QC_PANEL_EFFORTS[$_i]:-<empty>} — qc_panel_seats_complete=false, readiness fails closed" >&2
        ;;
    esac
    if [[ "${QC_PANEL_ENDPOINTS[$_i]}" != "@none" \
          && ! "${QC_PANEL_ENDPOINTS[$_i]}" =~ ^[A-Za-z0-9_]+$ ]]; then
      QC_PANEL_SEATS_COMPLETE="false"
      echo "resolve-review-loop: invalid qc_panel_endpoints[$_i] (must be @none|^[A-Za-z0-9_]+$): ${QC_PANEL_ENDPOINTS[$_i]:-<empty>} — qc_panel_seats_complete=false, readiness fails closed" >&2
    fi
  done
fi
if [[ "$QC_PANEL_SEATS_COMPLETE" == "true" ]]; then
  QC_PANEL_SEATS_JSON="["
  _first=1
  for _i in "${!QC_PANEL[@]}"; do
    [[ $_first -eq 0 ]] && QC_PANEL_SEATS_JSON+=","
    _endpoint_json="null"
    if [[ "${QC_PANEL_ENDPOINTS[$_i]}" != "@none" ]]; then
      _endpoint_json="\"$(json_escape "${QC_PANEL_ENDPOINTS[$_i]}")\""
    fi
    QC_PANEL_SEATS_JSON+="{\"role\":\"qc\",\"runner\":\"$(json_escape "${QC_PANEL_RUNNERS[$_i]}")\",\"model\":\"$(json_escape "${QC_PANEL[$_i]}")\",\"effort\":\"$(json_escape "${QC_PANEL_EFFORTS[$_i]}")\",\"endpoint\":${_endpoint_json},\"family\":\"$(json_escape "$(family_of "${QC_PANEL[$_i]}")")\"}"
    _first=0
  done
  QC_PANEL_SEATS_JSON+="]"
fi
if [[ "$IN_RAIL_REVIEW" == "auto" ]]; then
  if [[ "$QC_PANEL_SEATS_COMPLETE" == "true" ]]; then
    IN_RAIL_REVIEW="panel"
  else
    IN_RAIL_REVIEW="single"
  fi
fi
if [[ "$IN_RAIL_REVIEW" == "panel" && "$QC_PANEL_SEATS_COMPLETE" != "true" ]]; then
  echo "resolve-review-loop: in_rail_review=panel requires qc_panel_seats_complete=true" >&2
  exit 3
fi

# Runner identity selects the actual transport. Unknown or blank explicit values
# fail loudly: silently substituting a different runner misattributes the review.
case "$REV_RUNNER" in
  codex|auto|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn) ;;
  *)
    echo "resolve-review-loop: invalid reviewer_runner (must be codex|auto|agy|grok|cc-shim|anthropic-compatible|claude-native|kimi|cursor|opencode|qoderclicn): ${REV_RUNNER:-<empty>}" >&2
    exit 3
    ;;
esac
case "$REV_EFFORT" in default|low|medium|high|xhigh|max) ;; *) echo "resolve-review-loop: invalid reviewer_effort (must be default|low|medium|high|xhigh|max): ${REV_EFFORT:-<empty>}" >&2; exit 3 ;; esac
# Hub route table (scripts/lib/route-table.js, via review-route-apply.js): the
# reviewer role may be rerouted by an override/default row. Runs after every
# REV_* format check and after the local-implementer exclusion above (which may
# rewrite REV_*), before any seat/qualification decision below. An override row
# beats the config and any repo `- override: reviewer` group (already merged
# into CONFIG by roster-overlay); a default row applies only with no such
# group. The helper never fails this script: any error keeps the seat as-is.
MODEL_SOURCE=""
if [[ -f "$SCRIPT_DIR/lib/review-route-apply.js" ]]; then
  _rt_has_reviewer_override=0
  [[ "$ROSTER_OVERRIDES_JSON" == *'"group":"reviewer"'* ]] && _rt_has_reviewer_override=1
  _rt_out="$(node "$SCRIPT_DIR/lib/review-route-apply.js" --impl-engine "$IMPL_ENGINE" --impl-runner "$IMPL_RUNNER" --impl-endpoint "$IMPL_ENDPOINT" --orig-engine "$REV_ENGINE" --orig-runner "$REV_RUNNER" --orig-endpoint "$REV_ENDPOINT" --has-reviewer-override "$_rt_has_reviewer_override" --cn-models "$CN_MODELS" --unqualified "$UNQUALIFIED_RUNNERS" 2>/dev/null || true)"
  if [[ -n "$_rt_out" ]]; then
    _rt_applied="$(printf '%s' "$_rt_out" | node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{process.exit(0)}process.stdout.write(j.applied?"1":"")' 2>/dev/null || true)"
    _rt_line="$(printf '%s' "$_rt_out" | node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{process.exit(0)}process.stdout.write(String(j.line||""))' 2>/dev/null || true)"
    [[ -n "$_rt_line" ]] && printf '%s\n' "$_rt_line" >&2
    if [[ "$_rt_applied" == "1" ]]; then
      REV_ENGINE="$(printf '%s' "$_rt_out" | node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{process.exit(0)}process.stdout.write(String(j.engine||""))' 2>/dev/null || true)"
      REV_RUNNER="$(printf '%s' "$_rt_out" | node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{process.exit(0)}process.stdout.write(String(j.runner||""))' 2>/dev/null || true)"
      REV_ENDPOINT="$(printf '%s' "$_rt_out" | node -e 'let j;try{j=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{process.exit(0)}process.stdout.write(String(j.endpoint||""))' 2>/dev/null || true)"
      if [[ -n "$REV_ENGINE" && -n "$REV_RUNNER" ]]; then
        REV_ENGINE="$(normalize_agy_alias "$REV_ENGINE")"
        REV_ENGINE_CFG="$REV_ENGINE"
        REV_ENGINE_LOW_RISK=""
        REV_EFFORT_LOW_RISK=""
        MODEL_SOURCE="$_rt_line"
      fi
    fi
  fi
  unset _rt_has_reviewer_override _rt_out _rt_applied _rt_line
fi
case "$IMPL_EFFORT" in default|low|medium|high|xhigh|max) ;; *) echo "resolve-review-loop: invalid implementer_effort (must be default|low|medium|high|xhigh|max): ${IMPL_EFFORT:-<empty>}" >&2; exit 3 ;; esac
case "$IMPL_RUNNER" in
  auto|codex|agy|grok|cc-shim|pi|claude-native|cursor|opencode|kimi|qoderclicn) ;;
  *)
    echo "resolve-review-loop: invalid implementer_runner (must be auto|codex|agy|grok|cc-shim|pi|claude-native|cursor|opencode|kimi|qoderclicn): ${IMPL_RUNNER:-<empty>}" >&2
    exit 3
    ;;
esac
# Optional implementer_ladder: comma list of engine/effort@runner, or 'auto'. Absent/empty
# ⇒ [] (the three implementer_* fields remain the single implicit rung).
CAP_WARNINGS_JSON="[]"
if [[ "$UNKNOWN_ESCALATION" == "off" ]]; then
  CAP_WARNINGS_JSON='["unknown_escalation off: the unknown-escalation ladder will not recommend or receipt climbs (probe-unknown.js reports reason knob-off)"]'
fi
IMPL_LADDER_JSON="[]"
if [[ "$IMPL_LADDER_RAW" == "auto" ]]; then
  _topo_file="${AUTOPILOT_TOPOLOGY_FILE:-$HOME/.autopilot/topology.json}"
  topology_sanitize
  # Exit protocol: 0 + JSON array on stdout = valid non-empty ladder; 2 = topology
  # file exists but implementer_ladder is empty/absent (keep implicit rung, warn);
  # 1 = no readable/parseable topology file at all (keep implicit rung, warn);
  # 3 + error message on stdout = a rung's runner or effort failed the same enum
  # check the comma-list path applies (a stale topology file must not smuggle an
  # invalid rung past the resolver — the JS contract validator would reject the
  # whole output anyway, this just names the rung and the fix).
  _auto_ladder="$(node -e '
const fs = require("fs");
const VALID_RUNNERS = new Set(["auto","codex","agy","grok","cc-shim","pi","claude-native","cursor","opencode","kimi","qoderclicn"]);
const VALID_EFFORTS = new Set(["default","low","medium","high","xhigh","max"]);
const file = process.argv[1];
let raw;
try {
  raw = fs.readFileSync(file, "utf8");
} catch {
  process.exit(1);
}
let doc;
try {
  doc = JSON.parse(raw);
} catch {
  process.exit(1);
}
if (!Array.isArray(doc.implementer_ladder) || doc.implementer_ladder.length === 0) {
  process.exit(2);
}
const rungs = doc.implementer_ladder.map((r) => ({
  engine: r.engine,
  effort: r.effort,
  runner: r.runner,
}));
for (const r of rungs) {
  if (!VALID_RUNNERS.has(r.runner)) {
    process.stdout.write(
      "invalid implementer_ladder runner (must be auto|codex|agy|grok|cc-shim|pi|claude-native|cursor|opencode|kimi|qoderclicn): " +
      r.engine + "/" + r.effort + "@" + r.runner
    );
    process.exit(3);
  }
  if (!VALID_EFFORTS.has(r.effort)) {
    process.stdout.write(
      "invalid implementer_ladder effort (must be default|low|medium|high|xhigh|max): " +
      r.engine + "/" + String(r.effort) + "@" + r.runner +
      " — stale topology (pre-v2.36.16 emitted \"\" for legacy seats); rerun scripts/resolve-dispatch-topology.js"
    );
    process.exit(3);
  }
}
process.stdout.write(JSON.stringify(rungs));
process.exit(0);
' "$_topo_file" 2>/dev/null)"
  _auto_status=$?
  case "$_auto_status" in
    0)
      IMPL_LADDER_JSON="$_auto_ladder"
      ;;
    3)
      echo "resolve-review-loop: ${_auto_ladder}" >&2
      exit 3
      ;;
    2)
      IMPL_LADDER_JSON="[]"
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "implementer_ladder auto: no qualified hetero implementer on this host — hands run native (haiku→sonnet), see claude_fallback_ladder" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
      ;;
    *)
      IMPL_LADDER_JSON="[]"
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "implementer_ladder auto: no host topology (run scripts/resolve-dispatch-topology.js)" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
      ;;
  esac
elif [[ -n "$IMPL_LADDER_RAW" ]]; then
  IMPL_LADDER_JSON="["
  _ladder_first=1
  _ladder_work="${IMPL_LADDER_RAW},"
  while [[ -n "$_ladder_work" ]]; do
    _item="${_ladder_work%%,*}"
    _ladder_work="${_ladder_work#*,}"
    _item="${_item#"${_item%%[![:space:]]*}"}"
    _item="${_item%"${_item##*[![:space:]]}"}"
    [[ -z "$_item" ]] && continue
    # engine may itself contain "/" (opencode provider/model ids such as
    # opencode-go/muse-spark-1.3-contributor): the greedy first group splits at the LAST "/".
    if [[ ! "$_item" =~ ^([^@[:space:]]+)/([^/@[:space:]]+)@([^/@[:space:]]+)$ ]]; then
      echo "resolve-review-loop: invalid implementer_ladder item (expected engine/effort@runner): ${_item}" >&2
      exit 3
    fi
    _le="${BASH_REMATCH[1]}"
    _lf="${BASH_REMATCH[2]}"
    _lr="${BASH_REMATCH[3]}"
    case "$_lf" in
      default|low|medium|high|xhigh|max) ;;
      *)
        echo "resolve-review-loop: invalid implementer_ladder effort (must be default|low|medium|high|xhigh|max): ${_item}" >&2
        exit 3
        ;;
    esac
    case "$_lr" in
      auto|codex|agy|grok|cc-shim|pi|claude-native|cursor|opencode|kimi|qoderclicn) ;;
      *)
        echo "resolve-review-loop: invalid implementer_ladder runner (must be auto|codex|agy|grok|cc-shim|pi|claude-native|cursor|opencode|kimi|qoderclicn): ${_item}" >&2
        exit 3
        ;;
    esac
    if [[ "$_ladder_first" -eq 1 ]]; then
      _ladder_first=0
    else
      IMPL_LADDER_JSON+=", "
    fi
    IMPL_LADDER_JSON+="{\"engine\": \"$(json_escape "$_le")\", \"effort\": \"${_lf}\", \"runner\": \"${_lr}\"}"
  done
  IMPL_LADDER_JSON+="]"
  [[ "$_ladder_first" -eq 1 ]] && IMPL_LADDER_JSON="[]"
fi
# agy carbon implementer, ladder left empty: rung 0 is that id (the live id after the pool rename
# above), rung 1 is the general retreat rule's first seat of a DIFFERENT family — the old
# neon-same-tier rung is the renamed seat itself, a model retreating to itself. The existing ladder
# climb (repair round) is the next rung. `auto` and an explicit list are left alone, and so is a
# seat that was not written as carbon. No other family available ⇒ the ladder stays empty.
if [[ -z "$IMPL_LADDER_RAW" && "$IMPL_RUNNER" == "agy" && "$IMPL_ENGINE_CFG" == gemini-4-carbon-* ]]; then
  _impl_tier="${IMPL_ENGINE##*-}"
  case "$_impl_tier" in
    low|medium|high)
      _impl_r1_engine=""; _impl_r1_effort=""; _impl_r1_runner=""
      IFS=$'\t' read -r _impl_r1_engine _impl_r1_effort _impl_r1_runner < <(agy_cross_family_rung implementer "$IMPL_ENGINE") || true
      if [[ -n "$_impl_r1_engine" && -n "$_impl_r1_effort" && -n "$_impl_r1_runner" ]]; then
        IMPL_LADDER_JSON="[{\"engine\": \"$(json_escape "$IMPL_ENGINE")\", \"effort\": \"${_impl_tier}\", \"runner\": \"agy\"}, {\"engine\": \"$(json_escape "$_impl_r1_engine")\", \"effort\": \"${_impl_r1_effort}\", \"runner\": \"${_impl_r1_runner}\"}]"
      fi
      ;;
  esac
fi

# Optional cloud_fallback_rung: ONE engine/effort@runner rung the engine re-dispatches to when a
# local-endpoint implementer dies endpoint_unreachable/endpoint_busy under
# on_engine_unavailable: cloud-fallback. The runner must be a cloud runner: endpoint-backed
# (cc-shim, anthropic-compatible) and local-capable (pi, opencode) runners are refused, so the
# fallback can never land on the thing it is falling back from. Emitted only when set.
CLOUD_FALLBACK_RUNGS_RAW="$(read_field "$CONFIG" cloud_fallback_rung "")"
CLOUD_FALLBACK_RUNG_JSON=""
if [[ -n "$CLOUD_FALLBACK_RUNGS_RAW" ]]; then
  if [[ ! "$CLOUD_FALLBACK_RUNGS_RAW" =~ ^([^@[:space:]]+)/([^/@[:space:]]+)@([^/@[:space:]]+)$ ]]; then
    echo "resolve-review-loop: invalid cloud_fallback_rung (expected engine/effort@runner): ${CLOUD_FALLBACK_RUNGS_RAW}" >&2
    exit 3
  fi
  _cfe="${BASH_REMATCH[1]}"; _cff="${BASH_REMATCH[2]}"; _cfr="${BASH_REMATCH[3]}"
  case "$_cff" in
    default|low|medium|high|xhigh|max) ;;
    *) echo "resolve-review-loop: invalid cloud_fallback_rung effort (must be default|low|medium|high|xhigh|max): ${CLOUD_FALLBACK_RUNGS_RAW}" >&2; exit 3 ;;
  esac
  case "$_cfr" in
    codex|agy|grok|cursor|kimi) ;;
    *) echo "resolve-review-loop: invalid cloud_fallback_rung runner (must be a cloud runner: codex|agy|grok|cursor|kimi; cc-shim, anthropic-compatible and other local-endpoint runners are refused): ${CLOUD_FALLBACK_RUNGS_RAW}" >&2; exit 3 ;;
  esac
  CLOUD_FALLBACK_RUNG_JSON="{\"engine\": \"$(json_escape "$_cfe")\", \"effort\": \"${_cff}\", \"runner\": \"${_cfr}\"}"
fi
# Empty cloud_fallback_rung under cloud-fallback automatically walks routing-table.json (pace) priority.implementer.

# reviewer_on_engine_unavailable: empty follows the global on_engine_unavailable, except an
# agy gemini-4-carbon-* reviewer (below). cloud-fallback is this seat only — dispatch-review.sh
# pre-probes its endpoint and retreats once to reviewer_cloud_fallback_rung. Cloud runners use
# engine/effort@runner. An endpoint runner (cc-shim, anthropic-compatible) is allowed only as
# engine/effort@runner#endpoint when that endpoint's HOST is a different public host: not the
# down endpoint's host, and not loopback, private or link-local. transport_security=tls does
# not make the host public. A name whose lookup returns no address is NOT a refusal: that one
# rung is dropped for this resolve (reason on stderr) and the retreat continues on
# reviewer_fallback_preference, then the picker walk. An explicit cloud-fallback policy with
# no rung left still exits 3. The implementer cloud_fallback_rung allowlist
# is unchanged. Always emitted (null rung when unset). An explicit policy uses the same set as
# on_engine_unavailable (ask|solo-fallback|wait-reset|cloud-fallback) and is kept. Garbage is
# coerced to empty and is NOT the carbon default: only a truly unset field becomes cloud-fallback.
REVIEWER_ON_ENGINE_UNAVAILABLE="$(read_field "$CONFIG" reviewer_on_engine_unavailable "")"
_reviewer_policy_unset=0
case "$REVIEWER_ON_ENGINE_UNAVAILABLE" in
  '') _reviewer_policy_unset=1 ;;
  ask|solo-fallback|wait-reset|cloud-fallback) ;;
  *)
    echo "resolve-review-loop: ignoring invalid reviewer_on_engine_unavailable (must be empty or ask|solo-fallback|wait-reset|cloud-fallback): $REVIEWER_ON_ENGINE_UNAVAILABLE" >&2
    REVIEWER_ON_ENGINE_UNAVAILABLE=""
    ;;
esac
REVIEWER_CLOUD_FALLBACK_RUNGS_RAW="$(read_field "$CONFIG" reviewer_cloud_fallback_rung "")"
# agy carbon reviewer: an empty rung is the general retreat rule's first seat of a DIFFERENT family
# (the old neon-same-tier fill is the renamed seat itself); with no other family available the rung
# stays empty. An explicit rung is kept. An unset reviewer policy becomes cloud-fallback whether the
# rung was supplied or defaulted, so carbon failing retreats without asking. The global
# on_engine_unavailable is not rewritten. A spelled gemini-4-carbon-* id lands here. Non-agy and
# non-carbon reviewers are unchanged.
if [[ "$REV_RUNNER" == "agy" && "$REV_ENGINE_CFG" == gemini-4-carbon-* ]]; then
  _agy_tier="${REV_ENGINE_CFG##*-}"
  case "$_agy_tier" in
    low|medium|high)
      if [[ -z "$REVIEWER_CLOUD_FALLBACK_RUNGS_RAW" ]]; then
        _agy_r1_engine=""; _agy_r1_effort=""; _agy_r1_runner=""
        IFS=$'\t' read -r _agy_r1_engine _agy_r1_effort _agy_r1_runner < <(agy_cross_family_rung reviewer "$REV_ENGINE") || true
        if [[ -n "$_agy_r1_engine" && -n "$_agy_r1_effort" && -n "$_agy_r1_runner" ]]; then
          REVIEWER_CLOUD_FALLBACK_RUNGS_RAW="${_agy_r1_engine}/${_agy_r1_effort}@${_agy_r1_runner}"
        fi
      fi
      if [[ "$_reviewer_policy_unset" -eq 1 ]]; then
        REVIEWER_ON_ENGINE_UNAVAILABLE="cloud-fallback"
      fi
      ;;
  esac
fi
REVIEWER_CLOUD_FALLBACK_RUNG_JSON="null"
_rcfe=""; _rcff=""; _rcfr=""; _rcfep=""
_rcf_dropped=0
if [[ -n "$REVIEWER_CLOUD_FALLBACK_RUNGS_RAW" ]]; then
  if [[ ! "$REVIEWER_CLOUD_FALLBACK_RUNGS_RAW" =~ ^([^@[:space:]]+)/([^/@[:space:]]+)@([^/@#[:space:]]+)(#([^[:space:]]+))?$ ]]; then
    echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung (expected engine/effort@runner or engine/effort@runner#endpoint): ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
    exit 3
  fi
  _rcfe="${BASH_REMATCH[1]}"; _rcff="${BASH_REMATCH[2]}"; _rcfr="${BASH_REMATCH[3]}"; _rcfep="${BASH_REMATCH[5]:-}"
  case "$_rcff" in
    default|low|medium|high|xhigh|max) ;;
    *) echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung effort (must be default|low|medium|high|xhigh|max): ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2; exit 3 ;;
  esac
  case "$_rcfr" in
    codex|agy|grok|cursor|kimi)
      if [[ -n "$_rcfep" ]]; then
        echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung (a cloud runner takes engine/effort@runner, not an endpoint): ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
        exit 3
      fi
      ;;
    cc-shim|anthropic-compatible)
      if [[ -z "$_rcfep" ]]; then
        echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung runner (must be a cloud runner: codex|agy|grok|cursor|kimi; cc-shim, anthropic-compatible and other local-endpoint runners are refused): ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
        exit 3
      fi
      if [[ "$_rcfep" == "$REV_ENDPOINT" ]]; then
        echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is the local endpoint that is down: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
        exit 3
      fi
      _rcf_ep_json="$(env -u RESOLVE_ENDPOINT_FUNCS_ONLY "$SCRIPT_DIR/resolve-endpoint.sh" "$_rcfep" 2>/dev/null || true)"
      _rcf_base="$(node -e '
let j = null; try { j = JSON.parse(String(process.argv[1]).split("\n").find((s) => s.startsWith("{")) || "null"); } catch {}
process.stdout.write(j && j.base_url ? String(j.base_url) : "");
' "$_rcf_ep_json" 2>/dev/null)" || _rcf_base=""
      _rcf_host=""
      if [[ "$_rcf_base" =~ ^https?://(\[[^]/]+\]|[^/:@]+)(:[0-9]+)?(/|$) ]]; then
        _rcf_host="${BASH_REMATCH[1]}"
      fi
      if [[ -z "$_rcf_host" ]]; then
        echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is not a public tls endpoint; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
        exit 3
      fi
      if ! declare -F _host_is_private_literal >/dev/null 2>&1; then
        RESOLVE_ENDPOINT_FUNCS_ONLY=1 . "$SCRIPT_DIR/resolve-endpoint.sh"
        unset RESOLVE_ENDPOINT_FUNCS_ONLY
      fi
      _rcf_host_key="${_rcf_host,,}"
      _rcf_host_key="${_rcf_host_key%.}"
      _rcf_host_bare="${_rcf_host_key#[}"
      _rcf_host_bare="${_rcf_host_bare%]}"
      _rcf_host_class=""
      _rcf_classify_host() {
        local h="$1"
        local bare="${h,,}"
        bare="${bare%.}"; bare="${bare#[}"; bare="${bare%]}"
        case "$bare" in
          localhost|::1) printf 'loopback'; return ;;
        esac
        if [[ "$bare" =~ ^127\. ]] && _ipv4_octets_ok "$bare"; then
          printf 'loopback'; return
        fi
        case "$bare" in
          169.254.*) printf 'link-local'; return ;;
          fe80:*) printf 'link-local'; return ;;
        esac
        if _host_is_private_literal "$h" || _host_is_private_literal "$bare"; then
          case "$bare" in
            169.254.*|fe80:*) printf 'link-local' ;;
            *) printf 'private' ;;
          esac
          return
        fi
        if [[ "$bare" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && _ipv4_octets_ok "$bare"; then
          printf 'public'; return
        fi
        if _ipv6_literal_ok "$bare"; then
          printf 'public'; return
        fi
        local addr addrs
        addrs="$(getent ahosts "$bare" 2>/dev/null | awk '{print $1}' | sort -u || true)"
        if [[ -z "$addrs" ]]; then
          printf 'unresolved'; return
        fi
        while IFS= read -r addr; do
          [ -z "$addr" ] && continue
          case "${addr,,}" in
            ::1|127.*|0.0.0.0) printf 'loopback'; return ;;
            169.254.*|fe80:*) printf 'link-local'; return ;;
          esac
          if _host_is_private_literal "$addr"; then
            printf 'private'; return
          fi
        done <<< "$addrs"
        printf 'public'
      }
      _rcf_host_class="$(_rcf_classify_host "$_rcf_host")"
      case "$_rcf_host_class" in
        public) ;;
        loopback)
          echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is loopback; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          exit 3 ;;
        link-local)
          echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is link-local; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          exit 3 ;;
        private)
          echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is private; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          exit 3 ;;
        unresolved)
          # A lookup that returns no address is a transient condition of this resolve, not a
          # config refusal: the rung is dropped and the walk goes on. Nothing is dispatched to
          # the unresolved host. The loopback / link-local / private arms above stay exit 3.
          echo "resolve-review-loop: reviewer_cloud_fallback_rung: endpoint ${_rcfep} host ${_rcf_host} cannot be resolved; rung dropped for this resolve, the retreat continues on the next rung: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          _rcf_dropped=1 ;;
        *)
          echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is not a public tls endpoint; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          exit 3 ;;
      esac
      if [[ -n "$REV_ENDPOINT" ]]; then
        _rcf_down_json="$(env -u RESOLVE_ENDPOINT_FUNCS_ONLY "$SCRIPT_DIR/resolve-endpoint.sh" "$REV_ENDPOINT" 2>/dev/null || true)"
        _rcf_down_base="$(node -e '
let j = null; try { j = JSON.parse(String(process.argv[1]).split("\n").find((s) => s.startsWith("{")) || "null"); } catch {}
process.stdout.write(j && j.base_url ? String(j.base_url) : "");
' "$_rcf_down_json" 2>/dev/null)" || _rcf_down_base=""
        _rcf_down_host=""
        if [[ "$_rcf_down_base" =~ ^https?://(\[[^]/]+\]|[^/:@]+)(:[0-9]+)?(/|$) ]]; then
          _rcf_down_host="${BASH_REMATCH[1]}"
        fi
        _rcf_down_key="${_rcf_down_host,,}"
        _rcf_down_key="${_rcf_down_key%.}"
        _rcf_down_bare="${_rcf_down_key#[}"
        _rcf_down_bare="${_rcf_down_bare%]}"
        if [[ -n "$_rcf_down_bare" && "$_rcf_host_bare" == "$_rcf_down_bare" ]]; then
          echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} host ${_rcf_host} is the down endpoint's host: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
          exit 3
        fi
      fi
      _rcf_local="$(node -e '
const fs = require("fs");
let names = [];
try { names = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).local_sandbox_endpoints || []; } catch {}
process.stdout.write(names.map(String).includes(process.argv[2]) ? "1" : "0");
' "$SCRIPT_DIR/lib/local-sandbox-endpoints.json" "$_rcfep" 2>/dev/null)" || _rcf_local="0"
      if [[ "$_rcf_local" == "1" ]]; then
        echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung: endpoint ${_rcfep} is a local endpoint; a local/loopback/private endpoint is refused as fallback: ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2
        exit 3
      fi
      ;;
    *) echo "resolve-review-loop: invalid reviewer_cloud_fallback_rung runner (must be a cloud runner: codex|agy|grok|cursor|kimi; cc-shim, anthropic-compatible and other local-endpoint runners are refused): ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW}" >&2; exit 3 ;;
  esac
  if [[ "$_rcf_dropped" -eq 1 ]]; then
    : # dropped above; the rung stays null
  elif [[ -n "$_rcfep" ]]; then
    REVIEWER_CLOUD_FALLBACK_RUNG_JSON="{\"engine\": \"$(json_escape "$_rcfe")\", \"effort\": \"${_rcff}\", \"runner\": \"${_rcfr}\", \"endpoint\": \"$(json_escape "$_rcfep")\"}"
  else
    REVIEWER_CLOUD_FALLBACK_RUNG_JSON="{\"engine\": \"$(json_escape "$_rcfe")\", \"effort\": \"${_rcff}\", \"runner\": \"${_rcfr}\"}"
  fi
fi
# A rung dropped for an unresolvable host is not a missing rung: with preference rungs left,
# the explicit policy resolves and the retreat walks them. With none left it still fails closed.
_rcf_has_pref=0
[[ "$_rcf_dropped" -eq 1 && "$REV_FB_PREF_JSON" != "[]" ]] && _rcf_has_pref=1
if [[ "$REVIEWER_ON_ENGINE_UNAVAILABLE" == "cloud-fallback" && "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON" == "null" && "$_rcf_has_pref" -eq 0 ]]; then
  if [[ "$_rcf_dropped" -eq 1 ]]; then
    echo "resolve-review-loop: reviewer_on_engine_unavailable: cloud-fallback requires reviewer_cloud_fallback_rung (engine/effort@runner); endpoint ${_rcfep} host ${_rcf_host} cannot be resolved and no other reviewer fallback rung is left" >&2
  else
    echo "resolve-review-loop: reviewer_on_engine_unavailable: cloud-fallback requires reviewer_cloud_fallback_rung (engine/effort@runner)" >&2
  fi
  exit 3
fi

PLAN_REVIEW_RESOLVED_FROM=""
PLAN_REVIEW_SAME_FAMILY_AS_DEPTH0=0
HETERO_REVIEW_RESOLVED_FROM=""
CONSULT_RESOLVED_FROM=""

review_set_fail_closed() { # <json> <set> <purpose>; exit 3 when skips emptied that review seat set
  local rungs
  rungs="$(node -e 'try { const e = JSON.parse(process.argv[1]).review_sets_emptied_by_skips || {}; const r = e[process.argv[2]]; if (Array.isArray(r) && r.length) process.stdout.write(r.join(", ")); } catch {}' "$1" "$2" 2>/dev/null)"
  if [[ -n "$rungs" ]]; then
    echo "resolve-review-loop: $3 fails closed: $2 has no valid seat left after skipping retired/unknown rungs ($rungs); a native same-family review is not a substitute. Regenerate the topology: node scripts/resolve-dispatch-topology.js, or run scripts/topology-prune.js --fix" >&2
    exit 3
  fi
}

if [[ "$PLAN_REVIEW" == "auto" || "$HETERO_REVIEW" == "auto" || "$CONSULT_DISPATCH" == "auto" ]]; then
  _topo_file="${AUTOPILOT_TOPOLOGY_FILE:-$HOME/.autopilot/topology.json}"
  topology_sanitize
  _auto_out="$(node -e '
const fs = require("fs");
const file = process.argv[1];
let raw;
try {
  raw = fs.readFileSync(file, "utf8");
} catch {
  process.exit(1);
}
let doc;
try {
  doc = JSON.parse(raw);
} catch {
  process.exit(1);
}
const res = {
  plan_review_panel: Array.isArray(doc.plan_review_panel) ? doc.plan_review_panel : [],
  reviewer_ladder: Array.isArray(doc.reviewer_ladder) ? doc.reviewer_ladder : [],
  consult_ladder: Array.isArray(doc.consult_ladder) ? doc.consult_ladder : [],
  review_sets_emptied_by_skips: (doc.review_sets_emptied_by_skips && typeof doc.review_sets_emptied_by_skips === "object") ? doc.review_sets_emptied_by_skips : {},
  missing_plan_review_panel: !Object.prototype.hasOwnProperty.call(doc, "plan_review_panel"),
  missing_reviewer_ladder: !Object.prototype.hasOwnProperty.call(doc, "reviewer_ladder"),
  missing_consult_ladder: !Object.prototype.hasOwnProperty.call(doc, "consult_ladder")
};
process.stdout.write(JSON.stringify(res));
process.exit(0);
' "$_topo_file" 2>/dev/null)"
  _topo_ok=$?
  _topo_json="$_auto_out"

  # Under `auto`, a chair tuple the project DECLARED wins over topology discovery and
  # over the native fallback. Before 2026-09-13 the declared plan_reviewer_* keys were
  # read (above) and then silently overwritten here, so a config that named
  # MiniMax-M3@cc-shim/minimax resolved to opus/high@claude-native with only a generic
  # warning — and a Claude chair reviewing Claude's plan returns an empty finding list
  # that is indistinguishable from a clean review (<host>, 2026-09-12: READY with zero
  # findings; the repaired seat found three blockers, one overturning a Phase premise).
  _plan_chair_declared=0
  if [[ -n "$PLAN_REV_ENGINE" && -n "$PLAN_REV_RUNNER" && -n "$PLAN_REV_EFFORT" ]]; then
    _plan_chair_declared=1
  fi
  _plan_deep_declared=0
  if [[ -n "$PLAN_DEEP_ENGINE" && -n "$PLAN_DEEP_RUNNER" && -n "$PLAN_DEEP_EFFORT" ]]; then
    _plan_deep_declared=1
  fi
  if [[ "$PLAN_REVIEW" == "auto" && "$_plan_chair_declared" -eq 1 ]]; then
    PLAN_REVIEW_RESOLVED_FROM="config-explicit"
    # The same-family mark is about the CHAIR, not about how it was chosen: a declared
    # claude-native chair against a Claude depth-0 is the same hazard (review, 2026-09-13).
    [[ "$PLAN_REV_RUNNER" == "claude-native" ]] && PLAN_REVIEW_SAME_FAMILY_AS_DEPTH0=1
    # deep seat: declared → keep; otherwise leave empty (a single-seat plan review is
    # valid) rather than back-fill from a topology the chair did not come from.
  elif [[ "$PLAN_REVIEW" == "auto" ]]; then
    # A PARTIAL declaration (engine without runner, say) cannot be honoured and is about to
    # be replaced. Say so, naming what was declared — a silent replacement is the defect.
    if [[ -n "$PLAN_REV_ENGINE$PLAN_REV_RUNNER$PLAN_REV_EFFORT" ]]; then
      echo "resolve-review-loop: plan_review auto: plan_reviewer_* is only partially declared (engine='${PLAN_REV_ENGINE:-}', runner='${PLAN_REV_RUNNER:-}', effort='${PLAN_REV_EFFORT:-}') — declared chair IGNORED, resolving from topology/native fallback instead; declare all three to pin the chair" >&2
    fi
    _seat0_json=""
    _seat1_json=""
    if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
      _seats_extracted="$(node -e '
// Canonicalize runner aliases before every collision/exclusion comparison — codex-cli and codex
// are the same rail and must never be treated as distinct for the same-runner-dual-seat guard.
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
try {
  const d = JSON.parse(process.argv[1]);
  const implRunner = process.argv[2] || "";
  const normImplRunner = normRunner(implRunner);
  const p = d.plan_review_panel;
  if (Array.isArray(p) && p.length >= 1) {
    // Skip any panel seat that would collide with the resolved implementer
    // runner under the same-runner-dual-seat guard (a plan_reviewer seat is
    // a loop review seat like any other for that guard). "auto" is not a
    // rail identity and never collides. Fall through to the next panel
    // seat; when none survive, the caller falls back to native.
    const survivors = p.filter((seat) => {
      const r = seat && seat.runner;
      if (!r) return true;
      if (!implRunner || implRunner === "auto") return true;
      return normRunner(r) !== normImplRunner;
    });
    if (survivors.length >= 1) {
      const s0 = survivors[0] || {};
      const s1 = survivors.length >= 2 ? (survivors[1] || {}) : null;
      process.stdout.write(JSON.stringify({ s0, s1 }));
      process.exit(0);
    }
  }
} catch {}
process.exit(1);
' "$_topo_json" "$IMPL_RUNNER" 2>/dev/null)"
      if [[ $? -eq 0 && -n "$_seats_extracted" ]]; then
        # One node for both seats' presence and all eight fields (was ten).
        json_fields _seat_fields "$_seats_extracted" s0:json s1:json \
          s0.engine s0.effort s0.runner s0.endpoint s1.engine s1.effort s1.runner s1.endpoint
        _seat0_json="${_seat_fields[0]}"
        _seat1_json="${_seat_fields[1]}"
      fi
    fi

    if [[ -n "$_seat0_json" ]]; then
      PLAN_REV_ENGINE="${_seat_fields[2]}"
      PLAN_REV_EFFORT="${_seat_fields[3]}"
      PLAN_REV_RUNNER="${_seat_fields[4]}"
      PLAN_REV_ENDPOINT="${_seat_fields[5]}"

      if [[ -n "$_seat1_json" ]]; then
        PLAN_DEEP_ENGINE="${_seat_fields[6]}"
        PLAN_DEEP_EFFORT="${_seat_fields[7]}"
        PLAN_DEEP_RUNNER="${_seat_fields[8]}"
        PLAN_DEEP_ENDPOINT="${_seat_fields[9]}"
      fi
      PLAN_REVIEW_RESOLVED_FROM="topology"
    else
      [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]] && review_set_fail_closed "$_topo_json" plan_review_panel "plan_review auto"
      PLAN_REV_ENGINE="opus"
      PLAN_REV_EFFORT="high"
      PLAN_REV_RUNNER="claude-native"
      PLAN_REV_ENDPOINT=""
      PLAN_REVIEW_RESOLVED_FROM="native-fallback"
      PLAN_REVIEW_SAME_FAMILY_AS_DEPTH0=1
      _plan_missing_key=0
      if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
        node -e 'try { const d = JSON.parse(process.argv[1]); process.exit(d.missing_plan_review_panel ? 0 : 1); } catch { process.exit(1); }' "$_topo_json" 2>/dev/null && _plan_missing_key=1
      fi
      if [[ "$_plan_missing_key" -eq 1 ]]; then
        _plan_warn="plan_review auto: stale topology cache is missing plan_review_panel — regenerate via scripts/resolve-dispatch-topology.js"
      else
        _plan_warn="plan_review auto: no qualified plan-review seat on this host — falling back to opus/high@claude-native. The chair now shares the depth-0 family: an empty finding list from it is indistinguishable from a clean review, same_family_as_depth0=true. Rule (PM 01M6Z8D9YX): such a chair alone can never reach READY - dispatch-plan-review.js downgrades to CONDITIONAL (no_cross_family_seat) unless a reviewed seat is non-Claude or --same-family-exception names the approving card/message"
      fi
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_plan_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
    fi
  fi

  if [[ "$HETERO_REVIEW" == "auto" ]]; then
    _has_rev_ladder=0
    if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
      node -e '
try {
  const d = JSON.parse(process.argv[1]);
  if (Array.isArray(d.reviewer_ladder) && d.reviewer_ladder.length >= 1) {
    process.exit(0);
  }
} catch {}
process.exit(1);
' "$_topo_json" 2>/dev/null && _has_rev_ladder=1
    fi

    if [[ "$_has_rev_ladder" -eq 1 ]]; then
      HETERO_REVIEW_RESOLVED_FROM="topology"
    else
      [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]] && review_set_fail_closed "$_topo_json" reviewer_ladder "hetero_review auto"
      HETERO_REVIEW_RESOLVED_FROM="native-fallback"
      _hetero_missing_key=0
      if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
        node -e 'try { const d = JSON.parse(process.argv[1]); process.exit(d.missing_reviewer_ladder ? 0 : 1); } catch { process.exit(1); }' "$_topo_json" 2>/dev/null && _hetero_missing_key=1
      fi
      if [[ "$_hetero_missing_key" -eq 1 ]]; then
        _hetero_warn="hetero_review auto: stale topology cache is missing reviewer_ladder — regenerate via scripts/resolve-dispatch-topology.js"
      else
        _hetero_warn="hetero_review auto: no qualified hetero reviewer on this host — reviewer_* stays native"
      fi
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_hetero_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
    fi
  fi

  # Under `auto`, a consult tuple the project DECLARED wins over topology discovery and
  # over the sonnet native fallback - same rule as the plan chair (2026-09-13). The
  # owner ruled this on 2026-10-13 (BL-0095): before it, the declared consult_* keys were
  # read and then silently overwritten here. A partial tuple never reaches this point: the
  # seat validation above refuses it (exit 3).
  _consult_declared=0
  if [[ "$CONSULT_DISPATCH" == "auto" && -n "$CONSULT_ENGINE" && -n "$CONSULT_RUNNER" && -n "$CONSULT_EFFORT" ]]; then
    _consult_declared=1
    CONSULT_RESOLVED_FROM="config-explicit"
    # A declared seat is exempt from topology discovery, NOT from the rules every consult
    # seat obeys: the qualification gate (_consult_discuss_switch_on admits config-explicit
    # like `on`; enforced in the seat loop below) and the qc_panel exclusion (checked after
    # this block, shared with `on`).
  fi

  if [[ "$CONSULT_DISPATCH" == "auto" && "$_consult_declared" -eq 0 ]]; then
    _consult_picked=""
    if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
      _qc_panel_arg="${QC_PANEL[*]:-}"
      _qc_panel_runners_arg="${QC_PANEL_RUNNERS[*]:-}"
      _qc_panel_efforts_arg="${QC_PANEL_EFFORTS[*]:-}"
      _consult_picked="$(node -e '
// Canonicalize runner aliases before every collision/exclusion/tuple-key comparison — codex-cli
// and codex are the same rail and must never be treated as distinct.
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
// argv[6] is normalize_agy_alias gemini-flash — the shell function stays the single alias table.
const flashAlias = process.argv[6] || "gemini-flash";
function normEngine(e) { return e === "gemini-flash" ? flashAlias : e; }
try {
  const d = JSON.parse(process.argv[1]);
  const ladder = d.consult_ladder;
  if (!Array.isArray(ladder) || ladder.length === 0) process.exit(1);

  const qcPanels = (process.argv[2] || "").split(" ").filter(Boolean);
  const qcRunners = (process.argv[3] || "").split(" ").filter(Boolean);
  const qcEfforts = (process.argv[4] || "").split(" ").filter(Boolean);
  const implRunner = process.argv[5] || "";
  const normImplRunner = normRunner(implRunner);

  const excluded = new Set();
  const maxIdx = Math.min(qcPanels.length, qcRunners.length, qcEfforts.length);
  for (let i = 0; i < maxIdx; i++) {
    const eng = normEngine(qcPanels[i]);
    const run = normRunner(qcRunners[i]);
    const eff = qcEfforts[i];
    if (run && eff) {
      excluded.add(`${eng}|${run}|${eff}`);
    }
  }

  for (const entry of ladder) {
    if (!entry || !entry.engine || !entry.runner || !entry.effort) continue;
    const entryRunner = normRunner(entry.runner);
    // Skip any ladder seat that would collide with the resolved implementer
    // runner under the same-runner-dual-seat guard — consult is a loop
    // review seat like any other for that guard. "auto" is not a rail
    // identity and never collides.
    if (implRunner && implRunner !== "auto" && entryRunner === normImplRunner) continue;
    const key = `${normEngine(entry.engine)}|${entryRunner}|${entry.effort}`;
    if (!excluded.has(key)) {
      process.stdout.write(JSON.stringify(entry));
      process.exit(0);
    }
  }
} catch {}
process.exit(1);
' "$_topo_json" "$_qc_panel_arg" "$_qc_panel_runners_arg" "$_qc_panel_efforts_arg" "$IMPL_RUNNER" "$(normalize_agy_alias gemini-flash)" 2>/dev/null)"
    fi

    if [[ -n "$_consult_picked" ]]; then
      json_fields _consult_fields "$_consult_picked" engine effort runner endpoint
      CONSULT_ENGINE="${_consult_fields[0]}"
      CONSULT_EFFORT="${_consult_fields[1]}"
      CONSULT_RUNNER="${_consult_fields[2]}"
      CONSULT_ENDPOINT="${_consult_fields[3]}"
      CONSULT_RESOLVED_FROM="topology"
    else
      CONSULT_ENGINE="sonnet"
      CONSULT_EFFORT="high"
      CONSULT_RUNNER="claude-native"
      CONSULT_ENDPOINT=""
      CONSULT_RESOLVED_FROM="native-fallback"
      _consult_missing_key=0
      if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
        node -e 'try { const d = JSON.parse(process.argv[1]); process.exit(d.missing_consult_ladder ? 0 : 1); } catch { process.exit(1); }' "$_topo_json" 2>/dev/null && _consult_missing_key=1
      fi
      if [[ "$_consult_missing_key" -eq 1 ]]; then
        _consult_warn="consult_dispatch auto: stale topology cache is missing consult_ladder — regenerate via scripts/resolve-dispatch-topology.js"
      else
        _consult_warn="consult_dispatch auto: no qualified consult seat on this host after qc_panel exclusion — falling back to sonnet/high@claude-native"
        # BL-0230: name the ladder seats that were skipped and why, so the asker can see which
        # families were excluded and declare a consult seat. Advisory text only; the seat is
        # never reused (a qc_panel seat must not double as the consult).
        _consult_excluded=""
        if [[ "$_topo_ok" -eq 0 && -n "$_topo_json" ]]; then
          _consult_excluded="$(node -e '
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const flashAlias = process.argv[6] || "gemini-flash";
function normEngine(e) { return e === "gemini-flash" ? flashAlias : e; }
try {
  const ladder = JSON.parse(process.argv[1]).consult_ladder;
  if (!Array.isArray(ladder)) process.exit(0);
  const split = (i) => (process.argv[i] || "").split(" ").filter(Boolean);
  const qE = split(2), qR = split(3), qF = split(4);
  const implRunner = process.argv[5] || "";
  const panel = new Set();
  for (let i = 0; i < Math.min(qE.length, qR.length, qF.length); i++) panel.add(`${normEngine(qE[i])}|${normRunner(qR[i])}|${qF[i]}`);
  const out = [];
  for (const e of ladder) {
    if (!e || !e.engine || !e.runner || !e.effort) continue;
    const label = `${e.engine}/${e.effort}@${e.runner}`;
    if (panel.has(`${normEngine(e.engine)}|${normRunner(e.runner)}|${e.effort}`)) out.push(`${label} (qc_panel member)`);
    else if (implRunner && implRunner !== "auto" && normRunner(e.runner) === normRunner(implRunner)) out.push(`${label} (same runner as implementer)`);
  }
  process.stdout.write(out.join(", "));
} catch {}
' "$_topo_json" "$_qc_panel_arg" "$_qc_panel_runners_arg" "$_qc_panel_efforts_arg" "$IMPL_RUNNER" "$(normalize_agy_alias gemini-flash)" 2>/dev/null)"
        fi
        [[ -n "$_consult_excluded" ]] && _consult_warn="${_consult_warn}; excluded: ${_consult_excluded}"
      fi
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_consult_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
    fi
  fi
fi

if [[ "$PLAN_REVIEW" == "on" ]]; then
  PLAN_REVIEW_RESOLVED_FROM="explicit"
elif [[ "$PLAN_REVIEW" == "off" ]]; then
  PLAN_REVIEW_RESOLVED_FROM="off"
fi

if [[ "$HETERO_REVIEW" == "on" ]]; then
  HETERO_REVIEW_RESOLVED_FROM="explicit"
elif [[ "$HETERO_REVIEW" == "off" ]]; then
  HETERO_REVIEW_RESOLVED_FROM="off"
fi

if [[ "$CONSULT_DISPATCH" == "on" ]]; then
  CONSULT_RESOLVED_FROM="explicit"
elif [[ "$CONSULT_DISPATCH" == "off" ]]; then
  CONSULT_RESOLVED_FROM="off"
fi
# A consult seat must never be a qc_panel seat (skills/quality-pipeline/SKILL.md: the
# resolver enforces the exclusion). The topology pick excludes qc_panel seats itself; a
# seat the config DECLARES - under `on`, or under `auto` (config-explicit) - is refused
# here by the same (engine, runner, effort) key with the same aliases.
_norm_r() { [[ "$1" == "codex-cli" ]] && echo codex || echo "$1"; }
_norm_e() { normalize_agy_alias "$1"; }
if [[ "$CONSULT_DISPATCH" == "on" || "$CONSULT_RESOLVED_FROM" == "config-explicit" ]]; then
  _cq_n=${#QC_PANEL[@]}
  [[ ${#QC_PANEL_RUNNERS[@]} -lt $_cq_n ]] && _cq_n=${#QC_PANEL_RUNNERS[@]}
  [[ ${#QC_PANEL_EFFORTS[@]} -lt $_cq_n ]] && _cq_n=${#QC_PANEL_EFFORTS[@]}
  for ((_cq_i = 0; _cq_i < _cq_n; _cq_i++)); do
    if [[ "$(_norm_e "${QC_PANEL[$_cq_i]}")|$(_norm_r "${QC_PANEL_RUNNERS[$_cq_i]}")|${QC_PANEL_EFFORTS[$_cq_i]}" == "$(_norm_e "$CONSULT_ENGINE")|$(_norm_r "$CONSULT_RUNNER")|$CONSULT_EFFORT" ]]; then
      echo "resolve-review-loop: declared consult seat ($CONSULT_ENGINE/$CONSULT_RUNNER/$CONSULT_EFFORT) is also qc_panel[$_cq_i] - a consult seat must not be a qc_panel seat; declare a different consult seat" >&2
      exit 3
    fi
  done
fi
# The native fallback seat (sonnet/high@claude-native) is a last resort and is never refused,
# but it can coincide with a qc_panel seat, which defeats the point of a second look (BL-0138).
# Advisory only: stderr + capability_warnings, exit code and every other field unchanged.
if [[ "$CONSULT_RESOLVED_FROM" == "native-fallback" ]]; then
  _cq_n=${#QC_PANEL[@]}
  [[ ${#QC_PANEL_RUNNERS[@]} -lt $_cq_n ]] && _cq_n=${#QC_PANEL_RUNNERS[@]}
  [[ ${#QC_PANEL_EFFORTS[@]} -lt $_cq_n ]] && _cq_n=${#QC_PANEL_EFFORTS[@]}
  for ((_cq_i = 0; _cq_i < _cq_n; _cq_i++)); do
    if [[ "$(_norm_e "${QC_PANEL[$_cq_i]}")|$(_norm_r "${QC_PANEL_RUNNERS[$_cq_i]}")|${QC_PANEL_EFFORTS[$_cq_i]}" == "$(_norm_e "$CONSULT_ENGINE")|$(_norm_r "$CONSULT_RUNNER")|$CONSULT_EFFORT" ]]; then
      _consult_dup_warn="consult_dispatch auto: native fallback seat ($CONSULT_ENGINE/$CONSULT_RUNNER/$CONSULT_EFFORT) is also qc_panel[$_cq_i] - the consult opinion is not independent of that panel seat; declare a different consult seat or seat a qualified topology consult"
      echo "resolve-review-loop: ⚠ ${_consult_dup_warn}" >&2
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_consult_dup_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
      break
    fi
  done
fi
case "$SPEC_REVIEW" in on|off) ;; *) SPEC_REVIEW="$DEF_SPEC_REVIEW" ;; esac
case "$HARNESS" in on|off) ;; *) HARNESS="$DEF_HARNESS" ;; esac
case "$DIFF_SCOPE" in full|incremental-mitigated) ;; *) DIFF_SCOPE="$DEF_DIFF_SCOPE" ;; esac
[[ "$MAX_ROUNDS" =~ ^[0-9]+$ ]] || MAX_ROUNDS="$DEF_MAX_ROUNDS"
# Aggregation enum: union-on-verified-critical is the safe default; majority is FORBIDDEN
# (it would suppress a single-track blind-spot catch — the whole point of a panel). Any
# unknown value (including "majority") falls back to the safe union default.
case "$QC_AGG" in union-on-verified-critical|unanimous-ship) ;; *) QC_AGG="$DEF_QC_AGG" ;; esac
case "$IN_RAIL_REVIEW" in auto|single|panel) ;; *)
  echo "resolve-review-loop: invalid in_rail_review (must be auto|single|panel): $IN_RAIL_REVIEW" >&2
  exit 3
esac
# Family family and CLI-derived review-risk controls:
case "$DIFF_LINES" in
  ''|*[!0-9]*) DIFF_LINES=0 ;;
  *) : ;;
esac
case "$PROTECTED_PATH" in 0|1) ;; *) PROTECTED_PATH=0 ;; esac
case "$ORACLE_AVAILABLE" in 0|1) ;; *) ORACLE_AVAILABLE=1 ;; esac
case "$SECURITY_SURFACE" in 0|1) ;; *) SECURITY_SURFACE=0 ;; esac

# Decorrelation overlap warning (ADVISORY, stderr — never alters output / exit code):
# if NO panel member is a different family from the implementer, the panel can't catch the
# implementer's family-correlated blind spots.
IMPL_FAMILY="$(family_of "$IMPL_ENGINE")"
REV_FAMILY="$(family_of "$REV_ENGINE")"
VER_AUTH_FAMILY="$(family_of "$VER_AUTH_ENGINE")"
_diff_family=0
_distinct_families=""
_distinct_count=0
for _m in "${QC_PANEL[@]}"; do
  _mf="$(family_of "$_m")"
  # An 'unknown' family does NOT count as cross-family (it could be the implementer's
  # family under an unrecognized codename) — else it would mask a real overlap.
  if [[ "$_mf" != "unknown" ]]; then
    [[ "$IMPL_FAMILY" != "unknown" && "$_mf" != "$IMPL_FAMILY" ]] && _diff_family=1
    if [[ " $_distinct_families " != *" $_mf "* ]]; then
      _distinct_families="$_distinct_families $_mf"
      _distinct_count=$((_distinct_count + 1))
    fi
  fi
done

# Derive source trust from implementer family when not explicitly set:
# trusted vendors are OpenAI/Anthropic/Google; unknown or custom stacks default to low trust.
case "$SOURCE_TRUST" in
  high|low) ;;
  *)
    case "$IMPL_FAMILY" in
      openai|anthropic|google) SOURCE_TRUST="high" ;;
      *) SOURCE_TRUST="low" ;;
    esac
    ;;
esac

# Deterministic risk computation:
# high iff source trust is low, diff lines > 150, protected-path, security-surface, or oracle disabled.
# --prior-status no_verdict|ambiguous (four-layer P2, cascade): a prior review round that
# produced no usable verdict elevates risk to high, reusing the SAME families/cross-family
# escalation path — the next round seats a fresh disjoint-family reviewer instead of retrying
# the identical seat. Producer: the engine review-args assembly on round N+1. Default `none`
# is byte-identical to previous behavior (pinned by fixture in autopilot-cli.test.sh).
case "$PRIOR_STATUS" in none|no_verdict|ambiguous) ;; *) echo "invalid --prior-status: $PRIOR_STATUS (must be none|no_verdict|ambiguous)" >&2; exit 2 ;; esac
if [[ "$PRIOR_STATUS" == "no_verdict" || "$PRIOR_STATUS" == "ambiguous" ]]; then
  SOURCE_TRUST="low"
fi
if [[ "$SOURCE_TRUST" == "low" || "$DIFF_LINES" -gt 150 || "$PROTECTED_PATH" -eq 1 || "$SECURITY_SURFACE" -eq 1 || "$ORACLE_AVAILABLE" -eq 0 ]]; then
  REVIEW_RISK="high"
  REQUIRED_REVIEW_FAMILIES=2
  L1_REQUIRED="true"
else
  REVIEW_RISK="low"
  REQUIRED_REVIEW_FAMILIES=1
  L1_REQUIRED="false"
fi

DENSITY_SOURCE="off"
if [[ "$SCALE_BY_CAPABILITY" -eq 1 ]]; then
  DENSITY_SOURCE="flag"
elif [[ "$DENSITY_SCALING_CFG" == "on" ]]; then
  DENSITY_SOURCE="config"
fi

CAPABILITY_TIER="unknown"
DENSITY_SCALED="false"
VERIFY_FIRST="false"

if [[ "$DENSITY_SOURCE" != "off" ]]; then
  SCORECARD_IMPL="$(node "$SCRIPT_DIR/engine-scorecard.js" current --role implementer 2>/dev/null || true)"
  if [[ -n "$SCORECARD_IMPL" ]]; then
    IMPL_TIER="$(printf '%s' "$SCORECARD_IMPL" | node -e '
const fs = require("fs");
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const engine = process.argv[1];
const runner = process.argv[2];
const raw = fs.readFileSync(0, "utf8").trim();
if (!raw) process.exit(0);
let rows;
try { rows = JSON.parse(raw); } catch { process.exit(0); }
if (!Array.isArray(rows)) process.exit(0);
let found = false;
for (const row of rows) {
  if (row && String(row.engine) === String(engine) && (String(runner) === "auto" || normRunner(String(row.runner)) === normRunner(String(runner))) && typeof row.status === "string") {
    // Calendar tooth (b) pulled 2026-08-22 (no-confidence-decay P2): the tier
    // decision keys on the strike-decay projection admission_status, never
    // on a calendar date or the legacy TTL-derived status literal. expiry
    // warning (advisory-only) never changes the tier.
    if (row.admission_status === "requalify_required") {
      process.stdout.write("low");
    } else if (row.status === "failed") {
      process.stdout.write("low");
    } else if (row.status === "qualified"
        && row.authority_status === "session_local"
        && row.admissible === true) {
      process.stdout.write("high");
    } else {
      process.stdout.write("unknown");
    }
    found = true;
    break;
  }
}
if (!found) process.stdout.write("unknown");
' "$IMPL_ENGINE" "$IMPL_RUNNER" || true)"
    if [[ -n "$IMPL_TIER" ]]; then
      CAPABILITY_TIER="$IMPL_TIER"
    fi
  fi

  if [[ "$CAPABILITY_TIER" == "low" || "$CAPABILITY_TIER" == "unknown" ]]; then
    DENSITY_SCALED="true"
    # Scale +2 capped at 7, but NEVER below the user-configured base for
    # low/unknown implementers.
    BASE_ROUNDS="$MAX_ROUNDS"
    MAX_ROUNDS=$(( MAX_ROUNDS + 2 ))
    [[ "$MAX_ROUNDS" -gt 7 ]] && MAX_ROUNDS=$(( BASE_ROUNDS > 7 ? BASE_ROUNDS : 7 ))
    [[ "$REQUIRED_REVIEW_FAMILIES" -lt 2 ]] && REQUIRED_REVIEW_FAMILIES=2
    L1_REQUIRED="true"
  elif [[ "$CAPABILITY_TIER" == "high" && "$REVIEW_RISK" == "low" ]]; then
    DENSITY_SCALED="true"
    VERIFY_FIRST="true"
    [[ "$MAX_ROUNDS" -gt 2 ]] && MAX_ROUNDS=2
  fi
fi

# D7 A13 — verify_strength as a density input (fail-safe: unknown/inconclusive → weak).
# Does not emit a new always-on schema key (schemas/ is frozen); folds into loop_max_rounds
# and l1_required. Protected-path / source-trust minima never reduce.
VERIFY_STRENGTH="$(read_field "$CONFIG" verify_strength "")"
if [[ -n "$VERIFY_STRENGTH_ARG" ]]; then
  VERIFY_STRENGTH="$VERIFY_STRENGTH_ARG"
fi
case "$VERIFY_STRENGTH" in
  weak|medium|strong|inconclusive) : ;;
  '' ) VERIFY_STRENGTH="" ;;
  *) VERIFY_STRENGTH="weak" ;; # invalid → weakest
esac
if [[ -n "$VERIFY_STRENGTH" ]]; then
  case "$VERIFY_STRENGTH" in
    weak|inconclusive)
      # More review: +1 loop, never below user base after other scalers.
      MAX_ROUNDS=$(( MAX_ROUNDS + 1 ))
      [[ "$MAX_ROUNDS" -gt 7 ]] && MAX_ROUNDS=7
      L1_REQUIRED="true"
      DENSITY_SCALED="true"
      ;;
    medium)
      # Neutral — no reduction, no increase.
      :
      ;;
    strong)
      # At most -1 loop, and NEVER when protected-path or low source-trust.
      if [[ "$PROTECTED_PATH" -eq 0 && "$SOURCE_TRUST" != "low" && "$SECURITY_SURFACE" -eq 0 ]]; then
        if [[ "$MAX_ROUNDS" -gt 1 ]]; then
          MAX_ROUNDS=$(( MAX_ROUNDS - 1 ))
          DENSITY_SCALED="true"
        fi
      fi
      # Strong never clears l1_required that was already set by protected-path/high risk.
      ;;
  esac
fi

# If the implementer's family is unknown, a single known reviewer family cannot prove
# decorrelation (it might be the implementer's actual family). Placed AFTER the risk AND
# density-scaling blocks so REQUIRED_REVIEW_FAMILIES is final — referencing it earlier was
# an unbound-variable crash under set -u (qc2-security executed repro, 2026-07-05).
if [[ "$IMPL_FAMILY" == "unknown" && "$_distinct_count" -ge 1 ]]; then
  # Compatibility bar: for required_review_families=1, the value must remain identical
  # to the legacy behavior. For required >= 2, we strictly need >= 2 distinct known
  # families — by pigeonhole at least one then differs from the unknown implementer.
  if [[ "$_distinct_count" -ge 2 || "$REQUIRED_REVIEW_FAMILIES" -lt 2 ]]; then
    _diff_family=1
  fi
fi

# Cross-family review is required whenever L2 review runs (a non-empty panel) AND always at
# high risk (or scaled density) — an EMPTY panel at high risk is itself a violation (no reviewers at all, let alone
# cross-family), so it must be required+unsatisfied so --enforce blocks it (gpt-5.5 round-2).
if [[ ${#QC_PANEL[@]} -gt 0 || "$REVIEW_RISK" == "high" || "$REQUIRED_REVIEW_FAMILIES" -ge 2 ]]; then
  CROSS_FAMILY_REQUIRED="true"
else
  CROSS_FAMILY_REQUIRED="false"
fi
if [[ "$_diff_family" -eq 1 && "$_distinct_count" -ge "$REQUIRED_REVIEW_FAMILIES" ]]; then
  CROSS_FAMILY_SATISFIED="true"
else
  CROSS_FAMILY_SATISFIED="false"
fi

if [[ "$CROSS_FAMILY_REQUIRED" == "true" && "$CROSS_FAMILY_SATISFIED" == "false" ]]; then
  _cross_severity="WARNING"
  [[ "$REVIEW_RISK" == "high" || "$REQUIRED_REVIEW_FAMILIES" -ge 2 ]] && _cross_severity="ERROR"
  if [[ "$_distinct_count" -lt "$REQUIRED_REVIEW_FAMILIES" ]]; then
    printf 'resolve-review-loop: %s — cross-family: qc_panel spans %d distinct famil(y/ies), %d required. Add more diverse panel members.\n' "$_cross_severity" "$_distinct_count" "$REQUIRED_REVIEW_FAMILIES" >&2
  else
    printf 'resolve-review-loop: %s — cross-family: qc_panel shares the implementer family (%s); no cross-family decorrelation. Add a panel member from a different vendor.\n' "$_cross_severity" "$IMPL_FAMILY" >&2
  fi
fi

# cloud_fallback_rung family check: the rung becomes the implementer when the engine retreats, so it
# gets the same decorrelation test as implementer_engine. Reviewer families = the reviewer seat plus
# the qc_panel. Conflict when the rung's family is the reviewer seat's family, or when the known
# reviewer families other than the rung's are fewer than required_review_families. A single rung has
# no ladder to walk, so on_family_conflict (fallback or block) has nothing to substitute: either way
# the conflict exits 3 (fail-closed) and the operator picks a rung from another family.
if [[ -n "$CLOUD_FALLBACK_RUNG_JSON" ]]; then
  _cf_family="$(family_of "$_cfe")"
  _cf_others=""
  _cf_other_count=0
  for _m in "$REV_ENGINE" "${QC_PANEL[@]}"; do
    _mf="$(family_of "$_m")"
    [[ "$_mf" == "unknown" || "$_mf" == "$_cf_family" ]] && continue
    if [[ " $_cf_others " != *" $_mf "* ]]; then
      _cf_others="$_cf_others $_mf"
      _cf_other_count=$((_cf_other_count + 1))
    fi
  done
  _cf_conflict=""
  if [[ "$_cf_family" != "unknown" && "$_cf_family" == "$REV_FAMILY" ]]; then
    _cf_conflict="shares the reviewer seat family (${_cf_family})"
  elif [[ "$_cf_other_count" -lt "$REQUIRED_REVIEW_FAMILIES" ]]; then
    _cf_conflict="leaves ${_cf_other_count} reviewer famil(y/ies) other than ${_cf_family}, ${REQUIRED_REVIEW_FAMILIES} required"
  fi
  if [[ -n "$_cf_conflict" ]]; then
    echo "resolve-review-loop: cloud_fallback_rung ${CLOUD_FALLBACK_RUNGS_RAW} ${_cf_conflict} (on_family_conflict: ${ON_FAMILY_CONFLICT}); pick a rung from another family" >&2
    exit 3
  fi
fi

# reviewer_cloud_fallback_rung becomes the reviewer for one dispatch, so it must not share the
# reviewer seat's own family. It is not checked against required_review_families: the shipped
# retreat is the implementer's model on purpose (gpt-6.1-sol, openai) while the reviewer seat
# stays alibaba. The explicit-ladder rung-0 check is below; an empty ladder is not an explicit
# rung 0, so the shipped gpt-6.1-sol retreat still resolves.
# One exception: a seat written as agy carbon with an EXPLICIT agy neon rung of the same tier (the
# name the config wrote is what counts: the seat itself may already carry the renamed live id).
# Every other same-family pair exits 3.
if [[ "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON" != "null" ]]; then
  _rcf_family="$(family_of "$_rcfe")"
  _agy_model_step=0
  if [[ "$REV_RUNNER" == "agy" && "$_rcfr" == "agy" \
        && "$REV_ENGINE_CFG" == gemini-4-carbon-* \
        && "$_rcfe" == gemini-4-neon-* \
        && "${REV_ENGINE_CFG##*-}" == "${_rcfe##*-}" ]]; then
    _agy_model_step=1
  fi
  if [[ "$_agy_model_step" -eq 0 && "$_rcf_family" != "unknown" && "$_rcf_family" == "$REV_FAMILY" ]]; then
    echo "resolve-review-loop: reviewer_cloud_fallback_rung ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW} shares the reviewer seat family (${_rcf_family}); pick a rung from another family" >&2
    exit 3
  fi
fi

# implementer_ladder: auto is synthesized from the host topology, which advertises every
# qualified implementer, so the guards below would turn a normal host into exit 3. Shape the
# synthesized ladder instead: drop rungs of verification_author_family, and move rungs of the
# reviewer_cloud_fallback_rung family behind the others so rung 0 differs. An empty result keeps
# the empty-ladder behaviour. Explicit ladders (and the agy carbon synthesis) keep the exit-3 checks.
if [[ "$IMPL_LADDER_RAW" == "auto" && "$IMPL_LADDER_JSON" != "[]" ]]; then
  _al_i=0; _al_drop=","; _al_back=","
  while IFS= read -r _al_e; do
    _al_fam="$(family_of "$_al_e")"
    if [[ "$_al_fam" != "unknown" ]]; then
      if [[ "$VER_AUTH_PRESENT" == "true" && "$_al_fam" == "$VER_AUTH_FAMILY" ]]; then
        _al_drop+="${_al_i},"
      elif [[ "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON" != "null" && "$_al_fam" == "$_rcf_family" ]]; then
        _al_back+="${_al_i},"
      fi
    fi
    _al_i=$((_al_i + 1))
  done < <(node -e '
for (const r of JSON.parse(process.argv[1])) process.stdout.write(String(r && r.engine != null ? r.engine : "") + "\n");
' "$IMPL_LADDER_JSON")
  if [[ "$_al_drop" != "," || "$_al_back" != "," ]]; then
    IMPL_LADDER_JSON="$(node -e '
const j = JSON.parse(process.argv[1]);
const drop = new Set(process.argv[2].split(",").filter(Boolean).map(Number));
const back = new Set(process.argv[3].split(",").filter(Boolean).map(Number));
const keep = j.map((r, i) => [r, i]).filter(([, i]) => !drop.has(i));
const out = keep.filter(([, i]) => !back.has(i)).concat(keep.filter(([, i]) => back.has(i))).map(([r]) => r);
process.stdout.write(JSON.stringify(out));
' "$IMPL_LADDER_JSON" "$_al_drop" "$_al_back")"
  fi
fi

# Famguard (PM 01M74FDC5Z). Every explicit implementer_ladder rung (a synthesized agy
# carbon ladder included) and cloud_fallback_rung must not share verification_author_family.
# allow_same_runner_dual_seat does not waive it. An empty ladder is not an implicit rung 0.
if [[ "$VER_AUTH_PRESENT" == "true" && "$VER_AUTH_FAMILY" != "unknown" && "$IMPL_LADDER_JSON" != "[]" ]]; then
  _fg_i=0
  while IFS=$'\t' read -r _fg_e _fg_f _fg_r; do
    [[ -z "${_fg_e:-}" ]] && continue
    _fg_fam="$(family_of "$_fg_e")"
    if [[ "$_fg_fam" != "unknown" && "$_fg_fam" == "$VER_AUTH_FAMILY" ]]; then
      echo "resolve-review-loop: implementer_ladder rung ${_fg_i} ${_fg_e}/${_fg_f}@${_fg_r} shares verification_author_family (${VER_AUTH_FAMILY})" >&2
      exit 3
    fi
    _fg_i=$((_fg_i + 1))
  done < <(node -e '
const j = JSON.parse(process.argv[1]);
if (!Array.isArray(j)) process.exit(0);
for (const r of j) {
  if (!r || typeof r !== "object") continue;
  process.stdout.write([r.engine, r.effort, r.runner].map((v) => (v == null ? "" : String(v))).join("\t") + "\n");
}
' "$IMPL_LADDER_JSON")
fi
if [[ "$VER_AUTH_PRESENT" == "true" && "$VER_AUTH_FAMILY" != "unknown" && -n "${CLOUD_FALLBACK_RUNG_JSON:-}" ]]; then
  _cf_va_fam="$(family_of "${_cfe:-}")"
  if [[ "$_cf_va_fam" != "unknown" && "$_cf_va_fam" == "$VER_AUTH_FAMILY" ]]; then
    echo "resolve-review-loop: cloud_fallback_rung ${CLOUD_FALLBACK_RUNGS_RAW} shares verification_author_family (${VER_AUTH_FAMILY})" >&2
    exit 3
  fi
fi
if [[ "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON" != "null" && -n "$IMPL_LADDER_RAW" && "$IMPL_LADDER_RAW" != "auto" && "${IMPL_LADDER_JSON:-[]}" != "[]" ]]; then
  _r0_engine="$(node -e '
const j = JSON.parse(process.argv[1]);
const r = Array.isArray(j) && j[0] && typeof j[0] === "object" ? j[0] : null;
process.stdout.write(r && r.engine ? String(r.engine) : "");
' "$IMPL_LADDER_JSON" 2>/dev/null)" || _r0_engine=""
  _r0_fam="$(family_of "${_r0_engine:-}")"
  # A rung on routing-table.json pace.fallback.reviewer is the head of the picker walk, which skips
  # the implementer's family at dispatch time (scripts/lib/seat-fallback.js), so a collision
  # there is not a dead config: the shipped hydrogen rung with an agy implementer walks on to GLM.
  _rcf_on_picker="$(node -e '
const f = ((require(process.argv[1]).pace || {}).fallback || {}).reviewer || [];
process.stdout.write(f.some((r) => r && r.model === process.argv[2]) ? "1" : "0");
' "$SCRIPT_DIR/lib/routing-table.json" "$_rcfe" 2>/dev/null)" || _rcf_on_picker="0"
  if [[ -n "${_r0_engine:-}" && "$_r0_fam" != "unknown" && "$_r0_fam" == "$_rcf_family" && "$_rcf_on_picker" != "1" ]]; then
    echo "resolve-review-loop: reviewer_cloud_fallback_rung ${REVIEWER_CLOUD_FALLBACK_RUNGS_RAW} shares implementer rung 0 family (${_r0_fam})" >&2
    exit 3
  fi
fi

# --enforce (opt-in hard gate; default emits data exit-0 like the resolve-* siblings).
# The resolver normally REPORTS and the caller (depth-0 loop / pre-push) ENFORCES. With
# --enforce, a caller can use the resolver itself AS the gate: exit 3 when the policy says
# BLOCK — i.e. a high-risk change whose required cross-family decorrelation is unsatisfied
# (the gpt-5.5-flagged hole: high-risk + cross_family_required + !satisfied must not pass).
# JSON / --field is still emitted so the gate also gets the data; only the exit code differs.
ENFORCE_EXIT=0
if [[ "$ENFORCE" == "1" && "$CROSS_FAMILY_REQUIRED" == "true" \
      && "$CROSS_FAMILY_SATISFIED" == "false" && ( "$REVIEW_RISK" == "high" || "$REQUIRED_REVIEW_FAMILIES" -ge 2 ) ]]; then
  ENFORCE_EXIT=3
fi

# Plan-review roster stop (BL-0108). A plan review that resolved to the native fallback is a
# single-family review by the depth-0 family; the resolver already warned in capability_warnings,
# but nothing STOPPED, and an opt-in flag was never passed by the real path (depth-0 reads
# `--field plan_reviewer_engine` per skills/hetero-review). So the stop is the DEFAULT for a
# plan-review roster field query; the whole-JSON output and other fields stay data-only. Exit 4, and
# a stderr block that is the whole menu — seats the topology qualifies, a recommended pair of
# distinct families, and the one command that writes it. This script never prompts (it runs under
# agy and headless -p); depth-0 shows the menu to the owner, or applies the recommendation and
# logs a decision when nobody can be asked.
_plan_roster_field=0
case "$FIELD" in
  plan_review|plan_review_resolved_from|plan_review_same_family_as_depth0|plan_reviewer_*|plan_deep_reviewer_*) _plan_roster_field=1 ;;
esac
if [[ "$_plan_roster_field" == "1" && "$PLAN_REVIEW" == "auto" \
      && "$PLAN_REVIEW_RESOLVED_FROM" == "native-fallback" \
      && "$PLAN_ALLOW_NATIVE" != "on" ]]; then
  _cfg_target="${CONFIG_PATH:-.claude/review-loop-config.md}"
  [[ "$_cfg_target" == "builtin-default" || "$_cfg_target" == *"project-config-template"* ]] && _cfg_target=".claude/review-loop-config.md"
  node -e '
let d = {};
try { d = JSON.parse(process.argv[1] || "{}"); } catch { d = {}; }
const cfg = process.argv[2];
// Same filter the topology resolution above applies: a seat on the implementer runner would be
// refused by the same-runner-dual-seat guard (exit 3) once written, unless the operator allowed it.
const normRunner = (r) => (r === "codex-cli" ? "codex" : r);
const implRunner = process.argv[3] || "";
const allowDual = process.argv[4] === "on";
const onImpl = (r) => !allowDual && implRunner && implRunner !== "auto" && normRunner(r) === normRunner(implRunner);
const seen = new Set();
const seats = [];
for (const key of ["plan_review_panel", "reviewer_ladder", "consult_ladder"]) {
  for (const s of Array.isArray(d[key]) ? d[key] : []) {
    if (!s || !s.engine || !s.runner || !s.effort || onImpl(s.runner)) continue;
    const id = `${s.engine}/${s.effort}@${s.runner}`;
    if (seen.has(id)) continue;
    seen.add(id);
    seats.push({ id, s });
  }
}
const Q = "\x27";
// Paste-ready, idempotent, shell-neutral (bash, zsh, BSD/GNU): a one-line node script in single quotes
// with no dollar, bang or bracket characters, so no shell expands anything. REPLACES every matching key
// line (read_field takes the FIRST match), appends when absent, creates the file when missing.
const JS = String.raw`var fs=require("fs"),p=require("path"),a=process.argv.slice(1),f=a.shift(),t="";try{t=fs.readFileSync(f,"utf8")}catch(e){fs.mkdirSync(p.dirname(f),{recursive:true})}a.forEach(function(kv){var i=kv.indexOf("="),k=kv.slice(0,i),v=kv.slice(i+1),n=0;if(k==="override"){var g=v.split(" ").shift();t=t.replace(new RegExp("^(\\s*-?\\s*override\\s*:)\\s*"+g+"\\s*\\|.*","gim"),function(m,h){n=n+1;return h+" "+v});if(n===0){t=t+(t===""||t.slice(-1)==="\n"?"":"\n")+"- override: "+v+"\n"}return}t=t.replace(new RegExp("^(\\s*-?\\s*"+k+"\\s*:).*","gim"),function(m,h){n=n+1;return h+" "+v});if(n===0){t=t+(t===""||t.slice(-1)==="\n"?"":"\n")+"- "+k+": "+v+"\n"}});fs.writeFileSync(f,t)`;
// POSIX single-quote escaping shared by every printed command: a quote inside becomes close, backslash-quote, reopen.
const shq = (x) => Q + String(x).replace(/\x27/g, Q + "\\" + Q + Q) + Q;
const setCmd = (pairs) => "node -e " + Q + JS + Q + " " + shq(cfg) + " " + pairs.map(shq).join(" ");
const out = [];
out.push("resolve-review-loop: STOP (exit 4) plan_review=auto has no usable plan-review roster; the silent fallback would be opus/high@claude-native, the depth-0 family.");
if (d.missing_plan_review_panel) out.push("  cause: the topology file has no plan_review_panel key (stale cache) - regenerate it first: node scripts/resolve-dispatch-topology.js");
if (seats.length === 0) {
  out.push("  available qualified seats: none found in the topology (absent, malformed, or zero qualified reviewer/consult seats).");
  out.push("  options: qualify a heterogeneous seat (scripts/engine-qualify.sh), set plan_review: off in " + cfg + " to opt out, or accept the single-family fallback (command below).");
} else {
  out.push("  available qualified seats (engine/effort@runner [family]):");
  for (const { id, s } of seats) out.push("    - " + id + " [" + (s.family || "unknown") + "]");
  const pick = [];
  const fam = new Set();
  for (const { s } of seats) {
    const f = s.family || ("runner:" + s.runner);
    if (fam.has(f)) continue;
    fam.add(f);
    pick.push(s);
    if (pick.length === 2) break;
  }
  out.push("  recommended: " + pick.map((s) => s.engine + "/" + s.effort + "@" + s.runner).join(" + ") + (pick.length < 2 ? " (single qualified family: a one-seat plan review)" : " (distinct families)"));
  const kv = [];
  const emit = (prefix, s) => {
    kv.push(prefix + "_engine=" + s.engine);
    kv.push(prefix + "_effort=" + s.effort);
    kv.push(prefix + "_runner=" + s.runner);
    if (s.endpoint) kv.push(prefix + "_endpoint=" + s.endpoint);
  };
  // A repo file may hold seat fields only inside a dated override of their group (roster-overlay.js), so each
  // group written gets its declaration line first; without it the overlay ignores the group and the next
  // resolve seats the roster engine instead of the recommendation.
  const until = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
  const decl = (group) => kv.push("override=" + group + " | until " + until + " | recommended by resolve-review-loop from the topology when plan_review is auto and the topology has no plan_review_panel");
  decl("plan_reviewer");
  emit("plan_reviewer", pick[0]);
  if (pick[1]) { decl("plan_deep_reviewer"); emit("plan_deep_reviewer", pick[1]); }
  out.push("  write the recommendation: " + setCmd(kv));
  out.push("  caller: ask the owner which seats to use; with nobody to ask (headless), apply the recommendation and log it as a decision.");
}
out.push("  accept the single-family opus@claude-native fallback instead (owner decision): " + setCmd(["plan_review_allow_native_fallback=on"]));
process.stderr.write(out.join("\n") + "\n");
' "${_topo_json:-}" "$_cfg_target" "$IMPL_RUNNER" "$ALLOW_DUAL_SEAT"
  [[ "$ENFORCE_EXIT" -eq 0 ]] && ENFORCE_EXIT=4
fi

probe_diff_bytes() {
  local mode="$1" base=""
  case "$mode" in
    changed)
      if ! base="$(git merge-base HEAD develop 2>/dev/null || git merge-base HEAD main 2>/dev/null || git rev-parse HEAD~1)"; then
        return 1
      fi
      git diff --numstat -z -M -C "${base}...HEAD" | wc -c
      ;;
    staged)
      git diff --numstat -z -M -C --cached | wc -c
      ;;
    *)
      git diff --numstat -z -M -C "$mode" | wc -c
      ;;
  esac
}

probe_field_str() {
  local json="$1" key="$2"
  printf '%s' "$json" | sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p" | head -n1
}
probe_field_num() {
  local json="$1" key="$2"
  printf '%s' "$json" | sed -n "s/.*\"${key}\"[[:space:]]*:[[:space:]]*\\([0-9]\\+\\).*/\\1/p" | head -n1
}

if [[ "$AUTO_DOMAIN" -eq 1 && "$DOMAIN_SOURCE" != "explicit" ]]; then
  AUTO_DIFF_BYTES=""
  if AUTO_DIFF_BYTES="$(probe_diff_bytes "$AUTO_RANGE")"; then
    AUTO_DIFF_BYTES="${AUTO_DIFF_BYTES//$'\n'/}"
    # `|| AUTO_OUT=""` is defensive: this script has no `set -e` today (a probe
    # failure already falls through to mixed/none via the -n guard below), but the
    # explicit reset future-proofs against a later `set -e` killing the resolver
    # instead of preserving its exit code (round-3 reviewer 🟠).
    AUTO_OUT="$(bash "$SCRIPT_DIR/probe-diff-domain.sh" "$AUTO_RANGE" 2>/dev/null)" || AUTO_OUT=""
    if [[ "$AUTO_DIFF_BYTES" -gt 0 && -n "$AUTO_OUT" ]]; then
      AUTO_PARSED="$(probe_field_str "$AUTO_OUT" work_domain)"
      AUTO_WEIGHT_CLASSIFIED="$(probe_field_num "$AUTO_OUT" weight_classified)"
      AUTO_WEIGHT_EXCLUDED="$(probe_field_num "$AUTO_OUT" weight_excluded)"
      AUTO_WEIGHT_UNCLASSIFIED="$(probe_field_num "$AUTO_OUT" weight_unclassified)"
      if [[ -n "$AUTO_PARSED" && -n "$AUTO_WEIGHT_CLASSIFIED" && -n "$AUTO_WEIGHT_EXCLUDED" && -n "$AUTO_WEIGHT_UNCLASSIFIED" ]]; then
        DWORK_DOMAIN="$AUTO_PARSED"
        DOMAIN_SOURCE="auto"
      fi
    fi
  fi
fi

# Parse and compact JSON safely from stdin for inline injection (or emit exit non-zero).
json_parse_array_compact() {
  node -e 'const fs = require("fs");
const raw = fs.readFileSync(0, "utf8").trim();
if (!raw) process.exit(1);

let parsed;
try {
  parsed = JSON.parse(raw);
} catch {
  process.exit(1);
}

if (!Array.isArray(parsed)) process.exit(1);
process.stdout.write(JSON.stringify(parsed));'
}

# Optional scorecard qualification validation for reviewer role; default remains byte-identical
# (no flag → no extra fields, no scorecard IO).
REVIEWER_QUALIFIED="false"
FALLBACK_LADDER_JSON="[]"
if [[ "$CHECK_SCORECARD" -eq 1 ]]; then
  SCORECARD_CURRENT=""
  SCORECARD_LADDER=""
  if [[ -r "$SCORECARD_SCOPE_FILE" && -r "$SCORECARD_IDENTITY_FILE" ]]; then
    SCORECARD_CURRENT="$(node "$SCRIPT_DIR/engine-scorecard.js" current \
      --role reviewer --require-evidence \
      --scope-file "$SCORECARD_SCOPE_FILE" \
      --identity-file "$SCORECARD_IDENTITY_FILE" 2>/dev/null || true)"
    SCORECARD_LADDER="$(node "$SCRIPT_DIR/engine-scorecard.js" ladder \
      --role reviewer --require-evidence \
      --scope-file "$SCORECARD_SCOPE_FILE" \
      --implementer-family "$IMPL_FAMILY" 2>/dev/null || true)"
  fi
  FALLBACK_LADDER_JSON="$(printf '%s' "$SCORECARD_LADDER" | json_parse_array_compact || printf '%s' "[]")"

  REVIEWER_STATUS=""
  if [[ -n "$SCORECARD_CURRENT" ]]; then
    REVIEWER_STATUS="$(printf '%s' "$SCORECARD_CURRENT" | node -e 'const fs = require("fs");
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const engine = process.argv[1];
const runner = process.argv[2];
const raw = fs.readFileSync(0, "utf8").trim();
if (!raw) process.exit(0);

let rows;
try {
  rows = JSON.parse(raw);
} catch {
  process.exit(0);
}

if (!Array.isArray(rows)) process.exit(0);

for (const row of rows) {
  if (
    row &&
    String(row.engine) === String(engine) &&
    (String(runner) === "auto" || normRunner(String(row.runner)) === normRunner(String(runner))) &&
    row.authority_status === "session_local" &&
    row.admissible === true &&
    typeof row.status === "string"
  ) {
    process.stdout.write(row.status);
    break;
  }
}
' "$REV_ENGINE" "$REV_RUNNER" || true
)"
  fi

  if [[ "$REVIEWER_STATUS" == "qualified" ]]; then
    REVIEWER_QUALIFIED=true
  else
    REVIEWER_QUALIFIED=false
    [[ "$ENFORCE" -eq 1 ]] && ENFORCE_EXIT=3
  fi
fi

CAP_STATE_SOURCE="unknown"
CAP_QUOTA_STATUS="unknown"
CAP_QUOTA_RESET_AT=null
CAP_SKILL_MODE_REQ="${SKILL_MODE_REQ:-off}"
CAP_SKILL_MODE_EFF="$CAP_SKILL_MODE_REQ"

# When capability-state consultation is explicitly OFF, the source is "none" (deliberately
# not consulted) — distinct from "unknown" (consulted but the store had no fresh data).
if [[ "$CAPABILITY_STATE" != "on" ]]; then
  CAP_STATE_SOURCE="none"
fi

if [[ "$CAPABILITY_STATE" == "on" ]]; then
  export REPO_ROOT IMPL_RUNNER IMPL_ENGINE REV_RUNNER REV_ENGINE CAPABILITY_STATE STORE_PATH NOW_VAL SKILL_MODE_REQ
  _node_out="$(node -e '
const cp = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");

const repoRoot = process.env.REPO_ROOT || "";
const implRunner = process.env.IMPL_RUNNER || "";
const implEngine = process.env.IMPL_ENGINE || "";
const revRunner = process.env.REV_RUNNER || "";
const revEngine = process.env.REV_ENGINE || "";
const capabilityState = process.env.CAPABILITY_STATE || "on";
const storePath = process.env.STORE_PATH || "";
const nowVal = process.env.NOW_VAL || "";
const skillModeReq = process.env.SKILL_MODE_REQ || "off";

function expandTilde(raw) {
  if (!raw) return raw;
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~" + path.sep) || raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

let storeFile = process.env.ENGINE_CAPABILITY_FILE;
let storeDir = process.env.ENGINE_CAPABILITY_DIR;

if (storePath) {
  const resolvedPath = path.resolve(expandTilde(storePath));
  try {
    if (fs.existsSync(resolvedPath)) {
      if (!fs.statSync(resolvedPath).isDirectory()) {
        storeFile = resolvedPath;
      } else {
        storeDir = resolvedPath;
        storeFile = path.join(storeDir, "capability.jsonl");
      }
    } else {
      if (resolvedPath.endsWith(".jsonl")) {
        storeFile = resolvedPath;
      } else {
        storeDir = resolvedPath;
        storeFile = path.join(storeDir, "capability.jsonl");
      }
    }
  } catch (e) {
    if (resolvedPath.endsWith(".jsonl")) {
      storeFile = resolvedPath;
    } else {
      storeDir = resolvedPath;
      storeFile = path.join(storeDir, "capability.jsonl");
    }
  }
} else {
  if (storeDir) {
    storeDir = path.resolve(expandTilde(storeDir));
    storeFile = storeFile ? path.resolve(expandTilde(storeFile)) : path.join(storeDir, "capability.jsonl");
  } else {
    storeDir = path.resolve(expandTilde(path.join("~", ".autopilot", "engine-capability")));
    storeFile = storeFile ? path.resolve(expandTilde(storeFile)) : path.join(storeDir, "capability.jsonl");
  }
}

const storeExists = fs.existsSync(storeFile);
// "store" ONLY when fresh matching data is actually found (set below after the queries);
// a store that exists but yields nothing fresh must report "unknown", not hide a probe gap
// behind a bare file-exists check (gpt-5.5 batch3 R2 Q1).
let stateSource = "unknown";

const scriptPath = path.join(repoRoot, "scripts", "engine-capability-state.js");

function getCap(runner, model, role) {
  const args = [
    scriptPath,
    "current",
    "--runner", runner,
    "--model", model,
    "--role", role
  ];
  if (storePath) {
    args.push("--store", storePath);
  }
  if (nowVal) {
    args.push("--now", nowVal);
  }
  try {
    const res = cp.spawnSync("node", args, { encoding: "utf8" });
    if (res.status === 0) {
      return JSON.parse(res.stdout);
    }
  } catch (e) {
    // Ignore
  }
  return null;
}

const implCap = getCap(implRunner, implEngine, "implementer");
const revCap = getCap(revRunner, revEngine, "reviewer");

const implQuota = implCap && implCap.capability && implCap.capability.quota;
const revQuota = revCap && revCap.capability && revCap.capability.quota;

const implStatus = implQuota ? implQuota.status : "unknown";
const revStatus = revQuota ? revQuota.status : "unknown";

const implConfidence = implQuota ? implQuota.confidence : "low";
const revConfidence = revQuota ? revQuota.confidence : "low";

const implResetAt = implQuota ? implQuota.reset_at : null;
const revResetAt = revQuota ? revQuota.reset_at : null;

let quotaStatus = "unknown";
if (implStatus === "exhausted" || revStatus === "exhausted") {
  quotaStatus = "exhausted";
} else if (implStatus === "limited" || revStatus === "limited") {
  quotaStatus = "limited";
} else if (implStatus === "available" || revStatus === "available") {
  quotaStatus = "available";
}

let quotaResetAt = null;
if (implStatus === "exhausted" && implResetAt) {
  quotaResetAt = implResetAt;
} else if (revStatus === "exhausted" && revResetAt) {
  quotaResetAt = revResetAt;
} else if (implStatus === "limited" && implResetAt) {
  quotaResetAt = implResetAt;
} else if (revStatus === "limited" && revResetAt) {
  quotaResetAt = revResetAt;
} else {
  if (implResetAt && revResetAt) {
    quotaResetAt = new Date(implResetAt) > new Date(revResetAt) ? implResetAt : revResetAt;
  } else {
    quotaResetAt = implResetAt || revResetAt || null;
  }
}

// Q1: source is "store" only if the store existed AND a fresh matching signal was found
// (a real quota status, or a non-unknown skill_transport field for either engine).
const _implST = (implCap && implCap.capability && implCap.capability.skill_transport) || {};
const _revST = (revCap && revCap.capability && revCap.capability.skill_transport) || {};
const foundFresh = implStatus !== "unknown" || revStatus !== "unknown"
  || (_implST.native && _implST.native !== "unknown")
  || (_implST.prompt_pack && _implST.prompt_pack !== "unknown")
  || (_revST.native && _revST.native !== "unknown")
  || (_revST.prompt_pack && _revST.prompt_pack !== "unknown");
if (storeExists && foundFresh) stateSource = "store";

const warnings = [];

function familyOf(engineName) {
  const e = String(engineName).toLowerCase();
  if (e.includes("gpt") || e.includes("codex") || e.includes("o1") || e.includes("o3") || e.includes("o4")) return "openai";
  if (e.includes("claude") || e.includes("opus") || e.includes("sonnet") || e.includes("haiku")) return "anthropic";
  if (e.includes("qwen") || e.includes("qwq")) return "alibaba";
  if (e.includes("minimax") || e.includes("abab")) return "minimax";
  if (e.includes("deepseek")) return "deepseek";
  if (e.includes("longcat")) return "meituan";
  if (e.includes("beam")) return "reflection";
  if (e.includes("gemini") || e.includes("flash") || e.includes("bison")) return "google";
  if (e.includes("grok") || e.includes("composer")) return "xai";
  if (e.includes("glm") || e.includes("zhipu")) return "zhipu";
  return "unknown";
}

const implFamily = familyOf(implEngine);
const isL4 = (implFamily === "anthropic");

if (!isL4) {
  if (implStatus === "exhausted" && implConfidence === "high") {
    warnings.push("Demoted implementer: " + implRunner + " (" + implEngine + ") is exhausted.");
  }
  if (revStatus === "exhausted" && revConfidence === "high") {
    warnings.push("Demoted reviewer: " + revRunner + " (" + revEngine + ") is exhausted.");
  }
}

const implSkill = implCap && implCap.capability && implCap.capability.skill_transport;
const nativeStatus = implSkill ? implSkill.native : "unknown";
const promptStatus = implSkill ? implSkill.prompt_pack : "unknown";

const requestedMode = skillModeReq || "off";
if (!isL4 && requestedMode === "native" && nativeStatus !== "supported") {
  warnings.push("Runner " + implRunner + " (" + implEngine + ") does not support native skills (native skill transport is " + nativeStatus + ").");
}

let effectiveMode = "off";
if (requestedMode === "off") {
  effectiveMode = "off";
} else if (requestedMode === "prompt") {
  effectiveMode = "prompt";
} else if (requestedMode === "native") {
  effectiveMode = "native";
} else if (requestedMode === "auto") {
  if (nativeStatus === "supported") {
    effectiveMode = "native";
  } else if (promptStatus !== "unsupported") {
    effectiveMode = "prompt";
  } else {
    effectiveMode = "off";
  }
}

console.log(stateSource);
console.log(quotaStatus);
console.log(quotaResetAt ? JSON.stringify(quotaResetAt) : "null");  // JSON.stringify escapes safely (gpt-5.5 batch3 R2 Q2)
console.log(requestedMode);
console.log(effectiveMode);
console.log(JSON.stringify(warnings));
' 2>/dev/null)" || _node_out=""

  _early_cap_warnings="$CAP_WARNINGS_JSON"
  if [[ -n "$_node_out" ]]; then
    {
      read -r CAP_STATE_SOURCE
      read -r CAP_QUOTA_STATUS
      read -r CAP_QUOTA_RESET_AT
      read -r CAP_SKILL_MODE_REQ
      read -r CAP_SKILL_MODE_EFF
      read -r CAP_WARNINGS_JSON
    } <<< "$_node_out"
  fi
  if [[ -n "$_early_cap_warnings" && "$_early_cap_warnings" != "[]" ]]; then
    CAP_WARNINGS_JSON="$(node -e '
let cur = [], early = [];
try { cur = JSON.parse(process.argv[1]); } catch { cur = []; }
try { early = JSON.parse(process.argv[2]); } catch { early = []; }
if (!Array.isArray(cur)) cur = [];
if (!Array.isArray(early)) early = [];
for (const w of early) {
  if (!cur.includes(w)) cur.push(w);
}
process.stdout.write(JSON.stringify(cur));
' "$CAP_WARNINGS_JSON" "$_early_cap_warnings" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
  fi
fi

# --- context-window fitness (REPORT-ONLY) ---
# This resolver reports state; it never rewrites the roster. Same posture as the quota
# path above: an exhausted quota yields quota_status + a warning and the CONSUMER decides
# per on_engine_unavailable. A seat whose window cannot hold the intended input is the
# same class of fact, so it lands in the same capability_warnings array rather than in a
# new field — check-context-window.js stays the single source of window truth.
if [[ "${INPUT_BYTES:-0}" =~ ^[0-9]+$ ]] && [[ "${INPUT_BYTES:-0}" -gt 0 ]]; then
  _CB_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/check-context-window.js"
  if [[ -r "$_CB_SCRIPT" ]] && command -v node > /dev/null 2>&1; then
    # PARALLEL ARRAYS, never a space-joined string: model ids legitimately contain
    # spaces ("Gemini 3.5 Flash (High)"), and word-splitting a joined string invents
    # phantom seats named after each word.
    _seat_names=(reviewer implementer)
    _seat_engines=("${REV_ENGINE:-}" "${IMPL_ENGINE:-}")
    if [[ "${VER_AUTH_PRESENT:-false}" == "true" ]]; then
      _seat_names+=(verification_author)
      _seat_engines+=("${VER_AUTH_ENGINE:-}")
    fi
    _cb_new_warnings="[]"
    for _i in "${!_seat_names[@]}"; do
      _seat_name="${_seat_names[$_i]}"
      _seat_engine="${_seat_engines[$_i]}"
      [[ -n "$_seat_engine" ]] || continue
      _cb_args=(--model "$_seat_engine" --bytes "$INPUT_BYTES" --quiet)
      [[ -n "${CAPABILITY_STATE:-}" ]] && [[ -r "${CAPABILITY_STATE:-}" ]] \
        && _cb_args+=(--capability-state "$CAPABILITY_STATE")
      _cb_out="$(node "$_CB_SCRIPT" "${_cb_args[@]}" 2> /dev/null || true)"
      [[ -n "$_cb_out" ]] || continue
      _cb_new_warnings="$(printf '%s' "$_cb_out" | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const seat = process.argv[1];
  let acc = [];
  try { acc = JSON.parse(process.argv[2]); } catch { acc = []; }
  try {
    const v = JSON.parse(s);
    // ONLY over-budget is actionable. UNKNOWN_WINDOW is the normal state for any
    // engine without a recorded observation (2 of the 3 default seats today), so
    // warning on it would emit constant noise that drowns the real signal.
    if (v.verdict === "OVER_BUDGET") {
      acc.push(`${seat} seat (${v.model}) context window ${v.window} cannot hold the intended input: ${v.reason}`);
    }
  } catch { /* unparseable verdict is not a warning */ }
  process.stdout.write(JSON.stringify(acc));
});' "$_seat_name" "$_cb_new_warnings" 2> /dev/null || printf '%s' "$_cb_new_warnings")"
    done
    if [[ "$_cb_new_warnings" != "[]" ]]; then
      CAP_WARNINGS_JSON="$(node -e '
let a = [];
let b = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
try { b = JSON.parse(process.argv[2]); } catch { b = []; }
process.stdout.write(JSON.stringify([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]));
' "$CAP_WARNINGS_JSON" "$_cb_new_warnings" 2> /dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
    fi
  fi
fi

# --- implementer scorecard admissibility (REPORT-ONLY, --check-scorecard only) ---
# BACKLOG "Implementer scorecard lapses on runner-version drift, silently degrading
# every /l5": dispatch-contract.js check NO-GOes on an expired/failed implementer row
# and the foreman then degrades L5→inline with no roster-time signal. Surface the
# fact HERE, where the /l5 preflight already looks — same capability_warnings posture
# as the quota and context-window facts above (the resolver reports, the consumer
# decides per on_engine_unavailable).
if [[ "$CHECK_SCORECARD" -eq 1 ]]; then
  _impl_rows="$(node "$SCRIPT_DIR/engine-scorecard.js" current --role implementer 2>/dev/null || true)"
  _impl_warn="$(printf '%s' "$_impl_rows" | node -e '
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const engine = process.argv[1];
const runner = process.argv[2];
const overrideFile = process.argv[3] || "";
const fs = require("fs");
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let rows = null;
  try { rows = JSON.parse(s); } catch { rows = null; }
  if (!Array.isArray(rows)) {
    process.stdout.write(
      `implementer seat (${engine}/${runner}) is not admissible: scorecard store unreadable — /l5 dispatch-contract will NO-GO; requalify via engine-onboarding`,
    );
    return;
  }
  const row = rows.find((r) => r && String(r.engine) === engine
    && (runner === "auto" || normRunner(String(r.runner)) === normRunner(runner)));
  const admissible = row && (row.status === "qualified"
    || (row.status === "provisional" && row.observed_status === "qualified"));
  if (admissible) return;
  // P7/KR6: an explicit operator override file (AUTOPILOT_QUALIFICATION_OVERRIDE)
  // covering the tuple flips the warning from refusal guidance to a LOUD
  // evidence-free-admission notice — never silent, never a third path.
  if (overrideFile && fs.existsSync(overrideFile)) {
    try {
      const doc = JSON.parse(fs.readFileSync(overrideFile, "utf8"));
      const today = new Date().toISOString().slice(0, 10);
      const isCalendarDate = (value) => typeof value === "string"
        && /^\d{4}-\d{2}-\d{2}$/.test(value)
        && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
        && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
      const match = doc && doc.schema === 1 && Array.isArray(doc.overrides)
        ? doc.overrides.find((o) => o && o.engine === engine
          && (runner === "auto" || normRunner(o.runner) === normRunner(runner))
          && o.role === "implementer"
          && typeof o.reason === "string" && o.reason.trim()
          && typeof o.operator === "string" && o.operator.trim()
          && isCalendarDate(o.expires) && o.expires >= today)
        : null;
      if (match) {
        process.stdout.write(
          `implementer seat (${engine}/${runner}) runs on an EVIDENCE-FREE operator override (reason: ${match.reason}; expires ${match.expires}) — pass --qualification-override to dispatch-contract check`,
        );
        return;
      }
    } catch { /* unreadable override never admits */ }
  }
  const detail = row ? `scorecard row status=${row.status}` : "no scorecard row";
  process.stdout.write(
    `implementer seat (${engine}/${runner}) is not admissible: ${detail} — /l5 dispatch-contract will NO-GO; requalify via engine-onboarding or provide a per-invocation qualification override`,
  );
});' "$IMPL_ENGINE" "$IMPL_RUNNER" "${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" 2>/dev/null || true)"
  if [[ -n "$_impl_warn" ]]; then
    CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_impl_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
  fi
fi

# ── Brain-seat standing (P7/KR4, plan 2026-08-17-brain-seat-exam-suite P4) ─────────
# Canonical seat context: the pinned incumbent identity file comes from config
# (brain_seat_identity_file); a proposed non-incumbent identity arrives via
# AUTOPILOT_BRAIN_SEAT_IDENTITY. Three-way standing (no_record / qualified /
# requalification_required); both non-qualified states = absence of standing —
# the per-invocation override STILL admits (two-path rule); only absence AND no
# override refuses (candidate) or loudly annotates (incumbent, Board 2026-08-16
# advisory bootstrap semantics).
BRAIN_SEAT_JSON='null'
BRAIN_IDENTITY_FILE="$(read_field "$CONFIG" brain_seat_identity_file "")"
# Seat-pin scope guard (review 2026-08-17 MUST-FIX): a brain seat is per-project
# governance. Only a config the CALLER owns may seat one — an explicit override
# or the caller-cwd project config. resolve_config_ladder now refuses cross-repo
# tier 3 (dogfood-only), so SOURCE=project-repo here is the caller's own repo;
# this guard is defence in depth, not the only wall. Template still must not
# project the maintainer's seat onto a consumer.
case "$SOURCE" in
  override|project-cwd) ;;
  *) BRAIN_IDENTITY_FILE="" ;;
esac
# A relative pin resolves against the CONFIG's own directory (the file travels
# with the config that declares it), never against the caller's cwd.
if [[ -n "$BRAIN_IDENTITY_FILE" && "$BRAIN_IDENTITY_FILE" != /* ]]; then
  BRAIN_IDENTITY_FILE="$(cd "$(dirname -- "$CONFIG_ORIG")" 2>/dev/null && pwd -P)/../$BRAIN_IDENTITY_FILE"
fi
PROPOSED_BRAIN_IDENTITY="${AUTOPILOT_BRAIN_SEAT_IDENTITY:-}"
if [[ -n "$BRAIN_IDENTITY_FILE" || -n "$PROPOSED_BRAIN_IDENTITY" ]]; then
  _brain_seat_class="incumbent"
  _brain_ident="$BRAIN_IDENTITY_FILE"
  if [[ -n "$PROPOSED_BRAIN_IDENTITY" && "$PROPOSED_BRAIN_IDENTITY" != "$BRAIN_IDENTITY_FILE" ]]; then
    _brain_seat_class="candidate"
    _brain_ident="$PROPOSED_BRAIN_IDENTITY"
  fi
  _brain_status_json="$(node "$SCRIPT_DIR/engine-capability-state.js" brain-status --identity-file "$_brain_ident" 2>/dev/null || true)"
  _brain_eval="$(node -e '
const fs = require("fs");
let status = null;
try { status = JSON.parse(process.argv[1]); } catch { status = null; }
const seatClass = process.argv[2];
const overrideFile = process.argv[3] || "";
let identity = null;
try { identity = JSON.parse(fs.readFileSync(process.argv[4], "utf8")); } catch { identity = null; }
const standing = status && status.status === "qualified";
const state = status ? status.status : "status_unavailable";
let admission = "admitted";
let warning = "";
if (!standing) {
  let override = null;
  if (overrideFile && fs.existsSync(overrideFile) && identity) {
    try {
      const doc = JSON.parse(fs.readFileSync(overrideFile, "utf8"));
      const today = new Date().toISOString().slice(0, 10);
      override = doc && doc.schema === 1 && Array.isArray(doc.overrides)
        ? doc.overrides.find((o) => o && o.role === "owner"
          && (o.engine === identity.model_alias || o.engine === identity.identity)
          && typeof o.reason === "string" && o.reason.trim()
          && typeof o.expires === "string" && o.expires >= today)
        : null;
    } catch { override = null; }
  }
  if (override) {
    admission = "override_admitted";
    warning = `brain seat (${seatClass}) runs on an EVIDENCE-FREE operator override (reason: ${override.reason}; expires ${override.expires}) — standing status: ${state}`;
  } else if (seatClass === "candidate") {
    admission = "refused";
    warning = `brain seat (candidate) REFUSED: standing status ${state} — the two legal paths are a standing exam pass (engine-qualify.sh brain) or a per-invocation qualification override (AUTOPILOT_QUALIFICATION_OVERRIDE, role owner)`;
  } else {
    admission = "advisory";
    warning = `brain seat (incumbent) has NO standing qualification (status ${state}) — advisory per Board 2026-08-16 bootstrap semantics; sit the exam (engine-qualify.sh brain) or provide a per-invocation override`;
  }
}
process.stdout.write(JSON.stringify({
  brain_seat: {
    seat_class: seatClass,
    status: state,
    admission,
    strikes_since_pass: status ? status.strikes_since_pass : null,
  },
  warning,
}));
' "$_brain_status_json" "$_brain_seat_class" "${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" "$_brain_ident" 2>/dev/null || printf '{"brain_seat":null,"warning":""}')"
  BRAIN_SEAT_JSON="$(printf '%s' "$_brain_eval" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{process.stdout.write(JSON.stringify(JSON.parse(s).brain_seat));}catch{process.stdout.write("null");}})' 2>/dev/null || printf 'null')"
  _brain_warn="$(printf '%s' "$_brain_eval" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).warning||"");}catch{}})' 2>/dev/null || true)"
  if [[ -n "$_brain_warn" ]]; then
    CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_brain_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
  fi
  # Refusal ENFORCEMENT rides the shipped --enforce rail (report-mode emits JSON and
  # the CALLER enforces; with --enforce the resolver itself is the gate — same split
  # every other admission signal uses). A refused candidate seating exits 3.
  if [[ "$ENFORCE" == "1" ]]; then
    _brain_admission="$(printf '%s' "$BRAIN_SEAT_JSON" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).admission||"");}catch{}})' 2>/dev/null || true)"
    [[ "$_brain_admission" == "refused" ]] && ENFORCE_EXIT=3
  fi
fi

# NOTE (first-pass qc 🔴 admission-field-bypass): this block MUST run BEFORE the
# --field dispatch below. It originally sat just above the JSON emission, which meant
# `--field reviewer_runner` on an unqualified roster returned "cursor" with exit 0 and no
# refusal at all — and the documented consult caller in references/hetero-dispatch.md reads
# the seat with exactly that flag, so the gate was bypassed by its own recipe. Field mode is
# a read of the SAME resolved roster; it must be refused on the same terms as the JSON.
# Every input it needs is already computed by here (families at ~692, qc panel arrays ~530).
# ══ ROLE ADMISSION (Board ruling 2026-08-27) ══════════════════════════════════
# A seat whose runner is in UNQUALIFIED_RUNNERS is REFUSED unless the operator
# override file names that exact engine/runner/role and has not expired. Refusal
# is exit 3, not a warning: unlike the implementer seat — whose admissibility is
# reported here and ENFORCED downstream by dispatch-contract.js — the
# reviewer-class, consult and discuss seats have NO mechanical enforcing caller,
# so a report-only refusal would be the quiet bypass Ruling 1 forbids. The
# resolver is the enforcer for those seats.
#
# The override contract is the SAME file and the SAME shape the implementer
# admissibility block already consumes (AUTOPILOT_QUALIFICATION_OVERRIDE, schema
# 1, overrides[] with engine/runner/role/reason/operator/expires) — no new
# concept, no new file, no new vocabulary.
OVERRIDE_ADMITTED_JSON="[]"
SAME_RUNNER_DUAL_SEAT="false"

_seat_roles=()
_seat_runners=()
_seat_engines=()
# Effort is part of the seat identity (v2.35.9): a seat qualified at one effort must not answer
# for another. Real data — grok-4.6@high FAILED, grok-4.6@low QUALIFIED — collapsed to one seat
# under the old three-field identity. An EMPTY effort here means the legacy partition (rows
# recorded before effort partitioning), which is a distinct seat, not a wildcard.
_seat_efforts=()
_seat_endpoints=()
_add_seat() {
  _seat_roles+=("$1"); _seat_engines+=("$2"); _seat_runners+=("$3"); _seat_efforts+=("${4:-}"); _seat_endpoints+=("${5:-}")
}

# EVERY SELECTABLE ENGINE gets a seat row. "Selectable" means the resolver can
# hand this engine to a dispatcher on some code path — not merely "is the primary
# tuple". Ruling 1 is per exact engine + runner + ROLE, so an override for one
# engine must never admit a sibling engine that happens to share the runner.
_add_seat "reviewer" "$REV_ENGINE" "$REV_RUNNER" "$REV_EFFORT"
# depth-0 panel 🔴 #1: the risk-tiered overlay is a SECOND selectable reviewer
# engine on the same runner, and it was never gated. A roster could carry an
# override for the primary reviewer engine and put a completely unqualified,
# unoverridden engine in reviewer_engine_low_risk — which the resolver then
# emits for every low-risk round. It is the reviewer ROLE (wantRole normalizes
# the _low_risk suffix away), so the operator writes role "reviewer" and must
# list EACH engine separately. That is the point: per exact engine.
[[ -n "$REV_ENGINE_LOW_RISK" ]] && _add_seat "reviewer_low_risk" "$REV_ENGINE_LOW_RISK" "$REV_RUNNER" "$REV_EFFORT_LOW_RISK"
_add_seat "implementer" "$IMPL_ENGINE" "$IMPL_RUNNER" "$IMPL_EFFORT"
[[ "$VER_AUTH_PRESENT" == "true" ]] && _add_seat "verification_author" "$VER_AUTH_ENGINE" "$VER_AUTH_RUNNER" "$VER_AUTH_EFFORT"
[[ -n "$PLAN_REV_RUNNER" ]] && _add_seat "plan_reviewer" "$PLAN_REV_ENGINE" "$PLAN_REV_RUNNER" "$PLAN_REV_EFFORT"
[[ -n "$PLAN_DEEP_RUNNER" ]] && _add_seat "plan_deep_reviewer" "$PLAN_DEEP_ENGINE" "$PLAN_DEEP_RUNNER" "$PLAN_DEEP_EFFORT"
[[ -n "$CONSULT_RUNNER" ]] && _add_seat "consult" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT"
[[ -n "$DISCUSS_RUNNER" ]] && _add_seat "discuss" "$DISCUSS_ENGINE" "$DISCUSS_RUNNER" "$DISCUSS_EFFORT"
# depth-0 panel 🔴 #2: panel seats used to be gated only when
# QC_PANEL_SEATS_COMPLETE was true, so a cursor seat sitting next to ONE ragged
# or invalid sibling was skipped entirely and resolved clean. An aggregate
# validity flag must never be the precondition for a per-seat security check —
# the incomplete panel is exactly when a bad seat is most likely present. Every
# PARSED seat is now inspected on its own: walk the union of the engine and
# runner index sets so a ragged array cannot hide a row, and gate any index that
# names a runner at all.
_qc_max=${#QC_PANEL[@]}
[[ ${#QC_PANEL_RUNNERS[@]} -gt $_qc_max ]] && _qc_max=${#QC_PANEL_RUNNERS[@]}
# _panel_div_runners drives the runner-DIVERSITY rule below and is deliberately
# NOT the same set as the admission rows. A ragged index that carries a runner but
# no engine is an unusable orphan: it cannot review anything. Counting it as a
# panel seat would let it dilute the overlap ratio — every engine-bearing seat
# could sit on the implementer's own rail while one orphan runner kept
# overlap < total, downgrading a TOTAL loss of runner decorrelation to a warning.
# (Found by re-review of the round-2 fixes; reproduced before fixing.) Admission
# still walks the union, because an orphan row can still NAME an unqualified rail
# and must be refused on that ground.
_panel_div_runners=""
for (( _i = 0; _i < _qc_max; _i++ )); do
  _qc_run="${QC_PANEL_RUNNERS[$_i]:-}"
  [[ -n "$_qc_run" ]] || continue
  _qc_eng="${QC_PANEL[$_i]:-}"
  _add_seat "qc_panel[$_i]" "${_qc_eng:-<unspecified>}" "$_qc_run" "${QC_PANEL_EFFORTS[$_i]:-}" "${QC_PANEL_ENDPOINTS[$_i]:-}"
  [[ -n "$_qc_eng" ]] && _panel_div_runners="$_panel_div_runners $_qc_run"
done

# Literal mirror of reviewSeatTier in src/engine/final-panel-qualification.js
# (parity test keeps the JS table, dispatch-review.sh, and this copy equal).
review_seat_tier() {
  case "$1" in
    anthropic-compatible|cc-shim|claude-native|opencode) printf '%s\n' packet ;;
    codex|kimi|agy) printf '%s\n' cleanroom ;;
    *) printf '%s\n' none ;;
  esac
}
if [[ "$CHECK_SCORECARD" -eq 1 ]]; then
  for (( _i = 0; _i < _qc_max; _i++ )); do
    _qc_run="${QC_PANEL_RUNNERS[$_i]:-}"
    [[ -n "$_qc_run" ]] || continue
    _qc_eng="${QC_PANEL[$_i]:-<unspecified>}"
    case "$(review_seat_tier "$_qc_run")" in
      packet) continue ;;
      cleanroom)
        _blind_warn="qc_panel[${_i}] seat (${_qc_eng}/${_qc_run}) is a cleanroom-tier seat — intake probes the isolation boundary before any spend (bwrap required on this host)"
        CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_blind_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
        echo "resolve-review-loop: ${_blind_warn}" >&2
        ;;
      none)
        _blind_warn="qc_panel[${_i}] seat (${_qc_eng}/${_qc_run}) cannot execute a managed blind-discovery review — the managed rail refuses it at intake (final_panel_seat_blind_incompatible); replace the seat or use a cleanroom-tier runner"
        CAP_WARNINGS_JSON="$(node -e '
let a = [];
try { a = JSON.parse(process.argv[1]); } catch { a = []; }
if (!Array.isArray(a)) a = [];
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));
' "$CAP_WARNINGS_JSON" "$_blind_warn" 2>/dev/null || printf '%s' "$CAP_WARNINGS_JSON")"
        echo "resolve-review-loop: ⚠ ${_blind_warn}" >&2
        ;;
    esac
  done
fi

# A seat is "reviewer-class" when its judgement is the thing being decorrelated
# from the implementer's work. Everything that is not the implementer seat is.
_is_unqualified_runner() {
  local r="$1" u
  for u in $UNQUALIFIED_RUNNERS; do [[ "$u" == "$r" ]] && return 0; done
  return 1
}

# ── D7: the switch-on qualification gate (plan 2026-08-28-consult-discuss-
# qualification.md D7, "the keystone") ─────────────────────────────────────
# When consult_dispatch/discuss_dispatch is "on", that role's seat must
# additionally satisfy ONE of: (a) a recorded, non-demoted role-qualification
# row for the exact {engine,runner,role}, or (b) an unexpired operator
# override — same file/shape/vocabulary the block below already consumes.
# This is STRICTLY ADDITIONAL and INERT when the switch is off: a consult/
# discuss seat only enters this gate at all when its own switch is "on";
# every other seat (and every consult/discuss seat with its switch off)
# keeps exactly today's UNQUALIFIED_RUNNERS-only behavior below, unchanged.
#
# The listed-runner clause: when the switch is on, a matching qualification
# row ALSO satisfies the existing listed-runner (UNQUALIFIED_RUNNERS)
# admission check for that same seat — otherwise a genuinely-qualified
# cursor seat would still be refused for lack of an override, making an exam
# pass decorative for the one runner the gate already refuses (plan D7,
# cases xv/xvi).
_consult_discuss_switch_on() {
  local role="$1"
  [[ "$role" == "consult" && "$CONSULT_DISPATCH" == "on" ]] && return 0
  # auto + a declared tuple (BL-0095) is as explicit as `on`: same qualification gate.
  [[ "$role" == "consult" && "$CONSULT_RESOLVED_FROM" == "config-explicit" ]] && return 0
  [[ "$role" == "discuss" && "$DISCUSS_DISPATCH" == "on" ]] && return 0
  return 1
}

# Returns via globals: _QUALROW_RESULT ("admit" | "no-row" | "scope-fail")
# and _QUALROW_JSON (the seat-status projection, when _QUALROW_RESULT=admit).
# "scope-fail" is a HARD refusal — the frozen applicability-scope manifest
# could not be derived — and is never treated as "no row found": the gate
# never silently skips the scope check (plan D7, case xix).
_try_qualification_row() {
  # $4 is the seat's effort partition. EMPTY means the legacy partition (rows recorded before
  # effort was part of the seat identity) — it is a distinct seat, never a wildcard, so an empty
  # effort must not be passed to --effort at all.
  local role="$1" eng="$2" run="$3" eff="${4:-}"
  _QUALROW_RESULT="no-row"
  _QUALROW_JSON=""
  local scope_file err_file
  scope_file="$(mktemp "${TMPDIR:-/tmp}/qual-scope.XXXXXX")" || { _QUALROW_RESULT="scope-fail"; return; }
  err_file="${scope_file}.err"
  # D7's gate DERIVES the applicability scope itself, from the same frozen
  # corpus-manifest constant the qualifier's own emitted evidence derives
  # from — it never reads an operator-supplied --scorecard-scope-file (case
  # xx: a caller-supplied, wider scope must never change this decision).
  if ! node "$SCRIPT_DIR/lib/qualification-applicability-scope.js" write-scope --role "$role" --out "$scope_file" 2>"$err_file"; then
    echo "resolve-review-loop: ${role} seat (${eng}/${run}) applicability-scope manifest could not be derived — $(cat "$err_file" 2>/dev/null) — refusing" >&2
    rm -f "$scope_file" "$err_file"
    _QUALROW_RESULT="scope-fail"
    return
  fi
  local seat_json rc err_text
  local -a effort_args=()
  [[ -n "$eff" ]] && effort_args=(--effort "$eff")
  seat_json="$(node "$SCRIPT_DIR/engine-scorecard.js" seat-status \
    --engine "$eng" --runner "$run" --role "$role" "${effort_args[@]}" \
    --require-evidence --scope-file "$scope_file" 2>"$err_file")"
  rc=$?
  err_text="$(cat "$err_file" 2>/dev/null)"
  rm -f "$scope_file" "$err_file"
  if [[ $rc -ne 0 ]]; then
    # Strict-path refusal (absent/unreadable/malformed store, forged row,
    # missing/mismatched anchor — plan D7 cases ix-xiv): never a qualifying
    # row. Not fatal by itself here — falls through to the override-only
    # path below, exactly like "no evidence at all".
    [[ -n "$err_text" ]] && echo "resolve-review-loop: ${role} seat (${eng}/${run}) strict qualification-evidence read failed: ${err_text}" >&2
    return
  fi
  local admission
  admission="$(printf '%s' "$seat_json" | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.admission_status||"");}catch{}})' 2>/dev/null || true)"
  if [[ "$admission" != "qualified" ]]; then
    # no_record (case ii/iii/xviii — different role, no row, or scope
    # mismatch) or requalify_required (case vii — demoted standing,
    # critical_trigger, or enforced strike threshold): falls through.
    return
  fi
  # Advisory warning that never changes the admission decision: under the explicit opt-out
  # AUTOPILOT_STRIKE_ENFORCEMENT=shadow a would_requalify seat still admits — surfaced on stderr.
  local warn
  warn="$(printf '%s' "$seat_json" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let j;
  try { j = JSON.parse(s); } catch { process.exit(0); }
  const lines = [];
  if (j.would_requalify) lines.push(`would_requalify (strikes_since_pass=${j.strikes_since_pass}/${j.strike_threshold}) — admitted only because AUTOPILOT_STRIKE_ENFORCEMENT=shadow was set explicitly (references/strike-decay.md)`);
  process.stdout.write(lines.join(""));
});' 2>/dev/null || true)"
  if [[ -n "$warn" ]]; then
    IFS=$'\x1f' read -r -a _warn_lines <<<"$warn"
    for _w in "${_warn_lines[@]}"; do
      [[ -n "$_w" ]] && echo "resolve-review-loop: ⚠ ${role} seat (${eng}/${run}): ${_w}" >&2
    done
  fi
  _QUALROW_RESULT="admit"
  _QUALROW_JSON="$seat_json"
}

QUALROW_ADMITTED_JSON="[]"

declare -A _PINS_BY_ROLE=() _PINS_RC_BY_ROLE=()
for _i in "${!_seat_roles[@]}"; do
  _role="${_seat_roles[$_i]}"; _eng="${_seat_engines[$_i]}"; _run="${_seat_runners[$_i]}"
  _eff="${_seat_efforts[$_i]:-}"
  _cd_switch_role="${_role%%[*}"
  if _consult_discuss_switch_on "$_cd_switch_role"; then
    _try_qualification_row "$_cd_switch_role" "$_eng" "$_run" "$_eff"
    if [[ "$_QUALROW_RESULT" == "scope-fail" ]]; then
      # Fail-closed, not skip (plan D7): a manifest that cannot be derived
      # refuses the whole gate — even an operator override cannot rescue a
      # structurally broken scope contract.
      exit 3
    fi
    if [[ "$_QUALROW_RESULT" == "admit" ]]; then
      QUALROW_ADMITTED_JSON="$(node -e '
let a = []; try { a = JSON.parse(process.argv[1]); } catch { process.exit(1); }
if (!Array.isArray(a)) process.exit(1);
a.push(process.argv[2]);
process.stdout.write(JSON.stringify(a));' "$QUALROW_ADMITTED_JSON" "$_role" 2>/dev/null)" || {
        echo "resolve-review-loop: ${_role} seat (${_eng}/${_run}) was row-admitted but could not be recorded — refusing" >&2
        exit 3
      }
      continue
    fi
    # No qualifying row: this seat now ALSO requires the override-only check
    # below, regardless of whether its runner is in UNQUALIFIED_RUNNERS —
    # that is the vacuum D7 closes (plan §0a): "switch on, no evidence, no
    # override" refuses for EVERY runner, not only cursor (case ii).
  else
    _is_unqualified_runner "$_run" || [[ "$_role" == qc_panel\[*\] ]] || continue
  fi
  # The override matcher's first act is "no file ⇒ exit 1"; skip its node start in that
  # (usual) case. `-e` follows symlinks like fs.existsSync, so a dangling link is still absent.
  _ovr=""
  [[ -n "${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" && -e "${AUTOPILOT_QUALIFICATION_OVERRIDE}" ]] \
  && _ovr="$(AUTOPILOT_QUALIFICATION_OVERRIDE="${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" node -e '
const fs = require("fs");
const [engine, runner, role] = process.argv.slice(1);
const file = process.env.AUTOPILOT_QUALIFICATION_OVERRIDE || "";
if (!file || !fs.existsSync(file)) process.exit(1);
let doc = null;
try { doc = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(1); }
if (!doc || doc.schema !== 1 || !Array.isArray(doc.overrides)) process.exit(1);
const today = new Date().toISOString().slice(0, 10);
const isCalendarDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && !Number.isNaN(Date.parse(`${v}T00:00:00.000Z`))
  && new Date(`${v}T00:00:00.000Z`).toISOString().slice(0, 10) === v;
// role is matched EXACTLY: an override for the implementer role does not admit
// the same engine to a reviewer seat. A qc_panel[N] seat matches role
// "qc_panel"; the risk-tiered overlay seat "reviewer_low_risk" matches role
// "reviewer" (it IS the reviewer role, just the low-risk engine of it) — the
// ENGINE still has to match exactly, which is what stops one override from
// covering both tiers.
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const wantRole = role.replace(/\[[0-9]+\]$/, "").replace(/_low_risk$/, "");
const m = doc.overrides.find((o) => o && o.engine === engine && normRunner(o.runner) === normRunner(runner)
  && o.role === wantRole
  && typeof o.reason === "string" && o.reason.trim()
  && typeof o.operator === "string" && o.operator.trim()
  && isCalendarDate(o.expires) && o.expires >= today);
if (!m) process.exit(1);
process.stdout.write(`${m.reason}\u001f${m.expires}\u001f${m.operator}\u001foperator override`);
' "$_eng" "$_run" "$_role" 2>/dev/null)" || _ovr=""
  # A STANDING operator pin is the same class of evidence as the per-invocation
  # override file and admits identically. Rationale: the operator-pin plan
  # (project/plans/_archive/2026/09/2026-09-11-operator-pin-supersedes-qualification.md §1 item 2)
  # names "the only evidence-free path is per-invocation and file-shaped" as a
  # defect — an operator who has ALREADY named a seat should not hand-author a
  # JSON artifact per dispatch to be obeyed. D1-D4 closed that on the admission
  # side (dispatch-contract.js reads operator_pin); this closes the roster side.
  # A pin has no expiry at all, so it is reported as "standing" rather than with a date.
  # Scoped exactly like every other capability-store read in this file: an
  # explicit --store wins, --capability-state off skips the store entirely, and
  # the caller's ENGINE_CAPABILITY_DIR is inherited. Reading the host's real pin
  # store while the caller scoped the store elsewhere would make a test that
  # isolates its store silently consult this machine instead.
  if [[ -z "$_ovr" && "$CAPABILITY_STATE" == "on" ]]; then
    _pin_args=(pins --role "${_role%%[*}")
    [[ -n "$STORE_PATH" ]] && _pin_args+=(--store "$STORE_PATH")
    # `pins --role R` depends only on R and the store, and the store does not change during
    # this run: read it once per role (every qc_panel[N] seat shares role qc_panel).
    _pin_role="${_role%%[*}"
    # The exit status is kept too: under pipefail a failing `pins` failed the old
    # `pins | matcher` pipeline no matter what the matcher printed.
    if [[ -z "${_PINS_BY_ROLE[$_pin_role]+x}" ]]; then
      _PINS_BY_ROLE[$_pin_role]="$(node "$SCRIPT_DIR/engine-capability-state.js" "${_pin_args[@]}" 2>/dev/null)"
      _PINS_RC_BY_ROLE[$_pin_role]=$?
    fi
    [[ "${_PINS_RC_BY_ROLE[$_pin_role]}" == 0 ]] \
    && _ovr="$(printf '%s' "${_PINS_BY_ROLE[$_pin_role]}" | node -e '
let rows = [];
try { rows = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(1); }
if (!Array.isArray(rows)) process.exit(1);
const [engine, runner, role, seatEndpoint] = process.argv.slice(1);
function normRunner(r) { return r === "codex-cli" ? "codex" : r; }
const wantRole = role.replace(/\[[0-9]+\]$/, "").replace(/_low_risk$/, "");
const normEndpoint = (v) => (!v || v === "@none") ? null : v;
const isQc = /^qc_panel\[[0-9]+\]$/.test(role);
const m = rows.find((o) => o && o.engine === engine && normRunner(o.runner) === normRunner(runner)
  && o.role === wantRole
  && (!isQc || normEndpoint(o.endpoint) === normEndpoint(seatEndpoint))
  && typeof o.reason === "string" && o.reason.trim()
  && typeof o.operator === "string" && o.operator.trim());
if (!m) process.exit(1);
process.stdout.write(`${m.reason}\u001fstanding\u001f${m.operator}\u001fstanding operator pin`);
' "$_eng" "$_run" "$_role" "${_seat_endpoints[$_i]:-}" 2>/dev/null)" || _ovr=""
  fi
  if [[ -z "$_ovr" ]]; then
    if [[ "$_role" == qc_panel\[*\] ]] && ! _is_unqualified_runner "$_run"; then
      echo "resolve-review-loop: ⚠ ${_role} seat (${_eng}/${_run}) has no recorded operator admission — the managed rail's final panel will refuse it at intake" >&2
      continue
    fi
    echo "resolve-review-loop: ${_role} seat (${_eng}/${_run}) is NOT qualified for any role and has no matching operator override or standing pin — add an unexpired entry for engine/runner/role '${_role%%[*}' to \$AUTOPILOT_QUALIFICATION_OVERRIDE, record a standing pin with 'engine-capability-state.js pin-seat', or qualify the engine via engine-onboarding. Naming an unqualified runner in a roster is refused, not downgraded." >&2
    exit 3
  fi
  _reason="${_ovr%%$'\x1f'*}"; _rest="${_ovr#*$'\x1f'}"
  _expires="${_rest%%$'\x1f'*}"; _rest="${_rest#*$'\x1f'}"
  _operator="${_rest%%$'\x1f'*}"; _ovr_source="${_rest##*$'\x1f'}"
  echo "resolve-review-loop: ⚠ ${_role} seat (${_eng}/${_run}) runs on an EVIDENCE-FREE ${_ovr_source} (operator: ${_operator}; reason: ${_reason}; $([[ "$_expires" == standing ]] && echo standing || echo "expires ${_expires}")) — this is a RECORDED OPERATOR DECISION, not earned qualification." >&2
  # depth-0 panel 🟠 #4: the recording is not decoration — Ruling 1 requires an
  # evidence-free admission to be AUDITABLE, and override_admitted_seats is the
  # record. Falling back to the previous array on failure would let the admission
  # succeed while the seat vanished from the record, which is the one outcome the
  # ruling forbids. Append failure is now fatal: an admission we cannot record is
  # an admission we do not grant.
  _next_admitted="$(node -e '
let a = []; try { a = JSON.parse(process.argv[1]); } catch { process.exit(1); }
if (!Array.isArray(a)) process.exit(1);
a.push(process.argv[2]);
const out = JSON.stringify(a);
if (!out || out[0] !== "[") process.exit(1);
process.stdout.write(out);' "$OVERRIDE_ADMITTED_JSON" "$_role" 2>/dev/null)" || _next_admitted=""
  if [[ -z "$_next_admitted" ]]; then
    echo "resolve-review-loop: ${_role} seat (${_eng}/${_run}) was override-admitted but the admission could NOT be recorded in override_admitted_seats — refusing. An evidence-free admission that leaves no auditable record is not a recorded operator decision." >&2
    exit 3
  fi
  OVERRIDE_ADMITTED_JSON="$_next_admitted"
done

# ── dual-seat occupancy (LOOP seats) ─────────────────────────────────────────
# depth-0 panel 🟠 #3: this used to see only OVERRIDE-ADMITTED runners, so a
# QUALIFIED runner in both halves of the loop sailed through. The Board's
# rationale — one vendor, one auth, one server-side prompt layer is not
# decorrelation — has no qualified-engine exemption: gpt-5.6-sol reviewing
# gpt-5.6-sol's own work is the same decorrelation loss whether or not both seats
# are qualified. The test now runs over EVERY seat.
#
# THE TRAP, and why this is not just "compare the runners". A naive comparison of
# RESOLVED runners rejects the shipped template, whose `implementer_runner: auto`
# resolves to the very `codex` its reviewer seat names — the identical failure
# mode that disqualified the model-family axis. So the comparison is over the
# CONFIGURED TOKEN: template `auto` != `codex` does not trip, while an operator
# who explicitly writes `codex` in both seats does. `auto` is a delegation of the
# choice, not a statement that both seats share a rail; an operator who wants the
# gate's opinion on that should name the runner. Pinned by tests over both the
# shipped template and this repo's own dogfood config.
# SCOPE: the LOOP seats only. The terminal qc_panel is deliberately NOT subject to
# this binary gate — hetero consult ruling (E), 2026-08-27. A panel is a
# multi-seat body with min_panel_size 3 and union-on-verified-critical
# aggregation (majority forbidden), so ONE seat sharing the implementer's rail
# still leaves two independent rails, each able to block on its own. Applying a
# binary fail per member would reject otherwise well-decorrelated panels. The
# panel instead gets its own proportionate runner-axis governance below — which
# it needed anyway, because its existing control is FAMILY-based and this whole
# change exists because one rail can serve several families.
_impl_runner_tokens=""
_loop_review_runner_tokens=""
for _i in "${!_seat_roles[@]}"; do
  case "${_seat_roles[$_i]}" in
    implementer) _impl_runner_tokens="$_impl_runner_tokens ${_seat_runners[$_i]}" ;;
    qc_panel\[*) : ;;  # panel diversity uses _panel_div_runners (engine-bearing seats only)
    *) _loop_review_runner_tokens="$_loop_review_runner_tokens ${_seat_runners[$_i]}" ;;
  esac
done

# ── qc_panel runner diversity (its OWN governance, not the loop gate) ────────
# The panel's pre-existing decorrelation control is FAMILY-based
# (cross_family_required/satisfied, and the "shares the implementer family"
# warning). That control cannot see the hazard this release is about: ONE rail
# serving several model families — a single `cursor` rail hosting both GPT and
# Grok ids shows up as two DIFFERENT families and the family check says nothing.
# So the panel gets the runner axis too, at a severity that matches how a panel
# decides: any overlap with the implementer's rail is WARNED and recorded, and
# only TOTAL overlap — every seat on the implementer's own rail, i.e. zero
# runner decorrelation anywhere in the terminal gate — is refused, and even that
# is openable with the same explicit key. One overlapping seat among three
# remains permissible by design (consult ruling (E)).
_panel_total=0
_panel_overlap=0
for _pr in $_panel_div_runners; do
  _panel_total=$((_panel_total + 1))
  for _ir in $_impl_runner_tokens; do
    [[ "$_ir" == "auto" ]] && continue
    [[ "$_pr" == "$_ir" ]] && _panel_overlap=$((_panel_overlap + 1)) && break
  done
done
# PARTIAL overlap is deliberately SILENT. The shipped default panel is
# `codex, claude-native, agy` — three distinct rails on purpose — so a codex
# implementer overlaps exactly one of them in the repo's own RECOMMENDED
# configuration. A warning that fires on the recommended setup is noise, and it
# trains readers to ignore the channel carrying the real signal. It also
# demonstrably broke a caller: dispatch-author.sh --strict-contract turned the
# extra stderr line into an empty result (dispatch-author-contract dropped from
# 46 assertions to 33 until this was removed). Partial overlap is not invisible
# either — the pre-existing cross-family control still reports when the panel
# shares the implementer's FAMILY.
#
# TOTAL overlap keeps its teeth: every usable seat on the implementer's own rail
# means the terminal gate has no runner decorrelation anywhere. Only that sets
# same_runner_dual_seat, which keeps the field a fact worth putting in a run
# summary rather than a restatement of the default roster.
if [[ "$_panel_total" -gt 0 && "$_panel_overlap" -eq "$_panel_total" ]]; then
  SAME_RUNNER_DUAL_SEAT="true"
  if [[ "$ALLOW_DUAL_SEAT" != "on" ]]; then
    echo "resolve-review-loop: EVERY qc_panel seat ($_panel_total of $_panel_total) runs on the implementer's own runner — the terminal gate has no runner decorrelation at all. Model families do not help here: one rail can serve several. Add a panel member on a different runner, or set allow_same_runner_dual_seat: on to accept it deliberately." >&2
    exit 3
  fi
  echo "resolve-review-loop: ⚠ allow_same_runner_dual_seat is ON and EVERY qc_panel seat runs on the implementer's runner — the terminal gate has no runner decorrelation." >&2
fi

for _ir in $_impl_runner_tokens; do
  # `auto` is not a rail identity — it is "you pick". It can never collide.
  [[ "$_ir" == "auto" ]] && continue
  for _rr in $_loop_review_runner_tokens; do
    [[ "$_ir" != "$_rr" ]] && continue
    if [[ "$ALLOW_DUAL_SEAT" != "on" ]]; then
      echo "resolve-review-loop: runner '${_ir}' is named explicitly in BOTH an implementer seat and a reviewer-class loop seat. One vendor, one auth and one server-side prompt layer is not decorrelation, even when the two seats name different model families or both engines are qualified. Set allow_same_runner_dual_seat: on to accept that reduced decorrelation deliberately." >&2
      exit 3
    fi
    SAME_RUNNER_DUAL_SEAT="true"
    echo "resolve-review-loop: ⚠ allow_same_runner_dual_seat is ON and runner '${_ir}' occupies both an implementer seat and a reviewer-class loop seat (implementer family: ${IMPL_FAMILY}, reviewer family: ${REV_FAMILY}). The loop's independence is reduced to one vendor/auth/prompt layer regardless of the model families shown." >&2
  done
done

if [[ -n "$FIELD" ]]; then
  case "$FIELD" in
    reviewer_engine) printf '%s\n' "$REV_ENGINE" ;;
    reviewer_effort) printf '%s\n' "$REV_EFFORT" ;;
    reviewer_runner) printf '%s\n' "$REV_RUNNER" ;;
    implementer_engine) printf '%s\n' "$IMPL_ENGINE" ;;
    implementer_effort) printf '%s\n' "$IMPL_EFFORT" ;;
    implementer_runner) printf '%s\n' "$IMPL_RUNNER" ;;
    implementer_ladder) printf '%s\n' "$IMPL_LADDER_JSON" ;;
    cloud_fallback_rung) printf '%s\n' "$CLOUD_FALLBACK_RUNG_JSON" ;;
    reviewer_on_engine_unavailable) printf '%s\n' "$REVIEWER_ON_ENGINE_UNAVAILABLE" ;;
    reviewer_cloud_fallback_rung) printf '%s\n' "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON" ;;
    reviewer_endpoint) printf '%s\n' "$REV_ENDPOINT" ;;
    reviewer_family) printf '%s\n' "$REV_FAMILY" ;;
    implementer_endpoint) printf '%s\n' "$IMPL_ENDPOINT" ;;
    verification_author_present) printf '%s\n' "$VER_AUTH_PRESENT" ;;
    verification_author_engine) printf '%s\n' "$VER_AUTH_ENGINE" ;;
    verification_author_runner) printf '%s\n' "$VER_AUTH_RUNNER" ;;
    verification_author_effort) printf '%s\n' "$VER_AUTH_EFFORT" ;;
    verification_author_endpoint) printf '%s\n' "$VER_AUTH_ENDPOINT" ;;
    verification_author_family) printf '%s\n' "$VER_AUTH_FAMILY" ;;
    implementer_family) printf '%s\n' "$IMPL_FAMILY" ;;
    config_path) printf '%s\n' "$CONFIG_PATH" ;;
    reviewer_engine_low_risk) printf '%s\n' "$REV_ENGINE_LOW_RISK" ;;
    reviewer_effort_low_risk) printf '%s\n' "$REV_EFFORT_LOW_RISK" ;;
    on_family_conflict) printf '%s\n' "$ON_FAMILY_CONFLICT" ;;
    review_fresh_context) printf '%s\n' "$REVIEW_FRESH_CONTEXT" ;;
    reviewer_fallback_preference) printf '%s\n' "$REV_FB_PREF_JSON" ;;
    reviewer_fallback_preference_low_risk) printf '%s\n' "$REV_FB_PREF_LOW_JSON" ;;
    loop_max_rounds) printf '%s\n' "$MAX_ROUNDS" ;;
    ladder_start_rung_judgment) printf '%s\n' "$LADDER_START_RUNG_JUDGMENT" ;;
    loop_convergence_verdict) printf '%s\n' "$CONVERGE" ;;
    spec_review) printf '%s\n' "$SPEC_REVIEW" ;;
    plan_review) printf '%s\n' "$PLAN_REVIEW" ;;
    hetero_review) printf '%s\n' "$HETERO_REVIEW" ;;
    plan_review_resolved_from) printf '%s\n' "$PLAN_REVIEW_RESOLVED_FROM" ;;
    plan_review_same_family_as_depth0) [[ "$PLAN_REVIEW_SAME_FAMILY_AS_DEPTH0" -eq 1 ]] && echo true || echo false ;;
    hetero_review_resolved_from) printf '%s\n' "$HETERO_REVIEW_RESOLVED_FROM" ;;
    consult_resolved_from) printf '%s\n' "$CONSULT_RESOLVED_FROM" ;;
    plan_reviewer_engine) printf '%s\n' "$PLAN_REV_ENGINE" ;;
    plan_reviewer_effort) printf '%s\n' "$PLAN_REV_EFFORT" ;;
    plan_reviewer_runner) printf '%s\n' "$PLAN_REV_RUNNER" ;;
    plan_reviewer_endpoint) printf '%s\n' "$PLAN_REV_ENDPOINT" ;;
    plan_deep_reviewer_engine) printf '%s\n' "$PLAN_DEEP_ENGINE" ;;
    plan_deep_reviewer_effort) printf '%s\n' "$PLAN_DEEP_EFFORT" ;;
    plan_deep_reviewer_runner) printf '%s\n' "$PLAN_DEEP_RUNNER" ;;
    plan_deep_reviewer_endpoint) printf '%s\n' "$PLAN_DEEP_ENDPOINT" ;;
    consult_engine) printf '%s\n' "$CONSULT_ENGINE" ;;
    consult_effort) printf '%s\n' "$CONSULT_EFFORT" ;;
    consult_runner) printf '%s\n' "$CONSULT_RUNNER" ;;
    consult_endpoint) printf '%s\n' "$CONSULT_ENDPOINT" ;;
    discuss_engine) printf '%s\n' "$DISCUSS_ENGINE" ;;
    discuss_effort) printf '%s\n' "$DISCUSS_EFFORT" ;;
    discuss_runner) printf '%s\n' "$DISCUSS_RUNNER" ;;
    discuss_endpoint) printf '%s\n' "$DISCUSS_ENDPOINT" ;;
    consult_dispatch) printf '%s\n' "$CONSULT_DISPATCH" ;;
    discuss_dispatch) printf '%s\n' "$DISCUSS_DISPATCH" ;;
    unknown_escalation) printf '%s\n' "$UNKNOWN_ESCALATION" ;;
    unknown_budget_u1) printf '%s\n' "$UNKNOWN_BUDGET_U1" ;;
    unknown_budget_u2) printf '%s\n' "$UNKNOWN_BUDGET_U2" ;;
    unknown_budget_u3) printf '%s\n' "$UNKNOWN_BUDGET_U3" ;;
    unknown_resolved_from) printf '%s\n' "$UNKNOWN_RESOLVED_FROM" ;;
    allow_same_runner_dual_seat) printf '%s\n' "$ALLOW_DUAL_SEAT" ;;
    plan_review_max_generations) printf '%s\n' "$PLAN_MAX_GENERATIONS" ;;
    plan_review_max_wall_seconds) printf '%s\n' "$PLAN_MAX_WALL_SECONDS" ;;
    plan_review_growth_warn_ratio) printf '%s\n' "$PLAN_GROWTH_WARN_RATIO" ;;
    plan_review_growth_stop_ratio) printf '%s\n' "$PLAN_GROWTH_STOP_RATIO" ;;
    independent_harness) printf '%s\n' "$HARNESS" ;;
    qc_panel) printf '%s\n' "${QC_PANEL[*]}" ;;
    qc_panel_seats) printf '%s\n' "$QC_PANEL_SEATS_JSON" ;;
    qc_panel_seats_complete) printf '%s\n' "$QC_PANEL_SEATS_COMPLETE" ;;
    qc_panel_aggregation) printf '%s\n' "$QC_AGG" ;;
    in_rail_review) printf '%s\n' "$IN_RAIL_REVIEW" ;;
    provider_readiness_receipt_ttl_seconds) printf '%s\n' "$PROVIDER_READINESS_RECEIPT_TTL_SECONDS" ;;
    provider_readiness_fallback_family_constraint) printf '%s\n' "$PROVIDER_READINESS_FAMILY_CONSTRAINT" ;;
    strict_l5_policy_override) printf '%s\n' "$STRICT_L5_POLICY_OVERRIDE" ;;
    review_risk) printf '%s\n' "$REVIEW_RISK" ;;
    required_review_families) printf '%s\n' "$REQUIRED_REVIEW_FAMILIES" ;;
    l1_required) printf '%s\n' "$L1_REQUIRED" ;;
    cross_family_required) printf '%s\n' "$CROSS_FAMILY_REQUIRED" ;;
    cross_family_satisfied) printf '%s\n' "$CROSS_FAMILY_SATISFIED" ;;
    reviewer_qualified)
      if [[ "$CHECK_SCORECARD" -ne 1 ]]; then
        echo "unknown field: reviewer_qualified (use --check-scorecard)" >&2
        exit 2
      fi
      printf '%s\n' "$REVIEWER_QUALIFIED"
      ;;
    fallback_ladder)
      if [[ "$CHECK_SCORECARD" -ne 1 ]]; then
        echo "unknown field: fallback_ladder (use --check-scorecard)" >&2
        exit 2
      fi
      printf '%s\n' "$FALLBACK_LADDER_JSON"
      ;;
    review_diff_scope) printf '%s\n' "$DIFF_SCOPE" ;;
    review_packet_deny_extra) printf '%s\n' "$PACKET_DENY_EXTRA_JSON" ;;
    min_panel_size) printf '%s\n' "$MIN_PANEL_SIZE" ;;
    on_engine_unavailable) printf '%s\n' "$ON_ENGINE_UNAVAILABLE" ;;
    source) printf '%s\n' "$SOURCE" ;;
    work_domain) printf '%s\n' "$DWORK_DOMAIN" ;;
    domain_source) printf '%s\n' "$DOMAIN_SOURCE" ;;
    capability_tier)
      if [[ "$DENSITY_SOURCE" == "off" ]]; then
        echo "unknown field: capability_tier (feature off)" >&2
        exit 2
      fi
      printf '%s\n' "$CAPABILITY_TIER"
      ;;
    density_scaled)
      if [[ "$DENSITY_SOURCE" == "off" ]]; then
        echo "unknown field: density_scaled (feature off)" >&2
        exit 2
      fi
      printf '%s\n' "$DENSITY_SCALED"
      ;;
    density_source)
      if [[ "$DENSITY_SOURCE" == "off" ]]; then
        echo "unknown field: density_source (feature off)" >&2
        exit 2
      fi
      printf '%s\n' "$DENSITY_SOURCE"
      ;;
    verify_first)
      if [[ "$DENSITY_SOURCE" == "off" ]]; then
        echo "unknown field: verify_first (feature off)" >&2
        exit 2
      fi
      printf '%s\n' "$VERIFY_FIRST"
      ;;
    capability_state_source) printf '%s\n' "$CAP_STATE_SOURCE" ;;
    quota_status) printf '%s\n' "$CAP_QUOTA_STATUS" ;;
    quota_reset_at)
      if [[ "$CAP_QUOTA_RESET_AT" == "null" ]]; then
        printf '\n'
      else
        # NOT `local` — this case is at top level, not inside a function (gpt-5.5 batch3 review).
        _t="${CAP_QUOTA_RESET_AT#\"}"
        _t="${_t%\"}"
        printf '%s\n' "$_t"
      fi
      ;;
    skill_mode_requested) printf '%s\n' "$CAP_SKILL_MODE_REQ" ;;
    skill_mode_effective) printf '%s\n' "$CAP_SKILL_MODE_EFF" ;;
    capability_warnings) printf '%s\n' "$CAP_WARNINGS_JSON" ;;
    brain_seat) printf '%s\n' "$BRAIN_SEAT_JSON" ;;
    override_admitted_seats) printf '%s\n' "$OVERRIDE_ADMITTED_JSON" ;;
    roster_overrides) printf '%s\n' "$ROSTER_OVERRIDES_JSON" ;;
    cn_models) printf '%s\n' "$CN_MODELS" ;;
    *) echo "unknown field: $FIELD" >&2; exit 2 ;;
  esac
  exit "$ENFORCE_EXIT"
fi

FMT_SUFFIX=" }\n"
ARGS_SUFFIX=()
READINESS_FMT=', "qc_panel_seats": %s, "qc_panel_seats_complete": %s, "provider_readiness_receipt_ttl_seconds": %s, "provider_readiness_fallback_family_constraint": "%s", "strict_l5_policy_override": "%s", "brain_seat": %s'
READINESS_ARGS=(
  "$QC_PANEL_SEATS_JSON"
  "$QC_PANEL_SEATS_COMPLETE"
  "$PROVIDER_READINESS_RECEIPT_TTL_SECONDS"
  "$PROVIDER_READINESS_FAMILY_CONSTRAINT"
  "$(json_escape "$STRICT_L5_POLICY_OVERRIDE")"
  "$BRAIN_SEAT_JSON"
)
SEATS_FMT=', "consult_engine": "%s", "consult_effort": "%s", "consult_runner": "%s", "consult_endpoint": "%s", "discuss_engine": "%s", "discuss_effort": "%s", "discuss_runner": "%s", "discuss_endpoint": "%s", "consult_dispatch": "%s", "consult_resolved_from": "%s", "discuss_dispatch": "%s", "unknown_escalation": "%s", "unknown_budget_u1": %s, "unknown_budget_u2": %s, "unknown_budget_u3": %s, "unknown_resolved_from": "%s", "allow_same_runner_dual_seat": "%s", "same_runner_dual_seat": %s, "override_admitted_seats": %s, "review_fresh_context": "%s", "roster_overrides": %s, "reviewer_on_engine_unavailable": "%s", "reviewer_cloud_fallback_rung": %s'
SEATS_ARGS=(
  "$(json_escape "$CONSULT_ENGINE")" "$CONSULT_EFFORT" "$CONSULT_RUNNER" "$CONSULT_ENDPOINT"
  "$(json_escape "$DISCUSS_ENGINE")" "$DISCUSS_EFFORT" "$DISCUSS_RUNNER" "$DISCUSS_ENDPOINT"
  "$CONSULT_DISPATCH" "$CONSULT_RESOLVED_FROM" "$DISCUSS_DISPATCH"
  "$UNKNOWN_ESCALATION" "$UNKNOWN_BUDGET_U1" "$UNKNOWN_BUDGET_U2" "$UNKNOWN_BUDGET_U3" "$UNKNOWN_RESOLVED_FROM"
  "$ALLOW_DUAL_SEAT" "$SAME_RUNNER_DUAL_SEAT" "$OVERRIDE_ADMITTED_JSON"
  "$REVIEW_FRESH_CONTEXT"
  "$ROSTER_OVERRIDES_JSON"
  "$(json_escape "$REVIEWER_ON_ENGINE_UNAVAILABLE")"
  "$REVIEWER_CLOUD_FALLBACK_RUNG_JSON"
)
# cn_models is emitted only when deny (like cloud_fallback_rung above); absent means allow.
CN_MODELS_FMT=""
CN_MODELS_ARGS=()
if [[ "$CN_MODELS" == "deny" ]]; then
  CN_MODELS_FMT=', "cn_models": "%s"'
  CN_MODELS_ARGS=("$CN_MODELS")
fi
PLAN_FMT=', "plan_review": "%s", "plan_review_resolved_from": "%s", "plan_review_same_family_as_depth0": %s, "hetero_review": "%s", "hetero_review_resolved_from": "%s", "plan_reviewer_engine": "%s", "plan_reviewer_effort": "%s", "plan_reviewer_runner": "%s", "plan_reviewer_endpoint": "%s", "plan_deep_reviewer_engine": "%s", "plan_deep_reviewer_effort": "%s", "plan_deep_reviewer_runner": "%s", "plan_deep_reviewer_endpoint": "%s", "plan_review_max_generations": %s, "plan_review_max_wall_seconds": %s, "plan_review_growth_warn_ratio": %s, "plan_review_growth_stop_ratio": %s'
PLAN_ARGS=(
  "$PLAN_REVIEW"
  "$PLAN_REVIEW_RESOLVED_FROM"
  "$([[ "$PLAN_REVIEW_SAME_FAMILY_AS_DEPTH0" -eq 1 ]] && printf true || printf false)"
  "$HETERO_REVIEW"
  "$HETERO_REVIEW_RESOLVED_FROM"
  "$(json_escape "$PLAN_REV_ENGINE")"
  "$PLAN_REV_EFFORT"
  "$PLAN_REV_RUNNER"
  "$(json_escape "$PLAN_REV_ENDPOINT")"
  "$(json_escape "$PLAN_DEEP_ENGINE")"
  "$PLAN_DEEP_EFFORT"
  "$PLAN_DEEP_RUNNER"
  "$(json_escape "$PLAN_DEEP_ENDPOINT")"
  "$PLAN_MAX_GENERATIONS"
  "$PLAN_MAX_WALL_SECONDS"
  "$PLAN_GROWTH_WARN_RATIO"
  "$PLAN_GROWTH_STOP_RATIO"
)
if [[ "$DENSITY_SOURCE" != "off" ]]; then
  FMT_SUFFIX=", \"capability_tier\": \"%s\", \"density_scaled\": %s, \"density_source\": \"%s\", \"verify_first\": %s }\n"
  ARGS_SUFFIX=("$CAPABILITY_TIER" "$DENSITY_SCALED" "$DENSITY_SOURCE" "$VERIFY_FIRST")
fi

if [[ -n "$CLOUD_FALLBACK_RUNG_JSON" ]]; then
  FMT_SUFFIX=", \"cloud_fallback_rung\": %s${FMT_SUFFIX}"
  ARGS_SUFFIX=("$CLOUD_FALLBACK_RUNG_JSON" "${ARGS_SUFFIX[@]}")
fi

if [[ -n "$MODEL_SOURCE" ]]; then
  FMT_SUFFIX=", \"model_source\": \"%s\"${FMT_SUFFIX}"
  ARGS_SUFFIX=("$(json_escape "$MODEL_SOURCE")" "${ARGS_SUFFIX[@]}")
fi

if [[ "$CHECK_SCORECARD" == "1" ]]; then
  printf '{ "reviewer_engine": "%s", "reviewer_effort": "%s", "reviewer_runner": "%s", "implementer_engine": "%s", "implementer_effort": "%s", "implementer_runner": "%s", "implementer_ladder": %s, "ladder_start_rung_judgment": %s, "loop_max_rounds": %s, "loop_convergence_verdict": "%s", "spec_review": "%s", "independent_harness": "%s", "qc_panel": %s, "qc_panel_aggregation": "%s", "in_rail_review": "%s", "review_risk": "%s", "required_review_families": %s, "l1_required": %s, "cross_family_required": %s, "cross_family_satisfied": %s, "review_diff_scope": "%s", "review_packet_deny_extra": %s, "source": "%s", "work_domain": "%s", "domain_source": "%s", "reviewer_qualified": %s, "fallback_ladder": %s, "fallback_ladder_implementer_family": "%s", "capability_state_source": "%s", "quota_status": "%s", "quota_reset_at": %s, "skill_mode_requested": "%s", "skill_mode_effective": "%s", "capability_warnings": %s, "reviewer_endpoint": "%s", "reviewer_family": "%s", "implementer_endpoint": "%s", "verification_author_present": %s, "verification_author_engine": "%s", "verification_author_runner": "%s", "verification_author_effort": "%s", "verification_author_endpoint": "%s", "verification_author_family": "%s", "implementer_family": "%s", "config_path": "%s", "min_panel_size": %s, "on_engine_unavailable": "%s", "reviewer_engine_low_risk": "%s", "reviewer_effort_low_risk": "%s", "on_family_conflict": "%s", "reviewer_fallback_preference": %s, "reviewer_fallback_preference_low_risk": %s'"${READINESS_FMT}""${PLAN_FMT}""${SEATS_FMT}""${CN_MODELS_FMT}""${FMT_SUFFIX}" \
    "$(json_escape "$REV_ENGINE")" "$REV_EFFORT" "$REV_RUNNER" \
    "$(json_escape "$IMPL_ENGINE")" "$IMPL_EFFORT" "$IMPL_RUNNER" "$IMPL_LADDER_JSON" "$LADDER_START_RUNG_JUDGMENT" \
    "$MAX_ROUNDS" "$(json_escape "$CONVERGE")" "$SPEC_REVIEW" "$HARNESS" \
    "$QC_PANEL_JSON" "$(json_escape "$QC_AGG")" "$IN_RAIL_REVIEW" "$REVIEW_RISK" \
    "$REQUIRED_REVIEW_FAMILIES" "$L1_REQUIRED" "$CROSS_FAMILY_REQUIRED" "$CROSS_FAMILY_SATISFIED" "$DIFF_SCOPE" "$PACKET_DENY_EXTRA_JSON" "$SOURCE" "$DWORK_DOMAIN" "$DOMAIN_SOURCE" \
    "$REVIEWER_QUALIFIED" "$FALLBACK_LADDER_JSON" "$IMPL_FAMILY" \
    "$CAP_STATE_SOURCE" "$CAP_QUOTA_STATUS" "$CAP_QUOTA_RESET_AT" "$CAP_SKILL_MODE_REQ" "$CAP_SKILL_MODE_EFF" "$CAP_WARNINGS_JSON" \
    "$REV_ENDPOINT" "$(json_escape "$REV_FAMILY")" "$IMPL_ENDPOINT" "$VER_AUTH_PRESENT" "$(json_escape "$VER_AUTH_ENGINE")" "$(json_escape "$VER_AUTH_RUNNER")" "$(json_escape "$VER_AUTH_EFFORT")" "$(json_escape "$VER_AUTH_ENDPOINT")" "$(json_escape "$VER_AUTH_FAMILY")" "$(json_escape "$IMPL_FAMILY")" "$(json_escape "$CONFIG_PATH")" \
    "$MIN_PANEL_SIZE" "$(json_escape "$ON_ENGINE_UNAVAILABLE")" "$(json_escape "$REV_ENGINE_LOW_RISK")" "$REV_EFFORT_LOW_RISK" "$ON_FAMILY_CONFLICT" "$REV_FB_PREF_JSON" "$REV_FB_PREF_LOW_JSON" "${READINESS_ARGS[@]}" "${PLAN_ARGS[@]}" "${SEATS_ARGS[@]}" "${CN_MODELS_ARGS[@]}" "${ARGS_SUFFIX[@]}"
else
  printf '{ "reviewer_engine": "%s", "reviewer_effort": "%s", "reviewer_runner": "%s", "implementer_engine": "%s", "implementer_effort": "%s", "implementer_runner": "%s", "implementer_ladder": %s, "ladder_start_rung_judgment": %s, "loop_max_rounds": %s, "loop_convergence_verdict": "%s", "spec_review": "%s", "independent_harness": "%s", "qc_panel": %s, "qc_panel_aggregation": "%s", "in_rail_review": "%s", "review_risk": "%s", "required_review_families": %s, "l1_required": %s, "cross_family_required": %s, "cross_family_satisfied": %s, "review_diff_scope": "%s", "review_packet_deny_extra": %s, "source": "%s", "work_domain": "%s", "domain_source": "%s", "capability_state_source": "%s", "quota_status": "%s", "quota_reset_at": %s, "skill_mode_requested": "%s", "skill_mode_effective": "%s", "capability_warnings": %s, "reviewer_endpoint": "%s", "reviewer_family": "%s", "implementer_endpoint": "%s", "verification_author_present": %s, "verification_author_engine": "%s", "verification_author_runner": "%s", "verification_author_effort": "%s", "verification_author_endpoint": "%s", "verification_author_family": "%s", "implementer_family": "%s", "config_path": "%s", "min_panel_size": %s, "on_engine_unavailable": "%s", "reviewer_engine_low_risk": "%s", "reviewer_effort_low_risk": "%s", "on_family_conflict": "%s", "reviewer_fallback_preference": %s, "reviewer_fallback_preference_low_risk": %s'"${READINESS_FMT}""${PLAN_FMT}""${SEATS_FMT}""${CN_MODELS_FMT}""${FMT_SUFFIX}" \
    "$(json_escape "$REV_ENGINE")" "$REV_EFFORT" "$REV_RUNNER" \
    "$(json_escape "$IMPL_ENGINE")" "$IMPL_EFFORT" "$IMPL_RUNNER" "$IMPL_LADDER_JSON" "$LADDER_START_RUNG_JUDGMENT" \
    "$MAX_ROUNDS" "$(json_escape "$CONVERGE")" "$SPEC_REVIEW" "$HARNESS" \
    "$QC_PANEL_JSON" "$(json_escape "$QC_AGG")" "$IN_RAIL_REVIEW" "$REVIEW_RISK" \
    "$REQUIRED_REVIEW_FAMILIES" "$L1_REQUIRED" "$CROSS_FAMILY_REQUIRED" "$CROSS_FAMILY_SATISFIED" "$DIFF_SCOPE" "$PACKET_DENY_EXTRA_JSON" "$SOURCE" "$DWORK_DOMAIN" "$DOMAIN_SOURCE" \
    "$CAP_STATE_SOURCE" "$CAP_QUOTA_STATUS" "$CAP_QUOTA_RESET_AT" "$CAP_SKILL_MODE_REQ" "$CAP_SKILL_MODE_EFF" "$CAP_WARNINGS_JSON" \
    "$REV_ENDPOINT" "$(json_escape "$REV_FAMILY")" "$IMPL_ENDPOINT" "$VER_AUTH_PRESENT" "$(json_escape "$VER_AUTH_ENGINE")" "$(json_escape "$VER_AUTH_RUNNER")" "$(json_escape "$VER_AUTH_EFFORT")" "$(json_escape "$VER_AUTH_ENDPOINT")" "$(json_escape "$VER_AUTH_FAMILY")" "$(json_escape "$IMPL_FAMILY")" "$(json_escape "$CONFIG_PATH")" \
    "$MIN_PANEL_SIZE" "$(json_escape "$ON_ENGINE_UNAVAILABLE")" "$(json_escape "$REV_ENGINE_LOW_RISK")" "$REV_EFFORT_LOW_RISK" "$ON_FAMILY_CONFLICT" "$REV_FB_PREF_JSON" "$REV_FB_PREF_LOW_JSON" "${READINESS_ARGS[@]}" "${PLAN_ARGS[@]}" "${SEATS_ARGS[@]}" "${CN_MODELS_ARGS[@]}" "${ARGS_SUFFIX[@]}"
fi
exit "$ENFORCE_EXIT"
