# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# check-js-syntax.test.sh — contract for scripts/check-js-syntax.js.
#
# Covers: green on the real (clean) tracked tree; a PLANTED NEGATIVE reproducing the
# ACTUAL v2.34.41 failure mode (a block comment containing the comment-close sequence
# inside it, early-terminating the comment); valid ESM and valid CJS fixtures both pass
# (module-type handling does not false-fail); the stale-exclusion fail-closed path (the
# shipped EXCLUDED_PREFIXES is empty, so this exercises the mechanism on a scratch copy).
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/check-js-syntax.js"

# ─────────────────────────────────────────────────────────────────────────────
# 1. Gate is green on the real repo as it stands.
# ─────────────────────────────────────────────────────────────────────────────
OUT=$(node "$SCRIPT" 2>&1); RC=$?
assert_exit_code "$RC" "0" "check-js-syntax exits 0 on the real tracked tree"
assert_contains "$OUT" "parse cleanly" "success line reports a clean parse"
assert_contains "$OUT" "✓ check-js-syntax:" "success line is prefixed per house style"

# ─────────────────────────────────────────────────────────────────────────────
# Scratch git repo: check-js-syntax.js enumerates via `git ls-files`, so every
# fixture needs a real git-tracked (add, no need to commit) file in its own repo.
# ─────────────────────────────────────────────────────────────────────────────
SCRATCH="$TEST_TMP/scratch"
mkdir -p "$SCRATCH/scripts"
cp "$SCRIPT" "$SCRATCH/scripts/check-js-syntax.js"
(
  cd "$SCRATCH"
  git init -q
  git config user.email t@t; git config user.name t
) >/dev/null 2>&1

run_scratch() { ( cd "$SCRATCH" && node scripts/check-js-syntax.js ); }

# ─────────────────────────────────────────────────────────────────────────────
# 2. PLANTED NEGATIVE — reproduce the ACTUAL v2.34.41 failure mode: a doc comment
#    that mentions the comment-close sequence (built here from two literal chars so
#    this file's OWN block comment above cannot be tripped by writing it inline)
#    early-terminates the block comment, leaving the rest of the header as bad code.
# ─────────────────────────────────────────────────────────────────────────────
CLOSE='*/'
{
  echo "'use strict';"
  echo ""
  echo "/**"
  echo " * Describes something with an example ${CLOSE} embedded right here by accident."
  echo " * The rest of this doc comment is now dangling as bad code below the early close."
  echo " */"
  echo "function broken() { return 1; }"
  echo ""
  echo "module.exports = { broken };"
} > "$SCRATCH/dispatch-plan-review.js"
( cd "$SCRATCH" && git add dispatch-plan-review.js scripts/check-js-syntax.js ) >/dev/null 2>&1

OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "1" "planted */-in-comment negative exits 1"
assert_contains "$OUT" "dispatch-plan-review.js" "failing file is named"
assert_contains "$OUT" "SyntaxError" "Node's actual SyntaxError message is surfaced"

# committing a broken .js into the REAL tracked tree is never done — this fixture
# lives only in the scratch repo under TEST_TMP, cleaned up by lib.sh's EXIT trap.
( cd "$SCRATCH" && git rm -q --cached dispatch-plan-review.js && rm -f dispatch-plan-review.js ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 3. A valid ESM fixture and a valid CJS fixture both pass — module-type handling
#    does not false-fail either direction. check-js-syntax.js delegates entirely to
#    `node --check`, which itself resolves module type from the nearest tracked
#    package.json (falling back to Node's own syntax-detection when absent).
# ─────────────────────────────────────────────────────────────────────────────
mkdir -p "$SCRATCH/esm-pkg"
cat > "$SCRATCH/esm-pkg/package.json" <<'JSON'
{"type":"module"}
JSON
cat > "$SCRATCH/esm-pkg/valid.js" <<'EOF'
export const x = 1;
export function add(a, b) { return a + b; }
EOF

mkdir -p "$SCRATCH/cjs-pkg"
cat > "$SCRATCH/cjs-pkg/package.json" <<'JSON'
{"type":"commonjs"}
JSON
cat > "$SCRATCH/cjs-pkg/valid.js" <<'EOF'
'use strict';
function add(a, b) { return a + b; }
module.exports = { add };
EOF

( cd "$SCRATCH" && git add esm-pkg/package.json esm-pkg/valid.js cjs-pkg/package.json cjs-pkg/valid.js ) >/dev/null 2>&1

OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "0" "valid ESM + valid CJS fixtures both pass (no false-fail)"
assert_contains "$OUT" "parse cleanly" "clean-pass message shown with mixed module types present"

( cd "$SCRATCH" && git rm -q --cached esm-pkg/valid.js esm-pkg/package.json cjs-pkg/valid.js cjs-pkg/package.json
  rm -rf esm-pkg cjs-pkg ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 3b. A tracked file deleted in the working tree but NOT staged is skipped, not
#     reported: `node --check` on a missing file is MODULE_NOT_FOUND noise, not a
#     syntax error (a hook-deleting lane on a read-only index must go green).
#     The file is staged first so `git ls-files` still lists it, then removed
#     from disk without staging the deletion.
# ─────────────────────────────────────────────────────────────────────────────
echo "'use strict';
module.exports = { goneSoon: 1 };" > "$SCRATCH/deleted-unstaged.js"
( cd "$SCRATCH" && git add deleted-unstaged.js ) >/dev/null 2>&1
rm -f "$SCRATCH/deleted-unstaged.js"

OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "0" "unstaged working-tree deletion is skipped (no false red)"
assert_neq "$(printf '%s' "$OUT" | grep -c 'deleted-unstaged.js')" "1" "skipped file is not named in the output"

# ─────────────────────────────────────────────────────────────────────────────
# 4. Stale exclusion → fail-closed exit 2. The shipped EXCLUDED_PREFIXES is empty
#    (the full tracked-JS sweep is clean), so this exercises the mechanism on a
#    patched scratch copy of the script rather than the production exclusion list.
# ─────────────────────────────────────────────────────────────────────────────
STALE_SCRIPT="$TEST_TMP/check-js-syntax.stale.js"
sed 's/^const EXCLUDED_PREFIXES = \[\];$/const EXCLUDED_PREFIXES = ["no-such-path-in-this-repo\/"];/' \
  "$SCRIPT" > "$STALE_SCRIPT"
assert_neq "$(cat "$STALE_SCRIPT")" "$(cat "$SCRIPT")" "sed actually patched the scratch copy (sanity)"
node --check "$STALE_SCRIPT" >/dev/null 2>&1
assert_exit_code "$?" "0" "patched scratch copy is itself valid JS"

cp "$STALE_SCRIPT" "$SCRATCH/scripts/check-js-syntax.js"
( cd "$SCRATCH" && git add scripts/check-js-syntax.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "2" "a stale exclusion prefix (matches nothing) fails closed with exit 2"
assert_contains "$OUT" "no-such-path-in-this-repo/" "stale-exclusion message names the offending prefix"
assert_contains "$OUT" "stale exclusion" "stale-exclusion message says why it refused to run"

# restore the real (unpatched) script into the scratch repo for cleanliness
cp "$SCRIPT" "$SCRATCH/scripts/check-js-syntax.js"
( cd "$SCRATCH" && git add scripts/check-js-syntax.js ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 5. A body that closes a naive function wrapper early (`}); (function(){`) must
#    still fail: the in-process parse compiles a real CommonJS function body, not
#    a text wrapper around vm.Script.
# ─────────────────────────────────────────────────────────────────────────────
printf '}); (function(){\n' > "$SCRATCH/wrapper-escape.js"
( cd "$SCRATCH" && git add wrapper-escape.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "1" "wrapper-escape bad file exits 1"
assert_contains "$OUT" "wrapper-escape.js" "wrapper-escape bad file is named"
( cd "$SCRATCH" && git rm -q --cached wrapper-escape.js && rm -f wrapper-escape.js ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 6. A .js with no package.json may legally be ESM (Node syntax detection):
#    `import` and top-level `await` both pass. The in-process CommonJS parse fails
#    and delegates to `node --check`, which accepts them.
# ─────────────────────────────────────────────────────────────────────────────
printf 'import fs from "fs";\nexport const hasFs = !!fs;\n' > "$SCRATCH/no-pkg-import.js"
printf 'const value = await Promise.resolve(1);\nmodule.exports = { value };\n' > "$SCRATCH/no-pkg-await.js"
( cd "$SCRATCH" && git add no-pkg-import.js no-pkg-await.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "0" "no-package.json .js with import or top-level await passes"
assert_contains "$OUT" "parse cleanly" "no-package.json ESM fixtures report clean parse"
( cd "$SCRATCH" && git rm -q --cached no-pkg-import.js no-pkg-await.js && rm -f no-pkg-import.js no-pkg-await.js ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 7. Explicit "type":"commonjs" forbids ESM syntax: a .js with `import` fails and
#    is reported with Node's real error.
# ─────────────────────────────────────────────────────────────────────────────
mkdir -p "$SCRATCH/cjs-import-pkg"
printf '{"type":"commonjs"}\n' > "$SCRATCH/cjs-import-pkg/package.json"
printf 'import fs from "fs";\nmodule.exports = { fs };\n' > "$SCRATCH/cjs-import-pkg/bad.js"
( cd "$SCRATCH" && git add cjs-import-pkg/package.json cjs-import-pkg/bad.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "1" "commonjs .js with import exits 1"
assert_contains "$OUT" "cjs-import-pkg/bad.js" "commonjs .js with import is named"
( cd "$SCRATCH" && git rm -q --cached cjs-import-pkg/package.json cjs-import-pkg/bad.js && rm -rf cjs-import-pkg ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 7b. package.json that parses to a non-plain-object (null, array, number,
#     string, boolean) is not a valid package type: the result must match
#     `node --check` (which rejects the invalid package config).
# ─────────────────────────────────────────────────────────────────────────────
mkdir -p "$SCRATCH/null-pkg"
printf 'null\n' > "$SCRATCH/null-pkg/package.json"
printf "'use strict';\nmodule.exports = { ok: 1 };\n" > "$SCRATCH/null-pkg/valid.js"
( cd "$SCRATCH" && git add null-pkg ) >/dev/null 2>&1
node --check "$SCRATCH/null-pkg/valid.js" >/dev/null 2>&1; NODE_RC=$?
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "$NODE_RC" "package.json null matches node --check exit code"
if [ "$NODE_RC" = "0" ]; then
  assert_contains "$OUT" "parse cleanly" "package.json null reports a clean parse"
else
  assert_contains "$OUT" "null-pkg/valid.js" "package.json null failure names the file"
fi
assert_not_contains "$OUT" "TypeError" "package.json null does not surface a TypeError"
( cd "$SCRATCH" && git rm -q --cached -r null-pkg && rm -rf null-pkg ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 8. Shebang files: a valid `#!` file passes; the same shape with a later syntax
#    error exits 1 with the original line number (shebang strip keeps the newline).
# ─────────────────────────────────────────────────────────────────────────────
cat > "$SCRATCH/shebang-ok.js" <<'EOF'
#!/usr/bin/env node
'use strict';
const ok = 1;
module.exports = { ok };
EOF
( cd "$SCRATCH" && git add shebang-ok.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "0" "valid shebang file passes"
assert_contains "$OUT" "parse cleanly" "valid shebang file reports clean parse"
( cd "$SCRATCH" && git rm -q --cached shebang-ok.js && rm -f shebang-ok.js ) >/dev/null 2>&1

cat > "$SCRATCH/shebang-bad.js" <<'EOF'
#!/usr/bin/env node
'use strict';
const ok = 1;
const bad = ;
EOF
( cd "$SCRATCH" && git add shebang-bad.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "1" "shebang file with later syntax error exits 1"
assert_contains "$OUT" "shebang-bad.js" "bad shebang file is named"
assert_contains "$OUT" "shebang-bad.js:4" "bad shebang file reports the original line number"
( cd "$SCRATCH" && git rm -q --cached shebang-bad.js && rm -f shebang-bad.js ) >/dev/null 2>&1

# 8b. A shebang closed by a bare CR (or other JS line terminator) keeps the rest of
#     the file: `#!/usr/bin/env node\rconst bad = ;` must still exit 1.
printf '#!/usr/bin/env node\rconst bad = ;' > "$SCRATCH/shebang-cr-bad.js"
( cd "$SCRATCH" && git add shebang-cr-bad.js ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "1" "shebang with CR line ending followed by bad code exits 1"
assert_contains "$OUT" "shebang-cr-bad.js" "shebang CR bad file is named"
( cd "$SCRATCH" && git rm -q --cached shebang-cr-bad.js && rm -f shebang-cr-bad.js ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 9. 20 normal CommonJS files under normal PATH/env need zero separate processes:
#    the success line's trailing count is 0 while still saying `parse cleanly`.
# ─────────────────────────────────────────────────────────────────────────────
mkdir -p "$SCRATCH/twenty-cjs"
for i in $(seq 1 20); do
  printf "'use strict';\nmodule.exports = { n: %s };\n" "$i" > "$SCRATCH/twenty-cjs/cjs-$i.js"
done
( cd "$SCRATCH" && git add twenty-cjs ) >/dev/null 2>&1
OUT=$(run_scratch 2>&1); RC=$?
assert_exit_code "$RC" "0" "20 normal CommonJS files pass"
assert_contains "$OUT" "parse cleanly" "20 CommonJS files success line keeps parse cleanly"
assert_contains "$OUT" "（0 個另開行程）" "20 CommonJS files report zero spawned processes"
( cd "$SCRATCH" && git rm -q --cached -r twenty-cjs && rm -rf twenty-cjs ) >/dev/null 2>&1

# ─────────────────────────────────────────────────────────────────────────────
# 10. Nearest-package.json lookup walks past the repo root to the filesystem
#     root like Node: a parent directory of the repo with {"type":"module"}
#     makes a repo .js with top-level `return 1;` fail (it would parse as a
#     CommonJS function body if the walk stopped at the repo root).
# ─────────────────────────────────────────────────────────────────────────────
mkdir -p "$TEST_TMP/modparent/repo/scripts"
printf '{"type":"module"}\n' > "$TEST_TMP/modparent/package.json"
cp "$SCRIPT" "$TEST_TMP/modparent/repo/scripts/check-js-syntax.cjs"
printf 'return 1;\n' > "$TEST_TMP/modparent/repo/escaping.js"
(
  cd "$TEST_TMP/modparent/repo"
  git init -q
  git config user.email t@t; git config user.name t
  git add escaping.js
) >/dev/null 2>&1
OUT=$( cd "$TEST_TMP/modparent/repo" && node scripts/check-js-syntax.cjs 2>&1 ); RC=$?
assert_exit_code "$RC" "1" "parent-of-repo type:module makes top-level return fail"
assert_contains "$OUT" "escaping.js" "parent-of-repo module fixture names the bad file"
rm -rf "$TEST_TMP/modparent"

finalize_test
