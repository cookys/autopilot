#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
sandbox="$(mktemp -d "$root/.dispatch-ticket-test.XXXXXX")"
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/home" TMPDIR="$sandbox/tmp"
export XDG_RUNTIME_DIR="$sandbox/xdg"
mkdir -p "$HOME" "$TMPDIR" "$XDG_RUNTIME_DIR"
export AUTOPILOT_FLEET_BIN="$sandbox/fleet" DISPATCH_TICKET_TICKET_RUN="$sandbox/runner" DISPATCH_TICKET_RESOLVE_DISPATCH="$sandbox/resolver"
cat > "$AUTOPILOT_FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
cat "$HOME/ticket.json"
STUB
cat > "$DISPATCH_TICKET_RESOLVE_DISPATCH" <<'STUB'
#!/usr/bin/env bash
# The seat row carries runner/model/endpoint: dispatch-ticket passes all three through
# (--impl-runner/--impl-model/--impl-endpoint); the engine-seat-args case below asserts it.
printf '%s\n' '{"runner":"local","model":"test-seat","endpoint":"test_ep"}'
STUB
cat > "$DISPATCH_TICKET_TICKET_RUN" <<'STUB'
#!/usr/bin/env bash
# Record EVERY call's arguments so the real-launch case can tell the precheck's --dry-run
# call apart from the detached launch, and read the launch's --branch value.
printf '%s\n' "$*" >> "$HOME/runner-args.log"
touch "$HOME/started"
STUB
chmod +x "$AUTOPILOT_FLEET_BIN" "$DISPATCH_TICKET_TICKET_RUN"
id=01M9RGEMT45SDZMXAA0STQQ20C
brief="$HOME/.autopilot/state/dispatch-ticket/$id.md.dry"
printf '%s\n' '{"title":"A goal","done_when":{"items":["first","second"]}}' > "$HOME/ticket.json"
out="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run)"
[[ "$out" == *"$brief"* && "$out" == *'would run:'* ]]
[[ ! -e "$HOME/started" ]]
grep -Fx -- '- first' "$brief"
grep -Fx -- '- second' "$brief"
grep -Fx 'Engine: test-seat' "$brief"
! grep -Fx -- '- missing' "$brief"
# The REAL fleet task show shape: done_when is the counts object {total, checked} — never
# item text — and the item texts live in the done_when_items array (each item's .text).
# Before the fix, done_when won via `o.done_when ?? o.done_when_items` and the counts object
# yielded zero items: a ticket that HAD done_when items was bounced to the foreman.
printf '%s\n' '{"title":"A goal","done_when":{"total":2,"checked":0},"done_when_items":[{"text":"first","seeded_default":true},{"text":"second"}]}' > "$HOME/ticket.json"
timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run > /dev/null
grep -Fx -- '- first' "$brief"
grep -Fx -- '- second' "$brief"
# Negative control (revert to `o.done_when ?? o.done_when_items` → this goes RED): the
# counts object alone carries no text, so the foreman path must stay the verdict — a
# ticket whose done_when field is only {total,checked} with no done_when_items is NOT
# complete (needs_spec=true, role=foreman).
printf '%s\n' '{"title":"A goal","done_when":{"total":2,"checked":0}}' > "$HOME/ticket.json"
out_nodwi="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run)"
[[ "$out_nodwi" == *'needs_spec=true'* && "$out_nodwi" == *'role=foreman'* ]]
printf '%s\n' '{"title":"A goal","done_when":["array item"]}' > "$HOME/ticket.json"
timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run > /dev/null
grep -Fx -- '- array item' "$brief"
! grep -Fx -- '- first' "$brief"
# Missing done_when → the foreman path: role=foreman on the output line, the foreman
# brief header, and the foreman branch. (A needs_spec ticket is never bounced.)
id2=01M9RGEMT45SDZMXAA0STQQ21C
brief2="$HOME/.autopilot/state/dispatch-ticket/$id2.md.dry"
printf '%s\n' '{"title":"A goal","done_when":[]}' > "$HOME/ticket.json"
out2="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id2" --dry-run)"
[[ "$out2" == *'role=foreman'* && "$out2" == *'needs_spec=true'* ]]
grep -Fx 'Role: foreman' "$brief2"
grep -Fx '## 先補齊驗收條件寫回單上，再交本機實作' "$brief2"
[[ "$out2" == *"--branch foreman/"* ]]
# nested-items-regression: done_when_items shaped as an object containing an items array
# (done_when absent) is COMPLETE — the previous direct-array-only fallback routed these
# previously complete tickets to the foreman. Both candidate fields go through the same
# array-or-items extraction.
printf '%s\n' '{"title":"A goal","done_when_items":{"items":["nested first","nested second"]}}' > "$HOME/ticket.json"
out_nested="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id" --dry-run)"
[[ "$out_nested" == *'needs_spec=false'* && "$out_nested" == *'role=implementer'* ]]
grep -Fx -- '- nested first' "$brief"
grep -Fx -- '- nested second' "$brief"
! grep -Fx '## 先補齊驗收條件寫回單上，再交本機實作' "$brief"
# A REAL run (no --dry-run) of the done-when-complete shape must launch: the fake runner
# records its arguments ($HOME/runner-args.log) and touches $HOME/started. Clean the job
# file, the dispatch log AND the runner log first (a real run leaves them; a leftover
# terminal state would exercise the finished-run reading instead of the launch).
rm -f "$HOME/.autopilot/state/dispatch-ticket/$id.md" \
      "${AUTOPILOT_DISPATCH_RUNS_DIR:-$TMPDIR}/dispatch-ticket-$id.json" \
      "${AUTOPILOT_DISPATCH_RUNS_DIR:-$TMPDIR}/dispatch-ticket-$id.dispatch.log" \
      "$HOME/runner-args.log"
# Restore the COUNTS-plus-items fixture (the REAL fleet task show shape) before the real
# launch: the foreman case above left ticket.json on a done_when:[] shape.
printf '%s\n' '{"title":"A goal","done_when":{"total":2,"checked":0},"done_when_items":[{"text":"first","seeded_default":true},{"text":"second"}]}' > "$HOME/ticket.json"
out_real="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id")"
# The started marker alone cannot distinguish a foreman launch from an implementer launch:
# assert the ACTUAL launch used the implementer role and the feat branch. The recorded
# arguments carry both the precheck's --dry-run call and the detached launch; the launch is
# the last recorded line, and it must name the implementer role, the feat branch and no
# --dry-run.
[[ "$out_real" == *'"role":"implementer"'* ]]
grep -Fx "Engine: test-seat" "$HOME/.autopilot/state/dispatch-ticket/$id.md"
# The runner's launch is DETACHED: reading runner-args.log immediately can see only the
# precheck's --dry-run call (detached-launch-race). Wait — bounded, at most 10s, polling the
# file, never a fixed sleep — for the SECOND recorded call, confirm it carries no --dry-run,
# and only then assert on it.
launch_line=""
for _wait_i in $(seq 1 100); do
  if [ "$(wc -l < "$HOME/runner-args.log" 2>/dev/null || echo 0)" -ge 2 ]; then
    launch_line="$(tail -1 "$HOME/runner-args.log")"
    break
  fi
  sleep 0.1
done
if [ -z "$launch_line" ]; then
  fail "the detached launch record never landed in $HOME/runner-args.log within 10s"
fi
[[ "$launch_line" != *"--dry-run"* ]]
[[ "$launch_line" == *"--branch feat/"* ]]
[ -e "$HOME/started" ]
# engine-seat-args: the resolver's runner and endpoint ride along with the model — the
# recorded launch argv carries all three. (Before the fix only --impl-model was passed; the
# runner stayed ticket-run's own call and the endpoint was dropped.)
[[ "$launch_line" == *"--impl-runner local"* ]]
[[ "$launch_line" == *"--impl-model test-seat"* ]]
[[ "$launch_line" == *"--impl-endpoint test_ep"* ]]
# Re-dispatch against an isolated repository, including a checked-out empty branch.
repo="$sandbox/repo"
git init -q "$repo"
git -C "$repo" commit -q --allow-empty -m base
git -C "$repo" update-ref refs/remotes/origin/develop HEAD
id_empty=01M9RGEMT45SDZMXAA0STQQ22C
empty_branch=feat/0stqq22c
git -C "$repo" branch "$empty_branch"
mkdir -p "$sandbox/hetero-wt"
git -C "$repo" worktree add -q "$sandbox/hetero-wt/empty" "$empty_branch"
# The dry-run notice now rides on stderr (stdout is the preview payload only): capture both.
preview_err="$sandbox/preview-empty.err"
preview="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_empty" --repo-root "$repo" --dry-run 2>"$preview_err")"
if grep -q -- "empty branch $empty_branch will be removed and reused" "$preview_err"; then
  :
else
  fail "dry-run empty-branch notice missing from stderr: $(cat "$preview_err")"
fi
[ -d "$sandbox/hetero-wt/empty" ]
out_empty="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_empty" --repo-root "$repo" 2>"$sandbox/empty.err")"
# json-pure-stdout (review 01M9Z3G8XSX0VV6T8GFPF8JA4X): in a LIVE run stdout carries only the
# JSON payload — the removal notice and `git branch -D`'s output go to stderr. Two assertions:
# (1) strict parse of stdout — the pre-fix code printed notice + git output first, which fails
# the parse (the red case; substring matching alone masked it); (2) the notice landed on stderr.
if printf '%s' "$out_empty" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{JSON.parse(s)})' 2>/dev/null; then
  :
else
  fail "live-mode stdout on the empty-branch reuse path is not a single JSON object: $out_empty"
fi
if grep -q -- "empty branch $empty_branch will be removed and reused" "$sandbox/empty.err"; then
  :
else
  fail "empty-branch reuse notice missing from stderr: $(cat "$sandbox/empty.err")"
fi
[[ "$out_empty" == *"\"branch\":\"$empty_branch\""* ]]
[ ! -e "$sandbox/hetero-wt/empty" ]
! git -C "$repo" show-ref --verify --quiet "refs/heads/$empty_branch"
# Positive: the clean empty-branch worktree removal wrote a removed record.
if grep -q '"outcome":"removed"' "$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl" 2>/dev/null; then
  :
else
  fail "clean empty-branch removal has no removed record in $XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl"
fi

# A branch with commits is preserved; occupied suffixes are skipped.
id_commits=01M9RGEMT45SDZMXAA0STQQ23C
committed_branch=feat/0stqq23c
git -C "$repo" branch "$committed_branch"
git -C "$repo" worktree add -q "$sandbox/committed" "$committed_branch"
git -C "$sandbox/committed" commit -q --allow-empty -m work
git -C "$repo" branch "$committed_branch-2"
# The dry-run notice rides on stderr here too (stdout is the preview payload only).
preview_err_commits="$sandbox/preview-commits.err"
preview="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_commits" --repo-root "$repo" --dry-run 2>"$preview_err_commits")"
if grep -q -- "branch $committed_branch has commits; using $committed_branch-3" "$preview_err_commits"; then
  :
else
  fail "dry-run suffix notice missing from stderr: $(cat "$preview_err_commits")"
fi
out_commits="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_commits" --repo-root "$repo" 2>"$sandbox/commits.err")"
# json-pure-stdout: same invariant on the suffix path — (1) strict stdout parse (red against
# the pre-fix stdout notice), (2) the "has commits; using" notice rides on stderr.
if printf '%s' "$out_commits" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{JSON.parse(s)})' 2>/dev/null; then
  :
else
  fail "live-mode stdout on the has-commits suffix path is not a single JSON object: $out_commits"
fi
if grep -q -- "branch $committed_branch has commits; using $committed_branch-3" "$sandbox/commits.err"; then
  :
else
  fail "suffix-path notice missing from stderr: $(cat "$sandbox/commits.err")"
fi
[[ "$out_commits" == *"\"branch\":\"$committed_branch-3\""* ]]
git -C "$repo" show-ref --verify --quiet "refs/heads/$committed_branch"

# Leftover files: a worktree with uncommitted changes, an untracked file, or a
# non-build-artifact ignored file is kept, its branch is left alone, and the
# dispatch takes a suffixed branch name (with a skipped audit record).
dirty_repo="$sandbox/dirty-repo"
git init -q "$dirty_repo"
printf 'tracked\n' > "$dirty_repo/tracked.txt"
printf 'local.log\n' > "$dirty_repo/.gitignore"
git -C "$dirty_repo" add tracked.txt .gitignore
git -C "$dirty_repo" -c user.email=t@t -c user.name=t commit -q -m base
git -C "$dirty_repo" update-ref refs/remotes/origin/develop HEAD
removal_log="$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl"
log_has_both() { # <log> <substr1> <substr2>
  [ -f "$1" ] || return 1
  local line
  while IFS= read -r line; do
    case "$line" in
      *"$2"*) case "$line" in *"$3"*) return 0 ;; esac ;;
    esac
  done < "$1"
  return 1
}

# (a) tracked file modified but not committed
id_dirty=01M9RGEMT45SDZMXAA0STQQ30C
dirty_branch=feat/0stqq30c
git -C "$dirty_repo" branch "$dirty_branch"
wt_dirty="$sandbox/hetero-wt/dirty-a"
git -C "$dirty_repo" worktree add -q "$wt_dirty" "$dirty_branch"
printf 'changed\n' >> "$wt_dirty/tracked.txt"
out_dirty="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_dirty" --repo-root "$dirty_repo" 2>"$sandbox/dirty-a.err")"
if grep -Fxq 'changed' "$wt_dirty/tracked.txt"; then :; else fail "(a) dirty: modification was not kept"; fi
if git -C "$dirty_repo" show-ref --verify --quiet "refs/heads/$dirty_branch"; then :; else fail "(a) dirty: old branch was deleted"; fi
if [[ "$out_dirty" == *"\"branch\":\"$dirty_branch-2\""* ]]; then :; else fail "(a) dirty: expected $dirty_branch-2, got $out_dirty"; fi
if log_has_both "$removal_log" "$wt_dirty" "$id_dirty"; then :; else fail "(a) dirty: removal log missing path+ticket"; fi
if grep -F "$wt_dirty" "$removal_log" 2>/dev/null | grep -Fq '"branch":"feat/0stqq30c"'; then :; else fail "(a) dirty: removal log branch is not the left-behind branch feat/0stqq30c"; fi

# (b) only an untracked file
id_untracked=01M9RGEMT45SDZMXAA0STQQ31C
untracked_branch=feat/0stqq31c
git -C "$dirty_repo" branch "$untracked_branch"
wt_untracked="$sandbox/hetero-wt/untracked-b"
git -C "$dirty_repo" worktree add -q "$wt_untracked" "$untracked_branch"
printf 'stray\n' > "$wt_untracked/stray.txt"
out_untracked="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_untracked" --repo-root "$dirty_repo" 2>"$sandbox/untracked-b.err")"
if [ -f "$wt_untracked/stray.txt" ]; then :; else fail "(b) untracked: untracked file was not kept"; fi
if git -C "$dirty_repo" show-ref --verify --quiet "refs/heads/$untracked_branch"; then :; else fail "(b) untracked: old branch was deleted"; fi
if [[ "$out_untracked" == *"\"branch\":\"$untracked_branch-2\""* ]]; then :; else fail "(b) untracked: expected $untracked_branch-2, got $out_untracked"; fi
if log_has_both "$removal_log" "$wt_untracked" "$id_untracked"; then :; else fail "(b) untracked: removal log missing path+ticket"; fi

# (c) only a git-ignored file that is not a build artifact
id_ignored=01M9RGEMT45SDZMXAA0STQQ32C
ignored_branch=feat/0stqq32c
git -C "$dirty_repo" branch "$ignored_branch"
wt_ignored="$sandbox/hetero-wt/ignored-c"
git -C "$dirty_repo" worktree add -q "$wt_ignored" "$ignored_branch"
printf 'ignored\n' > "$wt_ignored/local.log"
out_ignored="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_ignored" --repo-root "$dirty_repo" 2>"$sandbox/ignored-c.err")"
if [ -f "$wt_ignored/local.log" ]; then :; else fail "(c) ignored: ignored file was not kept"; fi
if git -C "$dirty_repo" show-ref --verify --quiet "refs/heads/$ignored_branch"; then :; else fail "(c) ignored: old branch was deleted"; fi
if [[ "$out_ignored" == *"\"branch\":\"$ignored_branch-2\""* ]]; then :; else fail "(c) ignored: expected $ignored_branch-2, got $out_ignored"; fi
if log_has_both "$removal_log" "$wt_ignored" "$id_ignored"; then :; else fail "(c) ignored: removal log missing path+ticket"; fi

# Also assert a skipped record for the kept case above.
if grep -q '"outcome":"skipped"' "$removal_log" 2>/dev/null; then :; else fail "(a-c) kept worktree has no skipped record"; fi
# record-first: the empty-branch removal wrote intent before removed, both with the head.
EMPTY_HEAD="$(git -C "$repo" rev-parse HEAD)"
if node - "$removal_log" "$sandbox/hetero-wt/empty" "$EMPTY_HEAD" <<'NODE'
const fs = require('fs');
const rows = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  .filter((r) => r.path === process.argv[3]);
if (rows.length < 2 || rows[rows.length - 2].outcome !== 'intent' || rows[rows.length - 1].outcome !== 'removed') process.exit(1);
if (rows[rows.length - 2].head !== process.argv[4] || rows[rows.length - 1].head !== process.argv[4]) process.exit(1);
NODE
then :; else fail "record-first: intent must precede removed with the same 40-hex head"; fi

# record-first negative: an unwritable removal-record dir keeps the tree and takes a suffixed branch.
blocked_repo="$sandbox/blocked-repo"
git init -q "$blocked_repo"
git -C "$blocked_repo" commit -q --allow-empty -m base
git -C "$blocked_repo" update-ref refs/remotes/origin/develop HEAD
id_blocked=01M9RGEMT45SDZMXAA0STQQ40C
blocked_branch=feat/0stqq40c
git -C "$blocked_repo" branch "$blocked_branch"
mkdir -p "$sandbox/hetero-wt"
git -C "$blocked_repo" worktree add -q "$sandbox/hetero-wt/blocked" "$blocked_branch"
BLOCKED_XDG="$sandbox/blocked-xdg"; mkdir -p "$BLOCKED_XDG"
printf 'blocker\n' > "$BLOCKED_XDG/autopilot"
export XDG_RUNTIME_DIR="$BLOCKED_XDG"
out_blocked="$(timeout 30 bash "$root/scripts/dispatch-ticket.sh" "$id_blocked" --repo-root "$blocked_repo" 2>"$sandbox/blocked.err")"
export XDG_RUNTIME_DIR="$sandbox/xdg"
[ -d "$sandbox/hetero-wt/blocked" ] || fail "record-first: worktree removed despite unwritable removal record"
git -C "$blocked_repo" show-ref --verify --quiet "refs/heads/$blocked_branch" || fail "record-first: original branch deleted despite unwritable removal record"
[[ "$out_blocked" == *"\"branch\":\"$blocked_branch-2\""* ]] || fail "record-first: expected suffixed branch $blocked_branch-2, got $out_blocked"

finalize_test
