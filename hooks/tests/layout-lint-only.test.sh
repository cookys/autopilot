#!/usr/bin/env bash
# layout-lint --only: only the given paths are judged. A pre-existing
# un-allowlisted root file must not fail a scoped run that does not name it;
# naming it (or a bad top-level dir) must fail. Whole-tree still catches it.
. "$(dirname "$0")/lib.sh"

LINT="${LAYOUT_LINT_UNDER_TEST:-$REPO_ROOT/scripts/layout-lint.js}"
LAYOUT="$REPO_ROOT/scripts/lib/repo-layout.js"

export GIT_AUTHOR_NAME=ll GIT_AUTHOR_EMAIL=ll@example.com GIT_COMMITTER_NAME=ll GIT_COMMITTER_EMAIL=ll@example.com
R="$TEST_TMP/repo"
git init -q "$R"
git -C "$R" config core.hooksPath /dev/null
git -C "$R" config commit.gpgsign false
mkdir -p "$R/src"
echo "# r" > "$R/README.md"
echo "x" > "$R/src/a.js"
# Pre-existing bad root file, committed in base, never named by --only below.
echo "bad" > "$R/preexisting-bad.txt"
git -C "$R" add -A
git -C "$R" commit -q -m base

REG="$TEST_TMP/reg.json"
node -e '
  const { DEFAULT_REGISTRY } = require(process.argv[1]);
  const d = JSON.parse(JSON.stringify(DEFAULT_REGISTRY));
  d.stage = "bootstrap";
  d.paths = {}; d.exceptions = [];
  d.allowlists.top_dirs = ["src"].map((n) => ({ name: n, purpose: "fixture" }));
  d.allowlists.root_files = [{ name: "README.md", purpose: "fixture" }];
  require("fs").writeFileSync(process.argv[2], JSON.stringify(d, null, 2));
' "$LAYOUT" "$REG"

lint() { node "$LINT" --repo-root "$R" --registry "$REG" "$@"; }

# Green: scoped run over a good file ignores the pre-existing bad root file.
lint --only src/a.js >/dev/null 2>&1
assert_eq "$?" "0" "--only good file passes despite pre-existing bad root file"

# Red: naming the bad root file fails.
lint --only preexisting-bad.txt >/dev/null 2>&1
assert_eq "$?" "1" "--only bad root file fails"

# Red: a path under an un-allowlisted top-level directory fails.
lint --only nowhere/x.txt >/dev/null 2>&1
assert_eq "$?" "1" "--only un-allowlisted top dir fails"

# A filename starting with '--' is still a path, not an option: --only takes
# every remaining argument.
lint --only --weird.txt >/dev/null 2>&1
assert_eq "$?" "1" "--only treats a --prefixed name as a path (unallowlisted root fails)"

# Whole-tree still catches the pre-existing bad file.
lint >/dev/null 2>&1
assert_eq "$?" "1" "whole-tree run still flags pre-existing bad root file"

finalize_test
