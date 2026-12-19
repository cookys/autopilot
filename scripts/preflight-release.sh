#!/usr/bin/env bash
# preflight-release.sh — release-hygiene gate. Run before tagging / announcing a
# release (and ideally in finish-flow) to catch the doc-drift class of problem
# that bit v2.7.3: a canonical version bump with no matching CHANGELOG entry,
# stale mirrors, or an INDEX row pointing at a missing project README.
#
# Distinct from preflight-portability.sh (which checks runtime/cross-agent
# behavior). This one checks that the RELEASE DOCS are self-consistent with the
# canonical version in .claude-plugin/plugin.json.
#
# Exits 0 if all checks pass; otherwise prints one ✗ per failure and exits with
# the failure count.

set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

# Repo paths come from the layout registry (scripts/lib/repo-layout.js). A key the registry cannot
# resolve stops the gate here: there is no fallback to a literal path, which would be a path alias.
layout() { # layout VAR key
  local _v
  _v="$(node "$REPO/scripts/lib/repo-layout.js" path "$2")" || {
    echo "preflight-release: layout registry cannot resolve path key '$2'" >&2
    exit 2
  }
  printf -v "$1" '%s' "$_v"
}
layout PLANS_DIR plans_dir
layout PROJECTS_DIR projects_dir
layout PROJECTS_INDEX projects_index
layout BACKLOG_FILE backlog_file
layout METRICS_DIR metrics_dir
layout SURFACE_BASELINE surface_lines_baseline
layout SETTINGS_REFERENCE settings_reference
layout CONFIG_KEYS config_keys
layout HOOK_TESTS_DIR hook_tests_dir
layout SCRIPTS_DIR scripts_dir
layout SCRIPTS_LIB_DIR scripts_lib_dir

ONLY_SLASH_PROBE=0
UPDATE_BASELINE=0
# The slash-entry probe is 6 real paid LLM calls: it runs ONLY when explicitly opted in
# (--with-slash-probe or AUTOPILOT_SLASH_PROBE_RELEASE=1). BL-0316.
WITH_SLASH_PROBE=0
[ "${AUTOPILOT_SLASH_PROBE_RELEASE:-0}" = "1" ] && WITH_SLASH_PROBE=1
SLASH_PROBE_STATE="not-run"

for arg in "$@"; do
  case "$arg" in
    --update-baseline) UPDATE_BASELINE=1 ;;
    --only-slash-probe) ONLY_SLASH_PROBE=1 ;;
    --with-slash-probe) WITH_SLASH_PROBE=1 ;;
    --help|-h)
      echo "usage: $0 [--with-slash-probe] [--only-slash-probe] [--update-baseline]"
      echo "  (no args)           run the release-hygiene gate; the paid slash-entry probe is NOT run"
      echo "                      (reported as NOT RUN, rc unaffected)"
      echo "  --with-slash-probe  also run check 7: 6 real paid LLM slash-entry probes (use at the"
      echo "                      actual release; env equivalent AUTOPILOT_SLASH_PROBE_RELEASE=1)"
      echo "  --only-slash-probe  run only the slash-entry probe gate; still needs --with-slash-probe"
      echo "                      (without it: prints NOT RUN and exits 0, no paid call)"
      echo "  --update-baseline   recompute + write $SURFACE_BASELINE, then exit"
      echo "  AUTOPILOT_SKIP_SLASH_PROBE=1 always wins: skips the probe even with --with-slash-probe"
      exit 0
      ;;
    *)
      echo "unknown argument: $arg (see --help)" >&2
      exit 2
      ;;
  esac
done

if [ "$UPDATE_BASELINE" = "1" ]; then
  V=$(node "$SCRIPTS_LIB_DIR/semver.js" from-json .claude-plugin/plugin.json 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
  P=$(find skills references -name '*.md' -type f | sort -u | xargs cat | wc -l)
  E=$(find src -name '*.js' -type f | sort -u | xargs cat | wc -l)
  mkdir -p "$METRICS_DIR"
  # Per-skill SKILL.md line map feeds the check-8 per-skill ratchet
  # (references/skill-contract-card.md "Measurable per-skill definition").
  node -e '
    const fs = require("fs");
    const skills = {};
    for (const d of fs.readdirSync("skills").sort()) {
      const p = `skills/${d}/SKILL.md`;
      if (fs.existsSync(p)) skills[d] = fs.readFileSync(p, "utf8").split("\n").length - 1;
    }
    const out = {
      version: process.argv[1],
      prose: Number(process.argv[2]),
      engine: Number(process.argv[3]),
      skills,
      note: "north-star baseline (prose down, engine up) — refreshed at each release via preflight-release.sh --update-baseline; formula: find skills references -name *.md -type f | sort -u | xargs cat | wc -l (R1-F6 dedup, symlinks excluded by -type f); skills{} = per-SKILL.md line counts for the check-8 per-skill ratchet (references/skill-contract-card.md)",
    };
    fs.writeFileSync(process.argv[4], JSON.stringify(out, null, 2) + "\n");
  ' "$V" "$P" "$E" "$SURFACE_BASELINE"
  echo "baseline updated: v$V prose=$P engine=$E skills=$(ls skills | wc -l) → $SURFACE_BASELINE"
  exit 0
fi

CANONICAL=".claude-plugin/plugin.json"
CHANGELOG="CHANGELOG.md"
INDEX="$PROJECTS_INDEX"

FAILS=0
TOTAL=0

pass() { echo "  ✓ $1"; }
fail() { echo "  ✗ $1" >&2; FAILS=$((FAILS + 1)); }

run_check() {
  local name="$1"; shift
  TOTAL=$((TOTAL + 1))
  echo "[$TOTAL] $name"
  if "$@"; then pass "$name"; else fail "$name"; fi
}

# Resolve canonical version up-front (used by several checks).
VERSION=""
if [ -f "$CANONICAL" ]; then
  # One parser (scripts/lib/semver.js): accepts N.N.N and N.N.N-(alpha|beta|rc).N.
  VERSION=$(node "$REPO/$SCRIPTS_LIB_DIR/semver.js" from-json "$CANONICAL" 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
fi

# grep -E PATTERN FILE. Patterns end in a "[^0-9])" tail (the char after the version).
# A final N.N.N must not be satisfied by its own pre-release (v3.0.0-alpha.1) or a longer
# version (v3.0.01, v3.0.0.1): for a final VERSION the tail is tightened to refuse a
# following ".", digit, or a pre-release "-alpha"/"-beta"/"-rc" (other historical "-suffix"
# forms such as "v2.7.2-followup" are still tolerated, as before). Matching is per pattern,
# not per line, so a line that also mentions a pre-release ("## v3.0.0 — folds v3.0.0-alpha.2") still counts. A pre-release
# VERSION matches the pattern as given.
version_in_file() {
  local pat="$1" file="$2"
  case "$VERSION" in
    *-*) ;;
    *) pat="${pat%\[^0-9\])}[^-.0-9]|-([^abr]|a[^l]|b[^e]|r[^c]|\$))" ;;
  esac
  grep -qE "$pat" "$file"
}

# ─── 1. canonical version parseable ───
check_canonical_version() {
  [ -n "$VERSION" ] || { echo "    (could not parse version from $CANONICAL)" >&2; return 1; }
  echo "    canonical version: $VERSION"
}

# ─── 2. CHANGELOG has an entry for the canonical version ───
check_changelog_entry() {
  [ -n "$VERSION" ] || return 1
  # Match a heading like "## v2.7.3 — ..." (allow trailing text)
  version_in_file "^##[[:space:]]+v${VERSION//./\\.}( |\$|[^0-9])" "$CHANGELOG"
}

# ─── 3. version mirrors in sync with canonical ───
check_version_mirrors() {
  node "$SCRIPTS_DIR/sync-version.js" --check >/dev/null 2>&1
}

# ─── 4. INDEX references the canonical version ───
check_index_has_version() {
  [ -f "$INDEX" ] || return 1
  version_in_file "v${VERSION//./\\.}( |\\||\$|[^0-9])" "$INDEX"
}

# ─── 5. every project README linked from INDEX exists ───
# Catches the "INDEX row points at a missing/renamed project README" drift.
check_index_links_resolve() {
  [ -f "$INDEX" ] || return 1
  local missing=0
  # Extract markdown link targets that look like project README paths.
  while IFS= read -r target; do
    # Strip anchor (#...)
    local clean="${target%%#*}"
    [ -z "$clean" ] && continue
    # Resolve relative to INDEX's own directory (docs/projects/) so that both
    # bare `<name>/README.md` and `../<name>/README.md` forms work. Using
    # realpath-style resolution instead of excluding `../` links (which would
    # silently skip — and thus pass — a genuinely broken parent-relative link).
    local resolved
    resolved="$(cd "$PROJECTS_DIR" 2>/dev/null && readlink -m "$clean")"
    if [ -z "$resolved" ] || [ ! -e "$resolved" ]; then
      echo "    missing: $clean (from INDEX link $target)" >&2
      missing=$((missing + 1))
    fi
  done < <(grep -oE '\]\([^)]*README\.md[^)]*\)' "$INDEX" | sed -E 's/^\]\(//; s/\)$//' | grep -vE '^https?://')
  [ "$missing" -eq 0 ]
}

# ─── 6. opt-in CHANGELOG gate: set change ⇒ named in section ───
check_optin_changelog() {
  node "$SCRIPTS_DIR/check-optin-changelog.js"
}

check_settings_changelog() {
  node "$SCRIPTS_DIR/check-settings-changelog.js"
}

# ─── 7. slash-entry thin-shell behavioral probe (B1/B2 release gate) ───
# 6 real LLM probes (l3/l4/l5/l6/think-tank-dialectic/hetero-review): each entry must Read its
# MUST-READ reference(s) — evidence is stream-json tool_use artifacts, never
# self-report. Release-time only by design (LLM cost — plan 2026-07-04
# surface-area-reduction B1). Opt-in: --with-slash-probe / AUTOPILOT_SLASH_PROBE_RELEASE=1
# (default is NOT RUN, BL-0316). Skip knob: AUTOPILOT_SKIP_SLASH_PROBE=1 (loud, wins over opt-in).
check_slash_entry_probe() {
  if [ "${AUTOPILOT_SKIP_SLASH_PROBE:-0}" = "1" ]; then
    SLASH_PROBE_STATE="skipped"
    echo "    SKIPPED by AUTOPILOT_SKIP_SLASH_PROBE=1 (thin-shell wiring NOT verified this release)"
    return 0
  fi
  if [ "$WITH_SLASH_PROBE" != "1" ]; then
    SLASH_PROBE_STATE="not-run"
    echo "    slash-entry thin-shell probe: NOT RUN (paid LLM probes; pass --with-slash-probe at release)"
    return 0
  fi
  SLASH_PROBE_STATE="ran"

  local probe_model="${SLASH_PROBE_MODEL:-claude-sonnet-5}"
  local probe_status
  local probe_state

  probe_state="$(node "$SCRIPTS_DIR/engine-capability-state.js" current --runner claude --model "$probe_model" --role probe)"
  probe_status="$(printf '%s' "$probe_state" | node -e 'const fs = require("fs"); const payload = fs.readFileSync(0, "utf8").trim(); if (!payload) process.exit(0); try { const data = JSON.parse(payload); process.stdout.write((data && data.capability && data.capability.quota && data.capability.quota.status) || ""); } catch { process.exit(0); }')"

  if [ "$probe_status" = "exhausted" ]; then
    echo "    UNAVAILABLE: slash probe model '$probe_model' has exhausted quota; refusing to run."
    return 1
  fi

  AUTOPILOT_SLASH_PROBE=1 bash "$HOOK_TESTS_DIR/slash-entry-probe.test.sh"
}

# ─── 8. north-star surface measurement (prose↓ engine↑) ───
# Plan 2026-07-04 surface-area-reduction §4 (R1-F6: -type f dedup formula + a real
# threshold, else theater). Prints prose/engine line counts + delta vs the tracked
# baseline (docs/metrics/surface-lines.json). SOFT-HARD gate: prose +5% over baseline
# is allowed ONLY with a CHANGELOG justification line ("prose-justification:") in the
# current version's section — missing justification fails this release check.
# Seed/refresh baseline: scripts/preflight-release.sh --update-baseline (run at each
# release AFTER the gate passes, so the next release diffs against this one).

measure_surface() {
  SURF_PROSE=$(find skills references -name '*.md' -type f | sort -u | xargs cat | wc -l)
  SURF_ENGINE=$(find src -name '*.js' -type f | sort -u | xargs cat | wc -l)
}

changelog_version_section() {
  local changelog="$1"
  local version="$2"
  awk -v target="$version" '
    /^##[[:space:]]+v/ {
      if (inside) exit
      heading = $0
      sub(/^##[[:space:]]+v/, "", heading)
      sub(/[[:space:]].*$/, "", heading)
      if (heading == target) {
        inside = 1
        found = 1
      }
      next
    }
    inside { print }
    END { if (!found) exit 1 }
  ' "$changelog"
}

current_changelog_has_justification() {
  local changelog="$1"
  local version="$2"
  local section=""
  if ! section="$(changelog_version_section "$changelog" "$version")"; then
    return 1
  fi
  grep -qE "prose-justification:" <<<"$section"
}

check_north_star() {
  measure_surface
  if [ ! -f "$SURFACE_BASELINE" ]; then
    echo "    prose=$SURF_PROSE engine=$SURF_ENGINE (no baseline yet — seed with: $SCRIPTS_DIR/preflight-release.sh --update-baseline)"
    return 0
  fi
  local base_prose base_engine base_version
  # process.stdout.write(String(..)) — console.log colorizes numbers under
  # FORCE_COLOR (ANSI codes break the -gt test → false "baseline unparseable")
  base_prose=$(node -e "process.stdout.write(String(require('./$SURFACE_BASELINE').prose))" 2>/dev/null)
  base_engine=$(node -e "process.stdout.write(String(require('./$SURFACE_BASELINE').engine))" 2>/dev/null)
  base_version=$(node -e "process.stdout.write(String(require('./$SURFACE_BASELINE').version))" 2>/dev/null)
  if ! [ "$base_prose" -gt 0 ] 2>/dev/null; then
    echo "    baseline unparseable ($SURFACE_BASELINE) — re-seed with --update-baseline" >&2
    return 1
  fi
  local d_prose=$((SURF_PROSE - base_prose)) d_engine=$((SURF_ENGINE - base_engine))
  local pct=$(( d_prose * 100 / base_prose ))
  echo "    prose=$SURF_PROSE engine=$SURF_ENGINE (baseline v$base_version: prose=$base_prose engine=$base_engine; Δprose=$d_prose (${pct}%), Δengine=$d_engine)"
  local limit=$(( base_prose * 105 / 100 ))
  if [ "$SURF_PROSE" -gt "$limit" ]; then
    if current_changelog_has_justification "$CHANGELOG" "$VERSION"; then
      echo "    WARNING: prose grew >+5% vs baseline — current-version CHANGELOG justification found, allowed"
    else
      echo "    prose grew >+5% vs baseline ($base_prose → $SURF_PROSE) with NO 'prose-justification:' line in the v$VERSION section of $CHANGELOG" >&2
      echo "    north star is prose↓ engine↑ — justify the growth in the CHANGELOG or reduce it" >&2
      return 1
    fi
  fi
  check_per_skill_ratchet
}

# Per-skill ratchet (references/skill-contract-card.md "Measurable per-skill definition"):
# a skill's SKILL.md may not grow past its recorded baseline line count. Same soft-hard
# escape as the aggregate gate (current-version 'prose-justification:' line). Skills
# absent from the baseline map (new skills, pre-map baselines) pass — they are covered
# by the aggregate +5% gate and get recorded at the next --update-baseline.
check_per_skill_ratchet() {
  local grown
  grown=$(node -e '
    const fs = require("fs");
    const base = require("./" + process.argv[1]).skills || {};
    for (const [name, cap] of Object.entries(base)) {
      const p = `skills/${name}/SKILL.md`;
      if (!fs.existsSync(p)) continue; // removed skill: aggregate gate + semver policy own that
      const cur = fs.readFileSync(p, "utf8").split("\n").length - 1;
      if (cur > cap) console.log(`${name} ${cap} ${cur}`);
    }
  ' "$SURFACE_BASELINE" 2>/dev/null) || {
    echo "    per-skill ratchet: baseline map unreadable ($SURFACE_BASELINE)" >&2
    return 1
  }
  if [ -z "$grown" ]; then
    return 0
  fi
  echo "    per-skill ratchet: SKILL.md grew past recorded baseline:"
  while read -r name cap cur; do
    echo "      skills/$name/SKILL.md: $cap → $cur"
  done <<<"$grown"
  if current_changelog_has_justification "$CHANGELOG" "$VERSION"; then
    echo "    WARNING: per-skill growth — current-version CHANGELOG justification found, allowed"
    return 0
  fi
  echo "    no 'prose-justification:' line in the v$VERSION section of $CHANGELOG — justify or trim (references/skill-contract-card.md)" >&2
  return 1
}

# ─── 9. plan graduation clean ───
# BACKLOG is a queue: a row with an existing plan Pointer or a shipped/dropped
# Status, or a released plan still sitting outside docs/plans/_archive/, blocks a
# release the same way a stale CHANGELOG/INDEX mirror does. Report-only codes
# (plan_orphan, plan_active_lineage, plan_reference_dangling) never fail this check.
check_plan_graduation() {
  local out
  out="$(mktemp -t preflight-release.XXXXXX)"
  node "$SCRIPTS_DIR/check-plan-graduation.js" --repo-root "$REPO" --json > "$out" 2>&1
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    node -e '
      const fs = require("fs");
      const { REPORT_ONLY_CODES } = require(process.argv[2]);
      let j; try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
      for (const v of j.violations || []) {
        if (REPORT_ONLY_CODES.has(v.code)) continue;
        const where = v.kind === "backlog_row" ? `BACKLOG row "${v.title}"`
          : v.kind === "reference" ? `${process.argv[3]}/${v.stem}`
            : v.path;
        console.error(`    ${v.code}: ${where} — ${v.detail}`);
      }
      console.error("    fix: node " + process.argv[4] + " --fix");
    ' "$out" "$REPO/$SCRIPTS_DIR/check-plan-graduation.js" "$PLANS_DIR" "$SCRIPTS_DIR/check-plan-graduation.js" >&2
  fi
  rm -f "$out"
  return "$rc"
}

# ─── 10. temp-prefix registry gate ───
# Whole repo: every temp-root reference in shipped code is registered, cleaned by construction
# or allowlisted with a reason, and the reaper's _SRR_PATTERNS equals the registry's
# test-lockgated entries (scripts/check-tmp-residue-registry.js; plan 2026-10-12 tmp-residue).
check_tmp_residue_gate() {
  node "$SCRIPTS_DIR/check-tmp-residue-registry.js" >&2
}

# Every mktemp / mkdtemp carries a tool-name prefix so a leaked dir traces to its owner
# (scripts/check-tmp-prefix.js; test files are whole-file allowlisted in scripts/tmp-prefix-allowlist.json).
check_tmp_prefix_gate() {
  node "$SCRIPTS_DIR/check-tmp-prefix.js" --log-only >&2
}

# ─── 11. settings registry gate ───
# Every AUTOPILOT_* env var / config.json key the code reads is registered in scripts/lib/config-keys.json, every
# registered entry is still read, and every audience=user entry is on docs/guide/settings-reference.md.
check_config_docs_gate() {
  node "$SCRIPTS_DIR/check-config-docs.js" >&2
}

# ─── 12. quota adapter manifest gate ───
# Every scripts/quota-adapters/<provider>.json (fleet.quota-adapter/1) passes check-quota-adapters.js: evidence for
# verified captures, byte-equal tinyprobe argv, required window at L2/L3, credential refs as templates only (G40 N27/N28/N72).
check_quota_adapters_gate() {
  node "$SCRIPTS_DIR/check-quota-adapters.js" >&2
}

# BL-0194 P4a: when the recipe records a feed snapshot (build-qualification-defaults.js build --from-snapshot),
# the official defaults must not be derived from one older than 30 days. A build-time gate, not a runtime
# advisory. No snapshot recorded (the store-derived path) passes.
check_defaults_snapshot_age() {
  node "$SCRIPTS_DIR/build-qualification-defaults.js" --check-snapshot-age >&2
}

if [ "$ONLY_SLASH_PROBE" = "1" ]; then
  if check_slash_entry_probe; then
    exit 0
  else
    exit 1
  fi
fi

echo "preflight-release — autopilot release-hygiene gate"
echo ""

run_check "canonical version parseable from .claude-plugin/plugin.json" check_canonical_version
run_check "CHANGELOG.md has a '## v$VERSION' entry" check_changelog_entry
run_check "version mirrors in sync (sync-version.js --check)" check_version_mirrors
run_check "$PROJECTS_INDEX references v$VERSION" check_index_has_version
run_check "all project README links in INDEX resolve to existing files" check_index_links_resolve
run_check "opt-in change is named in the CHANGELOG" check_optin_changelog
run_check "user-setting changes are named in CHANGELOG Settings changes" check_settings_changelog
run_check "slash-entry thin-shell probe (6 paid LLM probes; opt-in: --with-slash-probe; skip: AUTOPILOT_SKIP_SLASH_PROBE=1)" check_slash_entry_probe
run_check "north-star surface lines (prose↓ engine↑; +5% needs CHANGELOG justification)" check_north_star
run_check "plan graduation clean ($BACKLOG_FILE queue rows, released $PLANS_DIR/*.md archived)" check_plan_graduation
run_check "temp-prefix registry gate (check-tmp-residue-registry.js, whole repo)" check_tmp_residue_gate
run_check "temp-prefix naming gate (check-tmp-prefix.js, whole repo)" check_tmp_prefix_gate
run_check "official defaults snapshot age (build-qualification-defaults.js --check-snapshot-age, <= 30 days)" check_defaults_snapshot_age
run_check "settings registry gate (check-config-docs.js: code <-> ${CONFIG_KEYS##*/} <-> $SETTINGS_REFERENCE)" check_config_docs_gate
run_check "quota adapter manifest gate (check-quota-adapters.js, scripts/quota-adapters/*.json)" check_quota_adapters_gate

# ─── advisory: hook x harness support matrix staleness (BL-0231) ──────────────
# NOT a check and NOT counted in $FAILS — hook-harness-matrix.js --check prints WARN for
# evidence rows older than 60 days (exit 0) and fails only on doc drift / bogus rows. Both are
# shown here at release prep; neither blocks the release.
echo ""
echo "── advisory: hook x harness matrix (60-day evidence staleness) ──"
node "$SCRIPTS_DIR/hook-harness-matrix.js" --check 2>&1 || echo "    NOTE: hook-harness-matrix.js --check exited non-zero (doc drift or bad evidence row) — advisory only"

# ─── advisory: roster-field report ───────────────────────────────────────────
# NOT a check and NOT counted in $FAILS — it prints the roster's
# no-detected-modeled-match bucket so the owner sees it at release prep. Its exit
# code is deliberately ignored: this is the presentation step the plan requires
# (project/plans/_archive/2026/07/2026-07-25-roster-field-report.md §4.1 step 4). If it cannot run it
# says REPORT-HEALTH on stderr; that is a broken tool, not a release blocker.
echo ""
echo "── advisory: roster fields with no detected modeled match ──"
node "$SCRIPTS_DIR/report-roster-field-consumers.js" 2>&1 | sed -n '/no detected modeled match/,$p' || true

echo ""
if [ "$FAILS" -eq 0 ]; then
  case "$SLASH_PROBE_STATE" in
    ran) PROBE_NOTE="slash-entry probe: ran" ;;
    skipped) PROBE_NOTE="slash-entry probe: SKIPPED by AUTOPILOT_SKIP_SLASH_PROBE=1, NOT verified" ;;
    *) PROBE_NOTE="slash-entry probe: NOT RUN, not verified; run with --with-slash-probe at release" ;;
  esac
  echo "✅ RELEASE DOCS CONSISTENT for v$VERSION ($TOTAL/$TOTAL; $PROBE_NOTE)"
  exit 0
else
  echo "❌ $FAILS / $TOTAL release-hygiene checks FAILED for v$VERSION"
  echo "   Fix: ensure CHANGELOG entry + INDEX row + project README exist for the"
  echo "   canonical version, and run $SCRIPTS_DIR/sync-version.js to align mirrors."
  exit "$FAILS"
fi
