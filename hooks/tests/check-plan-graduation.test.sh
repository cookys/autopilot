# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# check-plan-graduation.test.sh — red-first suite for the plan-graduation lifecycle gate.
#
# BACKLOG is a queue; a plan is the project for campaign work; a 🔵 finding never
# becomes a BACKLOG row. Each fixture is a throwaway `git init` repo under $TEST_TMP —
# never the real repo's docs/BACKLOG.md, docs/plans/, or CHANGELOG.md.

. "$(dirname "$0")/lib.sh"

GATE="$REPO_ROOT/scripts/check-plan-graduation.js"
# Every fixture is a repo that keeps its work records under docs/ (docs/plans, docs/projects/INDEX.md, docs/BACKLOG.md).
export REPO_LAYOUT_REGISTRY="$(docs_layout_registry)"

# fixture_repo <name> — a fresh git repo with the minimum plan-graduation shape.
fixture_repo() {
  local d="$TEST_TMP/$1"
  mkdir -p "$d/docs/plans/evidence" "$d/docs/projects"
  git -C "$d" init -q >/dev/null
  cat > "$d/docs/BACKLOG.md" <<'MD'
# BACKLOG
MD
  cat > "$d/CHANGELOG.md" <<'MD'
# Changelog
MD
  echo "$d"
}

backlog_row() {
  # backlog_row <file> <title> <status> <pointer>
  local file="$1" title="$2" status="$3" pointer="$4"
  {
    printf '\n### %s\n' "$title"
    printf -- '- **Status**: %s\n' "$status"
    printf -- '- **Trigger**: when tests run\n'
    printf -- '- **Effort**: S\n'
    printf -- '- **Source**: suite\n'
    printf -- '- **Pointer**: %s\n' "$pointer"
  } >> "$file"
}

json_exit() {
  printf '%s' "$1" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{process.stdout.write(String(JSON.parse(d).exit))}catch(e){process.stdout.write("x")}})'
}

json_count() {
  printf '%s' "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{process.stdout.write(String(JSON.parse(d).counts['$2']||0))}catch(e){process.stdout.write('x')}})"
}

# --- clean repo: exit 0 ---
d="$(fixture_repo clean)"
backlog_row "$d/docs/BACKLOG.md" "Untouched open row" "open" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_exit "$out")" "0" "clean fixture exits 0"
assert_contains "$out" '"ok":true' "clean fixture reports ok:true"

# --- backlog_row_has_plan: Pointer resolves to a SHIPPED plan ---
# CONFLICT: an unshipped top-level plan is the row's tracking pointer, not backlog_row_has_plan.
# CONFLICT: a slug word is not shipped. This fixture names the full plan path in a released section.
d="$(fixture_repo has-plan)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
backlog_row "$d/docs/BACKLOG.md" "Widget row" "open" "docs/plans/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_exit "$out")" "1" "backlog_row_has_plan blocks"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" "backlog_row_has_plan fires once"

# ...also counts an archived plan ("archived or not")
d="$(fixture_repo has-plan-archived)"
mkdir -p "$d/docs/plans/_archive"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-01-01-widget.md"
backlog_row "$d/docs/BACKLOG.md" "Widget row" "open" "docs/plans/_archive/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" "backlog_row_has_plan counts an archived plan too"

# --- backlog_row_has_plan is broadened: ANY path whose stem belongs to a SHIPPED plan —
#     the plan file, a sidecar, or anything under its evidence dir — counts, not just a
#     direct docs/plans/<stem>.md pointer. ---
# CONFLICT: the evidence-dir and sidecar fixtures below used to point at an unshipped top-level
# plan. A slug word is not shipped, so they name the full plan path in a released section.

# ...a pointer into the plan's evidence dir counts.
d="$(fixture_repo evidence-pointer)"
mkdir -p "$d/docs/plans/evidence/2026-01-01-widget"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-widget/notes.md"
backlog_row "$d/docs/BACKLOG.md" "Widget evidence row" "open" "docs/plans/evidence/2026-01-01-widget/notes.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "a pointer into the plan's evidence dir counts as backlog_row_has_plan"
assert_contains "$out" '"stem":"2026-01-01-widget"' \
  "the violation reports the matched plan stem (evidence-dir pointer)"

# ...a pointer at one of the plan's sidecars counts.
d="$(fixture_repo sidecar-pointer)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
printf '# Rubric\n' > "$d/docs/plans/2026-01-01-widget.rubric.md"
backlog_row "$d/docs/BACKLOG.md" "Widget sidecar row" "open" "docs/plans/2026-01-01-widget.rubric.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "a pointer at the plan's sidecar counts as backlog_row_has_plan"
assert_contains "$out" '"stem":"2026-01-01-widget"' \
  "the violation reports the matched plan stem (sidecar pointer)"

# ...but a pointer into an evidence dir whose OWN stem has no plan file does NOT count —
# stem extraction is not enough; the plan itself must exist.
d="$(fixture_repo evidence-pointer-no-plan)"
mkdir -p "$d/docs/plans/evidence/2026-01-01-orphan-evidence"
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-orphan-evidence/notes.md"
backlog_row "$d/docs/BACKLOG.md" "Orphan evidence row" "open" "docs/plans/evidence/2026-01-01-orphan-evidence/notes.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "0" \
  "an evidence-dir pointer with no matching plan file is not backlog_row_has_plan"

# --- backlog_row_done: Status starts with shipped/dropped ---
d="$(fixture_repo done-shipped)"
backlog_row "$d/docs/BACKLOG.md" "Shipped row" "shipped v1.0.0 2020-01-01" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_done)" "1" "shipped row is backlog_row_done"

d="$(fixture_repo done-dropped)"
backlog_row "$d/docs/BACKLOG.md" "Dropped row" "dropped 2020-01-01" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_done)" "1" "dropped row is backlog_row_done"

# A done row that ALSO has a plan-file pointer is reported once, as backlog_row_done —
# it will be deleted either way, so it is not double-counted under both codes.
d="$(fixture_repo done-and-has-plan)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
backlog_row "$d/docs/BACKLOG.md" "Shipped widget row" "shipped v1.0.0 2020-01-01" "docs/plans/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_done)" "1" "done-and-has-plan counts once as backlog_row_done"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "0" "done-and-has-plan does not double-count backlog_row_has_plan"

# --- backlog_title_closed_status_open ---
d="$(fixture_repo title-closed)"
backlog_row "$d/docs/BACKLOG.md" 'A CLOSED-looking title' "open" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_title_closed_status_open)" "1" "CLOSED marker with open status fires"

d="$(fixture_repo title-tilde)"
backlog_row "$d/docs/BACKLOG.md" '~~A struck-through title~~' "open" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_title_closed_status_open)" "1" "~~ marker with open status fires"

d="$(fixture_repo title-fixedv)"
backlog_row "$d/docs/BACKLOG.md" 'Bug — FIXED v2.0.0' "open" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_title_closed_status_open)" "1" "FIXED v marker with open status fires"

# A SHIPPED-looking title whose Status is ALREADY shipped is backlog_row_done, not
# backlog_title_closed_status_open (the code is specifically about the open/title
# MISMATCH, not about the marker alone).
d="$(fixture_repo title-shipped-status-shipped)"
backlog_row "$d/docs/BACKLOG.md" 'Feature SHIPPED v1.0.0' "shipped v1.0.0 2020-01-01" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_title_closed_status_open)" "0" \
  "a shipped-status row is not also flagged as title/status mismatch"
assert_eq "$(json_count "$out" backlog_row_done)" "1" "...it is backlog_row_done instead"

# --- plan_released_not_archived + word-boundary slug matching ---
d="$(fixture_repo released)"
printf '# Plan\n' > "$d/docs/plans/2026-09-19-blind-review-2d-overlap.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships blind-review-2d-overlap

- landed the thing.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "1" "released plan is flagged"

# RED at base: a naive `.includes(slug)` substring match would ALSO fire on an
# unrelated word that merely CONTAINS the slug's letters with no separator (e.g.
# "review" inside "reviewed") — word-boundary matching must not, per the "foo must
# not match foobar" rule.
d="$(fixture_repo boundary)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-review.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.0.0 — this was reviewed by two engines

- unrelated feature.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "0" \
  "RED: slug 'review' must not match inside 'reviewed' (word boundary)"

# RED: `\b` treats `-` as a boundary, so a naive `\bslug\b` regex WOULD match
# "foreman-rail" inside "foreman-rail-gaps" (the "-" right after "rail" satisfies `\b`).
# The match must be bounded by a character outside [A-Za-z0-9-] on both sides.
d="$(fixture_repo hyphen-boundary)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-foreman-rail.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.0.0 — closes foreman-rail-gaps entirely

- unrelated feature.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "0" \
  "RED: slug 'foreman-rail' must not match inside 'foreman-rail-gaps' (hyphen boundary)"

# ...but a real, cleanly-bounded mention of the slug DOES still fire.
d="$(fixture_repo hyphen-boundary-real-hit)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-foreman-rail.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.0.0 — ships foreman-rail (the whole thing, no more)

- landed it.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "1" \
  "a cleanly-bounded mention of the slug still fires"

# The full <date>-<slug> stem is also accepted, boundary-matched, not just the bare slug.
d="$(fixture_repo full-stem-match)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-foreman-rail.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.0.0 — see 2026-01-01-foreman-rail for detail

- landed it.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "1" \
  "the full <date>-<slug> stem, boundary-matched, also fires"

# --- allowlist excludes a plan stem from plan_released_not_archived and plan_orphan ---
d="$(fixture_repo allowlisted)"
printf '# Plan\n' > "$d/docs/plans/2026-09-19-blind-review-2d-overlap.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships blind-review-2d-overlap

- landed the thing.
MD
printf '["2026-09-19-blind-review-2d-overlap"]' > "$d/allowlist.json"
out="$(node "$GATE" --repo-root "$d" --allowlist "$d/allowlist.json" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "0" "allowlisted stem is excluded from plan_released_not_archived"
assert_eq "$(json_count "$out" plan_orphan)" "0" "allowlisted stem is also excluded from plan_orphan"
assert_eq "$(json_exit "$out")" "0" "allowlisted-only repo exits 0"

# --- plan_orphan: report-only, never blocks on its own ---
d="$(fixture_repo orphan)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-forgotten.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_orphan)" "1" "an unreferenced plan is plan_orphan"
assert_eq "$(json_exit "$out")" "0" "plan_orphan alone does not block (exit 0)"

# A plan mentioned in docs/BACKLOG.md is not orphaned.
d="$(fixture_repo orphan-in-backlog)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-forgotten.md"
backlog_row "$d/docs/BACKLOG.md" "Row pointing elsewhere" "open" "none"
printf '\nsee docs/plans/2026-01-01-forgotten.md\n' >> "$d/docs/BACKLOG.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_orphan)" "0" "a plan mentioned in BACKLOG.md is not orphaned"

# A plan named as a docs/plans/evidence/ dir is not orphaned.
d="$(fixture_repo orphan-in-evidence)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-forgotten.md"
mkdir -p "$d/docs/plans/evidence/2026-01-01-forgotten"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_orphan)" "0" "a plan named as an evidence/ dir is not orphaned"

# A sidecar (<same stem>.rubric.md) is never independently checked — it rides with
# its primary plan and is not itself scanned for plan_orphan / plan_released_not_archived.
d="$(fixture_repo sidecar-ignored)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-forgotten.md"
printf '# Rubric\n' > "$d/docs/plans/2026-01-01-forgotten.rubric.md"
backlog_row "$d/docs/BACKLOG.md" "Row pointing elsewhere" "open" "none"
printf '\nsee docs/plans/2026-01-01-forgotten.md\n' >> "$d/docs/BACKLOG.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_orphan)" "0" "sidecar is not independently reported orphan (primary is referenced)"

# --- --fix: deletes doomed BACKLOG rows and moves plan+sidecar+evidence to _archive ---
d="$(fixture_repo fix-all)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
printf '# Rubric\n' > "$d/docs/plans/2026-01-01-widget.rubric.md"
mkdir -p "$d/docs/plans/evidence/2026-01-01-widget"
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-widget/README.md"
backlog_row "$d/docs/BACKLOG.md" "Keep me" "open" "none"
backlog_row "$d/docs/BACKLOG.md" "Widget has-plan row" "open" "docs/plans/2026-01-01-widget.md"
backlog_row "$d/docs/BACKLOG.md" "Old shipped row" "shipped v1.0.0 2020-01-01" "none"
backlog_row "$d/docs/BACKLOG.md" 'MAIN CLAIM CLOSED but still open' "open" "none"
# CONFLICT: slug-only "widget" is not a shipped plan, so the has_plan row would stay.
# The released section names the full path so the row is still deleted.
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
# 🟡 fix: --fix re-runs the check against the POST-fix state and derives exit/ok from
# that, not the pre-fix snapshot.
# CONFLICT: backlog_title_closed_status_open is report-only for --fix (still blocking), so the
# CLOSED-title row stays and the post-fix exit is 1. The shipped and released-plan rows still go.
assert_eq "$(json_exit "$out")" "1" "--fix derives exit/ok from the post-fix state"
assert_contains "$out" '"fixed":[' "the pre-fix violations are kept under the fixed key"
assert_contains "$out" '"backlog_row_has_plan"' "the fixed key's content is the pre-fix violation set"
assert_contains "$(cat "$d/docs/BACKLOG.md")" "Keep me" "surviving row is kept"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Widget has-plan row" "backlog_row_has_plan row is deleted"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Old shipped row" "backlog_row_done row is deleted"
assert_contains "$(cat "$d/docs/BACKLOG.md")" "MAIN CLAIM CLOSED but still open" "backlog_title_closed_status_open row is kept (report-only for --fix)"
assert_file_absent "$d/docs/plans/2026-01-01-widget.md" "released plan is moved out of docs/plans/"
assert_file_exists "$d/docs/plans/_archive/2026/01/2026-01-01-widget.md" "released plan lands in the dated _archive/YYYY/MM"
assert_file_exists "$d/docs/plans/_archive/2026/01/2026-01-01-widget.rubric.md" "sidecar moves with its primary plan"
assert_file_exists "$d/docs/plans/_archive/2026/01/evidence/2026-01-01-widget/README.md" "evidence dir moves with its primary plan"

# A second run still blocks on the closed-title row --fix no longer deletes.
# CONFLICT: same reason as the exit assertion above — that row is no longer a --fix deletion.
out2="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_exit "$out2")" "1" "a fixed repo still blocks on the kept closed-title row"

# --fix never touches plan_orphan (report-only, non-blocking, --fix is silent on it).
d="$(fixture_repo fix-orphan-untouched)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-forgotten.md"
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_exists "$d/docs/plans/2026-01-01-forgotten.md" "--fix never moves an orphaned plan"

# A row pointing INTO a released plan's evidence dir is caught by the broadened
# backlog_row_has_plan and deleted by --fix BEFORE the evidence dir itself moves to
# _archive/ — so nothing survives to dangle as pointer_unresolved.
d="$(fixture_repo fix-deletes-evidence-pointer-row)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/docs/plans/evidence/2026-01-01-widget"
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-widget/README.md"
backlog_row "$d/docs/BACKLOG.md" "Widget evidence row" "open" "docs/plans/evidence/2026-01-01-widget/README.md"
# CONFLICT: slug-only text is not shipped; the full path keeps backlog_row_has_plan.
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Widget evidence row" \
  "the evidence-pointing row is deleted, not left to dangle"
assert_file_exists "$d/docs/plans/_archive/2026/01/evidence/2026-01-01-widget/README.md" \
  "the evidence dir still moves to the dated _archive/YYYY/MM/evidence/"
bgate_out="$(node "$REPO_ROOT/scripts/check-backlog-entries.js" --backlog "$d/docs/BACKLOG.md" --json)"
assert_not_contains "$bgate_out" '"pointer_unresolved"' \
  "no row survives to report pointer_unresolved"

# --- 🟠 fix: gitMv fallback must never clobber an existing destination; a stem's move is
#     all-or-nothing (a pre-existing _archive/<stem>.md stops the WHOLE stem's move, not
#     just that one file) ---
d="$(fixture_repo archive-destination-exists)"
printf '# Plan (current)\n' > "$d/docs/plans/2026-01-01-widget.md"
printf '# Rubric\n' > "$d/docs/plans/2026-01-01-widget.rubric.md"
mkdir -p "$d/docs/plans/_archive/2026/01"
printf '# Plan (STALE, pre-existing)\n' > "$d/docs/plans/_archive/2026/01/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_eq "$(json_exit "$out")" "1" "archive_destination_exists blocks (post-fix exit stays 1)"
assert_eq "$(json_count "$out" archive_destination_exists)" "1" "the clash is reported by name"
assert_contains "$(cat "$d/docs/plans/_archive/2026/01/2026-01-01-widget.md")" "STALE, pre-existing" \
  "the pre-existing archive destination is untouched (not clobbered)"
assert_file_exists "$d/docs/plans/2026-01-01-widget.md" \
  "the plan itself was NOT moved (all-or-nothing: the clash blocks the whole stem)"
assert_file_exists "$d/docs/plans/2026-01-01-widget.rubric.md" \
  "the sidecar was NOT moved either (all-or-nothing, not just the clashing file)"
assert_file_absent "$d/docs/plans/_archive/2026/01/2026-01-01-widget.rubric.md" \
  "the sidecar did not land in _archive (nothing partially moved)"

# --- 🟡 fix: Unreleased-section fixtures — a slug only under ## Unreleased never fires;
#     the SAME slug also mentioned under a real ## v… section fires once ---
d="$(fixture_repo unreleased-only)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## Unreleased

- ships widget (still cooking)
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "0" \
  "a slug mentioned only under ## Unreleased is not released"

d="$(fixture_repo unreleased-then-released)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## Unreleased

- next up: widget follow-on work

## v1.0.0 — ships widget

- landed it.
MD
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "1" \
  "the same slug under Unreleased AND a real ## v… section fires once (the real section counts)"

# --- Hardening A: a plan named by .claude/mission-routing-config.json's sources manifest
#     is an active lineage — excluded from plan_released_not_archived, reported as
#     plan_active_lineage (non-blocking), and never a --fix move candidate ---
d="$(fixture_repo active-lineage)"
printf '# Plan\n' > "$d/docs/plans/2026-09-19-blind-review-2d-overlap.md"
printf '# Rubric\n' > "$d/docs/plans/2026-09-19-blind-review-2d-overlap.rubric.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships blind-review-2d-overlap

- landed the thing.
MD
mkdir -p "$d/.claude"
cat > "$d/.claude/mission-routing-config.json" <<'JSON'
{
  "schema_version": 1,
  "graph_path": "docs/mission-x-execution-graph.json",
  "sources_path": "docs/mission-x-sources.json"
}
JSON
cat > "$d/docs/mission-x-sources.json" <<'JSON'
{
  "schema_version": 1,
  "sources": [
    {
      "plan_path": "plans/2026-09-19-blind-review-2d-overlap.md",
      "rubric_path": "plans/2026-09-19-blind-review-2d-overlap.rubric.md"
    }
  ]
}
JSON
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "0" \
  "an active-lineage plan is excluded from plan_released_not_archived despite being released"
assert_eq "$(json_count "$out" plan_active_lineage)" "1" "it is reported as plan_active_lineage instead"
assert_eq "$(json_exit "$out")" "0" "plan_active_lineage alone does not block (report-only)"
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_exists "$d/docs/plans/2026-09-19-blind-review-2d-overlap.md" \
  "--fix never moves an active-lineage plan (defense in depth even if somehow doomed)"

# --- Hardening A2: a plan SEALED by a mission sources manifest that routing no longer names (a retired
#     graph) is kept in place too: archiving it would make the sealed graph unverifiable. A released plan
#     no manifest seals is still reported. ---
d="$(fixture_repo sealed-retired)"
for st in 2026-09-19-sealed-thing 2026-09-20-unsealed-thing; do
  printf '# Plan\n' > "$d/docs/plans/$st.md"
done
printf '# Rubric\n' > "$d/docs/plans/2026-09-19-sealed-thing.rubric.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships sealed-thing and unsealed-thing

- landed the things.
MD
H64="$(printf 'a%.0s' $(seq 1 64))"
cat > "$d/docs/mission-old-sources.json" <<JSON
{
  "schema_version": 1,
  "sources": [
    {
      "plan_path": "plans/2026-09-19-sealed-thing.md",
      "rubric_path": "plans/2026-09-19-sealed-thing.rubric.md",
      "plan_sha256": "$H64",
      "rubric_sha256": "$H64"
    }
  ]
}
JSON
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_released_not_archived)" "1" \
  "only the plan no manifest seals is plan_released_not_archived"
assert_eq "$(json_count "$out" plan_active_lineage)" "1" "the sealed plan is reported as plan_active_lineage"
git -C "$d" add -A
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_exists "$d/docs/plans/2026-09-19-sealed-thing.md" "--fix never moves a sealed plan"
assert_file_absent "$d/docs/plans/2026-09-20-unsealed-thing.md" "--fix still archives the unsealed released plan"

# --- Hardening B: --fix rewrites docs/plans/<stem> references in OTHER tracked text
#     files (a skill doc linking the plan), except CHANGELOG.md and docs/BACKLOG.md ---
d="$(fixture_repo rewrite-references)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/skills/some-skill" "$d/references"
cat > "$d/skills/some-skill/SKILL.md" <<'MD'
# Some Skill

See [the widget plan](../../docs/plans/2026-01-01-widget.md) for context.
MD
printf 'Contract: docs/plans/2026-01-01-widget.md\n' > "$d/references/contract.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
backlog_row "$d/docs/BACKLOG.md" "Historical widget mention" "open" "none"
printf '\nsee docs/plans/2026-01-01-widget.md for history\n' >> "$d/docs/BACKLOG.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_contains "$(cat "$d/skills/some-skill/SKILL.md")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "a skill doc's link to the plan is rewritten to the dated _archive/ path"
assert_contains "$(cat "$d/references/contract.md")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "a reference doc's mention is also rewritten"
assert_contains "$(cat "$d/CHANGELOG.md")" \
  "docs/plans/2026-01-01-widget.md" \
  "CHANGELOG.md is NOT rewritten (history)"
assert_contains "$(cat "$d/docs/BACKLOG.md")" \
  "docs/plans/2026-01-01-widget.md for history" \
  "docs/BACKLOG.md is NOT rewritten (history)"
assert_contains "$out" '"references_rewritten"' "the fix payload reports which files were rewritten"

# --- Frozen assets: a sealed file (a *.seal.json's spec_path) and the seal itself are NEVER
#     rewritten, even when they mention the moved plan. v2.36.78/v2.36.80 rewrote six sealed eval
#     assets and reddened every qualification seal check (restored 2026-09-23). A normal doc in the
#     same repo must still be rewritten, so this cannot pass by the rewrite being off entirely. ---
d="$(fixture_repo rewrite-skips-frozen)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/evals" "$d/references"
printf 'Frozen rubric. Source plan: docs/plans/2026-01-01-widget.md\n' > "$d/evals/x-rubric.md"
sha="$(sha256sum "$d/evals/x-rubric.md" | cut -d' ' -f1)"
printf '{\n  "spec_path": "evals/x-rubric.md",\n  "spec_sha256": "%s",\n  "note": "see docs/plans/2026-01-01-widget.md"\n}\n' "$sha" > "$d/evals/x-rubric.seal.json"
printf 'Contract: docs/plans/2026-01-01-widget.md\n' > "$d/references/contract.md"
# graduation trigger (same as the Hardening B case): a released CHANGELOG section names the plan
printf '# Changelog\n\n## v1.2.3 — ships widget\n\n- landed. See docs/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
cp "$d/evals/x-rubric.md" "$TEST_TMP/frozen-rubric.before"
cp "$d/evals/x-rubric.seal.json" "$TEST_TMP/frozen-seal.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/references/contract.md")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "control: an ordinary doc in the same repo IS rewritten"
if cmp -s "$d/evals/x-rubric.md" "$TEST_TMP/frozen-rubric.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "a sealed spec_path file is byte-identical after --fix"
if cmp -s "$d/evals/x-rubric.seal.json" "$TEST_TMP/frozen-seal.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "the *.seal.json itself is byte-identical after --fix"

# --- Frozen assets (mission sources): a plan sealed by docs/mission-*-sources.json (plan_sha256,
#     path relative to docs/) keeps its bytes even when it mentions the graduating plan, and the
#     skip is REPORTED as plan_reference_frozen (report-only). v2.36.80 drifted 26 such files. ---
d="$(fixture_repo rewrite-skips-mission-sealed)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
printf '# Sealed plan\nDepends on docs/plans/2026-01-01-widget.md\n' > "$d/docs/plans/2026-02-02-sealed.md"
psha="$(sha256sum "$d/docs/plans/2026-02-02-sealed.md" | cut -d' ' -f1)"
printf '{"sources":[{"plan_path":"plans/2026-02-02-sealed.md","plan_sha256":"%s"}]}\n' "$psha" > "$d/docs/mission-x-sources.json"
mkdir -p "$d/references"
printf 'Contract: docs/plans/2026-01-01-widget.md\n' > "$d/references/contract.md"
printf '# Changelog\n\n## v1.2.3 — ships widget\n\n- landed. See docs/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
cp "$d/docs/plans/2026-02-02-sealed.md" "$TEST_TMP/mission-sealed.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_contains "$(cat "$d/references/contract.md")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "control (mission case): an ordinary doc IS rewritten"
if cmp -s "$d/docs/plans/2026-02-02-sealed.md" "$TEST_TMP/mission-sealed.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "a mission-sources-sealed plan is byte-identical after --fix"
assert_contains "$out" '"plan_reference_frozen"' "the frozen skip is reported (report-only)"
assert_contains "$out" 'docs/plans/2026-02-02-sealed.md' "the report names the frozen file"

# --- Frozen assets (mission graphs, BL-0130): an execution graph carrying graph_digest keeps its
#     bytes even when it names the graduating plan, and is REPORTED as plan_reference_frozen. A graph
#     with no graph_digest is not sealed and is still rewritten (control: the skip is discriminating,
#     not "never rewrite json"). 6559da33 drifted such graphs; the old frozen list omitted them. ---
d="$(fixture_repo rewrite-skips-graph-sealed)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
printf '{"graph_digest":"%064d","note":"docs/plans/2026-01-01-widget.md"}\n' 7 > "$d/docs/mission-x-execution-graph.json"
printf '{"note":"docs/plans/2026-01-01-widget.md"}\n' > "$d/docs/mission-y-execution-graph.json"
printf '# Changelog\n\n## v1.2.3 - ships widget\n\n- landed. See docs/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
cp "$d/docs/mission-x-execution-graph.json" "$TEST_TMP/graph-sealed.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_contains "$(cat "$d/docs/mission-y-execution-graph.json")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "control (graph case): a graph WITHOUT graph_digest IS rewritten"
if cmp -s "$d/docs/mission-x-execution-graph.json" "$TEST_TMP/graph-sealed.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "a graph_digest-sealed execution graph is byte-identical after --fix"
assert_contains "$out" '"plan_reference_frozen","path":"docs/mission-x-execution-graph.json"' "the report names the frozen graph"

# --- 🟡 fix (delta review): --fix must ALSO rewrite docs/plans/evidence/<stem> references,
#     not just docs/plans/<stem> ones — planPathPrefixRegExp alone never matches the
#     evidence shape, so a link INTO a moved evidence dir used to go stale. ---
d="$(fixture_repo rewrite-evidence-references)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/docs/plans/evidence/2026-01-01-widget" "$d/skills/some-skill"
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-widget/README.md"
cat > "$d/skills/some-skill/SKILL.md" <<'MD'
# Some Skill

Evidence: [the widget evidence](../../docs/plans/evidence/2026-01-01-widget/README.md).
MD
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/skills/some-skill/SKILL.md")" \
  "docs/plans/_archive/2026/01/evidence/2026-01-01-widget/README.md" \
  "RED: a doc linking docs/plans/evidence/<stem>/... is rewritten to the dated _archive/evidence/ path"
assert_not_contains "$(cat "$d/skills/some-skill/SKILL.md")" \
  "](../../docs/plans/evidence/2026-01-01-widget/README.md)" \
  "the stale (pre-move) evidence link no longer appears"
assert_file_exists "$d/docs/plans/_archive/2026/01/evidence/2026-01-01-widget/README.md" \
  "the evidence dir itself moved to the dated _archive/evidence/"

# --- Hardening B: plan_reference_dangling (report-only) — a tracked file references a
#     bare docs/plans/<stem> path that exists in neither active nor archived location ---
d="$(fixture_repo dangling-reference)"
mkdir -p "$d/skills/some-skill"
cat > "$d/skills/some-skill/SKILL.md" <<'MD'
# Some Skill

See docs/plans/2026-01-01-vanished.md — it never landed on disk here.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_reference_dangling)" "1" \
  "a reference to a nonexistent plan stem is plan_reference_dangling"
assert_eq "$(json_exit "$out")" "0" "plan_reference_dangling alone does not block (report-only)"

# ...but a reference to a plan that DOES exist (active or archived) is not dangling.
d="$(fixture_repo not-dangling-reference)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/skills/some-skill"
printf 'See docs/plans/2026-01-01-widget.md.\n' > "$d/skills/some-skill/SKILL.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_reference_dangling)" "0" \
  "a reference to an EXISTING plan is not dangling"

# --- 🟡 fix (delta review): plan_reference_dangling must ALSO scan
#     docs/plans/evidence/<stem> references — the original digit-after-docs/plans/ pattern
#     never matched "evidence/<stem>" (the char right after docs/plans/ is not a digit). ---
d="$(fixture_repo dangling-evidence-reference)"
mkdir -p "$d/skills/some-skill"
cat > "$d/skills/some-skill/SKILL.md" <<'MD'
# Some Skill

See docs/plans/evidence/2026-01-01-vanished/README.md — no such evidence dir exists here.
MD
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_reference_dangling)" "1" \
  "RED: a reference to a nonexistent docs/plans/evidence/<stem> dir is plan_reference_dangling"
assert_contains "$out" '"path_prefix":"docs/plans/evidence/"' \
  "the violation names the evidence path prefix"
assert_eq "$(json_exit "$out")" "0" "plan_reference_dangling alone does not block, evidence shape included"

# ...but a reference to an evidence dir that DOES exist (active or archived) is not dangling.
d="$(fixture_repo not-dangling-evidence-reference)"
mkdir -p "$d/docs/plans/evidence/2026-01-01-widget" "$d/skills/some-skill"
printf 'notes\n' > "$d/docs/plans/evidence/2026-01-01-widget/README.md"
printf 'See docs/plans/evidence/2026-01-01-widget/README.md.\n' > "$d/skills/some-skill/SKILL.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_reference_dangling)" "0" \
  "a reference to an EXISTING evidence dir is not dangling"

# --- usage / exit codes ---
set +e
node "$GATE" --nonsense-flag >/dev/null 2>&1
rc=$?
set -e
assert_eq "$rc" "2" "an unknown flag exits 2 (usage)"
# set -e stays on from the toggle above for the rest of the file (matching every other gate
# suite's convention) — turn it back off here since the rest of THIS file (like the 76
# assertions above it) relies on `out="$(node ... --json)"` capturing a non-zero (blocking)
# exit without aborting the script.
set +e

# fixture_repo_with_index <name> — same as fixture_repo but also seeds a minimal
# docs/projects/INDEX.md with the registry table shape (In Progress: Date | Project |
# Version | Merge | Plan) so plan_unregistered has something to check against.
fixture_repo_with_index() {
  local d
  d="$(fixture_repo "$1")"
  cat > "$d/docs/projects/INDEX.md" <<'MD'
# Index

## 進行中 (In Progress)

| Date | Project | Version | Merge | Plan |
|------|---------|---------|-------|------|

## 已完成 (Completed)

| Date | Project | Version | Merge | Plan |
|------|---------|---------|-------|------|
MD
  echo "$d"
}

# --- plan_unregistered: blocking, requires an INDEX row with Version "active" ---

# No docs/projects/INDEX.md at all -> auto-allowed, never fires (consumer-repo case).
d="$(fixture_repo unregistered-no-index)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_unregistered)" "0" "no INDEX.md at all auto-allows plan_unregistered"
assert_eq "$(json_exit "$out")" "0" "…and does not block"

# INDEX.md exists but has no row for the plan at all -> blocks.
d="$(fixture_repo_with_index unregistered-no-row)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_unregistered)" "1" "a plan with no INDEX row at all is plan_unregistered"
assert_eq "$(json_exit "$out")" "1" "plan_unregistered blocks"
assert_contains "$out" 'paste: | 2026-01-01 |' "the violation detail carries the exact row to paste"

# A row references the plan but its Version column is a real version, not "active" ->
# still unregistered (the design requires the literal active row).
d="$(fixture_repo_with_index unregistered-wrong-version)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-01-01 | [widget](../plans/2026-01-01-widget.md) | v1.0.0 | abc | [plan](../plans/2026-01-01-widget.md) |\n"
)
open(p, "w").write(s)
PY
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_unregistered)" "1" \
  "a row whose Version isn't literally active does not count as registered"

# A row with Version "active" referencing the plan by its ../plans/<stem>.md link ->
# registered, clean.
d="$(fixture_repo_with_index registered-active)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-01-01 | [widget](../plans/2026-01-01-widget.md) | active | — | [plan](../plans/2026-01-01-widget.md) |\n"
)
open(p, "w").write(s)
PY
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_unregistered)" "0" "a row with Version active registers the plan"
assert_eq "$(json_exit "$out")" "0" "a registered repo is clean"

# --register-template prints the exact row to paste and writes nothing.
d="$(fixture_repo_with_index register-template)"
printf '# Plan — My Great Plan\n' > "$d/docs/plans/2026-03-04-my-plan.md"
before_hash="$(sha256sum "$d/docs/projects/INDEX.md" | awk '{print $1}')"
tmpl_out="$(node "$GATE" --repo-root "$d" --register-template 2026-03-04-my-plan)"
assert_contains "$tmpl_out" "| 2026-03-04 |" "the printed row carries the stem's own date"
assert_contains "$tmpl_out" "[My Great Plan](../plans/2026-03-04-my-plan.md)" \
  "the printed row's title comes from the plan's H1"
assert_contains "$tmpl_out" "| active |" "the printed row defaults Version to active"
after_hash="$(sha256sum "$d/docs/projects/INDEX.md" | awk '{print $1}')"
assert_eq "$after_hash" "$before_hash" "--register-template never writes INDEX.md (does not invent a row)"

# --- --archive <stem> [--shipped-in <v>]: explicit archive for a verified-shipped plan
#     whose slug never made it into CHANGELOG (plan_released_not_archived can't catch it) ---

# A REGISTERED (active) plan: archiving flips its INDEX row's Version and moves it dated.
d="$(fixture_repo_with_index archive-registered)"
printf '# Plan — Archive Me\n' > "$d/docs/plans/2026-04-05-archive-me.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-04-05 | [archive-me](../plans/2026-04-05-archive-me.md) | active | — | [plan](../plans/2026-04-05-archive-me.md) |\n"
)
open(p, "w").write(s)
PY
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-04-05-archive-me --shipped-in v9.9.9 >/dev/null
assert_file_absent "$d/docs/plans/2026-04-05-archive-me.md" "archived plan leaves docs/plans/"
assert_file_exists "$d/docs/plans/_archive/2026/04/2026-04-05-archive-me.md" \
  "--archive uses the dated destination"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" "| v9.9.9 |" \
  "--archive flips the registered row's Version to --shipped-in"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" \
  "../plans/_archive/2026/04/2026-04-05-archive-me.md" \
  "--archive rewrites the row's own plan link to the dated path"

# An UNREGISTERED plan (no INDEX row at all): --archive appends one instead of inventing
# nothing — the whole point is "this WAS shipped, record it."
d="$(fixture_repo_with_index archive-unregistered)"
printf '# Plan — Never Registered\n' > "$d/docs/plans/2026-05-06-never-registered.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-05-06-never-registered >/dev/null
assert_file_exists "$d/docs/plans/_archive/2026/05/2026-05-06-never-registered.md" \
  "an unregistered plan is still archived"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" "2026-05-06-never-registered" \
  "--archive appends a row when none existed"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" "| shipped |" \
  "--archive defaults Version to literal shipped when --shipped-in is omitted"

# --archive refuses when the (dated) destination already exists — same no-clobber rule
# as --fix, all-or-nothing.
d="$(fixture_repo_with_index archive-destination-exists-explicit)"
printf '# Plan\n' > "$d/docs/plans/2026-06-07-clashing.md"
mkdir -p "$d/docs/plans/_archive/2026/06"
printf '# Plan (STALE)\n' > "$d/docs/plans/_archive/2026/06/2026-06-07-clashing.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-06-07-clashing --json >"$TEST_TMP/archive-clash-out" 2>/dev/null
rc=$?
assert_eq "$rc" "1" "--archive refuses (exit 1) when the destination already exists"
assert_contains "$(cat "$TEST_TMP/archive-clash-out")" "archive_destination_exists" \
  "the refusal names archive_destination_exists"
rm -f "$TEST_TMP/archive-clash-out"
assert_file_exists "$d/docs/plans/2026-06-07-clashing.md" \
  "the clashing plan was NOT moved (refused before any move)"
assert_contains "$(cat "$d/docs/plans/_archive/2026/06/2026-06-07-clashing.md")" "STALE" \
  "the pre-existing dated destination is untouched"

# --- dated archive layout: --fix also reads/writes it, and legacy-flat archives still
#     satisfy existence checks (no false archive_destination_exists against a legacy path
#     that isn't the actual move target) ---
d="$(fixture_repo_with_index legacy-archive-satisfies-backlog-check)"
mkdir -p "$d/docs/plans/_archive"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-07-08-legacy.md"
backlog_row "$d/docs/BACKLOG.md" "Legacy row" "open" "docs/plans/_archive/2026-07-08-legacy.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "a legacy FLAT archived plan (pre-dated-layout) still satisfies backlog_row_has_plan"

# --- --migrate-archive-layout: moves every legacy-flat archived plan (+sidecar+evidence)
#     into the dated layout, and every dated docs/projects/_archive/<date>-<name>/ project
#     dir, rewriting references (both the docs/projects/_archive/<name> and INDEX.md's own
#     bare _archive/<name> link shapes) as it goes — never touches CHANGELOG/BACKLOG. ---
d="$(fixture_repo_with_index migrate-layout)"
mkdir -p "$d/docs/plans/_archive/evidence/2026-08-09-legacy" "$d/docs/projects/_archive/2026-08-09-legacy-proj" "$d/skills/some-skill"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-08-09-legacy.md"
printf 'notes\n' > "$d/docs/plans/_archive/evidence/2026-08-09-legacy/notes.md"
printf '# README\n' > "$d/docs/projects/_archive/2026-08-09-legacy-proj/README.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-08-09 | [legacy-proj](_archive/2026-08-09-legacy-proj/README.md) | v1.0.0 | abc | [plan](../plans/_archive/2026-08-09-legacy.md) |\n"
)
# 🟡 index-rewrite-single-row (migrate case): a SECOND row also links the same
# already-archived (legacy-flat) plan — e.g. a follow-up fix row citing it. Both rows'
# stale legacy-flat path must be rewritten by --migrate-archive-layout, not just one.
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-08-10 | a follow-up also citing the plan | active | — | [plan](../plans/_archive/2026-08-09-legacy.md) |\n"
)
open(p, "w").write(s)
PY
printf 'See docs/plans/_archive/2026-08-09-legacy.md and docs/plans/_archive/evidence/2026-08-09-legacy/notes.md.\n' \
  > "$d/skills/some-skill/SKILL.md"
printf '## v1.0.0\n\n- mentions docs/plans/_archive/2026-08-09-legacy.md (history, must NOT be rewritten)\n' >> "$d/CHANGELOG.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --migrate-archive-layout --json)"
assert_file_absent "$d/docs/plans/_archive/2026-08-09-legacy.md" "legacy flat plan file is moved"
assert_file_exists "$d/docs/plans/_archive/2026/08/2026-08-09-legacy.md" "…into the dated layout"
assert_file_exists "$d/docs/plans/_archive/2026/08/evidence/2026-08-09-legacy/notes.md" \
  "…and its evidence dir too"
assert_file_absent "$d/docs/projects/_archive/2026-08-09-legacy-proj" "legacy flat project dir is moved"
assert_file_exists "$d/docs/projects/_archive/2026/08/2026-08-09-legacy-proj/README.md" \
  "…into the dated layout"
assert_contains "$(cat "$d/skills/some-skill/SKILL.md")" \
  "docs/plans/_archive/2026/08/2026-08-09-legacy.md" "a skill doc's legacy link is rewritten to dated"
assert_contains "$(cat "$d/skills/some-skill/SKILL.md")" \
  "docs/plans/_archive/2026/08/evidence/2026-08-09-legacy/notes.md" \
  "…and its evidence-path legacy link too"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" \
  "_archive/2026/08/2026-08-09-legacy-proj/README.md" \
  "INDEX.md's own bare _archive/<name> project link is rewritten"
assert_contains "$(cat "$d/docs/projects/INDEX.md")" \
  "../plans/_archive/2026/08/2026-08-09-legacy.md" \
  "INDEX.md's own plan link is rewritten too"
# 🟡 index-rewrite-single-row: the SECOND INDEX row that also links this plan (the
# 進行中 follow-up row) must have its path rewritten too, not just the first-matched row.
assert_eq "$(grep -c '\.\./plans/_archive/2026-08-09-legacy\.md' "$d/docs/projects/INDEX.md")" "0" \
  "no INDEX row still links the stale legacy-flat path — every matched row was rewritten"
assert_eq "$(grep -c '\.\./plans/_archive/2026/08/2026-08-09-legacy\.md' "$d/docs/projects/INDEX.md")" "2" \
  "both the 已完成 row and the 進行中 follow-up row now point at the dated path"
assert_contains "$(cat "$d/CHANGELOG.md")" "docs/plans/_archive/2026-08-09-legacy.md" \
  "CHANGELOG.md is NOT rewritten (history, same exclusion as --fix)"
assert_contains "$out" '"plansMoved"' "the migrate payload reports what moved"

# --migrate-archive-layout refuses (all-or-nothing) when a dated destination already exists.
d="$(fixture_repo_with_index migrate-layout-clash)"
mkdir -p "$d/docs/plans/_archive/2026/09" "$d/docs/plans/_archive"
printf '# Plan (dated, pre-existing)\n' > "$d/docs/plans/_archive/2026/09/2026-09-10-clash.md"
printf '# Plan (legacy flat)\n' > "$d/docs/plans/_archive/2026-09-10-clash.md"
out="$(node "$GATE" --repo-root "$d" --migrate-archive-layout --json)"
assert_contains "$out" '"archive_destination_exists"' "migrate reports the clash by name"
assert_file_exists "$d/docs/plans/_archive/2026-09-10-clash.md" \
  "the legacy flat file is left in place (all-or-nothing, nothing partially moved)"

# --- 🟠 index-row-match-any-cell: planIndexRegistration must match the stem against the
#     Plan-column cell only, not the whole raw row — otherwise plan Y merely MENTIONED in
#     plan X's Project-cell prose counts Y as registered via X's row, and archiving Y would
#     then rewrite/flip X's row instead of leaving it alone. ---
d="$(fixture_repo_with_index index-row-match-any-cell)"
printf '# Plan — X\n' > "$d/docs/plans/2026-01-01-planx.md"
printf '# Plan — Y\n' > "$d/docs/plans/2026-02-02-plany.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-01-01 | X — see also ../plans/2026-02-02-plany.md for context | active | — | [plan](../plans/2026-01-01-planx.md) |\n"
)
open(p, "w").write(s)
PY
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_unregistered)" "1" \
  "Y is plan_unregistered despite being MENTIONED in X's Project-cell prose"
assert_contains "$out" '"stem":"2026-02-02-plany"' "the violation names Y, not X"
# Archiving Y must leave X's row completely untouched.
before_x_row="$(grep 'planx' "$d/docs/projects/INDEX.md")"
node "$GATE" --repo-root "$d" --archive 2026-02-02-plany --shipped-in v1.0.0 >/dev/null
after_x_row="$(grep 'planx' "$d/docs/projects/INDEX.md")"
assert_eq "$after_x_row" "$before_x_row" \
  "archiving Y does not rewrite or flip X's row (X's row never matched Y's stem)"

# --- 🟠 malformed-date-stem-misfiled ---

# A stem with an out-of-range month/day (month 13, day 99) is plan_stem_malformed, blocking.
d="$(fixture_repo_with_index malformed-month-day)"
printf '# Plan\n' > "$d/docs/plans/2026-13-99-bogus.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_stem_malformed)" "1" "month 13 / day 99 is plan_stem_malformed"
assert_eq "$(json_exit "$out")" "1" "plan_stem_malformed blocks"

# An undated stem is ALSO plan_stem_malformed (same code, same refusal).
d="$(fixture_repo_with_index undated-stem)"
printf '# Plan\n' > "$d/docs/plans/not-a-date-slug.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" plan_stem_malformed)" "1" "an undated stem is also plan_stem_malformed"

# --archive on a malformed/undated stem refuses with stem_date_malformed, exit 2 — it must
# NOT silently misfile into the legacy flat archive.
d="$(fixture_repo_with_index archive-malformed-stem)"
printf '# Plan\n' > "$d/docs/plans/2026-13-99-bogus.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-13-99-bogus --json >"$TEST_TMP/archive-malformed-out" 2>/dev/null
rc=$?
assert_eq "$rc" "2" "--archive on a malformed stem refuses (exit 2)"
assert_contains "$(cat "$TEST_TMP/archive-malformed-out")" "stem_date_malformed" \
  "the refusal names stem_date_malformed"
rm -f "$TEST_TMP/archive-malformed-out"
assert_file_exists "$d/docs/plans/2026-13-99-bogus.md" "the malformed-stem plan was NOT moved at all"
assert_file_absent "$d/docs/plans/_archive/2026-13-99-bogus.md" \
  "…and specifically did NOT get misfiled into the legacy flat archive"

# planFileMoveSet itself (the move-set builder --fix and --archive both share) refuses to
# invent a legacy-flat destination for a malformed/undated stem — direct unit check.
move_set_check="$(node -e "
const gate = require('$GATE');
const moves = gate.planFileMoveSet('/nonexistent', '/nonexistent/docs/plans', '/nonexistent/docs/plans/_archive', '2026-13-99-bogus');
process.stdout.write(String(moves.length));
")"
assert_eq "$move_set_check" "0" "planFileMoveSet returns no moves for a malformed stem (no flat fallback)"

# --- 🟡 index-rewrite-single-row: two INDEX rows link the same plan; archiving must rewrite
#     the path in BOTH rows, flipping Version only on the active one. ---
d="$(fixture_repo_with_index index-rewrite-single-row)"
printf '# Plan — Two Rows\n' > "$d/docs/plans/2026-03-04-tworows.md"
python3 - "$d/docs/projects/INDEX.md" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
s = s.replace(
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 進行中 (In Progress)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-03-04 | tworows | active | — | [plan](../plans/2026-03-04-tworows.md) |\n"
)
s = s.replace(
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n",
  "## 已完成 (Completed)\n\n| Date | Project | Version | Merge | Plan |\n|------|---------|---------|-------|------|\n"
  "| 2026-03-05 | a follow-up fix that also references [plan](../plans/2026-03-04-tworows.md) | v0.0.1 | abc | [plan](../plans/2026-03-04-tworows.md) |\n"
)
open(p, "w").write(s)
PY
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-03-04-tworows --shipped-in v2.0.0 >/dev/null
index_after="$(cat "$d/docs/projects/INDEX.md")"
assert_contains "$index_after" "../plans/_archive/2026/03/2026-03-04-tworows.md" \
  "the active row's path is rewritten"
assert_eq "$(printf '%s' "$index_after" | grep -c '\.\./plans/2026-03-04-tworows\.md')" "0" \
  "no row still links the stale pre-archive path — both matched rows were rewritten"
assert_contains "$index_after" "| v2.0.0 |" "the ACTIVE row's Version flips to --shipped-in"
assert_contains "$index_after" "| v0.0.1 |" "the OTHER (already-versioned) row's Version is untouched"

# --- R7: --fix never deletes an Origin: peer row whose reporter is unanswered, unless the plan
#     it points to names the row Id. It reports peer_row_unanswered (blocking) instead.
peer_row() {
  # peer_row <file> <title> <id> <status> <pointer> <reply>
  {
    printf '\n### %s\n' "$2"
    printf -- '- **Id**: %s\n' "$3"
    printf -- '- **Status**: %s\n' "$4"
    printf -- '- **Since**: 2026-09-05\n- **Origin**: peer\n- **Reporter**: cuda\n- **Report**: 2026-09-05 fleet\n'
    printf -- '- **Reply**: %s\n' "$6"
    printf -- '- **Trigger**: when tests run\n- **Effort**: S\n- **Source**: suite\n'
    printf -- '- **Pointer**: %s\n' "$5"
  } >> "$1"
}
r7_fixture() { # <name> [mark|cfg|none] -> repo; how the backlog opts in to reporter fields (default mark)
  local d; d="$(fixture_repo "$1")"
  case "${2:-mark}" in
    mark) printf '\n<!-- next-id: BL-0005 -->\n' >> "$d/docs/BACKLOG.md" ;;
    cfg) mkdir -p "$d/.claude"; printf '%s\n' '## Mode' '- mode: block' '- required_fields: Origin' > "$d/.claude/backlog-config.md" ;;
  esac
  printf '# Plan\n\nCarries BL-0003.\n' > "$d/docs/plans/2026-01-01-widget.md"
  # CONFLICT: answered / plan-named peer rows are deleted only when has_plan fires, which now
  # requires a shipped plan. A slug word does not count; the full path does.
  cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
  peer_row "$d/docs/BACKLOG.md" "Unanswered peer row" BL-0001 open docs/plans/2026-01-01-widget.md none
  peer_row "$d/docs/BACKLOG.md" "Answered peer row" BL-0002 open docs/plans/2026-01-01-widget.md "2026-09-06 msg_01R"
  peer_row "$d/docs/BACKLOG.md" "Unanswered peer row named in plan" BL-0003 open docs/plans/2026-01-01-widget.md unknown
  peer_row "$d/docs/BACKLOG.md" "Unanswered shipped peer row" BL-0004 "shipped v1.0.0 2020-01-01" none none
  git -C "$d" add -A >/dev/null
  git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
  echo "$d"
}
d="$(r7_fixture r7-check)"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_exit "$out")" "1" "R7: an unanswered peer row blocks"
assert_eq "$(json_count "$out" peer_row_unanswered)" "2" "R7: both unanswered peer rows not named in a plan are peer_row_unanswered"
assert_contains "$out" "BL-0001" "R7: the violation carries the Id"
d="$(r7_fixture r7-fix)"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
bl="$(cat "$d/docs/BACKLOG.md")"
assert_contains "$bl" "### Unanswered peer row" "R7 --fix: the unanswered has-plan peer row is kept"
assert_contains "$bl" "### Unanswered shipped peer row" "R7 --fix: the unanswered done peer row is kept"
assert_not_contains "$bl" "### Answered peer row" "R7 --fix: an answered peer row is deleted as before"
assert_not_contains "$bl" "### Unanswered peer row named in plan" "R7 --fix: a row whose Id the plan names is deleted"
assert_eq "$(json_exit "$out")" "1" "R7 --fix: the kept rows still block after the fix"

# The opt-in is the entry gate's: required_fields Origin in the backlog config works like the mark,
# and a backlog that has not opted in has no peer rows (its Origin lines are legacy extra content).
d="$(r7_fixture r7-cfg cfg)"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "2" "R7 opt-in: required_fields Origin in the backlog config reads the peer rows"
R7_CFG_DIR="$d"
d="$(r7_fixture r7-legacy none)"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "0" "R7 compat: a backlog that has not opted in has no peer rows, as the legacy gate read it"
MUTC="$TEST_TMP/r7-mut-cfg"
mkdir -p "$MUTC"
cp -r "$REPO_ROOT/scripts" "$REPO_ROOT/references" "$MUTC/"
sed_mutate "$MUTC/scripts/check-plan-graduation.js" "s/  const entries = gate.collectEntries(text, 'heading', backlogFieldConfig(gate, root));/  const entries = gate.collectEntries(text, 'heading');/"
if cmp -s "$GATE" "$MUTC/scripts/check-plan-graduation.js"; then fail "R7 config mutation did not apply"; fi
out="$(node "$MUTC/scripts/check-plan-graduation.js" --repo-root "$R7_CFG_DIR" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "0" "R7 config mutation: ignoring the backlog config loses the peer rows (the suite can tell)"

# Mutation: with the R7 guard removed, --fix deletes the unanswered row (the suite can tell).
MUT="$TEST_TMP/r7-mut"
mkdir -p "$MUT"
cp -r "$REPO_ROOT/scripts" "$REPO_ROOT/references" "$MUT/"
sed_mutate "$MUT/scripts/check-plan-graduation.js" 's/if (violations.length > rowStart \&\& peerRowUnanswered(row)) {/if (false) {/'
# (a second command once removed a doomedTitles.delete line; it no longer exists in the gate, so only the guard mutation remains)
if cmp -s "$GATE" "$MUT/scripts/check-plan-graduation.js"; then fail "R7 mutation did not apply"; fi
d="$(r7_fixture r7-mut-fix)"
node "$MUT/scripts/check-plan-graduation.js" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null 2>&1 || true
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "### Unanswered peer row" "R7 mutation: without the guard --fix deletes the unanswered row"

# --- BL-0171: --shipped-in takes stem=sha pairs (per-plan merge points) and the reference
#     rewrite also covers docs-relative `plans/<stem>` links (docs/scripts-inventory.md shape).
bl0171_fixture() {
  local d
  d="$(fixture_repo_with_index "$1")"
  printf '# Plan A\n' > "$d/docs/plans/2026-07-01-alpha.md"
  printf '# Plan B\n' > "$d/docs/plans/2026-07-02-beta.md"
  mkdir -p "$d/docs/plans/evidence/2026-07-02-beta"
  printf 'ev\n' > "$d/docs/plans/evidence/2026-07-02-beta/x.md"
  node -e '
    const fs = require("fs"); const p = process.argv[1];
    let s = fs.readFileSync(p, "utf8");
    const hdr = "|------|---------|---------|-------|------|\n";
    s = s.replace(hdr, hdr
      + "| 2026-07-01 | alpha | active | — | [plan](../plans/2026-07-01-alpha.md) |\n"
      + "| 2026-07-02 | beta | active | — | [plan](../plans/2026-07-02-beta.md) |\n");
    fs.writeFileSync(p, s);
  ' "$d/docs/projects/INDEX.md"
  cat > "$d/docs/scripts-inventory.md" <<'MD'
| Script | Plan |
|---|---|
| a.js | [alpha](plans/2026-07-01-alpha.md) |
| b.js | Contract: [`docs/plans/2026-07-02-beta.md`](../docs/plans/2026-07-02-beta.md) and [ev](plans/evidence/2026-07-02-beta/x.md) |
MD
  git -C "$d" add -A >/dev/null
  git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
  echo "$d"
}

d="$(bl0171_fixture bl0171-pairs)"
node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=aaa1111 --shipped-in 2026-07-02-beta=bbb2222 >/dev/null
idx="$(cat "$d/docs/projects/INDEX.md")"
assert_contains "$idx" "| alpha | aaa1111 |" "BL-0171: alpha row gets its own merge point"
assert_contains "$idx" "| beta | bbb2222 |" "BL-0171: beta row gets its own merge point"
inv="$(cat "$d/docs/scripts-inventory.md")"
assert_contains "$inv" "](plans/_archive/2026/07/2026-07-01-alpha.md)" \
  "BL-0171: docs-relative plans/<stem> link is rewritten to the dated archive"
assert_eq "$(printf '%s' "$inv" | grep -c '(plans/2026-07-0')" "0" \
  "BL-0171: no stale docs-relative plan link remains"
assert_contains "$inv" "](plans/_archive/2026/07/evidence/2026-07-02-beta/x.md)" \
  "BL-0171: docs-relative evidence link is rewritten"
assert_contains "$inv" "](../docs/plans/_archive/2026/07/2026-07-02-beta.md)" \
  "BL-0171: docs/plans/ form still rewritten exactly once (no double prefix)"

# comma-separated pairs
d="$(bl0171_fixture bl0171-comma)"
node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=aaa1111,2026-07-02-beta=bbb2222 >/dev/null
idx="$(cat "$d/docs/projects/INDEX.md")"
assert_contains "$idx" "| alpha | aaa1111 |" "BL-0171: comma-separated pairs (alpha)"
assert_contains "$idx" "| beta | bbb2222 |" "BL-0171: comma-separated pairs (beta)"

# single bare value keeps the old apply-to-all behaviour
d="$(bl0171_fixture bl0171-bare)"
node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in v7.7.7 >/dev/null
idx="$(cat "$d/docs/projects/INDEX.md")"
assert_contains "$idx" "| alpha | v7.7.7 |" "BL-0171: bare --shipped-in still applies to alpha"
assert_contains "$idx" "| beta | v7.7.7 |" "BL-0171: bare --shipped-in still applies to beta"

# pairs given but one plan has no value: named refusal, nothing moved
d="$(bl0171_fixture bl0171-missing)"
out="$(node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=aaa1111 --json 2>&1)"; rc=$?
assert_eq "$rc" "2" "BL-0171: a plan with no pair value is refused (exit 2)"
assert_contains "$out" "shipped_in_missing_for_stem" "BL-0171: refusal is named"
assert_file_exists "$d/docs/plans/2026-07-01-alpha.md" "BL-0171: nothing moved on a missing pair"
assert_file_exists "$d/docs/plans/2026-07-02-beta.md" "BL-0171: beta not moved either"
assert_not_contains "$(cat "$d/docs/projects/INDEX.md")" "| shipped |" "BL-0171: never silently filled with shipped"

# Negative controls: break the pair parsing / the relative-link pass; the new cells must go red.
MUT="$TEST_TMP/bl0171-mut-pairs"
mkdir -p "$MUT"; cp -r "$REPO_ROOT/scripts" "$REPO_ROOT/references" "$MUT/"
sed_mutate "$MUT/scripts/check-plan-graduation.js" "s|^  const pairs = parsedShippedIn.pairs;|  const pairs = null;|"
if cmp -s "$GATE" "$MUT/scripts/check-plan-graduation.js"; then fail "BL-0171 pair mutation did not apply"; fi
d="$(bl0171_fixture bl0171-mut-pairs-fx)"
node "$MUT/scripts/check-plan-graduation.js" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=aaa1111 --shipped-in 2026-07-02-beta=bbb2222 >/dev/null 2>&1 || true
assert_not_contains "$(cat "$d/docs/projects/INDEX.md")" "| alpha | aaa1111 |" \
  "BL-0171 negative control: without pair parsing the per-plan value is lost"

MUT="$TEST_TMP/bl0171-mut-link"
mkdir -p "$MUT"; cp -r "$REPO_ROOT/scripts" "$REPO_ROOT/references" "$MUT/"
sed_mutate "$MUT/scripts/check-plan-graduation.js" "/^    { re: relPlanPathRegExp(stem)/d"
sed_mutate "$MUT/scripts/check-plan-graduation.js" "/^    { re: relEvidencePathRegExp(stem)/d"
if cmp -s "$GATE" "$MUT/scripts/check-plan-graduation.js"; then fail "BL-0171 link mutation did not apply"; fi
d="$(bl0171_fixture bl0171-mut-link-fx)"
node "$MUT/scripts/check-plan-graduation.js" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in v1 >/dev/null 2>&1 || true
assert_contains "$(cat "$d/docs/scripts-inventory.md")" "(plans/2026-07-01-alpha.md)" \
  "BL-0171 negative control: without the relative-link pass the stale link remains"


# --- BL-0171 review fixes: relative rewrite is docs/-only and skips mission manifests;
#     unknown / ambiguous / duplicate --shipped-in are named refusals.
d="$(bl0171_fixture bl0171-scope)"
mkdir -p "$d/src" "$d/.autopilot/plans"
printf 'const p = "plans/2026-07-01-alpha.md";\n' > "$d/src/code.js"
printf 'see .autopilot/plans/2026-07-01-alpha.md and ~/.claude/plans/2026-07-01-alpha.md\n' > "$d/notes.md"
printf '{"schema_version":1,"sources":[{"plan_path":"plans/2026-07-01-alpha.md","plan_sha256":"%s"}]}\n' \
  "$(printf '0%.0s' $(seq 64))" > "$d/docs/mission-x-sources.json"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m more >/dev/null
node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta --shipped-in v1 >/dev/null
assert_contains "$(cat "$d/src/code.js")" '"plans/2026-07-01-alpha.md"' "BL-0171: non-docs file with plans/<stem> is untouched"
assert_contains "$(cat "$d/notes.md")" ".autopilot/plans/2026-07-01-alpha.md" "BL-0171: external .autopilot/plans path untouched"
assert_contains "$(cat "$d/notes.md")" "~/.claude/plans/2026-07-01-alpha.md" "BL-0171: ~/.claude/plans path untouched"
assert_contains "$(cat "$d/docs/mission-x-sources.json")" '"plans/2026-07-01-alpha.md"' "BL-0171: docs/mission-*-sources.json is never rewritten"
assert_contains "$(cat "$d/docs/scripts-inventory.md")" "](plans/_archive/2026/07/2026-07-01-alpha.md)" "BL-0171: docs/ link still rewritten"

d="$(bl0171_fixture bl0171-unknown)"
out="$(node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=a1,2026-07-02-beta=b2,2026-07-09-ghost=g3 --json 2>&1)"; rc=$?
assert_eq "$rc" "2" "BL-0171: unknown pair stem refused (exit 2)"
assert_contains "$out" "shipped_in_unknown_stem" "BL-0171: unknown refusal is named"
assert_file_exists "$d/docs/plans/2026-07-01-alpha.md" "BL-0171: nothing moved on unknown stem"

d="$(bl0171_fixture bl0171-ambiguous)"
out="$(node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in v1 --shipped-in 2026-07-02-beta=b2 --json 2>&1)"; rc=$?
assert_eq "$rc" "2" "BL-0171: mixed bare+pair refused (exit 2)"
assert_contains "$out" "shipped_in_ambiguous" "BL-0171: ambiguous refusal is named"
assert_file_exists "$d/docs/plans/2026-07-01-alpha.md" "BL-0171: nothing moved on ambiguous value"

d="$(bl0171_fixture bl0171-dup)"
out="$(node "$GATE" --repo-root "$d" --archive 2026-07-01-alpha --archive 2026-07-02-beta \
  --shipped-in 2026-07-01-alpha=x,2026-07-01-alpha=y,2026-07-02-beta=b2 --json 2>&1)"; rc=$?
assert_eq "$rc" "2" "BL-0171: duplicate stem value refused (exit 2)"
assert_contains "$out" "shipped_in_duplicate_stem" "BL-0171: duplicate refusal is named"
assert_file_exists "$d/docs/plans/2026-07-01-alpha.md" "BL-0171: nothing moved on duplicate stem"


# --- BL-0096: evidence frozen only by convention (no seal) is marked by a tracked
#     `.frozen-evidence` file: its lines name files or directories (relative to the marker's
#     dir, `.` = the whole dir) whose bytes no writing pass may touch. 6559da33 rewrote the
#     historical observed_paths of an unsealed candidate-path-audit.json. Control: an unmarked
#     sibling in the SAME dir is still rewritten, so the skip is discriminating. ---
d="$(fixture_repo rewrite-skips-marked-evidence)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/proj/frozen-dir/sub" "$d/proj/mixed"
printf '{"observed_paths":["docs/plans/2026-01-01-widget.md"]}\n' > "$d/proj/mixed/audit.json"
printf '{"note":"docs/plans/2026-01-01-widget.md"}\n' > "$d/proj/mixed/loose.json"
printf '# comment\naudit.json\n' > "$d/proj/mixed/.frozen-evidence"
printf '{"observed_paths":["docs/plans/2026-01-01-widget.md"]}\n' > "$d/proj/frozen-dir/sub/state.json"
printf '.\n' > "$d/proj/frozen-dir/.frozen-evidence"
printf '# Changelog\n\n## v1.2.3 - ships widget\n\n- landed. See docs/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
cp "$d/proj/mixed/audit.json" "$TEST_TMP/marked-audit.before"
cp "$d/proj/frozen-dir/sub/state.json" "$TEST_TMP/marked-state.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_contains "$(cat "$d/proj/mixed/loose.json")" \
  "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "control (BL-0096): an UNMARKED json in the same dir IS rewritten"
if cmp -s "$d/proj/mixed/audit.json" "$TEST_TMP/marked-audit.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "BL-0096: a file named in .frozen-evidence is byte-identical after --fix"
if cmp -s "$d/proj/frozen-dir/sub/state.json" "$TEST_TMP/marked-state.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "BL-0096: a '.'-marked directory tree is byte-identical after --fix"
assert_contains "$out" '"plan_reference_frozen","path":"proj/mixed/audit.json"' \
  "BL-0096: the marked-file skip is reported (report-only)"

# same marker honoured by --migrate-archive-layout (the pass that did the original damage)
d="$(fixture_repo migrate-skips-marked-evidence)"
mkdir -p "$d/docs/plans/_archive" "$d/proj"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-08-09-legacy.md"
printf '{"observed_paths":["docs/plans/_archive/2026-08-09-legacy.md"]}\n' > "$d/proj/audit.json"
printf '{"note":"docs/plans/_archive/2026-08-09-legacy.md"}\n' > "$d/proj/loose.json"
printf 'audit.json\n' > "$d/proj/.frozen-evidence"
cp "$d/proj/audit.json" "$TEST_TMP/marked-audit2.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --migrate-archive-layout --json >/dev/null
assert_contains "$(cat "$d/proj/loose.json")" "docs/plans/_archive/2026/08/2026-08-09-legacy.md" \
  "control (BL-0096 migrate): an unmarked json IS rewritten to the dated path"
if cmp -s "$d/proj/audit.json" "$TEST_TMP/marked-audit2.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "BL-0096: a marked file is byte-identical after --migrate-archive-layout"


# --- BL-0191: the migrate pass reports (not just skips) a frozen file that mentions a legacy path;
#     --archive skips the marked file too; a deleted marker is surfaced via --frozen-base. ---
d="$(fixture_repo migrate-reports-frozen)"
mkdir -p "$d/docs/plans/_archive" "$d/proj"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-08-09-legacy.md"
printf '{"observed_paths":["docs/plans/_archive/2026-08-09-legacy.md"]}\n' > "$d/proj/audit.json"
printf '{"note":"docs/plans/_archive/2026-08-09-legacy.md"}\n' > "$d/proj/loose.json"
printf 'audit.json\n' > "$d/proj/.frozen-evidence"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --migrate-archive-layout --json)"
assert_contains "$out" '"plan_reference_frozen","path":"proj/audit.json"' \
  "BL-0191: --migrate-archive-layout reports the frozen skip as plan_reference_frozen"
assert_not_contains "$out" '"path":"proj/loose.json"' \
  "control (BL-0191 migrate): an unfrozen rewritten file is not reported as frozen"

d="$(fixture_repo archive-skips-marked-evidence)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
mkdir -p "$d/proj"
printf '{"observed_paths":["docs/plans/2026-01-01-widget.md"]}\n' > "$d/proj/audit.json"
printf '{"note":"docs/plans/2026-01-01-widget.md"}\n' > "$d/proj/loose.json"
printf 'audit.json\n' > "$d/proj/.frozen-evidence"
cp "$d/proj/audit.json" "$TEST_TMP/marked-audit3.before"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --archive 2026-01-01-widget --shipped-in v1.2.3 --json)"
assert_contains "$(cat "$d/proj/loose.json")" "docs/plans/_archive/2026/01/2026-01-01-widget.md" \
  "control (BL-0191 archive): an unmarked json IS rewritten by --archive"
if cmp -s "$d/proj/audit.json" "$TEST_TMP/marked-audit3.before"; then r=same; else r=changed; fi
assert_eq "$r" "same" "BL-0191: a marked file is byte-identical after --archive"
assert_contains "$out" '"plan_reference_frozen","path":"proj/audit.json"' \
  "BL-0191: --archive reports the frozen skip"

d="$(fixture_repo marker-deleted-guard)"
mkdir -p "$d/proj/a" "$d/proj/b"
printf '.\n' > "$d/proj/a/.frozen-evidence"; printf '{}\n' > "$d/proj/a/x.json"
printf '.\n' > "$d/proj/b/.frozen-evidence"; printf '{}\n' > "$d/proj/b/y.json"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --frozen-base HEAD --json)"
assert_not_contains "$out" '"code":"frozen_marker_deleted"' "control (BL-0191): no marker deleted -> not reported"
git -C "$d" rm -q proj/a/.frozen-evidence
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m "drop marker" >/dev/null
rc=0; out="$(node "$GATE" --repo-root "$d" --frozen-base HEAD~1 --json)" || rc=$?
assert_contains "$out" '"code":"frozen_marker_deleted","kind":"marker","path":"proj/a/.frozen-evidence"' \
  "BL-0191: a marker deleted in the commit range is reported"
assert_not_contains "$out" '"path":"proj/b/.frozen-evidence"' "BL-0191: the surviving marker is not reported"
assert_eq "$rc" "0" "BL-0191: marker deletion is report-only (exit 0)"
rm -f "$d/proj/b/.frozen-evidence"
out="$(node "$GATE" --repo-root "$d" --frozen-base HEAD --json)"
assert_contains "$out" '"path":"proj/b/.frozen-evidence"' "BL-0191: an uncommitted marker deletion is reported too"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_not_contains "$out" '"code":"frozen_marker_deleted"' "BL-0191: without --frozen-base the guard is off"


# --- BL-0191 review fix: --frozen-base is a ref, never a git option ---
d="$(fixture_repo frozen-base-injection)"
git -C "$d" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init >/dev/null
inj="$TEST_TMP/injected-output.txt"
rc=0; node "$GATE" --repo-root "$d" --frozen-base "--output=$inj" --json >/dev/null 2>&1 || rc=$?
assert_eq "$rc" "2" "BL-0191: a dash-leading --frozen-base is a usage error (exit 2)"
if [ -e "$inj" ]; then r=created; else r=absent; fi
assert_eq "$r" "absent" "BL-0191: --frozen-base --output=<path> never makes git write that file"
out="$(node "$GATE" --repo-root "$d" --frozen-base no-such-ref --json)"
assert_contains "$out" '"code":"frozen_marker_deleted","kind":"frozen_base"' \
  "BL-0191: an unresolvable ref is reported as a frozen_base problem, not a fake marker path"
assert_not_contains "$out" '"path":".frozen-evidence"' "BL-0191: no invented marker path for a bad ref"


# --- --fix removes a deleted row's docs/backlog sidecar, unless another row still mentions it ---
d="$(fixture_repo fix-sidecar)"
mkdir -p "$d/docs/backlog"
printf 'n\n' > "$d/docs/backlog/solo-note.md"
printf 'n\n' > "$d/docs/backlog/shared-note.md"
backlog_row "$d/docs/BACKLOG.md" "Solo done row" "shipped v1.0.0 2020-01-01" "docs/backlog/solo-note.md"
backlog_row "$d/docs/BACKLOG.md" "Shared done row" "shipped v1.0.0 2020-01-01" "docs/backlog/shared-note.md"
backlog_row "$d/docs/BACKLOG.md" "Surviving row" "open" "docs/backlog/shared-note.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_absent "$d/docs/backlog/solo-note.md" "--fix deletes the sidecar of a deleted row"
assert_file_exists "$d/docs/backlog/shared-note.md" "--fix keeps a sidecar a surviving row still mentions"
assert_contains "$(cat "$d/docs/BACKLOG.md")" "Surviving row" "surviving row kept"

# boundary + result field: surviving row names only prefix-x.md, so x.md is still deleted
d="$(fixture_repo fix-sidecar-boundary)"
mkdir -p "$d/docs/backlog"
printf 'n\n' > "$d/docs/backlog/x.md"
printf 'n\n' > "$d/docs/backlog/prefix-x.md"
backlog_row "$d/docs/BACKLOG.md" "Done x row" "shipped v1.0.0 2020-01-01" "docs/backlog/x.md"
backlog_row "$d/docs/BACKLOG.md" "Prefix row" "open" "docs/backlog/prefix-x.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json")"
assert_file_absent "$d/docs/backlog/x.md" "x.md deleted although prefix-x.md is still mentioned"
assert_file_exists "$d/docs/backlog/prefix-x.md" "prefix-x.md kept"
assert_contains "$out" '"backlog_sidecars_removed":["docs/backlog/x.md"]' "--json fix result lists the deleted note"
assert_contains "$out" '"backlog_sidecar_errors":[]' "--json fix result has an empty error list"

# a note that cannot be deleted is reported, not swallowed
d="$(fixture_repo fix-sidecar-error)"
mkdir -p "$d/docs/backlog"
printf 'n\n' > "$d/docs/backlog/stuck.md"
backlog_row "$d/docs/BACKLOG.md" "Done stuck row" "shipped v1.0.0 2020-01-01" "docs/backlog/stuck.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
chmod a-w "$d/docs/backlog"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" 2>/dev/null)"
chmod u+w "$d/docs/backlog"
if [ "$(id -u)" != "0" ]; then
  assert_contains "$out" '"backlog_sidecar_errors":["' "undeletable note is reported in backlog_sidecar_errors"
  assert_eq "$(json_exit "$out")" "1" "a sidecar delete failure makes --fix exit 1"
fi

# only the notes dir beside the backlog counts: other/backlog/x.md names a different file
d="$(fixture_repo fix-sidecar-otherdir)"
mkdir -p "$d/docs/backlog"
printf 'n\n' > "$d/docs/backlog/x.md"
backlog_row "$d/docs/BACKLOG.md" "Done other row" "shipped v1.0.0 2020-01-01" "other/backlog/x.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_exists "$d/docs/backlog/x.md" "a row naming other/backlog/x.md does not delete docs/backlog/x.md"

# relative-link spellings: backlog/x.md and ./backlog/x.md, ./docs/backlog/y.md name the notes beside the backlog
d="$(fixture_repo fix-sidecar-rel)"
mkdir -p "$d/docs/backlog"
for n in x y z; do printf 'n\n' > "$d/docs/backlog/$n.md"; done
backlog_row "$d/docs/BACKLOG.md" "Done rel row" "shipped v1.0.0 2020-01-01" "backlog/x.md"
backlog_row "$d/docs/BACKLOG.md" "Done dot row" "shipped v1.0.0 2020-01-01" "./docs/backlog/y.md"
backlog_row "$d/docs/BACKLOG.md" "Done dotrel row" "shipped v1.0.0 2020-01-01" "./backlog/z.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_file_absent "$d/docs/backlog/x.md" "backlog/x.md spelling deletes the note"
assert_file_absent "$d/docs/backlog/y.md" "./docs/backlog/y.md spelling deletes the note"
assert_file_absent "$d/docs/backlog/z.md" "./backlog/z.md spelling deletes the note"

# --- --fix deletes only really-finished rows; receipts cite the basis ---
# RED at a5718174f: (a) unshipped top-level plan still counted as backlog_row_has_plan (got 1) and --fix deleted the row; (b)/(b2)/(d)/(e) --receipt was a usage error so --fix never ran and no receipt file was written (archived and released counts already fired); (c) closed-title was still reported but --fix deleted the row.



# (a) open Status, Pointer to an UNSHIPPED top-level plan: not backlog_row_has_plan, --fix keeps the row.
d="$(fixture_repo open-unshipped-plan)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
backlog_row "$d/docs/BACKLOG.md" "Tracking open row" "open" "docs/plans/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "0" \
  "(a) an open row pointing at an unshipped top-level plan is not backlog_row_has_plan"
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/docs/BACKLOG.md")" "Tracking open row" \
  "(a) --fix leaves the unshipped-plan tracking row in BACKLOG"

# (b) open Status, Pointer to a plan under docs/plans/_archive: has_plan, --fix deletes, receipt cites the path.
d="$(fixture_repo open-archived-plan)"
mkdir -p "$d/docs/plans/_archive"
printf '# Plan\n' > "$d/docs/plans/_archive/2026-01-01-widget.md"
backlog_row "$d/docs/BACKLOG.md" "Archived widget row" "open" "docs/plans/_archive/2026-01-01-widget.md"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "(b) an open row pointing at an archived plan is backlog_row_has_plan"
receipt="$d/fix-receipt.json"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$receipt")"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Archived widget row" \
  "(b) --fix deletes the archived-plan row"
assert_contains "$out" '"receipts":' "(b) stdout JSON carries fix.receipts"
assert_contains "$out" 'docs/plans/_archive/2026-01-01-widget.md' \
  "(b) the stdout receipt cites the archived plan path"
assert_contains "$out" 'archived_path' "(b) the stdout receipt cites archived shipped evidence"
assert_file_exists "$receipt" "(b) --receipt writes a file"
receipt_body="$(cat "$receipt")"
assert_contains "$receipt_body" "Archived widget row" "(b) the receipt file names the deleted row"
assert_contains "$receipt_body" 'docs/plans/_archive/2026-01-01-widget.md' \
  "(b) the receipt file cites the archived plan path"
assert_contains "$receipt_body" 'archived_path' "(b) the receipt file cites archived shipped evidence"
assert_contains "$receipt_body" 'backlog_row_has_plan' "(b) the receipt file names the rule code"

# (b2) open Status, top-level plan named by its full path in a released CHANGELOG section.
# CONFLICT: the original fixture only named the slug word. A slug-only hit is not shipped,
# so the section now contains docs/plans/2026-01-01-widget.md and the deletion assertion stays.
d="$(fixture_repo open-released-plan)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing. See docs/plans/2026-01-01-widget.md.
MD
backlog_row "$d/docs/BACKLOG.md" "Released widget row" "open" "docs/plans/2026-01-01-widget.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "(b2) an open row pointing at a released top-level plan is backlog_row_has_plan"
receipt="$d/fix-receipt.json"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$receipt")"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Released widget row" \
  "(b2) --fix deletes the released-plan row"
assert_contains "$out" 'docs/plans/2026-01-01-widget.md' \
  "(b2) the stdout receipt cites the top-level plan path"
assert_contains "$out" 'released_changelog' "(b2) the stdout receipt cites the released-changelog match"
receipt_body="$(cat "$receipt")"
assert_contains "$receipt_body" 'released_changelog' "(b2) the receipt file cites the released-changelog match"
assert_contains "$receipt_body" 'docs/plans/2026-01-01-widget.md' \
  "(b2) the receipt file cites the top-level plan path"

# (c) title contains CLOSED, Status open, no plan: still reported, --fix does not delete.
d="$(fixture_repo closed-title-kept)"
backlog_row "$d/docs/BACKLOG.md" 'A CLOSED-looking title' "open" "none"
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_title_closed_status_open)" "1" \
  "(c) CLOSED title with open status is still reported"
assert_contains "$out" 'title implies closed but Status is open' \
  "(c) the closed-title detail is unchanged"
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/docs/BACKLOG.md")" "A CLOSED-looking title" \
  "(c) --fix does not delete a closed-title open row"

# (d) Status shipped: --fix deletes and the receipt carries the Status value.
d="$(fixture_repo shipped-receipt)"
backlog_row "$d/docs/BACKLOG.md" "Shipped receipt row" "shipped v1.0.0 2020-01-01" "none"
receipt="$d/fix-receipt.json"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$receipt")"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Shipped receipt row" \
  "(d) --fix deletes a shipped-status row"
assert_contains "$out" 'backlog_row_done' "(d) the stdout receipt names backlog_row_done"
assert_contains "$out" 'shipped v1.0.0 2020-01-01' "(d) the stdout receipt carries the Status value"
assert_contains "$(cat "$receipt")" 'shipped v1.0.0 2020-01-01' \
  "(d) the receipt file carries the Status value"

# (e) a deleted row's receipt contains its Id when it has one.
d="$(fixture_repo shipped-receipt-id)"
{
  printf '\n### Id shipped row\n'
  printf -- '- **Id**: BL-0042\n'
  printf -- '- **Status**: shipped v9\n'
  printf -- '- **Trigger**: when tests run\n'
  printf -- '- **Effort**: S\n'
  printf -- '- **Source**: suite\n'
  printf -- '- **Pointer**: none\n'
} >> "$d/docs/BACKLOG.md"
receipt="$d/fix-receipt.json"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$receipt")"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Id shipped row" "(e) --fix deletes the row that has an Id"
assert_contains "$out" '"id":"BL-0042"' "(e) the stdout receipt contains the row Id"
assert_contains "$(cat "$receipt")" '"id":"BL-0042"' "(e) the receipt file contains the row Id"

# --- repair: shipped means archive or a bounded full stem/path, never a slug word ---
# RED at 1f7dcd62b: (i) slug-only "widget" still raised backlog_row_has_plan (count 1) and --fix deleted the row; (ii) an allowlisted stem whose full path is in a released section was still deleted; (iii) passed already (full path counts); receipt-fail rewrote BACKLOG before the receipt write threw (row gone, no JSON ok:false); --receipt without --fix exited 0.

# (i) slug word in a released section, neither full stem nor path: not has_plan, --fix keeps the row.
d="$(fixture_repo slug-only-not-shipped)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3 — ships widget

- landed the thing.
MD
backlog_row "$d/docs/BACKLOG.md" "Slug only row" "open" "docs/plans/2026-01-01-widget.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "0" \
  "(i) a released-section slug word without the full stem or path is not backlog_row_has_plan"
node "$GATE" --repo-root "$d" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/docs/BACKLOG.md")" "Slug only row" \
  "(i) --fix leaves the slug-only tracking row in BACKLOG"

# (ii) stem on the allowlist, full path in a released section: row stays.
d="$(fixture_repo allowlist-not-shipped)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3

- see docs/plans/2026-01-01-widget.md
MD
printf '["2026-01-01-widget"]\n' > "$d/allow.json"
backlog_row "$d/docs/BACKLOG.md" "Allowlisted row" "open" "docs/plans/2026-01-01-widget.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --allowlist "$d/allow.json" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "0" \
  "(ii) an allowlisted stem is not backlog_row_has_plan"
node "$GATE" --repo-root "$d" --allowlist "$d/allow.json" --fix --json --receipt "$d/fix-receipt.json" >/dev/null
assert_contains "$(cat "$d/docs/BACKLOG.md")" "Allowlisted row" \
  "(ii) --fix leaves the allowlisted row in BACKLOG"

# (iii) full path in a released section, not allowlisted: deleted, receipt cites the path.
d="$(fixture_repo full-path-shipped)"
printf '# Plan\n' > "$d/docs/plans/2026-01-01-widget.md"
cat > "$d/CHANGELOG.md" <<'MD'
# Changelog

## v1.2.3

- see docs/plans/2026-01-01-widget.md
MD
backlog_row "$d/docs/BACKLOG.md" "Full path row" "open" "docs/plans/2026-01-01-widget.md"
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" backlog_row_has_plan)" "1" \
  "(iii) a released full path is backlog_row_has_plan"
receipt="$d/fix-receipt.json"
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$receipt")"
assert_not_contains "$(cat "$d/docs/BACKLOG.md")" "Full path row" \
  "(iii) --fix deletes the full-path shipped row"
assert_contains "$out" 'docs/plans/2026-01-01-widget.md' \
  "(iii) the stdout receipt cites the plan path"
assert_contains "$(cat "$receipt")" 'docs/plans/2026-01-01-widget.md' \
  "(iii) the receipt file cites the plan path"

# Receipt write fails: delete nothing, JSON ok:false, exit non-zero.
d="$(fixture_repo receipt-write-fails)"
backlog_row "$d/docs/BACKLOG.md" "Must stay if receipt fails" "shipped v1" "none"
before="$(cat "$d/docs/BACKLOG.md")"
mkdir -p "$d/ro"
chmod 555 "$d/ro"
set +e
out="$(node "$GATE" --repo-root "$d" --fix --json --receipt "$d/ro/nested/receipt.json" 2>"$d/err")"
rc=$?
set +e
# chmod 555 does not block root, same as the undeletable-sidecar guard above.
if [ "$(id -u)" != "0" ]; then
  assert_neq "$rc" "0" "a failed receipt write exits non-zero"
  assert_contains "$out" '"ok":false' "a failed receipt write prints JSON ok false"
  assert_contains "$out" 'receipt' "the error field names the receipt failure"
  assert_eq "$(cat "$d/docs/BACKLOG.md")" "$before" "a failed receipt write leaves BACKLOG unchanged"
else
  echo "SKIP: receipt-write-failure case skipped (running as root; chmod 555 does not block root)"
fi

# --receipt without --fix is a usage error.
d="$(fixture_repo receipt-without-fix)"
set +e
node "$GATE" --repo-root "$d" --receipt "$d/fix-receipt.json" >/dev/null 2>"$d/err"
rc=$?
set +e
assert_eq "$rc" "2" "--receipt without --fix exits 2"
assert_contains "$(cat "$d/err")" "receipt" "--receipt without --fix writes a usage message on stderr"

# --- relay2 g1: the plans keys of the layout registry decide where the gate reads. A registry that puts
#     the plans under project/plans must be followed (a literal docs/plans read finds no plan there).
LAY_REG="$TEST_TMP/moved-plans-registry.json"
node -e '
  const L = require(process.argv[1]); const r = JSON.parse(JSON.stringify(L.load()));
  r.paths.plans_dir = "project/plans"; r.paths.plans_archive_dir = "project/plans/_archive"; r.paths.plans_evidence_dir = "project/plans/evidence";
  require("fs").writeFileSync(process.argv[2], JSON.stringify(r));
' "$REPO_ROOT/scripts/lib/repo-layout.js" "$LAY_REG"
d="$(fixture_repo moved-plans)"
mkdir -p "$d/project/plans/evidence" "$d/project/plans/_archive"
printf '\n<!-- next-id: BL-0005 -->\n' >> "$d/docs/BACKLOG.md"
printf '# Plan\n\nCarries BL-0003.\n' > "$d/project/plans/2026-01-01-widget.md"
printf '# Changelog\n\n## v1.2.3 - ships widget\n\n- landed. See project/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
peer_row "$d/docs/BACKLOG.md" "Unanswered peer row named in plan" BL-0003 open project/plans/2026-01-01-widget.md unknown
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG" node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "0" "layout: a plan moved to plans_dir project/plans that names the peer Id answers the row (idNamedInPlan follows plans_dir)"
# Negative control: the id is NOT in the moved plan -> the row is unanswered (the count is 1, so the 0 above is not vacuous).
printf '# Plan\n\nNo ids here.\n' > "$d/project/plans/2026-01-01-widget.md"
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG" node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "1" "layout negative control: the moved plan not naming the Id leaves the peer row unanswered"
# The default archive follows plans_archive_dir: an archived copy under the moved archive that names the Id answers it.
rm "$d/project/plans/2026-01-01-widget.md"; mkdir -p "$d/project/plans/_archive/2026/01"
printf '# Plan\n\nCarries BL-0003.\n' > "$d/project/plans/_archive/2026/01/2026-01-01-widget.md"
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG" node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "0" "layout: the default archive dir follows plans_archive_dir (an archived plan under the moved archive names the Id)"
# An explicit --plans-dir is a self-contained tree: its _archive is its sibling, not the registry archive.
# The only copy naming the Id sits under other/plans/_archive; the registry archive copy names none.
printf '# Plan\n\nNo ids here.\n' > "$d/project/plans/_archive/2026/01/2026-01-01-widget.md"   # registry archive: shipped, names no Id
mkdir -p "$d/other/plans/_archive/2026/01"
printf '# Plan\n\nCarries BL-0003.\n' > "$d/other/plans/_archive/2026/01/2026-01-01-widget.md"
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG" node "$GATE" --repo-root "$d" --plans-dir "$d/other/plans" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "0" "layout: an explicit --plans-dir takes its _archive sibling (other/plans/_archive names the Id)"
# Negative control: without --plans-dir the registry archive is read, and it holds no such copy.
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG" node "$GATE" --repo-root "$d" --json)"
assert_eq "$(json_count "$out" peer_row_unanswered)" "1" "layout negative control: no --plans-dir reads the registry archive and ignores other/plans/_archive"

# --- BL-0349: --plans-dir mode must not stick to a later run() in the same process.
LAY_REG_STICKY="$TEST_TMP/sticky-explicit-plans-registry.json"
node -e '
  const L = require(process.argv[1]); const r = JSON.parse(JSON.stringify(L.load()));
  r.paths.plans_dir = "project/plans"; r.paths.plans_archive_dir = "project/archive"; r.paths.plans_evidence_dir = "project/plans/evidence";
  require("fs").writeFileSync(process.argv[2], JSON.stringify(r));
' "$REPO_ROOT/scripts/lib/repo-layout.js" "$LAY_REG_STICKY"
d="$(fixture_repo sticky-explicit-plans)"
mkdir -p "$d/project/plans/evidence" "$d/project/archive/2026/01" "$d/other/plans"
printf '\n<!-- next-id: BL-0005 -->\n' >> "$d/docs/BACKLOG.md"
printf '# Plan\n\nCarries BL-0003.\n' > "$d/project/archive/2026/01/2026-01-01-widget.md"
printf '# Changelog\n\n## v1.2.3 - ships widget\n\n- landed. See project/plans/2026-01-01-widget.md.\n' > "$d/CHANGELOG.md"
peer_row "$d/docs/BACKLOG.md" "Unanswered peer row named in plan" BL-0003 open project/plans/2026-01-01-widget.md unknown
git -C "$d" add -A >/dev/null
git -C "$d" -c user.email=t@t -c user.name=t commit -q -m init >/dev/null
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG_STICKY" node -e '
  const { run } = require(process.argv[1]);
  const repoRoot = process.argv[2];
  run({ repoRoot, plansDir: process.argv[3] });
  const second = run({ repoRoot });
  const n = second.violations.filter(v => v.code === "peer_row_unanswered").length;
  process.stdout.write(String(n));
' "$GATE" "$d" "$d/other/plans")"
assert_eq "$out" "0" "BL-0349: a later run() without plansDir reads plans_archive_dir from the registry, not the sibling of a prior explicit plansDir"
out="$(REPO_LAYOUT_REGISTRY="$LAY_REG_STICKY" node -e '
  const { run } = require(process.argv[1]);
  const only = run({ repoRoot: process.argv[2] });
  const n = only.violations.filter(v => v.code === "peer_row_unanswered").length;
  process.stdout.write(String(n));
' "$GATE" "$d")"
assert_eq "$out" "0" "BL-0349: control: one run() without plansDir answers the peer row from plans_archive_dir"

finalize_test
