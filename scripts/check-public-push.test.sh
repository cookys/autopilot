#!/usr/bin/env bash
# scripts/check-public-push.test.sh — Sandboxed tests for scripts/check-public-push.sh.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="${REPO_ROOT}/scripts/check-public-push.sh"

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$REPO_ROOT/scripts/lib/fast-tmp.sh" ] && . "$REPO_ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/check-public-push.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

# Isolated git: no global/system config, no real HOME; fake user t@t.
GITCFG="${TMP_ROOT}/gitconfig"
: > "$GITCFG"
export GIT_CONFIG_GLOBAL="$GITCFG" GIT_CONFIG_SYSTEM="$GITCFG"
export HOME="${TMP_ROOT}/home"
mkdir -p "$HOME"

R="${TMP_ROOT}/repo"
git init -q "$R"
git -C "$R" config user.name t
git -C "$R" config user.email t@t

# --- fake repo: public guard files in origin, private branch with a guard commit ---
mkdir -p "$R/hooks/lib" "$R/platforms/codex/plugin/hooks/lib" "$R/docs"
printf 'public guard hook v1\n' > "$R/hooks/claude-home-read-guard.js"
printf '{"tools":["read"]}\n' > "$R/hooks/lib/seat-tool-allowlist.json"
printf '{"tools":["read"]}\n' > "$R/platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json"
printf '# public readme\n' > "$R/docs/readme.md"
git -C "$R" add -A
git -C "$R" commit -qm base

printf '# public readme v2\n' > "$R/docs/readme.md"
git -C "$R" add -A
git -C "$R" commit -qm pubdoc
git -C "$R" update-ref refs/remotes/origin/develop HEAD   # fake public ref
PUB_SHA="$(git -C "$R" rev-parse origin/develop)"

# fleet-release: guard commit (hook + platforms mirror), then those files reverted
# to the public content, then a private doc commit. The TIP tree is clean; the
# private guard commit lives only in the history.
git -C "$R" switch -qc fleet-release
printf 'private guard hook v2\n' > "$R/hooks/claude-home-read-guard.js"
printf '{"tools":["read","secret-tool"]}\n' > "$R/hooks/lib/seat-tool-allowlist.json"
printf '{"tools":["read","secret-tool"]}\n' > "$R/platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json"
git -C "$R" add -A
git -C "$R" commit -qm private-guard
GUARD_SHA="$(git -C "$R" rev-parse HEAD)"
printf 'public guard hook v1\n' > "$R/hooks/claude-home-read-guard.js"
printf '{"tools":["read"]}\n' > "$R/hooks/lib/seat-tool-allowlist.json"
printf '{"tools":["read"]}\n' > "$R/platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json"
git -C "$R" add -A
git -C "$R" commit -qm revert-guard
printf 'private notes\n' > "$R/docs/private.md"
git -C "$R" add -A
git -C "$R" commit -qm private-doc
PRIV_TIP="$(git -C "$R" rev-parse HEAD)"

# public-side branch: one non-guard doc commit on top of origin/develop
git -C "$R" switch -qc pub2 origin/develop
printf '# public readme v3\n' > "$R/docs/readme.md"
git -C "$R" add -A
git -C "$R" commit -qm pubdoc2
PUB2_SHA="$(git -C "$R" rev-parse HEAD)"

# direct edit: a branch off origin/develop that hand-edits the guard allowlist (+mirror)
git -C "$R" switch -qc direct-guard origin/develop
printf '{"tools":["read","hand-edited"]}\n' > "$R/hooks/lib/seat-tool-allowlist.json"
printf '{"tools":["read","hand-edited"]}\n' > "$R/platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json"
git -C "$R" add -A
git -C "$R" commit -qm direct-guard-edit
DIRECT_SHA="$(git -C "$R" rev-parse HEAD)"

# custom guard: a branch off origin/develop touching a file that is NOT a default guard
git -C "$R" switch -qc custom-guard origin/develop
printf 'private pre-effect\n' > "$R/platforms/codex/plugin/hooks/pre-effect.js"
git -C "$R" add -A
git -C "$R" commit -qm custom-guard-edit
CUSTOM_SHA="$(git -C "$R" rev-parse HEAD)"

# side-branch scenario: a private mainline off the public tip; a side branch off
# it edits a guard file and reverts it before being merged back in. The tip
# tree is clean; default rev-list path simplification omits the whole side
# branch from the public..private history.
git -C "$R" switch -qc fleet2 origin/develop
printf 'private notes 2\n' > "$R/docs/private2.md"
git -C "$R" add -A
git -C "$R" commit -qm fleet2-doc
git -C "$R" switch -qc side-edit
printf 'side guard hook v9\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm side-guard-edit
SIDE_GUARD_SHA="$(git -C "$R" rev-parse HEAD)"
printf 'public guard hook v1\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm side-guard-revert
git -C "$R" switch -q fleet2
git -C "$R" merge -q --no-ff -m merge-side-edit side-edit
SIDE_TIP="$(git -C "$R" rev-parse HEAD)"

# merge-introduced guard change: NEITHER side of the merge touches a guard
# file, but the merge resolution itself carries a private guard-file content —
# its combined diff (vs ALL parents) names the guard file. A later plain
# commit reverts the file, so the tip tree is clean and only the ancestry
# check can catch it.
git -C "$R" switch -qc mi-a origin/develop
printf 'mi-a notes\n' > "$R/docs/mi-a.md"
git -C "$R" add -A
git -C "$R" commit -qm mi-a-doc
git -C "$R" switch -qc mi-b origin/develop
printf 'mi-b notes\n' > "$R/docs/mi-b.md"
git -C "$R" add -A
git -C "$R" commit -qm mi-b-doc
git -C "$R" switch -q mi-a
git -C "$R" merge -q --no-ff --no-commit mi-b
printf 'private guard hook via merge resolution\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm merge-intro-guard
MI_MERGE_SHA="$(git -C "$R" rev-parse HEAD)"
printf 'public guard hook v1\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm merge-intro-revert
MI_TIP="$(git -C "$R" rev-parse HEAD)"

# false-pass shape: same introduction, but the revert happens in a SECOND
# merge — no non-merge commit in the range has a guard-file change in its own
# diff, so the --no-merges ancestry list is empty and the tip tree is clean:
# pre-fix BOTH checks pass (false pass).
git -C "$R" switch -qc fm-a origin/develop
printf 'fm-a notes\n' > "$R/docs/fm-a.md"
git -C "$R" add -A
git -C "$R" commit -qm fm-a-doc
git -C "$R" switch -qc fm-b origin/develop
printf 'fm-b notes\n' > "$R/docs/fm-b.md"
git -C "$R" add -A
git -C "$R" commit -qm fm-b-doc
git -C "$R" switch -q fm-a
git -C "$R" merge -q --no-ff --no-commit fm-b
printf 'private guard hook via merge resolution 2\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm fm-merge-intro
FM_MERGE_SHA="$(git -C "$R" rev-parse HEAD)"
git -C "$R" switch -qc fm-c origin/develop
printf 'fm-c notes\n' > "$R/docs/fm-c.md"
git -C "$R" add -A
git -C "$R" commit -qm fm-c-doc
git -C "$R" switch -q fm-a
git -C "$R" merge -q --no-ff --no-commit fm-c
printf 'public guard hook v1\n' > "$R/hooks/claude-home-read-guard.js"
git -C "$R" add -A
git -C "$R" commit -qm fm-merge-revert
FM_TIP="$(git -C "$R" rev-parse HEAD)"

# clean merge: two doc-only side branches, plain --no-ff merge — the
# resolution touches no guard file (combined diff vs all parents empty);
# the gate must not flag the merge commit (no false block).
git -C "$R" switch -qc cm-a origin/develop
printf 'cm-a notes\n' > "$R/docs/cm-a.md"
git -C "$R" add -A
git -C "$R" commit -qm cm-a-doc
git -C "$R" switch -qc cm-b origin/develop
printf 'cm-b notes\n' > "$R/docs/cm-b.md"
git -C "$R" add -A
git -C "$R" commit -qm cm-b-doc
git -C "$R" switch -q cm-a
git -C "$R" merge -q --no-ff -m clean-merge cm-b
CLEAN_MERGE_SHA="$(git -C "$R" rev-parse HEAD)"

# shallow clone of the same repo (tip commits only): incomplete history.
# file:// is required (--depth is ignored on plain local clones) and
# --no-single-branch keeps every branch's tip resolvable inside the clone.
git -C "$R" branch -f develop "$PUB_SHA"
R2="${TMP_ROOT}/shallow"
git clone -q --depth 1 --no-single-branch "file://$R" "$R2"

# --- runner + assertions ---
RC=0; OUT=""; ERR=""
run_gate() {
  RC=0; OUT=""; ERR=""
  OUT="$("$SCRIPT" "$@" 2>"${TMP_ROOT}/gate.stderr")" || RC=$?
  ERR="$(cat "${TMP_ROOT}/gate.stderr")"
}
fail() { echo "FAIL: $*" >&2; exit 1; }
expect_rc() { [ "$RC" -eq "$1" ] || fail "$2: rc=$RC want $1 | stderr: $ERR"; }
expect_in() { case "$3" in *"$2"*) ;; *) fail "$1: expected to contain '$2' | stderr: $3" ;; esac; }
expect_not_in() { case "$3" in *"$2"*) fail "$1: expected NOT to contain '$2' | stderr: $3" ;; esac; }

# 1. clean push: head is the public tip itself -> exit 0
run_gate --head "$PUB_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 0 "clean public tip"
expect_in "clean stdout" "clear of guard files" "$OUT"

# 2. head carries the private guard commit in its history (tip tree is clean):
#    the ancestry check must fail and name the commit; the diff check passes
run_gate --head "$PRIV_TIP" --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 1 "private guard commit in history"
expect_in "private guard commit: ancestry check named" "FAIL [ancestry]" "$ERR"
expect_in "private guard commit: the commit is named" "$GUARD_SHA" "$ERR"
expect_not_in "private guard commit: diff check must pass" "FAIL [diff]" "$ERR"

# 3. direct hand-edit of a guard file (not from the private branch):
#    the diff check must fail and name both the file and its platforms mirror; ancestry passes
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 1 "direct guard file edit"
expect_in "direct edit: diff check named" "FAIL [diff]" "$ERR"
expect_in "direct edit: the file is named" "  hooks/lib/seat-tool-allowlist.json" "$ERR"
expect_in "direct edit: the platforms mirror is named" "  platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json" "$ERR"
expect_not_in "direct edit: ancestry check must pass" "FAIL [ancestry]" "$ERR"

# 4. unresolvable refs -> exit 2 (never treated as a pass):
#    missing private branch, unresolvable head, unresolvable public ref
run_gate --head "$PUB_SHA" --public-ref origin/develop --private-ref no-such-branch --repo "$R"
expect_rc 2 "missing private branch"
run_gate --head no-such-commit --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 2 "unresolvable head"
run_gate --head "$PUB_SHA" --public-ref no-such-ref --private-ref fleet-release --repo "$R"
expect_rc 2 "unresolvable public ref"

# 5. only non-guard files changed -> exit 0
run_gate --head "$PUB2_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 0 "non-guard change only"

# 6. --path appends a guard glob: a non-default-guard file passes without it and
#    is blocked (diff check) when added
run_gate --head "$CUSTOM_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R"
expect_rc 0 "custom file not a default guard"
run_gate --head "$CUSTOM_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path 'platforms/codex/plugin/hooks/pre-effect.js'
expect_rc 1 "custom file blocked via --path"
expect_in "--path: diff check named" "FAIL [diff]" "$ERR"
expect_in "--path: the file is named" "platforms/codex/plugin/hooks/pre-effect.js" "$ERR"

# 7. run from a subdirectory without --repo: git pathspecs must resolve from the
#    repo root, so both checks still fire (a CWD-relative pathspec matches nothing)
cd "$R/docs"
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release
expect_rc 1 "subdir run: direct guard edit still blocked (diff)"
expect_in "subdir run: diff check named" "FAIL [diff]" "$ERR"
run_gate --head "$PRIV_TIP" --public-ref origin/develop --private-ref fleet-release
expect_rc 1 "subdir run: private guard commit still caught (ancestry)"
expect_in "subdir run: ancestry check named" "FAIL [ancestry]" "$ERR"
cd "$REPO_ROOT"

# 8. side branch that touched and reverted a guard file before its merge into
#    the private mainline: the ancestry check must still see its commits
#    (default path simplification omits the whole side branch; tip tree is clean)
run_gate --head "$SIDE_TIP" --public-ref origin/develop --private-ref fleet2 --repo "$R"
expect_rc 1 "side-branch guard commit in merged history"
expect_in "side-branch: ancestry check named" "FAIL [ancestry]" "$ERR"
expect_in "side-branch: the commit is named" "$SIDE_GUARD_SHA" "$ERR"
expect_not_in "side-branch: diff check must pass (tip tree clean)" "FAIL [diff]" "$ERR"

# 9. shallow clone: incomplete history makes the forbidden set unreliable ->
#    refuse with exit 2 and name the reason (never a pass)
run_gate --head origin/direct-guard --public-ref origin/develop --private-ref origin/fleet-release --repo "$R2"
expect_rc 2 "shallow repo refused"
expect_in "shallow repo: reason on stderr" "shallow" "$ERR"

# 10. --path with an exclusion form must be rejected outright (exit 2): every
#     long/short form can hide a required guard file (each one alone lets the
#     direct hand-edit through the gate)
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path ':(exclude)*'
expect_rc 2 "exclusion long form rejected"
expect_in "exclusion long form: reason on stderr" "exclusion" "$ERR"
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path ':!*'
expect_rc 2 "exclusion short form rejected"
expect_in "exclusion short form: reason on stderr" "exclusion" "$ERR"
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path ':^*'
expect_rc 2 "exclusion caret form rejected"
expect_in "exclusion caret form: reason on stderr" "exclusion" "$ERR"

# 11. --path pathspec magic in forms the old literal match missed: the combined
#     exclusion GROUP form carries no literal ':(exclude)' substring, so it used
#     to slip past the check and be RUN — ':(exclude,top)*…' hides the hand-edited
#     guard file from both checks and the head passes clean (false pass). Any
#     value starting with ':' (a single-magic prefix too) is pathspec magic and
#     is rejected at parse time, never run.
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path ':(exclude,top)*seat-tool-allowlist.json'
expect_rc 2 "combined exclusion group rejected"
expect_in "combined exclusion group: reason on stderr" "exclusion" "$ERR"
run_gate --head "$DIRECT_SHA" --public-ref origin/develop --private-ref fleet-release --repo "$R" \
  --path ':(glob)hooks/lib/seat-tool-allowlist.json'
expect_rc 2 "single-magic prefix rejected"
expect_in "single-magic prefix: reason on stderr" "exclusion" "$ERR"

# 12. merge-introduced guard change: the merge resolution itself carries a
#     private guard-file content (combined diff vs ALL parents non-empty), a
#     later plain commit reverts it, tip tree is clean. The gate must block
#     and the INTRODUCING MERGE COMMIT must be in the forbidden set (the
#     --no-merges list alone cannot name it).
run_gate --head "$MI_TIP" --public-ref origin/develop --private-ref mi-a --repo "$R"
expect_rc 1 "merge-introduced guard change blocked"
expect_in "merge-intro: ancestry check named" "FAIL [ancestry]" "$ERR"
expect_in "merge-intro: the merge commit is named" "$MI_MERGE_SHA" "$ERR"
expect_not_in "merge-intro: diff check must pass (tip tree clean)" "FAIL [diff]" "$ERR"

# 13. clean merge (doc-only sides, plain --no-ff, resolution touches no guard
#     file): the merge's combined diff is empty — the gate must NOT flag it
run_gate --head "$CLEAN_MERGE_SHA" --public-ref origin/develop --private-ref cm-a --repo "$R"
expect_rc 0 "clean merge not blocked"
expect_in "clean merge: ok on stdout" "clear of guard files" "$OUT"

# 14. false-pass shape: guard change introduced in a merge AND reverted in a
#     second merge — no non-merge commit in the range carries a guard-file
#     change in its own diff and the tip tree is clean, so pre-fix BOTH checks
#     passed (false pass). Post-fix the introducing merge is forbidden.
run_gate --head "$FM_TIP" --public-ref origin/develop --private-ref fm-a --repo "$R"
expect_rc 1 "merge-introduced change reverted by a merge still blocked"
expect_in "fm-merge: ancestry check named" "FAIL [ancestry]" "$ERR"
expect_in "fm-merge: the introducing merge is named" "$FM_MERGE_SHA" "$ERR"
expect_not_in "fm-merge: diff check must pass (tip tree clean)" "FAIL [diff]" "$ERR"

echo "PASS: check-public-push.test.sh (14/14)"
