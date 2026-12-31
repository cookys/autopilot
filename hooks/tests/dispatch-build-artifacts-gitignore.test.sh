#!/usr/bin/env bash
# BL-0473: dispatch-hetero build output left in a kept worktree must be ignored.
# scripts/lib/worktree-artifacts.js only removes a candidate directory when git
# reports the whole directory ignored (kept as `not_ignored` otherwise), and an
# unignored build tree also dirties `git status` for the next dispatch. The repo
# .gitignore must therefore carry the cleaner's closed list at any depth:
# target, .target-local, node_modules, __pycache__, .pytest_cache, .next.
# dist/build/coverage/.venv are deliberately NOT on that list (possible
# deliverables / stateful venv) and must stay unignored. Negative control: the
# same temp repo with the four previously-missing entries stripped must report
# those paths as not ignored.
. "$(dirname "$0")/lib.sh"
ROOT="$REPO_ROOT"
T="$TEST_TMP"
ok() { assert_eq 0 0 "$1"; }
bad() { fail "$1"; }
mkrepo() { # name gitignore-file
  git init -q "$T/$1"; cp "$2" "$T/$1/.gitignore"
  for d in crate/target crate/.target-local web/node_modules pkg/__pycache__ proj/.pytest_cache web/.next dist src/targets; do
    mkdir -p "$T/$1/$d"; : > "$T/$1/$d/probe"
  done
}
ignored() { git -C "$T/$1" check-ignore -q "$2"; }
mkrepo with "$ROOT/.gitignore"
for p in crate/target/probe crate/.target-local/probe web/node_modules/probe pkg/__pycache__/probe proj/.pytest_cache/probe web/.next/probe; do
  ignored with "$p" && ok "build output ignored: $p" || bad "build output NOT ignored: $p"
done
ignored with dist/probe && bad "dist/ must stay unignored (possible deliverable)" || ok "dist/ stays unignored"
ignored with src/targets/probe && bad "targets/ must stay unignored (only exact target/ is build output)" || ok "targets/ stays unignored"
grep -v -E '^(target/|\.target-local/|\.pytest_cache/|\.next/)$' "$ROOT/.gitignore" > "$T/gi-no-artifacts"
mkrepo without "$T/gi-no-artifacts"
for p in crate/target/probe crate/.target-local/probe proj/.pytest_cache/probe web/.next/probe; do
  ignored without "$p" && bad "negative control: $p still ignored without the entries" || ok "negative control: $p not ignored without the entries"
done
finalize_test
