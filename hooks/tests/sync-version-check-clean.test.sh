#!/usr/bin/env bash
# sync-version --check on a clean tree exits 0 and announces "in sync".
. "$(dirname "$0")/lib.sh"

node -e 'const assert = require("node:assert/strict"); assert.equal(require(process.argv[1]).version, require(process.argv[2]).version)' "$REPO_ROOT/plugin.json" "$REPO_ROOT/.claude-plugin/plugin.json"
assert_exit_code "$?" 0 "root plugin version matches canonical version"

out=$(node "$REPO_ROOT/scripts/sync-version.js" --check 2>&1)
ec=$?

assert_exit_code "$ec" 0 "--check on clean state exits 0"
assert_contains "$out" "All mirrors in sync" "success banner present"

finalize_test
