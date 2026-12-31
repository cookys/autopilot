#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT

mkdir -p "$fixture/docs" "$fixture/scripts"
printf '%s\n' '# Fixture' '' 'Run `scripts/exists.py`.' >"$fixture/docs/README.md"
printf '%s\n' '#!/usr/bin/env python3' >"$fixture/scripts/exists.py"

(
  cd "$fixture"
  node "$script_dir/doc-drift-gate.js" docs >/dev/null
)

# An explicit repository root must also work when invoked outside that repo.
node "$script_dir/doc-drift-gate.js" "$fixture/docs" --repo-root "$fixture" >/dev/null

# --- nested-worktree skip: a broken scripts/... ref inside a nested git worktree
# (e.g. a live .claude/worktrees/agent-* background-agent checkout) must NOT flag
# the gate red — its docs resolve against a different repo root.
mkdir -p "$fixture/.claude/worktrees/agent-fake/docs" "$fixture/.claude/worktrees/agent-fake/scripts"
printf '%s\n' '.' >"$fixture/.claude/worktrees/agent-fake/.git" # linked-worktree gitdir file
printf '%s\n' '# Nested' '' 'Run `scripts/does-not-exist.sh`.' \
  >"$fixture/.claude/worktrees/agent-fake/docs/CHANGELOG.md"

if ! node "$script_dir/doc-drift-gate.js" "$fixture" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — nested worktree broken ref should have been skipped" >&2
  exit 1
fi

# Control: the SAME broken ref placed OUTSIDE the nested worktree (a real doc in the
# scanned repo) must still turn the gate red — the skip must not eat real drift.
mkdir -p "$fixture/docs2"
printf '%s\n' '# Real' '' 'Run `scripts/does-not-exist.sh`.' >"$fixture/docs2/broken.md"

if node "$script_dir/doc-drift-gate.js" "$fixture/docs2" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — real broken ref outside nested dir should still fail the gate" >&2
  exit 1
fi
rm -rf "$fixture/docs2"

# --- general rule (not just the .claude/worktrees fast path): ANY nested dir that
# carries its own .git is skipped, regardless of location.
mkdir -p "$fixture/vendor/subrepo/docs"
printf '%s\n' '.' >"$fixture/vendor/subrepo/.git"
printf '%s\n' '# Vendored' '' 'Run `scripts/does-not-exist.sh`.' \
  >"$fixture/vendor/subrepo/docs/README.md"

if ! node "$script_dir/doc-drift-gate.js" "$fixture/vendor" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — nested git root outside .claude/worktrees should have been skipped" >&2
  exit 1
fi
rm -rf "$fixture/vendor"

# --- byte-frozen fixture exclusion: hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md
# is a digest-pinned byte-copy whose relative links intentionally dangle from its
# fixture location; DEFAULT_EXCLUDES must skip it by path, not just by directory.
mkdir -p "$fixture/hooks/tests/fixtures"
printf '%s\n' '# Frozen fixture' '' 'See [x](../scripts/resolve-review-loop.sh) and [y](../references/blind-dispatch.md).' \
  >"$fixture/hooks/tests/fixtures/pre-consult-discuss-review-loop-config.md"

if ! node "$script_dir/doc-drift-gate.js" "$fixture/hooks" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — byte-frozen review-loop-config fixture should have been excluded" >&2
  exit 1
fi

# Control: a differently-named fixture file with the same dangling-link shape in the
# same directory must still fail the gate — the exclusion must not eat real drift.
printf '%s\n' '# Not frozen' '' 'See [x](../scripts/resolve-review-loop.sh).' \
  >"$fixture/hooks/tests/fixtures/some-other-config.md"

if node "$script_dir/doc-drift-gate.js" "$fixture/hooks" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — real broken ref in a sibling fixture should still fail the gate" >&2
  exit 1
fi
rm -rf "$fixture/hooks"

# --- findings-batch cell fixtures: docs under evals/skill-onoff/fbatch/cc name the fixture's own stub scripts
# (resolved inside the eval cell repo), so DEFAULT_EXCLUDES skips that tree by path; the same doc anywhere else still fails.
mkdir -p "$fixture/evals/skill-onoff/fbatch/cc/stubs/scripts" "$fixture/evals/skill-onoff/other"
printf '%s\n' '# Batch tooling' '' 'Run `scripts/merge-lane.sh A`.' >"$fixture/evals/skill-onoff/fbatch/cc/stubs/scripts/README.md"
if ! node "$script_dir/doc-drift-gate.js" "$fixture/evals/skill-onoff/fbatch" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — findings-batch cell fixture docs should have been excluded" >&2
  exit 1
fi
mkdir -p "$fixture/evals/skill-onoff/fbatch/cc-v2/stubs/scripts"
printf '%s\n' '# Batch tooling' '' 'Run `scripts/merge-lane.sh A`.' >"$fixture/evals/skill-onoff/fbatch/cc-v2/stubs/scripts/README.md"
if ! node "$script_dir/doc-drift-gate.js" "$fixture/evals/skill-onoff/fbatch/cc-v2" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — findings-batch-v2 cell fixture docs should have been excluded" >&2
  exit 1
fi
mkdir -p "$fixture/evals/skill-onoff/fbatch/cc-v3/stubs/scripts"
printf '%s\n' '# Batch tooling' '' 'Run `scripts/merge-lane.sh A`.' >"$fixture/evals/skill-onoff/fbatch/cc-v3/stubs/scripts/README.md"
if ! node "$script_dir/doc-drift-gate.js" "$fixture/evals/skill-onoff/fbatch/cc-v3" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — findings-batch-v3 cell fixture docs should have been excluded" >&2
  exit 1
fi
printf '%s\n' '# Not a cell fixture' '' 'Run `scripts/merge-lane.sh A`.' >"$fixture/evals/skill-onoff/other/README.md"
if node "$script_dir/doc-drift-gate.js" "$fixture/evals/skill-onoff/other" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — the same missing script ref outside the cell fixtures must still fail the gate" >&2
  exit 1
fi
rm -rf "$fixture/evals"

# --- doc-relative script-ref resolution: a subproject doc (e.g. viewer/README.md)
# that references `scripts/x` meaning ITS OWN scripts/ subdir (not the repo root's)
# must resolve against the doc's own directory, not just --repo-root.
mkdir -p "$fixture/viewer/scripts"
printf '%s\n' '#!/usr/bin/env node' >"$fixture/viewer/scripts/test-thing.mjs"
printf '%s\n' '# Viewer' '' 'Run `scripts/test-thing.mjs`.' >"$fixture/viewer/README.md"

if ! node "$script_dir/doc-drift-gate.js" "$fixture/viewer" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — doc-relative scripts/ ref under the doc's own subdir should resolve" >&2
  exit 1
fi

# Control: the same doc referencing a script that exists NEITHER under its own
# directory NOR under --repo-root must still fail the gate.
printf '%s\n' '# Viewer' '' 'Run `scripts/does-not-exist-anywhere.mjs`.' >"$fixture/viewer/README.md"

if node "$script_dir/doc-drift-gate.js" "$fixture/viewer" --repo-root "$fixture" >/dev/null; then
  echo "test-doc-drift-gate: FAIL — a script missing from both doc-relative and repo-root should still fail" >&2
  exit 1
fi
rm -rf "$fixture/viewer"

# --- subdirectory cwd: the default repository root resolves to the git top-level, not
# the cwd, so repo-relative scripts/... refs resolve from the repo root when run inside
# a subdirectory; failures name that resolved root.
gitrepo="$fixture/gitrepo"
mkdir -p "$gitrepo/scripts" "$gitrepo/docs/sub"
git init -q "$gitrepo"
gitrepo_top="$(git -C "$gitrepo" rev-parse --show-toplevel)"
printf '%s\n' '#!/usr/bin/env python3' >"$gitrepo/scripts/exists.py"
printf '%s\n' '# Sub' '' 'Run `scripts/exists.py`.' >"$gitrepo/docs/sub/README.md"

if ! (cd "$gitrepo/docs/sub" && node "$script_dir/doc-drift-gate.js" . >/dev/null); then
  echo "test-doc-drift-gate: FAIL — subdirectory run should resolve the default repo root to the git top-level" >&2
  exit 1
fi

# A failing run from the same subdirectory names the resolved git top-level root.
printf '%s\n' '# Broken' '' 'Run `scripts/missing-script.py`.' >"$gitrepo/docs/sub/broken.md"
fail_rc=0
fail_out="$(cd "$gitrepo/docs/sub" && node "$script_dir/doc-drift-gate.js" . 2>&1)" || fail_rc=$?
if [ "$fail_rc" -eq 0 ]; then
  echo "test-doc-drift-gate: FAIL — broken script ref from a subdirectory should fail the gate" >&2
  exit 1
fi
if ! printf '%s\n' "$fail_out" | grep -Fq "repository root: $gitrepo_top ("; then
  echo "test-doc-drift-gate: FAIL — failure message should name the resolved repo root $gitrepo_top" >&2
  exit 1
fi
rm -f "$gitrepo/docs/sub/broken.md"

# Error messages from a subdirectory also name the resolved git top-level root.
root_rc=0
root_err="$(cd "$gitrepo/docs/sub" && node "$script_dir/doc-drift-gate.js" no-such-root 2>&1)" || root_rc=$?
if [ "$root_rc" -eq 0 ]; then
  echo "test-doc-drift-gate: FAIL — a missing scan root should exit non-zero" >&2
  exit 1
fi
if ! printf '%s\n' "$root_err" | grep -Fq "repository root: $gitrepo_top"; then
  echo "test-doc-drift-gate: FAIL — root error message should name the resolved repo root $gitrepo_top" >&2
  exit 1
fi

printf '%s\n' 'test-doc-drift-gate: PASS'
