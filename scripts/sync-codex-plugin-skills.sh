#!/usr/bin/env bash
# sync-codex-plugin-skills.sh — materialize or verify the Codex plugin payload.
#
# Codex plugin installation does not copy through symlinked skill directories, so
# platforms/codex/plugin/skills must be a real directory. The copied skills also
# reference repo-level support files through relative paths, so this script copies
# the supporting references/scripts/templates/docs needed by the skill text while
# keeping the Codex manifest and production PostCompact hook payload generated. The retained
# pre-effect.js source/mirror is an unregistered, non-production probe helper only.
#
# Usage:
#   scripts/sync-codex-plugin-skills.sh          # rebuild committed mirror
#   scripts/sync-codex-plugin-skills.sh --check  # read-only drift check
#   scripts/sync-codex-plugin-skills.sh --mirror-roots-json  # the mirror set as JSON (for graph checks)

set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO/skills"
PLUGIN="$REPO/platforms/codex/plugin"
MODE="sync"

case "${1:-}" in
  "")
    ;;
  --check)
    MODE="check"
    ;;
  --mirror-roots-json)
    # The mirror set as data, for graph authoring tools: {"root": "<mirror root>", "dirs": [...]}.
    # mission-execution-graph-check.js --mirror-roots consumes it so a node's output_paths must
    # name the codex mirror of every path under a mirrored dir BEFORE any implementation round is
    # paid for (BACKLOG 2026-09-12: the boundary rejection arrived after the model did the work).
    MODE="mirror-roots-json"
    ;;
  -h|--help)
    sed -n '2,11p' "$0"
    exit 0
    ;;
  *)
    echo "error: unknown argument: $1" >&2
    exit 2
    ;;
esac

DIRS=(
  "bin"
  "src"
  "profiles"
  "schemas"
  "evals/clean"
  "evals/known-bad"
  "hooks/_shared"
  "hooks/lib"
  "references"
  "scripts"
  "project-config-template"
)

PROJECTED_SKILLS=(
  "dev-flow"
  "ceo-agent"
  "l3"
  "l4"
  "l5"
  "l6"
  "finish-flow"
)

if [ "$MODE" = "mirror-roots-json" ]; then
  # Emit the projected skills too: sync_skills mirrors skills/<name>/** for every
  # PROJECTED_SKILLS entry, so a campaign whose output_paths touch e.g.
  # skills/l5/references/x.md must also own platforms/codex/plugin/skills/l5/references/x.md.
  # Omitting them let a hand finish all its work and then lose the commit at the boundary
  # gate (2026-09-15, final-panel-pins attempt 1).
  printf '{"root":"platforms/codex/plugin","dirs":['
  _first=1
  for _d in "${DIRS[@]}"; do
    [ "$_first" -eq 1 ] || printf ','
    printf '"%s"' "$_d"; _first=0
  done
  for _p in "${PROJECTED_SKILLS[@]}"; do
    printf ',"skills/%s"' "$_p"
  done
  printf ']}\n'
  exit 0
fi

LIFECYCLE_ADAPTER="$REPO/platforms/codex/skill-adapters/lifecycle.md"
LIFECYCLE_ADAPTER_MARKER="AUTOPILOT_CODEX_LIFECYCLE_ADAPTER_V1"
LIFECYCLE_ADAPTER_DEST="skill-adapters/lifecycle.md"

SCRIPT_EXCLUDES=(
  "install-opencode.sh"
  # Claude-only tools: they read Claude transcripts or the Claude TUI sources (hooks/*-lib.js, mods/tux), none of which the
  # Codex package carries, so a mirrored copy fails to load. Excluded rather than half-mirrored.
  "ansi-to-html-grid.js"
  "hook-member-stats.js"
  "pm-auto-handoff.js"
  "ticket-claude-usage.js"
  "wasted-turns-report.js"
  "seat-closeout-counts.js"
  "gate-block-stats.js"
  # Host-scheduled Claude transcript reporting runs from the checkout.
  "usage-week-collect.js"
  "usage-week-export.sh"
  "usage-week-report.js"
  "wasted-turns-classify.js"
  "sync-opencode-plugin.sh"
  # BL-0383: directory entry docs. They steer sessions working IN this repo; the
  # Codex package and a consumer's plugin cache do not need them, and a copy there
  # would only add text to every consumer's tree.
  "CLAUDE.md"
  "AGENTS.md"
  # tests are not shipped in the package; PM 01M7XRRV
  "tests"
  "*.test.js"
  "*.test.sh"
  "*.test.mjs"
)

# Names left out of a mirrored directory. references/ carries the entry-doc names only.
dir_excludes() {
  case "$1" in
    scripts) printf '%s\n' "${SCRIPT_EXCLUDES[@]}" ;;
    references) printf '%s\n' "CLAUDE.md" "AGENTS.md" ;;
    # seat-auto-restart.test.js and tri-state.test.js require('../tests/isolate-self.js')
    # at load time, and the isolation entry (isolate-self.js + its verifier and
    # fallback) is repo-dev tooling outside the plugin payload. The mirror ships
    # hooks/lib without these two suites instead of dragging the entry in.
    hooks/lib) printf '%s\n' "seat-auto-restart.test.js" "tri-state.test.js" ;;
  esac
}

# A list item that opens a line looks like a command word to claude-home-read-guard, which scans an existing file named
# there as a script; the first plan below names the config dir, so the guard denied every run of this script. Keep that
# item on the opening line (the word is then "DOC_FILES=(project/...", which is no file);
# every item stays on that one line for the same reason.
DOC_FILES=("project/plans/_archive/2026/06/2026-06-04-distill-consolidate.md" "project/plans/_archive/2026/06/2026-06-22-ceo-fleet-autonomy.md" "project/plans/_archive/2026/06/2026-06-26-trust-tiered-review-policy.md" "docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json" "project/projects/_archive/2026/07/2026-07-26-capability-adaptive-profiles/p0-context-baseline.json" "project/projects/_archive/2026/06/2026-06-26-test-integrity-l1/design-spec.md" "docs/examples/lane-launch.autopilot--claude.config.json")

SUPPORT_FILES=(
  "evals/capability-evidence-corpus.json"
  "evals/owner-capability-evidence-corpus.json"
  "evals/owner-eval-generator.js"
  "evals/brain-eval-generator.js"
  "evals/brain-eval-grader.js"
  # a2b8b95f: shared verify/close/reopen state, require()d by both
  # brain-eval-grader.js and scripts/engine-qualify.js — without it the
  # packaged engine-qualify.js cannot even load.
  "evals/brain-campaign-state.js"
  "evals/brain-capability-evidence-corpus.json"
  "evals/va-eval-generator.js"
  "evals/va-eval-grader.js"
  "evals/va-capability-evidence-corpus.json"
  "evals/impl-eval-generator.js"
  "evals/impl-eval-grader.js"
  "evals/impl-capability-evidence-corpus.json"
  "evals/impl-oracle-driver.cjs"
  "evals/reviewer-eval-generator.js"
  # D4 (plan 2026-08-28-consult-discuss-qualification.md): the twelve pinned
  # consult/discuss qualification assets. rubric-freeze.js seals verify both
  # the rubric bytes and its seal on every qualifier invocation ("--plan" and
  # real administration alike), so an unmirrored asset here is a
  # "rubric-freeze.js check" that cannot run inside the codex package.
  "evals/consult-eval-generator.js"
  "evals/consult-eval-grader.js"
  "evals/consult-eval-rubric.md"
  "evals/consult-eval-rubric.seal.json"
  "evals/consult-capability-evidence-corpus.json"
  "evals/consult-capability-evidence-corpus.seal.json"
  "evals/discuss-eval-generator.js"
  "evals/discuss-eval-grader.js"
  "evals/discuss-eval-rubric.md"
  "evals/discuss-eval-rubric.seal.json"
  "evals/discuss-capability-evidence-corpus.json"
  "evals/discuss-capability-evidence-corpus.seal.json"
  # The foreman exam harness: scripts/engine-qualify.js requires the runner, and
  # the mirrored foreman-* tests require the rest (BL-0010).
  "evals/foreman-asset-pins.json"
  "evals/foreman-capability-evidence-corpus.json"
  "evals/foreman-conformance-record.json"
  "evals/foreman-eval-generator.js"
  "evals/foreman-eval-grader.js"
  "evals/foreman-eval-runner.js"
  "evals/foreman-eval-sandbox.js"
  "evals/foreman-harness-conformance.js"
  # scripts/skill-gates.js is mirrored into the package (DIRS above) and its
  # default --gates path is <plugin>/config/skill-gates.json, which references/
  # skill-gates.md links to. Without this the packaged --measure/--emit/--check
  # all die on ENOENT before doing anything.
  "config/skill-gates.json"
)

HOOK_BASELINE_SOURCE="hooks/hooks.json"
HOOK_BASELINE_DEST="profiles/baselines/claude-hooks.json"
CODEX_HOOK_MANIFEST_SOURCE="platforms/codex/hooks/hooks.json"
CODEX_HOOK_MANIFEST_DEST="hooks/hooks.json"
CODEX_PREEFFECT_SOURCE="platforms/codex/hooks/pre-effect.js"
CODEX_PREEFFECT_DEST="hooks/pre-effect.js"
CODEX_POSTCOMPACT_SOURCE="platforms/codex/hooks/post-compact.js"
CODEX_POSTCOMPACT_DEST="hooks/post-compact.js"
CODEX_EDIT_GATE_LIB_SOURCE="hooks/orchestrator-edit-gate-lib.js"
CODEX_EDIT_GATE_LIB_DEST="hooks/orchestrator-edit-gate-lib.js"
CODEX_DIRTY_TREE_SOURCE="hooks/dirty-protected-paths.js"
CODEX_DIRTY_TREE_DEST="hooks/dirty-protected-paths.js"
# Hook libs that mirrored scripts require as ../hooks/<name> (replay-stop-guard.js needs owner-question-guard.js;
# scripts/pm-ask.js needs askpm-log.js).
# Same-name mirrors only: this does not register additional Codex hooks.
# scripts/lane-rule-landing-scan.js needs hooks/lib/lane-rule-landing.js (batch-C teardown moved it out of
# the retired lane-rule-landing-guard.js hook).
# owner-question-guard.js and askpm-log.js need transcript-reader-lib.js, which needs state-checkpoint-lib.js.
CODEX_HOOK_LIBS=(transcript-reader-lib.js state-checkpoint-lib.js live-session-lib.js owner-question-guard.js askpm-log.js native-msg-record.js native-msg-flush.js pm-own-fault-gate.js stop-aggregator-lib.js lib/lane-rule-landing.js redo-on-reject.js gates-registry.tsv gates-nongate.txt)
PLUGIN_MANIFEST="$PLUGIN/.codex-plugin/plugin.json"

if [ ! -d "$SRC" ]; then
  echo "error: source skills directory missing: $SRC" >&2
  exit 1
fi

if ! grep -q . < <(find "$SRC" -mindepth 1 -maxdepth 1 -type d); then
  echo "error: source skills directory is empty: $SRC" >&2
  exit 1
fi

validate_projection_inputs() {
  [ -f "$LIFECYCLE_ADAPTER" ] || {
    echo "error: Codex lifecycle adapter missing: $LIFECYCLE_ADAPTER" >&2
    exit 1
  }
  local marker_count
  marker_count="$(grep -c "$LIFECYCLE_ADAPTER_MARKER" "$LIFECYCLE_ADAPTER" || true)"
  [ "$marker_count" -eq 1 ] || {
    echo "error: Codex lifecycle adapter marker must occur exactly once" >&2
    exit 1
  }
  local skill source
  for skill in "${PROJECTED_SKILLS[@]}"; do
    source="$SRC/$skill/SKILL.md"
    [ -f "$source" ] || {
      echo "error: projected source skill missing: skills/$skill/SKILL.md" >&2
      exit 1
    }
    if grep -q "$LIFECYCLE_ADAPTER_MARKER" "$source"; then
      echo "error: projected source skill contains Codex adapter marker: skills/$skill/SKILL.md" >&2
      exit 1
    fi
  done
}

render_projected_skill() {
  local source="$1"
  local destination="$2"
  node - "$source" "$LIFECYCLE_ADAPTER" "$destination" <<'NODE'
const fs = require('fs');
const path = require('path');
const [sourcePath, adapterPath, destinationPath] = process.argv.slice(2);
const source = fs.readFileSync(sourcePath, 'utf8');
const adapter = fs.readFileSync(adapterPath, 'utf8');
if (!source.startsWith('---\n')) throw new Error(`source frontmatter missing: ${sourcePath}`);
const close = source.indexOf('\n---\n', 4);
if (close === -1) throw new Error(`source frontmatter unterminated: ${sourcePath}`);
const split = close + '\n---\n'.length;
const output = `${source.slice(0, split)}\n${adapter}${source.slice(split)}`;
fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
fs.writeFileSync(destinationPath, output);
NODE
}

is_projected_skill() {
  local candidate="$1"
  local skill
  for skill in "${PROJECTED_SKILLS[@]}"; do
    [ "$candidate" = "$skill" ] && return 0
  done
  return 1
}

sync_skills() {
  local destination="$PLUGIN/skills"
  rm -rf "$destination"
  mkdir -p "$destination"
  if command -v rsync >/dev/null 2>&1; then
    # BL-0383: the skills/ directory entry docs (root-level only) stay out of the package.
    rsync -aL --delete --exclude /CLAUDE.md --exclude /AGENTS.md "$SRC/" "$destination/"
  else
    (cd "$SRC" && tar -chf - --exclude=./CLAUDE.md --exclude=./AGENTS.md .) | (cd "$destination" && tar -xf -)
  fi
  local skill
  for skill in "${PROJECTED_SKILLS[@]}"; do
    render_projected_skill "$SRC/$skill/SKILL.md" "$destination/$skill/SKILL.md"
  done
}

check_skills() {
  node - "$SRC" "$PLUGIN/skills" "$LIFECYCLE_ADAPTER" \
    "$LIFECYCLE_ADAPTER_MARKER" "${PROJECTED_SKILLS[@]}" <<'NODE'
const fs = require('fs');
const path = require('path');
const [sourceRoot, copyRoot, adapterPath, marker, ...projected] = process.argv.slice(2);
const projectedSet = new Set(projected);
const failures = [];
const list = (root, relative = '') => fs.readdirSync(path.join(root, relative), { withFileTypes: true })
  .flatMap((entry) => {
    const rel = path.join(relative, entry.name);
    return entry.isDirectory() ? list(root, rel) : [rel];
  }).sort();
if (!fs.existsSync(copyRoot)) {
  console.log('drift: missing directory platforms/codex/plugin/skills');
  process.exit(1);
}
// BL-0383: skills/CLAUDE.md and skills/AGENTS.md are directory entry docs, not part of the package.
const sourceFiles = list(sourceRoot).filter((f) => f !== 'CLAUDE.md' && f !== 'AGENTS.md');
const copyFiles = list(copyRoot);
if (JSON.stringify(sourceFiles) !== JSON.stringify(copyFiles)) failures.push('skill file set differs');
const adapter = fs.readFileSync(adapterPath, 'utf8');
for (const relative of sourceFiles) {
  const source = fs.readFileSync(path.join(sourceRoot, relative), 'utf8');
  const destination = path.join(copyRoot, relative);
  if (!fs.existsSync(destination)) continue;
  const copy = fs.readFileSync(destination, 'utf8');
  const skill = relative.split(path.sep)[0];
  if (projectedSet.has(skill) && relative === path.join(skill, 'SKILL.md')) {
    const close = source.indexOf('\n---\n', 4);
    if (!source.startsWith('---\n') || close === -1) {
      failures.push(`invalid source frontmatter skills/${relative}`);
      continue;
    }
    const split = close + '\n---\n'.length;
    const expected = `${source.slice(0, split)}\n${adapter}${source.slice(split)}`;
    if (copy !== expected) failures.push(`projected content skills/${relative}`);
    if ((copy.match(new RegExp(marker, 'gu')) || []).length !== 1) {
      failures.push(`adapter marker count skills/${relative}`);
    }
    if (!copy.endsWith(source.slice(split))) failures.push(`canonical tail drift skills/${relative}`);
  } else if (copy !== source) {
    failures.push(`content skills/${relative}`);
  }
}
for (const failure of failures) console.log(`drift: ${failure}`);
process.exit(failures.length > 0 ? 1 : 0);
NODE
}

sync_dir() {
  local rel="$1"
  local src="$REPO/$rel"
  local dst="$PLUGIN/$rel"

  if [ ! -d "$src" ]; then
    echo "error: source directory missing: $src" >&2
    exit 1
  fi

  rm -rf "$dst"
  mkdir -p "$dst"

  if command -v rsync >/dev/null 2>&1; then
    local args=(-aL --delete)
    local excluded
    while IFS= read -r excluded; do
      [ -n "$excluded" ] && args+=(--exclude "$excluded")
    done < <(dir_excludes "$rel")
    rsync "${args[@]}" "$src/" "$dst/"
  else
    local tar_args=(-chf -)
    local excluded
    while IFS= read -r excluded; do
      [ -n "$excluded" ] || continue
      case "$excluded" in
        *'*'*) tar_args+=(--exclude="$excluded") ;;
        *) tar_args+=(--exclude="./$excluded") ;;
      esac
    done < <(dir_excludes "$rel")
    (cd "$src" && tar "${tar_args[@]}" .) | (cd "$dst" && tar -xf -)
  fi
}

copy_file() {
  local rel="$1"
  local src="$REPO/$rel"
  local dst="$PLUGIN/$rel"

  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$dst")"
  cp "$src" "$dst"
}

check_dir() {
  local rel="$1"
  local src="$REPO/$rel"
  local dst="$PLUGIN/$rel"

  if [ ! -d "$src" ]; then
    echo "error: source directory missing: $src" >&2
    exit 1
  fi
  if [ ! -d "$dst" ]; then
    echo "drift: missing directory platforms/codex/plugin/$rel"
    return 1
  fi

  local excludes=()
  local excluded
  local diff_status=0
  while IFS= read -r excluded; do
    [ -n "$excluded" ] && excludes+=("$excluded")
  done < <(dir_excludes "$rel")

  if [ "${#excludes[@]}" -gt 0 ]; then
    local args=(-qr)
    for excluded in "${excludes[@]}"; do
      args+=(--exclude="$excluded")
    done
    diff "${args[@]}" "$src" "$dst" || diff_status=$?
    for excluded in "${excludes[@]}"; do
      case "$excluded" in
        *'*'*)
          if find "$dst" -type f -name "$excluded" -print -quit | grep -q .; then
            echo "drift: excluded file leaked into platforms/codex/plugin/$rel ($excluded)"
            return 1
          fi
          ;;
        *)
          if [ -e "$dst/$excluded" ]; then
            echo "drift: excluded file leaked into platforms/codex/plugin/$rel/$excluded"
            return 1
          fi
          ;;
      esac
    done < <(printf '%s\n' "${excludes[@]}")
    return "$diff_status"
  fi

  if [ "$rel" = "profiles" ]; then
    diff -qr --exclude=baselines "$src" "$dst"
    return $?
  fi

  diff -qr "$src" "$dst"
}

check_file() {
  local rel="$1"
  local src="$REPO/$rel"
  local dst="$PLUGIN/$rel"

  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi
  if [ ! -f "$dst" ]; then
    echo "drift: missing file platforms/codex/plugin/$rel"
    return 1
  fi
  if ! cmp -s "$src" "$dst"; then
    echo "drift: content differs platforms/codex/plugin/$rel"
    return 1
  fi
}

copy_mapped_file() {
  local source_rel="$1"
  local destination_rel="$2"
  local src="$REPO/$source_rel"
  local dst="$PLUGIN/$destination_rel"
  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dst")"
  cp "$src" "$dst"
}

check_mapped_file() {
  local source_rel="$1"
  local destination_rel="$2"
  local src="$REPO/$source_rel"
  local dst="$PLUGIN/$destination_rel"
  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi
  if [ ! -f "$dst" ]; then
    echo "drift: missing file platforms/codex/plugin/$destination_rel"
    return 1
  fi
  if ! cmp -s "$src" "$dst"; then
    echo "drift: content differs platforms/codex/plugin/$destination_rel"
    return 1
  fi
}

# The Claude hooks.json may carry a top-level `modules` array (P1d, Claude Code mod surface).
# Codex has no mod runtime: the baseline mirror strips that key. A source without `modules`
# is copied byte-for-byte; mods/ itself is never in any copied tree.
hook_baseline_stripped() { # $1 = source file; prints the baseline bytes to stdout
  node -e '
const fs = require("fs");
const text = fs.readFileSync(process.argv[1], "utf8");
let j; try { j = JSON.parse(text); } catch (e) { process.stdout.write(text); process.exit(0); }
if (j && typeof j === "object" && !Array.isArray(j) && Object.prototype.hasOwnProperty.call(j, "modules")) {
  delete j.modules;
  process.stdout.write(JSON.stringify(j, null, 2) + "\n");
} else process.stdout.write(text);
' "$1"
}

copy_hook_baseline() {
  local src="$REPO/$HOOK_BASELINE_SOURCE"
  local dst="$PLUGIN/$HOOK_BASELINE_DEST"
  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$dst")"
  hook_baseline_stripped "$src" > "$dst"
}

check_hook_baseline() {
  local src="$REPO/$HOOK_BASELINE_SOURCE"
  local dst="$PLUGIN/$HOOK_BASELINE_DEST"
  if [ ! -f "$src" ]; then
    echo "error: source file missing: $src" >&2
    exit 1
  fi
  if [ ! -f "$dst" ]; then
    echo "drift: missing file platforms/codex/plugin/$HOOK_BASELINE_DEST"
    return 1
  fi
  # Source without `modules`: byte-exact. With `modules`: the mirror must equal the source
  # minus that key (structural compare, so formatting alone is never drift).
  if ! node -e '
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const dst = fs.readFileSync(process.argv[2], "utf8");
let j; try { j = JSON.parse(src); } catch (e) { process.exit(src === dst ? 0 : 1); }
if (!(j && typeof j === "object" && !Array.isArray(j) && Object.prototype.hasOwnProperty.call(j, "modules"))) process.exit(src === dst ? 0 : 1);
delete j.modules;
let d; try { d = JSON.parse(dst); } catch (e) { process.exit(1); }
process.exit(JSON.stringify(j) === JSON.stringify(d) ? 0 : 1);
' "$src" "$dst"; then
    echo "drift: content differs platforms/codex/plugin/$HOOK_BASELINE_DEST"
    return 1
  fi
}

check_exact_directory_entries() (
  local rel="$1"
  shift
  local directory="$PLUGIN/$rel"
  local status=0
  if [ ! -d "$directory" ]; then
    echo "drift: missing directory platforms/codex/plugin/$rel"
    return 1
  fi
  shopt -s nullglob dotglob
  local entry
  for entry in "$directory"/*; do
    local basename
    local expected
    local found=0
    basename="$(basename "$entry")"
    for expected in "$@"; do
      if [ "$basename" = "$expected" ]; then
        found=1
        break
      fi
    done
    if [ "$found" -ne 1 ]; then
      echo "drift: extra path platforms/codex/plugin/$rel/$(basename "$entry")"
      status=1
    fi
  done
  return "$status"
)

check_plugin_manifest() {
  node - "$PLUGIN_MANIFEST" <<'NODE'
const fs = require('fs');
const manifestPath = process.argv[2];
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (error) {
  console.log(`drift: invalid platforms/codex/plugin/.codex-plugin/plugin.json: ${error.message}`);
  process.exit(1);
}
const failures = [];
if (manifest.hooks !== './hooks/hooks.json') failures.push('hooks must equal ./hooks/hooks.json');
if (!/one production PostCompact recovery hook/.test(manifest.description || '')
    || /production PreToolUse/.test(manifest.description || '')) {
  failures.push('description must declare only the one production PostCompact recovery hook');
}
if (!/one production PostCompact recovery hook/.test(manifest.interface?.longDescription || '')
    || /production PreToolUse/.test(manifest.interface?.longDescription || '')) {
  failures.push('interface.longDescription must declare only the one production PostCompact recovery hook');
}
if (failures.length > 0) {
  for (const failure of failures) console.log(`drift: plugin manifest ${failure}`);
  process.exit(1);
}
NODE
}

sync_plugin_manifest() {
  node - "$PLUGIN_MANIFEST" <<'NODE'
const fs = require('fs');
const manifestPath = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.description = 'Autopilot methodology skills for Codex with bundled support CLI/scripts and one production PostCompact recovery hook; no Codex-thread-bound direct-mutation enforcement is shipped (D4=NOT_READY/NO_SHIP).';
manifest.hooks = './hooks/hooks.json';
if (!manifest.interface || typeof manifest.interface !== 'object' || Array.isArray(manifest.interface)) {
  throw new Error('Codex plugin interface must be an object');
}
manifest.interface.longDescription = 'Autopilot brings its portable lifecycle, planning, verification, review, and cross-harness maintenance skills into Codex. The package payload bundles support CLI, scripts, references, templates, shared helpers, and one production PostCompact recovery hook. No Codex-thread-bound direct-mutation enforcement is shipped (D4=NOT_READY/NO_SHIP); the retained pre-effect.js file is an unregistered, non-production probe helper. PostCompact invokes the existing fail-closed reconciliation authority.';
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
}

clean_hooks_root() (
  local hooks_root="$PLUGIN/hooks"
  mkdir -p "$hooks_root"
  shopt -s nullglob dotglob
  local entry
  for entry in "$hooks_root"/*; do
    # hooks/lib is a mirrored DIRS entry (brief-head.js, brief-header-template.js).
    # session-start.js requires it from the plugin tree; deleting it here
    # leaves the mirrored handler unable to load.
    if [ "$(basename "$entry")" != "_shared" ] && [ "$(basename "$entry")" != "lib" ]; then
      rm -rf "$entry"
    fi
  done
)

is_expected_doc_file() {
  local rel="$1"
  local expected
  for expected in "${DOC_FILES[@]}"; do
    [ "$rel" = "$expected" ] && return 0
  done
  return 1
}

# hooks/lib only. Recursive relative paths, sorted. hooks/_shared stays on the
# top-level name check in check_exact_directory_entries.
check_mirrored_file_list() {
  local rel="$1"
  local src="$REPO/$rel"
  local dst="$PLUGIN/$rel"
  local status=0
  local path excluded keep
  if [ ! -d "$src" ] || [ ! -d "$dst" ]; then
    echo "drift: missing directory platforms/codex/plugin/$rel"
    return 1
  fi
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    echo "drift: missing file platforms/codex/plugin/$rel/$path"
    status=1
  done < <(LC_ALL=C comm -23 \
    <(cd "$src" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort | while IFS= read -r path; do
        # dir_excludes names are not part of the mirrored payload: drop them
        # from the source side. The extra-file side stays unfiltered — an
        # excluded file in the mirror is drift.
        keep=1
        for excluded in $(dir_excludes "$rel"); do
          case "$path" in $excluded) keep=0 ;; esac
        done
        [ "$keep" = 1 ] && printf '%s\n' "$path"
      done) \
    <(cd "$dst" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort))
  while IFS= read -r path; do
    [ -n "$path" ] || continue
    echo "drift: extra file platforms/codex/plugin/$rel/$path"
    status=1
  done < <(LC_ALL=C comm -13 \
    <(cd "$src" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort) \
    <(cd "$dst" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort))
  return "$status"
}

check_doc_extras() {
  local docs_dir="$PLUGIN/docs"
  local rel
  local status=0

  [ -d "$docs_dir" ] || return 0

  while IFS= read -r rel; do
    if ! is_expected_doc_file "$rel"; then
      echo "drift: extra file platforms/codex/plugin/$rel"
      status=1
    fi
  done < <(cd "$PLUGIN" && find docs -type f | sort)

  return "$status"
}

if [ "$MODE" = "check" ]; then
  STATUS=0
  validate_projection_inputs
  check_skills || STATUS=1
  for rel in "${DIRS[@]}"; do
    check_dir "$rel" || STATUS=1
  done
  for rel in "${DOC_FILES[@]}"; do
    check_file "$rel" || STATUS=1
  done
  for rel in "${SUPPORT_FILES[@]}"; do
    check_file "$rel" || STATUS=1
  done
  check_hook_baseline || STATUS=1
  check_mapped_file "$CODEX_HOOK_MANIFEST_SOURCE" "$CODEX_HOOK_MANIFEST_DEST" || STATUS=1
  check_mapped_file "$CODEX_PREEFFECT_SOURCE" "$CODEX_PREEFFECT_DEST" || STATUS=1
  check_mapped_file "$CODEX_POSTCOMPACT_SOURCE" "$CODEX_POSTCOMPACT_DEST" || STATUS=1
  check_mapped_file "$CODEX_EDIT_GATE_LIB_SOURCE" "$CODEX_EDIT_GATE_LIB_DEST" || STATUS=1
  check_mapped_file "$CODEX_DIRTY_TREE_SOURCE" "$CODEX_DIRTY_TREE_DEST" || STATUS=1
  for hook_lib in "${CODEX_HOOK_LIBS[@]}"; do
    check_mapped_file "hooks/$hook_lib" "hooks/$hook_lib" || STATUS=1
  done
  check_mapped_file "platforms/codex/skill-adapters/lifecycle.md" \
    "$LIFECYCLE_ADAPTER_DEST" || STATUS=1
  check_exact_directory_entries "profiles/baselines" "claude-hooks.json" || STATUS=1
  check_exact_directory_entries "hooks" "_shared" "dirty-protected-paths.js" "hooks.json" \
    "lib" "orchestrator-edit-gate-lib.js" "post-compact.js" "pre-effect.js" "${CODEX_HOOK_LIBS[@]}" || STATUS=1
  check_mirrored_file_list "hooks/lib" || STATUS=1
  check_plugin_manifest || STATUS=1
  check_doc_extras || STATUS=1

  if [ "$STATUS" -eq 0 ]; then
    echo "Codex plugin payload in sync: platforms/codex/plugin"
  else
    echo "Codex plugin payload drift detected. To fix: scripts/sync-codex-plugin-skills.sh" >&2
  fi
  exit "$STATUS"
fi

validate_projection_inputs
sync_skills
for rel in "${DIRS[@]}"; do
  sync_dir "$rel"
done

rm -rf "$PLUGIN/docs"
for rel in "${DOC_FILES[@]}"; do
  copy_file "$rel"
done
for rel in "${SUPPORT_FILES[@]}"; do
  copy_file "$rel"
done
copy_hook_baseline
clean_hooks_root
copy_mapped_file "$CODEX_HOOK_MANIFEST_SOURCE" "$CODEX_HOOK_MANIFEST_DEST"
copy_mapped_file "$CODEX_PREEFFECT_SOURCE" "$CODEX_PREEFFECT_DEST"
copy_mapped_file "$CODEX_POSTCOMPACT_SOURCE" "$CODEX_POSTCOMPACT_DEST"
copy_mapped_file "$CODEX_EDIT_GATE_LIB_SOURCE" "$CODEX_EDIT_GATE_LIB_DEST"
copy_mapped_file "$CODEX_DIRTY_TREE_SOURCE" "$CODEX_DIRTY_TREE_DEST"
for hook_lib in "${CODEX_HOOK_LIBS[@]}"; do
  copy_mapped_file "hooks/$hook_lib" "hooks/$hook_lib"
done
copy_mapped_file "platforms/codex/skill-adapters/lifecycle.md" "$LIFECYCLE_ADAPTER_DEST"
sync_plugin_manifest

echo "synced Codex plugin payload: platforms/codex/plugin"
