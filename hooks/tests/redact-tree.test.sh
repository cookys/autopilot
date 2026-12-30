#!/usr/bin/env bash
# redact-tree.test.sh — scripts/redact-tree.js, with a negative control.
# Personal-looking literals are assembled at run time, so this file itself carries none.
. "$(dirname "$0")/lib.sh"

REDACT="$REPO_ROOT/scripts/redact-tree.js"
MIRROR="$REPO_ROOT/platforms/codex/plugin/scripts/redact-tree.js"
HOMEDIR="/ho""me"
PERSONAL="$HOMEDIR/someone/proj"
HOSTS_FILE="$TEST_TMP/hosts.json"
printf '{"strong":["testhost-a"],"contextual":[]}\n' > "$HOSTS_FILE"
export AUTOPILOT_LEAK_GUARD_HOSTS="$HOSTS_FILE"
export LEAK_GUARD_TEST_TREE_EXEMPT="$TEST_TMP/tree-exempt.json"
printf '[]\n' > "$LEAK_GUARD_TEST_TREE_EXEMPT"

export GIT_AUTHOR_NAME=rt GIT_AUTHOR_EMAIL=rt@example.com GIT_COMMITTER_NAME=rt GIT_COMMITTER_EMAIL=rt@example.com
R="$TEST_TMP/repo"
git init -q "$R"
git -C "$R" config core.hooksPath /dev/null
git -C "$R" config commit.gpgsign false

cmp -s "$REDACT" "$MIRROR"
assert_eq "$?" "0" "codex mirror is byte-identical"

mkdir -p "$R/evidence/run1" "$R/_archive/old" "$R/src"
printf 'ran in %s\n' "$PERSONAL" > "$R/evidence/run1/out.md"
printf 'legacy %s\n' "$PERSONAL" > "$R/_archive/old/note.md"
printf 'clean\n' > "$R/src/ok.txt"
printf 'a\0b\n' > "$R/src/bin.dat"
printf 'SECRET=%s\n' "$PERSONAL" > "$R/src/app.env"
ln -s ok.txt "$R/src/link.txt"
git -C "$R" add -A
git -C "$R" commit -q -m base
BASE="$(git -C "$R" rev-parse HEAD)"

run_tree() { node "$REDACT" --root "$R" "$@" 2>"$TEST_TMP/err"; }

# dry-run reports the tracked hit and does not write
BEFORE="$(cat "$R/evidence/run1/out.md")"
OUT="$(run_tree)"; assert_eq "$?" "0" "dry-run exits 0"
assert_contains "$OUT" "mode: dry-run" "dry-run names its mode"
assert_contains "$OUT" "files: 3" "dry-run counts evidence, archive and env file"
assert_contains "$OUT" "lines: 2" "dry-run counts content lines only"
assert_contains "$OUT" "home_path: 2" "dry-run counts the category"
assert_contains "$OUT" "env_file: 1" "dry-run counts env_file"
assert_contains "$OUT" "written: 0" "dry-run writes nothing"
assert_not_contains "$OUT" "$PERSONAL" "dry-run does not print the original value"
assert_not_contains "$OUT" "someone" "dry-run does not print the user fragment"
assert_eq "$(cat "$R/evidence/run1/out.md")" "$BEFORE" "dry-run leaves bytes unchanged"
assert_eq "$(git -C "$R" rev-parse HEAD)" "$BASE" "dry-run does not move HEAD"

# --write redacts content, leaves env and binary, keeps history
OUT="$(run_tree --write)"; assert_eq "$?" "0" "write exits 0"
assert_contains "$OUT" "mode: write" "write names its mode"
assert_contains "$OUT" "written: 2" "write rewrites the two content files"
assert_not_contains "$OUT" "$PERSONAL" "write does not print the original value"
assert_contains "$(cat "$R/evidence/run1/out.md")" '$HOME/proj' "evidence file was redacted"
assert_contains "$(cat "$R/_archive/old/note.md")" '$HOME/proj' "archive file was redacted"
assert_contains "$(cat "$R/src/app.env")" "$PERSONAL" "env_file is reported and not rewritten"
assert_eq "$(git -C "$R" rev-parse HEAD)" "$BASE" "write does not move HEAD"
assert_contains "$(git -C "$R" show "HEAD:evidence/run1/out.md")" "$PERSONAL" "HEAD blob is unchanged"

# second write is a no-op; a rescan of the redacted files is 0 content hits
OUT="$(run_tree --write)"; assert_eq "$?" "0" "second write exits 0"
assert_contains "$OUT" "written: 0" "second write changes nothing"
assert_contains "$OUT" "lines: 0" "rescan has no content lines"
assert_contains "$OUT" "home_path: 0" "rescan has no home_path hits"
assert_contains "$OUT" "env_file: 1" "env_file stays reported"
ENV_BYTES="$(cat "$R/src/app.env")"
OUT="$(run_tree)"; assert_eq "$?" "0" "dry-run after write exits 0"
assert_contains "$OUT" "lines: 0" "dry-run after write has no content lines"
assert_contains "$OUT" "written: 0" "dry-run after write writes nothing"
assert_eq "$(cat "$R/src/app.env")" "$ENV_BYTES" "later dry-run still leaves the env file"

# frozen pack: pinned sha is listed and not rewritten
printf 'keep %s\n' "$PERSONAL" > "$R/src/frozen.txt"
git -C "$R" add src/frozen.txt
SHA="$(sha256sum "$R/src/frozen.txt" | awk '{print $1}')"
printf '[{"path":"src/frozen.txt","sha256":"%s"}]\n' "$SHA" > "$LEAK_GUARD_TEST_TREE_EXEMPT"
FROZEN="$(cat "$R/src/frozen.txt")"
OUT="$(run_tree --write)"; assert_eq "$?" "0" "exempt write exits 0"
assert_contains "$OUT" "src/frozen.txt" "report lists the exempt path"
assert_contains "$OUT" "written: 0" "exempt file is not written"
assert_eq "$(cat "$R/src/frozen.txt")" "$FROZEN" "exempt bytes stay"
assert_not_contains "$OUT" "$PERSONAL" "exempt report does not print the value"

# a registered frozen path stays untouched even when its bytes no longer match the pinned hash
printf 'drift %s\n' "$PERSONAL" > "$R/src/frozen.txt"
DRIFTED="$(cat "$R/src/frozen.txt")"
OUT="$(run_tree --write)"; assert_eq "$?" "0" "modified frozen path write exits 0"
assert_contains "$OUT" "src/frozen.txt" "modified frozen path is still listed as exempt"
assert_eq "$(cat "$R/src/frozen.txt")" "$DRIFTED" "modified frozen bytes stay"

# BL-0597: protected trees are never rewritten; code files get shell-safe placeholders
EMAIL_ADDR="j""doe@fast""mail.fm"
mkdir -p "$R/.hippo" "$R/project/backlog" "$R/tests/known-bad" "$R/tests/corpus" "$R/hooks"
printf 'contact %s now\n' "$EMAIL_ADDR" > "$R/.hippo/record.md"
printf 'contact %s now\n' "$EMAIL_ADDR" > "$R/project/backlog/BACKLOG.md"
printf 'contact %s now\n' "$EMAIL_ADDR" > "$R/tests/known-bad/fixture.txt"
printf 'contact %s now\n' "$EMAIL_ADDR" > "$R/tests/corpus/fixture.txt"
printf 'const addr = "%s";\n' "$EMAIL_ADDR" > "$R/hooks/a.test.sh"
git -C "$R" add -A
git -C "$R" commit -q -m bl0597-fixture
OUT="$(run_tree --write)"; assert_eq "$?" "0" "BL-0597 write exits 0"
assert_contains "$(cat "$R/.hippo/record.md")" "$EMAIL_ADDR" ".hippo is not rewritten"
assert_contains "$(cat "$R/project/backlog/BACKLOG.md")" "$EMAIL_ADDR" "project/backlog is not rewritten"
assert_contains "$(cat "$R/tests/known-bad/fixture.txt")" "$EMAIL_ADDR" "known-bad is not rewritten"
assert_contains "$(cat "$R/tests/corpus/fixture.txt")" "$EMAIL_ADDR" "corpus is not rewritten"
assert_contains "$(cat "$R/hooks/a.test.sh")" "__REDACTED_email__" "code file gets a shell-safe placeholder"
assert_not_contains "$(cat "$R/hooks/a.test.sh")" "$EMAIL_ADDR" "code file address is redacted"
assert_not_contains "$(cat "$R/hooks/a.test.sh")" "<email>" "code file has no angle-bracket placeholder"

# mirror entrypoint agrees on the same tree
OUT="$(run_tree)"; assert_eq "$?" "0" "primary dry-run for mirror compare exits 0"
MOUT="$(node "$MIRROR" --root "$R" 2>"$TEST_TMP/merr")"
assert_eq "$?" "0" "mirror dry-run exits 0"
assert_eq "$MOUT" "$OUT" "mirror report matches"

finalize_test
