#!/usr/bin/env bash
# Test merge classification, withheld closes, and close-gap safety.
# The shared prelude loads lib.sh and creates isolated local Git and fleet fixtures.
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# ---- the fake fleet (state-faithful show; every write allowed and logged) ----------------
cat > "$FAKE_FLEET" <<'EOF'
#!/usr/bin/env bash
# reads always answer — state-faithful: the done_when item carries its evidence ref only after
# an attach really landed in the log, so the writeback's re-read sees what the hub sees.
if [ "$1 $2" = "task show" ]; then
  # obsfin4-1224: FAKE_SHOW_FAIL_AFTER — after N answered shows in THIS run (the counter file
  # the case resets), show FAILS. A merged run reads the ticket three times before the close
  # (attach-receipt, the writeback re-read, the writeback's idempotency pre-read) and once in
  # the close_note dedupe: FAIL_AFTER=3 lets the run's own reads succeed and fails only the
  # close-time readback.
  if [ -n "${FAKE_SHOW_FAIL_AFTER:-}" ]; then
    __shown="$(cat "${FAKE_SHOW_COUNT:-}" 2>/dev/null)"
    __shown=$(( ${__shown:-0} + 1 ))
    printf '%s' "$__shown" > "${FAKE_SHOW_COUNT:-/dev/null}"
    if [ "$__shown" -gt "${FAKE_SHOW_FAIL_AFTER:-0}" ]; then
      printf 'refused: show budget spent\n' >&2
      exit 1
    fi
  fi
  # FAKE_SHOW_WAITING: the ticket already carries a declared release wait (waiting_on.raw
  # names release:<repo>@<sha>) — the writeback's re-read must find it there.
  if [ -n "${FAKE_SHOW_WAITING:-}" ]; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"waiting_on":{"raw":"release:autorepo@0123456789a"},"done_when_items":[{"text":"evidence item","evidence":"aa","evidence_by_assignee":true}]}'
    exit 0
  fi
  # obsfin3-1224: FAKE_SHOW_OWN_EVIDENCE — once this run's own attach landed, the item's
  # evidence IS that commit (the attach line's last arg): the by_run shape the close-gap
  # check withholds on. The default evidence aa is another round's ref: the item closes.
  SHOW_EVIDENCE="aa"
  if [ "${FAKE_SHOW_OWN_EVIDENCE:-0}" = 1 ]; then
    SHOW_EVIDENCE="$(grep '^task done-when .* attach 1 ' "$FAKE_FLEET_LOG" 2>/dev/null | head -1 | awk '{print $NF}')"
  fi
  # FAKE_COMMENTS_FILE: `task show` answers with the comments ACTUALLY POSTED (one record per
  # ---comment--- block) — what the writeback's idempotency pre-read and the close-gap dedupe
  # re-read before posting.
  FAKE_SHOW_EVIDENCE="$SHOW_EVIDENCE" FAKE_NO_ITEMS="${FAKE_NO_ITEMS:-0}" FAKE_ITEMS_FILE="${FAKE_ITEMS_FILE:-}" node -e '
    const fs = require("fs");
    let comments = [];
    if (process.env.FAKE_COMMENTS_FILE) {
      let raw = "";
      try { raw = fs.readFileSync(process.env.FAKE_COMMENTS_FILE, "utf8"); } catch { /* none yet */ }
      comments = raw.split("\n---comment---\n").map((t) => t.replace(/\n$/, "")).filter((t) => t.trim()).map((text) => ({ text }));
    }
    const ev = process.env.FAKE_SHOW_EVIDENCE || "";
    let items;
    if (process.env.FAKE_NO_ITEMS === "1") items = [];
    else if (process.env.FAKE_ITEMS_FILE) {
      // obsfin4-1224: a custom item list — every item carries the OWN-attach evidence ref,
      // so the writeback marks each one by_run (the close-gap shape).
      items = JSON.parse(fs.readFileSync(process.env.FAKE_ITEMS_FILE, "utf8")).map((it) => ({ ...it, evidence: ev, evidence_by_assignee: true }));
    }
    else items = ev === "" ? [{ text: "evidence item" }]
      : [{ text: "evidence item", evidence: ev, evidence_by_assignee: true }];
    process.stdout.write(JSON.stringify({ task_id: "01M9GB2AN9A20M8P01Z64NRXK9", state: "open", revision: "rev-ticketrun", comments, done_when_items: items }));
  '
  exit 0
fi
# obsfin3-1224: the close-gap check reads `tasks --all --json` — a READ, always answered.
# Default: only this ticket, no sub-tasks. FAKE_TASKS_FILE serves a custom list (sub-task
# rows: task_id/state/parent_task_id); FAKE_TASKS_FAIL fails the command; FAKE_TASKS_BADJSON
# answers unparseable stdout; a list without this task's id models the self-less answer.
# stderr carries a warning on every answer — only stdout may be parsed.
if [ "$1" = "tasks" ]; then
  printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
  printf 'warning: fake fleet tasks noise\n' >&2
  if [ -n "${FAKE_TASKS_FAIL:-}" ]; then exit 1; fi
  if [ -n "${FAKE_TASKS_BADJSON:-}" ]; then printf '%s\n' 'not json at all'; exit 0; fi
  if [ -n "${FAKE_TASKS_FILE:-}" ]; then cat "$FAKE_TASKS_FILE"; exit 0; fi
  printf '%s\n' '[{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","parent_task_id":null,"parent_id":null}]'
  exit 0
fi
# WAIT_REFUSE: the release-wait write (`task progress ... waiting`) is refused — the hub
# takes the stage line but never the wait, so the wait is NOT written (obswait-1224).
if [ -n "${WAIT_REFUSE:-}" ] && [ "$1 $2" = "task progress" ]; then
  printf 'refused: busy (hub overloaded, the wait write never landed)\n' >&2
  exit 1
fi
# obstest-1224 T2 pattern: record the posted comment body so `task show` can read it back —
# only DELIVERED comments (this sits after every refusal branch above, before the log line).
if [ -n "${FAKE_COMMENTS_FILE:-}" ] && [ "$1 $2" = "task comment" ]; then
  printf '%s\n---comment---\n' "$4" >> "$FAKE_COMMENTS_FILE"
fi
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
exit 0
EOF
chmod +x "$FAKE_FLEET"

# ---- the implementer fake: commits exactly the files the case lists ----------------------
IMPL_FILES_HETERO="$TEST_TMP/fake-hetero-impl-files.sh"
cat > "$IMPL_FILES_HETERO" <<'EOF'
#!/usr/bin/env bash
# The prelude fake's `committed` mode, but the committed files come from
# $TICKET_RUN_FAKE_MODE_DIR/impl-files (one "path|content" row per line), so a case
# controls whether the merge carries test/docs files or a product file.
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
cd "$TICKET_RUN_REPO" || exit 1
git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
while IFS= read -r row; do
  [ -n "$row" ] || continue
  p="${row%%|*}"
  c="${row#*|}"
  mkdir -p "$(dirname "$p")"
  printf '%s\n' "$c" > "$p"
  git add "$p"
done < "$TICKET_RUN_FAKE_MODE_DIR/impl-files"
git commit -qm "impl: $TICKET_RUN_FLEET"
SHA="$(git rev-parse HEAD)"
printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
exit 0
EOF
chmod +x "$IMPL_FILES_HETERO"
# Every case below implements through impl-files; the prelude's own fake stays untouched.
FAKE_HETERO="$IMPL_FILES_HETERO"

# ---- helpers ------------------------------------------------------------------------------
CASE_STATE=""   # per-case sandbox state dir (holds the seat's outbox)
case_env() { # <case> — a fresh state dir + seat for one case
  CASE_STATE="$TEST_TMP/state-$1"
  mkdir -p "$CASE_STATE"
  export AUTOPILOT_STATE_DIR="$CASE_STATE"
  export FLEET_SEAT="seat-$1"
}
impl_files() { # <path|content>... — what the fake implementer commits on the branch
  printf '%s\n' "$@" > "$MODE_DIR/impl-files"
}
state_field() { # <out file> <key> — one top-level field of the result JSON
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const v = j[process.argv[2]];
    process.stdout.write(v == null ? "" : (typeof v === "string" ? v : JSON.stringify(v)));
  ' "$1" "$2"
}
outbox_field() { # <out file> <node expr over the outbox object> — one field of the result's outbox
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const fn = eval("(" + process.argv[2] + ")");
    process.stdout.write(String(fn(j.outbox || {})));
  ' "$1" "$2"
}
wb_field() { # <out file> <node expr over the writeback record> — one field of the result's writeback
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const fn = eval("(" + process.argv[2] + ")");
    process.stdout.write(String(fn(j.writeback || {})));
  ' "$1" "$2"
}
log_index() { # <needle> — 1-based first delivered line containing <needle>, 0 when absent
  local i=0 line
  while IFS= read -r line; do
    i=$((i + 1))
    case "$line" in *"$1"*) printf '%s' "$i"; return 0 ;; esac
  done < "$FAKE_FLEET_LOG"
  printf '0'
}
merged_fixture() { # <name> — a repo whose run merges (review ships, suites pass)
  make_repo "$1"
  # make_repo's feat/ticket already carries b.txt (a product file); drop it so the merge
  # carries ONLY the case's impl-files and the classification decides on those alone.
  git -C "$WORK" checkout -q feat/ticket
  git -C "$WORK" reset -q --hard develop
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'ship\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
}

# ---- 1. testonly: a pure test-file merge parks no wait and the ticket IS closed -----------
case_env testonly
merged_fixture testonly
impl_files 'hooks/tests/new-feature.test.sh|echo ok'
STATE="$TEST_TMP/state-testonly.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "testonly: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "testonly: terminal merged"
assert_eq "0" "$(log_index "task progress")" "testonly: no release wait parked"
assert_neq "0" "$(log_index "stage:merged")" "testonly: merged stage line is recorded"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "testonly: the ticket was closed at merge (task result done in the fleet record)"
# obsfin3-1224: the item's ref (aa) is ANOTHER round's evidence — the close-gap check finds
# nothing missing and the auto-close fires; the record carries no close_gap.
assert_eq "" "$(state_field "$STATE" close_gap)" "testonly: no close_gap — an independent evidence ref closes the ticket"

# Exercise the exact embedded classifier in isolation: earlier ticket-run Git calls cannot
# operate under an unrelated GIT_DIR. The mutant proves the inherited environment breaks it.
EMPTY_REPO="$TEST_TMP/foreign.git"
git init -q --bare "$EMPTY_REPO"
MERGE="$(git -C "$WORK" rev-parse develop)"
HEAD_SHA_TEST="$(git -C "$WORK" rev-parse "${MERGE}^2")"
CLASSIFIER="$TEST_TMP/close-classifier.js"
awk '/Classify only this run/{seen=1; next} seen && /const \{ spawnSync \}/{copy=1} copy {print} copy && /process.exit\(result.status/{exit}' "$SCRIPT" > "$CLASSIFIER"
GIT_DIR="$EMPTY_REPO" GIT_WORK_TREE="$TEST_TMP" GIT_INDEX_FILE="$TEST_TMP/foreign-index" node -e "$(cat "$CLASSIFIER")" "$REPO_ROOT/scripts/lib/stage-event.js" "$WORK" "$MERGE" "$HEAD_SHA_TEST" "$FLEET_ID"
assert_eq "0" "$?" "foreign git environment: test-only merge classifies as closable"
# A probe checks what the classifier process receives, independently of its own Git cleanup.
cat > "$TEST_TMP/env-probe.js" <<'EOF'
exports.mergedWaitSkipReason = () => process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE ? '' : 'no_product_files';
EOF
GIT_DIR="$EMPTY_REPO" GIT_WORK_TREE="$TEST_TMP" GIT_INDEX_FILE="$TEST_TMP/foreign-index" node -e "$(cat "$CLASSIFIER")" "$TEST_TMP/env-probe.js" "$WORK" "$MERGE" "$HEAD_SHA_TEST" "$FLEET_ID"
assert_eq "0" "$?" "foreign git environment: classifier receives clean environment"
sed '/delete env.GIT_DIR;/d' "$CLASSIFIER" > "$TEST_TMP/close-classifier-mutant.js"
GIT_DIR="$EMPTY_REPO" node -e "$(cat "$TEST_TMP/close-classifier-mutant.js")" "$TEST_TMP/env-probe.js" "$WORK" "$MERGE" "$HEAD_SHA_TEST" "$FLEET_ID"
assert_neq "0" "$?" "foreign git environment negative control: inherited GIT_DIR fails classification"

# ---- 2. docsonly: a pure docs merge behaves the same ---------------------------------------
case_env docsonly
merged_fixture docsonly
impl_files 'docs/dev/new-feature.md|feature notes'
STATE="$TEST_TMP/state-docsonly.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "docsonly: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "docsonly: terminal merged"
assert_eq "0" "$(log_index "task progress")" "docsonly: no release wait parked"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "docsonly: the ticket was closed at merge"

# ---- 3. product: a test file plus ONE product file withholds the close ----------------------
case_env product
merged_fixture product
impl_files 'hooks/tests/kept.test.sh|echo ok' 'prod.txt|product change'
STATE="$TEST_TMP/state-product.json"
# The shared helper defaults to --no-push; exercise real push to the local bare fixture.
RUN_TICKET_ORIGINAL="$(declare -f run_ticket)"
eval "${RUN_TICKET_ORIGINAL/--no-push /}"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
eval "$RUN_TICKET_ORIGINAL"
assert_eq "0" "$TICKET_RC" "product: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "product: terminal merged"
assert_eq "0" "$(log_index "--waiting-on release:")" "product: no release wait written"
assert_neq "0" "$(log_index "[land]")" "product: land comment written"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "product: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "product: the close is withheld"
# Classification returns before the close-gap judgment: no tasks probe or close_note.
assert_eq "0" "$(log_index "tasks --all")" "product: classification never calls fleet tasks"
assert_eq "0" "$(log_index "已合併，還差：")" "product: classification leaves no close_note comment"

# ---- 4. gate_error: fail the actual close classifier's git diff -----------------------------
REAL_GIT="$(command -v git)"
GATE_BIN="$TEST_TMP/gate-bin"
mkdir -p "$GATE_BIN"
cat > "$GATE_BIN/git" <<'EOF'
#!/usr/bin/env bash
case " $* " in
  *" diff --raw --no-abbrev "*) printf '%s\n' invoked >> "$GATE_HITS"; exit 1 ;;
esac
exec "$REAL_GIT" "$@"
EOF
chmod +x "$GATE_BIN/git"
export REAL_GIT GATE_HITS="$TEST_TMP/gate-hits"
case_env gateerror
merged_fixture gateerror
impl_files 'hooks/tests/still-tested.test.sh|echo ok'
STATE="$TEST_TMP/state-gateerror.json"
FAKE_FLEET_MODE=allow PATH="$GATE_BIN:$PATH" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gate-error: merged run exits 0"
assert_neq "0" "$(wc -l < "$GATE_HITS")" "gate-error: classifier diff was intercepted"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gate-error: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gate-error: close withheld"

# Product changes never send task result done, even when close kind is requested.
case_env productclose
merged_fixture productclose
impl_files 'prod.txt|product change'
STATE="$TEST_TMP/state-productclose.json"
RUN_TICKET_ORIGINAL="$(declare -f run_ticket)"
eval "${RUN_TICKET_ORIGINAL/--no-push /}"
FAKE_FLEET_MODE=allow TICKET_RUN_LAND_KIND=close TICKET_RUN_LAND_HOSTS=none TICKET_RUN_LAND_NEXT=done run_ticket "$WORK" "$STATE"
eval "$RUN_TICKET_ORIGINAL"
assert_eq "0" "$TICKET_RC" "product-close: merged run exits 0"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "product-close: no task result done"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "product-close: close withheld"

# ---- 8. existing_wait: ONLY the writeback re-read finds a wait already on the ticket --------
# This run parked nothing (a pure test merge skips the wait) but the ticket already carries a
# declared release wait from an earlier pass (FAKE_SHOW_WAITING): the close stays withheld
# with the ORIGINAL sentence — release-handin really does have a wait to act on.
case_env existingwait
merged_fixture existingwait
impl_files 'hooks/tests/existingwait.test.sh|echo ok'
STATE="$TEST_TMP/state-existingwait.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_WAITING=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "existing-wait: merged run exits 0"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "existing-wait: nothing closed the ticket"
assert_eq "release_wait" "$(outbox_field "$STATE" "o => o.close")" "existing-wait: the close is withheld (release_wait)"
assert_eq "合併了，但單要等上線讀回，留給 release-handin 讀回後交件" "$(outbox_field "$STATE" "o => o.note || ''")" "existing-wait: the result file keeps the original readback sentence"
assert_contains "$TICKET_ERR" "留給 release-handin 讀回後交件" "existing-wait: stderr keeps the original sentence"

# ---- 9. rerun_merged (obsocl-1224): the already-merged rerun has NO merge sha --------------
# The incident shape: run 1's row was opened (intent journaled) but the merge receipt never
# landed, while the merge itself DID — the branch is merged into develop and pushed. The
# rerun (SAME state dir: the row carries run 1's attempt id, which differs from run 2's, and
# no merge receipt) counts the receipt as lost, and the ancestry precheck answers
# already_merged: finish "merged" runs with MERGE_SHA EMPTY. The rerun reviews against the
# ORIGINAL base (--base <base sha>, what the pre-merge local develop was), so its review
# diff is not empty and the run reaches the precheck at all. The old code returned silently
# there (classification skipped, no wait marked); the fix falls back to HEAD_SHA, whose tip
# is NOT a merge commit, so the second-parent check refuses the classification and the wait
# is written — the close never fires on a rerun.
case_env rerunmerged
merged_fixture rerunmerged
impl_files 'hooks/tests/rerun.test.sh|echo ok' 'prod.txt|product change'
RERUN_BASE_SHA="$(git -C "$WORK" rev-parse origin/develop)"
printf 'fail\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-rerun1.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "red" "$(state_field "$STATE" terminal)" "rerun: run 1 is red (its row carries no merge receipt)"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "rerun: run 1 does not close the ticket"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff feat/ticket -m "merge: the merge already happened"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-rerun2.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE" --base "$RERUN_BASE_SHA"
assert_eq "0" "$TICKET_RC" "rerun: the already-merged rerun exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "rerun: the rerun's terminal is merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "rerun: nothing closed the ticket on the rerun"

# ---- 10. later_docs_merge (obsocl-1224): someone else's docs merge must not close our ticket
# Same case state as run 1 (the completion row stays, the receipt is NOT lost), so the rerun
# REACHES the merge — a no-op ("already up to date") — and MERGE_SHA becomes develop's tip:
# a pure-docs merge another run landed in between. Without the second-parent check that
# commit classifies as no_product_files and the ticket closes; with it, the second parent
# (the other run's branch tip) does not match this run's HEAD_SHA, the wait is written.
case_env laterdocs
merged_fixture laterdocs
impl_files 'hooks/tests/laterdocs.test.sh|echo ok' 'prod.txt|product change'
STATE="$TEST_TMP/state-laterdocs1.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "later-docs: run 1 exits 0"
git -C "$WORK" checkout -q -b other/docs develop
mkdir -p "$WORK/docs"
printf 'other team notes\n' > "$WORK/docs/other-team.md"
git -C "$WORK" add docs/other-team.md
git -C "$WORK" commit -qm "other: docs-only change"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff other/docs -m "Merge other/docs: docs only"
git -C "$WORK" checkout -q feat/ticket
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "later-docs: the rerun exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "later-docs: the rerun's terminal is merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "later-docs: nothing closed the ticket"

# A prior product merge for this same ticket prevents a later test-only auto-close.
case_env priormerge
merged_fixture priormerge
git -C "$WORK" checkout -q -b prior-product develop
printf 'product from earlier merge\n' > "$WORK/prior-product.txt"
git -C "$WORK" add prior-product.txt
git -C "$WORK" commit -qm 'prior product change'
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff prior-product -m "prior merge Fleet-Task: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
git -C "$WORK" reset -q --hard develop
impl_files 'hooks/tests/prior-merge.test.sh|echo ok'
STATE="$TEST_TMP/state-priormerge.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "prior-merge: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "prior-merge: terminal merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "prior-merge: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "prior-merge: close withheld"

# ---- 11. skill_md_only (obsocl-1224): a plugin-loaded SKILL.md is a PRODUCT change ---------
case_env skillmd
merged_fixture skillmd
impl_files 'skills/newskill/SKILL.md|# New skill'
STATE="$TEST_TMP/state-skillmd.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "skill-md: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "skill-md: terminal merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "skill-md: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "skill-md: the close is withheld"

# ---- 12. mirror_skill_md_only (obsocl-1224): the platforms/ mirror behaves the same --------
case_env mirrorSkillmd
merged_fixture mirrorSkillmd
impl_files 'platforms/codex/plugin/skills/newskill/SKILL.md|# Mirror skill'
STATE="$TEST_TMP/state-mirrorskillmd.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "mirror-skill-md: merged run exits 0"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "mirror-skill-md: nothing closed the ticket"

# ---- 13. rename_away (obsocl-1224): renaming a product file into docs/ still counts --------
# The merge diff carries R100 a.txt -> docs/a.txt (plus a test file): the NEW path alone
# classifies as docs, the OLD path is the product file — the rename must be judged on BOTH
# endpoints or the ticket would auto-close over a product rename.
case_env renameaway
merged_fixture renameaway
impl_files 'hooks/tests/renameaway.test.sh|echo ok'
mkdir -p "$WORK/docs"
git -C "$WORK" mv a.txt docs/a.txt
git -C "$WORK" commit -qm "rename: a.txt into docs"
STATE="$TEST_TMP/state-renameaway.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "rename-away: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "rename-away: terminal merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "rename-away: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "rename-away: the close is withheld (withheld)"

# ---- 14. second_parent (obstest-1224): the id is NOWHERE in the history and the merge is ----
# someone else's (second parent != this run's head) -> the wait is written, no close. Every
# other merged fixture also satisfies priorMergeMentionsTicket (the ticket id rides the merge
# message and the impl commits), which masks the second-parent check; this case builds a
# history with NO trace of the ticket id, so the second-parent check is the ONLY guard —
# removing it must flip the observable (the NC below).
case_env secondparent
merged_fixture secondparent
# Pre-build the clean history by hand (base -> feature -> impl -> our merge -> other's docs
# merge); no commit message carries the ticket id.
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hooks/tests"
printf '%s\n' 'echo ok' > "$WORK/hooks/tests/secondparent.test.sh"
printf '%s\n' 'product change' > "$WORK/prod.txt"
git -C "$WORK" add hooks/tests/secondparent.test.sh prod.txt
git -C "$WORK" commit -qm "impl: prior work"
SECOND_PARENT_BASE_SHA="$(git -C "$WORK" rev-parse origin/develop)"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff feat/ticket -m "merge: prior work"
git -C "$WORK" checkout -q -b other/docs develop
mkdir -p "$WORK/docs"
printf 'other team notes\n' > "$WORK/docs/other-team.md"
git -C "$WORK" add docs/other-team.md
git -C "$WORK" commit -qm "other: docs-only change"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff other/docs -m "Merge other/docs: docs only"
git -C "$WORK" checkout -q feat/ticket
# The run's own implementer re-writes the SAME files: no new commit, the branch tip stays
# merged, so the run's merge is a no-op and MERGE_SHA becomes develop's tip — the other
# team's docs merge, whose second parent is other/docs, NOT this run's head.
impl_files 'hooks/tests/secondparent.test.sh|echo ok' 'prod.txt|product change'
STATE="$TEST_TMP/state-secondparent.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE" --base "$SECOND_PARENT_BASE_SHA"
assert_eq "0" "$TICKET_RC" "second-parent: the run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "second-parent: terminal merged"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "second-parent: nothing closed the ticket"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "second-parent: the close is withheld (withheld)"

# Negative control: remove the close classifier's second-parent comparison.
NCSP_DIR="$TEST_TMP/nc-secondparent"
mkdir -p "$NCSP_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh|lib) continue ;; esac
  ln -sfn "$__e" "$NCSP_DIR/scripts/$(basename "$__e")"
done
mkdir -p "$NCSP_DIR/scripts/lib"
for __e in "$REPO_ROOT"/scripts/lib/*; do
  case "$(basename "$__e")" in stage-event.js) continue ;; esac
  ln -sfn "$__e" "$NCSP_DIR/scripts/lib/$(basename "$__e")"
done
cp "$REPO_ROOT/scripts/ticket-run.sh" "$NCSP_DIR/scripts/ticket-run.sh"
sed_mutant "$REPO_ROOT/scripts/lib/stage-event.js" "$NCSP_DIR/scripts/lib/stage-event.js" \
  's/ !== head) return/ === "invalid") return/'
ORIG_SCRIPT="$SCRIPT"
SCRIPT="$NCSP_DIR/scripts/ticket-run.sh"
case_env ncsecondparent
merged_fixture ncsecondparent
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hooks/tests"
printf '%s\n' 'echo ok' > "$WORK/hooks/tests/ncsecondparent.test.sh"
printf '%s\n' 'product change' > "$WORK/prod.txt"
git -C "$WORK" add hooks/tests/ncsecondparent.test.sh prod.txt
git -C "$WORK" commit -qm "impl: prior work"
NCSP_BASE_SHA="$(git -C "$WORK" rev-parse origin/develop)"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff feat/ticket -m "merge: prior work"
git -C "$WORK" checkout -q -b other/docs2 develop
mkdir -p "$WORK/docs"
printf 'other team notes\n' > "$WORK/docs/other-team-2.md"
git -C "$WORK" add docs/other-team-2.md
git -C "$WORK" commit -qm "other: docs-only change two"
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff other/docs2 -m "Merge other/docs2: docs only"
git -C "$WORK" checkout -q feat/ticket
impl_files 'hooks/tests/ncsecondparent.test.sh|echo ok' 'prod.txt|product change'
STATE="$TEST_TMP/state-ncsecondparent.json"
FAKE_FLEET_MODE=allow run_ticket "$WORK" "$STATE" --base "$NCSP_BASE_SHA"
SCRIPT="$ORIG_SCRIPT"
assert_eq "0" "$TICKET_RC" "NC-second-parent: the mutated run still exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC-second-parent (red): without the second-parent check the ticket IS closed on someone else's docs merge"

# ---- 15. gap_item: the item's only evidence is THIS run's own attach -> withheld (red NC below)
# obsfin3-1224: attach_delivery_receipt runs BEFORE the writeback re-read, so a bare item
# always reads as evidenced by merge time — but the ref is this run's OWN commit (by_run),
# not independent acceptance. A ticket whose product fix comes in a later merge must not be
# closed by the test-only merge that preceded it: the close is withheld, the record carries
# close_gap, one stderr line and one close_note comment name the item.
case_env gapitem
merged_fixture gapitem
impl_files 'hooks/tests/gapitem.test.sh|echo ok'
STATE="$TEST_TMP/state-gapitem.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_OWN_EVIDENCE=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-item: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "gap-item: terminal merged"
assert_eq "true" "$(wb_field "$STATE" "w => String((w.done_when || []).some(e => e.by_run === true))")" "gap-item: the writeback record marks the item by_run"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-item: the close is withheld"
assert_contains "$(state_field "$STATE" close_gap)" "驗收條件 1「evidence item」" "gap-item: the result file's close_gap names the item"
assert_contains "$TICKET_ERR" "已合併，但單還沒結，還差：驗收條件 1「evidence item」（task $FLEET_ID）" "gap-item: stderr names the missing item"
assert_neq "0" "$(log_index "task comment $FLEET_ID 已合併，還差：驗收條件 1「evidence item」")" "gap-item: ONE close_note comment names the item on the ticket"
assert_eq "1" "$(grep -c '已合併，還差：' "$FAKE_FLEET_LOG")" "gap-item: exactly one close_note comment"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-item: nothing closed the ticket"

# ---- NC (by_run): the by_run judgment removed -> the same run CLOSES the ticket (red) ------
# The item's only ref is this run's own attach; without by_run the close-gap check sees an
# evidenced item and the auto-close fires — the premature close the fix exists to prevent.
BYRUNNC_DIR="$TEST_TMP/mutant-scripts-byrunnc"
mkdir -p "$BYRUNNC_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh) continue ;; esac
  ln -sfn "$__e" "$BYRUNNC_DIR/scripts/$(basename "$__e")"
done
unset __e
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$BYRUNNC_DIR/scripts/ticket-run.sh" \
  's/if (runSha) row\.by_run = true;/if (false) row.by_run = true;/'
__SCRIPT_SAVE="$SCRIPT"
SCRIPT="$BYRUNNC_DIR/scripts/ticket-run.sh"
case_env gapitemnc
merged_fixture gapitemnc
impl_files 'hooks/tests/gapitemnc.test.sh|echo ok'
STATE="$TEST_TMP/state-gapitemnc.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_OWN_EVIDENCE=1 run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE"
assert_eq "0" "$TICKET_RC" "NC by-run: the mutant run still exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC by-run (red): without by_run the item's own-attach ref closes the ticket prematurely"

# ---- 16. gap_subtask: no done_when items, one WAITING sub-task -> withheld, comment names it
case_env gapsubtask
merged_fixture gapsubtask
impl_files 'hooks/tests/gapsubtask.test.sh|echo ok'
SUB_ID="01M9SUBTASK0000000000000AB"
TASKS_WAITING="$TEST_TMP/tasks-waiting.json"
printf '%s\n' "[{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"parent_task_id\":null,\"parent_id\":null},{\"task_id\":\"$SUB_ID\",\"state\":\"waiting\",\"parent_task_id\":\"$FLEET_ID\",\"parent_id\":\"$FLEET_ID\"}]" > "$TASKS_WAITING"
STATE="$TEST_TMP/state-gapsubtask.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-subtask: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-subtask: the close is withheld"
assert_contains "$(state_field "$STATE" close_gap)" "子單 01M9SUBTAS（waiting）" "gap-subtask: close_gap names the sub-task (10-char id, non-terminal state)"
assert_contains "$TICKET_ERR" "已合併，但單還沒結，還差：子單 01M9SUBTAS（waiting）（task $FLEET_ID）" "gap-subtask: stderr names the sub-task"
assert_neq "0" "$(log_index "已合併，還差：子單 01M9SUBTAS（waiting）")" "gap-subtask: the close_note comment names the sub-task"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-subtask: nothing closed the ticket"

# ---- 16b. subtask terminal: the sub-task DONE -> the ticket closes as before ---------------
case_env gapsubdone
merged_fixture gapsubdone
impl_files 'hooks/tests/gapsubdone.test.sh|echo ok'
TASKS_DONE="$TEST_TMP/tasks-done.json"
printf '%s\n' "[{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"parent_task_id\":null,\"parent_id\":null},{\"task_id\":\"$SUB_ID\",\"state\":\"done\",\"parent_task_id\":\"$FLEET_ID\",\"parent_id\":\"$FLEET_ID\"}]" > "$TASKS_DONE"
STATE="$TEST_TMP/state-gapsubdone.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_DONE" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-subtask-done: merged run exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "gap-subtask-done: a TERMINAL sub-task (done) lets the ticket close"
assert_eq "" "$(state_field "$STATE" close_gap)" "gap-subtask-done: no close_gap — a terminal sub-task is not a gap"

# ---- NC (subtask): the terminal-state judgment removed -> the waiting sub-task closes (red)
SUBNC_DIR="$TEST_TMP/mutant-scripts-subnc"
mkdir -p "$SUBNC_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh) continue ;; esac
  ln -sfn "$__e" "$SUBNC_DIR/scripts/$(basename "$__e")"
done
unset __e
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$SUBNC_DIR/scripts/ticket-run.sh" \
  's/sub = kids\.filter(notTerminal)/sub = kids.filter(() => false)/'
SCRIPT="$SUBNC_DIR/scripts/ticket-run.sh"
case_env gapsubnc
merged_fixture gapsubnc
impl_files 'hooks/tests/gapsubnc.test.sh|echo ok'
STATE="$TEST_TMP/state-gapsubnc.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE"
assert_eq "0" "$TICKET_RC" "NC subtask: the mutant run still exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC subtask (red): without the terminal-state judgment the ticket closes over its waiting sub-task"

# ---- 17. tasks unreadable: failure, bad JSON, self missing -> all three withhold -----------
for __mode in fail badjson selfless; do
  case_env "gapunread-$__mode"
  merged_fixture "gapunread-$__mode"
  impl_files "hooks/tests/gapunread-$__mode.test.sh|echo ok"
  TASKS_SELFLESS="$TEST_TMP/tasks-selfless.json"
  printf '%s\n' '[{"task_id":"01M9OTHERTASK00000000000000X","state":"running","parent_task_id":null,"parent_id":null}]' > "$TASKS_SELFLESS"
  STATE="$TEST_TMP/state-gapunread-$__mode.json"
  case "$__mode" in
    fail)    FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FAIL=1 run_ticket "$WORK" "$STATE" ;;
    badjson) FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_BADJSON=1 run_ticket "$WORK" "$STATE" ;;
    selfless) FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_SELFLESS" run_ticket "$WORK" "$STATE" ;;
  esac
  assert_eq "0" "$TICKET_RC" "gap-unreadable-$__mode: merged run exits 0"
  assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-unreadable-$__mode: the close is withheld — the sub-task list is unreadable"
  assert_neq "0" "$(log_index "已合併，還差：子單清單讀不到")" "gap-unreadable-$__mode: the close_note comment says 子單清單讀不到"
  assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-unreadable-$__mode: nothing closed the ticket"
done
unset __mode

# ---- 18. big list: a sub-task list over 2 MB still parses (the 256 MB maxBuffer) -----------
case_env gapbig
merged_fixture gapbig
impl_files 'hooks/tests/gapbig.test.sh|echo ok'
TASKS_BIG="$TEST_TMP/tasks-big.json"
FLEET_ID="$FLEET_ID" node -e '
  const rows = [
    { task_id: process.env.FLEET_ID, state: "running", parent_task_id: null, parent_id: null },
    { task_id: "01M9SUBTASK0000000000000AB", state: "waiting", parent_task_id: process.env.FLEET_ID, parent_id: process.env.FLEET_ID },
  ];
  for (let i = 0; i < 80000; i++) rows.push({ task_id: "P" + String(i).padStart(25, "0"), state: "done", parent_task_id: null, parent_id: null });
  process.stdout.write(JSON.stringify(rows));
' > "$TASKS_BIG"
assert_neq "0" "$(node -e 'process.stdout.write(String(require("fs").readFileSync(process.argv[1]).length > 2 * 1024 * 1024 ? "1" : "0"))' "$TASKS_BIG")" "gap-big: the fixture list is over 2 MB (precondition — the 1 MB spawnSync default would truncate)"
STATE="$TEST_TMP/state-gapbig.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_BIG" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-big: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-big: the close is withheld — the big list still parsed"
assert_contains "$(state_field "$STATE" close_gap)" "子單 01M9SUBTAS（waiting）" "gap-big: the sub-task is read out of the multi-megabyte list"

# ---- 19. dedupe: the SAME line is already on the ticket -> no second close_note ------------
case_env gapdedupe
merged_fixture gapdedupe
impl_files 'hooks/tests/gapdedupe.test.sh|echo ok'
DEDUPE_COMMENTS="$TEST_TMP/dedupe-comments.txt"
: > "$DEDUPE_COMMENTS"
STATE="$TEST_TMP/state-gapdedupe1.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_OWN_EVIDENCE=1 FAKE_COMMENTS_FILE="$DEDUPE_COMMENTS" run_ticket "$WORK" "$STATE"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-dedupe: run 1 withholds the close"
assert_eq "1" "$(grep -c '已合併，還差：' "$DEDUPE_COMMENTS")" "gap-dedupe: run 1 leaves exactly one close_note comment"
merged_fixture gapdedupe2   # a FRESH repo: the same ticket shape merges again for run 2
DEDUPE_WORK2="$WORK"        # merged_fixture leaves $WORK at the fresh repo it just built
impl_files 'hooks/tests/gapdedupe.test.sh|echo ok'
STATE="$TEST_TMP/state-gapdedupe2.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_OWN_EVIDENCE=1 FAKE_COMMENTS_FILE="$DEDUPE_COMMENTS" run_ticket "$DEDUPE_WORK2" "$STATE"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-dedupe: run 2 withholds the close too (same gap)"
assert_eq "1" "$(grep -c '已合併，還差：' "$DEDUPE_COMMENTS")" "gap-dedupe: the ticket already carrying the line — run 2 posts NO second close_note"

# ---- 20. obsfin4-1224 gap-crash: the check died -> 缺項檢查沒跑成, withheld, ONE comment ----
# The gap check's own library (g6-fleet-fields.js) is swapped in the sandbox for a version
# that throws on load: the check crashes with no output and the counter cannot parse
# anything. That is NOT "no gap" — the close is withheld as 缺項檢查沒跑成 through the same
# one-comment path, the result file's state is withheld, and the ticket is not closed. The
# scenario keeps a real WAITING sub-task on the list, which the dead check can no longer name.
crash_mirror() { # <dir> — scripts mirror whose g6-fleet-fields.js throws on load; ticket-run.sh
  #               is NOT linked: case 20 symlinks it, the NC replaces it with a sed_mutant copy
  mkdir -p "$1/scripts/lib"
  for __e in "$REPO_ROOT"/scripts/*; do
    case "$(basename "$__e")" in lib|ticket-run.sh) continue ;; esac
    ln -sfn "$__e" "$1/scripts/$(basename "$__e")"
  done
  for __e in "$REPO_ROOT"/scripts/lib/*; do
    case "$(basename "$__e")" in g6-fleet-fields.js) continue ;; esac
    ln -sfn "$__e" "$1/scripts/lib/$(basename "$__e")"
  done
  printf 'throw new Error("sandbox: the close-gap check died on load");\n' > "$1/scripts/lib/g6-fleet-fields.js"
}
__SCRIPT_SAVE2="$SCRIPT"
CRASH_DIR="$TEST_TMP/gapcrash-mirror"
crash_mirror "$CRASH_DIR"
ln -sfn "$REPO_ROOT/scripts/ticket-run.sh" "$CRASH_DIR/scripts/ticket-run.sh"
SCRIPT="$CRASH_DIR/scripts/ticket-run.sh"
case_env gapcrash
merged_fixture gapcrash
impl_files 'hooks/tests/gapcrash.test.sh|echo ok'
STATE="$TEST_TMP/state-gapcrash.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE2"
assert_eq "0" "$TICKET_RC" "gap-crash: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-crash: the close is withheld — a dead check is never a green one"
assert_contains "$(state_field "$STATE" close_gap)" "缺項檢查沒跑成" "gap-crash: the result file's close_gap says 缺項檢查沒跑成"
assert_neq "0" "$(log_index "task comment $FLEET_ID 已合併，還差：缺項檢查沒跑成")" "gap-crash: ONE close_note comment names the dead check"
assert_eq "1" "$(grep -c '已合併，還差：' "$FAKE_FLEET_LOG")" "gap-crash: exactly one close_note comment"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-crash: nothing closed the ticket"

# ---- NC (gap-crash): the counter's failure mapped back to 0 -> the dead check closes (red) --
# The old counter read an unparseable or empty answer as 0 (no gap). With that reverted, the
# same scenario CLOSES the ticket over a check that never ran — the flip this fix exists to
# prevent.
GAPNC_DIR="$TEST_TMP/gapcrashnc-mirror"
crash_mirror "$GAPNC_DIR"
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$GAPNC_DIR/scripts/ticket-run.sh" 's/|| gap_count=""/|| gap_count=0/'
SCRIPT="$GAPNC_DIR/scripts/ticket-run.sh"
case_env gapcrashnc
merged_fixture gapcrashnc
impl_files 'hooks/tests/gapcrashnc.test.sh|echo ok'
STATE="$TEST_TMP/state-gapcrashnc.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE2"
assert_eq "0" "$TICKET_RC" "NC gap-crash: the mutant run still exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC gap-crash (red): with the dead check counted as 0 the ticket closes over a check that never ran"

# ---- 21. obsfin4-1224: the writeback record's done_when read --------------------------------
# missing field: the record is produced WITHOUT done_when (the sed drops the key from the
# writeback node's output — the one shape the real writer cannot emit) -> 驗收條件讀不到,
# withheld, no close. explicit empty array + no sub-task: the ticket CLOSES as before.
WBMISS_DIR="$TEST_TMP/wbmissing-mirror"
mkdir -p "$WBMISS_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh) continue ;; esac
  ln -sfn "$__e" "$WBMISS_DIR/scripts/$(basename "$__e")"
done
unset __e
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$WBMISS_DIR/scripts/ticket-run.sh" \
  's/process\.stdout\.write(JSON\.stringify(out));/delete out.done_when;process.stdout.write(JSON.stringify(out));/g'
SCRIPT="$WBMISS_DIR/scripts/ticket-run.sh"
case_env gapwbmissing
merged_fixture gapwbmissing
impl_files 'hooks/tests/gapwbmissing.test.sh|echo ok'
STATE="$TEST_TMP/state-gapwbmissing.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE2"
assert_eq "0" "$TICKET_RC" "gap-wbmissing: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-wbmissing: the close is withheld — a record without done_when is 驗收條件讀不到"
assert_contains "$(state_field "$STATE" close_gap)" "驗收條件讀不到" "gap-wbmissing: close_gap names the unreadable acceptance criteria"
assert_neq "0" "$(log_index "已合併，還差：驗收條件讀不到")" "gap-wbmissing: the close_note comment names the unreadable acceptance criteria"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-wbmissing: nothing closed the ticket"

case_env gapempty
merged_fixture gapempty
impl_files 'hooks/tests/gapempty.test.sh|echo ok'
STATE="$TEST_TMP/state-gapempty.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-empty: merged run exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "gap-empty: an EXPLICIT empty done_when and no sub-task — the ticket closes as before"
assert_eq "" "$(state_field "$STATE" close_gap)" "gap-empty: no close_gap"

# ---- 22. obsfin4-1224: ONE close_note per run_id, recorded in the run's state dir -----------
# The marker lives next to this run's --out state JSON keyed on the run id: a rerun of the
# SAME run_id leaves no second comment even when the gap text changed (the sub-task state
# moved), and when the close-time readback fails the record decides — still one comment.
RUNID_COMMENTS="$TEST_TMP/runid-comments.txt"
: > "$RUNID_COMMENTS"
TASKS_RUNNING="$TEST_TMP/tasks-running.json"
printf '%s\n' "[{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"parent_task_id\":null,\"parent_id\":null},{\"task_id\":\"$SUB_ID\",\"state\":\"running\",\"parent_task_id\":\"$FLEET_ID\",\"parent_id\":\"$FLEET_ID\"}]" > "$TASKS_RUNNING"
case_env gaprunid
merged_fixture gaprunid
impl_files 'hooks/tests/gaprunid.test.sh|echo ok'
STATE="$TEST_TMP/state-gaprunid1.json"
REFILL_TICKET_RUN_ID=obsfin4-runid FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" FAKE_COMMENTS_FILE="$RUNID_COMMENTS" run_ticket "$WORK" "$STATE"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-runid: run 1 withholds the close"
assert_eq "1" "$(grep -c '已合併，還差：' "$RUNID_COMMENTS")" "gap-runid: run 1 leaves exactly one close_note comment"
MARKER="$TEST_TMP/close-note-$FLEET_ID-obsfin4-runid"
assert_eq "yes" "$([ -f "$MARKER" ] && echo yes)" "gap-runid: the run's state dir records the delivered close_note for this run_id"
merged_fixture gaprunid2   # a FRESH repo: the same ticket shape merges again, SAME run_id
impl_files 'hooks/tests/gaprunid.test.sh|echo ok'
STATE="$TEST_TMP/state-gaprunid2.json"
REFILL_TICKET_RUN_ID=obsfin4-runid FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_RUNNING" FAKE_COMMENTS_FILE="$RUNID_COMMENTS" run_ticket "$WORK" "$STATE"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-runid: run 2 withholds the close too"
assert_contains "$(state_field "$STATE" close_gap)" "子單 01M9SUBTAS（running）" "gap-runid: run 2's gap text DID change (running, not waiting)"
assert_eq "1" "$(grep -c '已合併，還差：' "$RUNID_COMMENTS")" "gap-runid: the same run_id posts NO second close_note even though the text differs"
merged_fixture gaprunid3
impl_files 'hooks/tests/gaprunid.test.sh|echo ok'
STATE="$TEST_TMP/state-gaprunid3.json"
SHOW_COUNT="$TEST_TMP/showcount.txt"
: > "$SHOW_COUNT"
REFILL_TICKET_RUN_ID=obsfin4-runid FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_RUNNING" FAKE_COMMENTS_FILE="$RUNID_COMMENTS" FAKE_SHOW_FAIL_AFTER=3 FAKE_SHOW_COUNT="$SHOW_COUNT" run_ticket "$WORK" "$STATE"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-runid: run 3 (readback down) still withholds the close"
assert_eq "1" "$(grep -c '已合併，還差：' "$RUNID_COMMENTS")" "gap-runid: with task show failing the RECORD still keeps the close_note at one"

# ---- 23. obsfin4-1224: one-line item text, 驗收條件 prefixes only the FIRST item ------------
case_env gaplines
merged_fixture gaplines
impl_files 'hooks/tests/gaplines.test.sh|echo ok'
TASKS_LINES="$TEST_TMP/tasks-lines.json"
printf '%s\n' "[{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"parent_task_id\":null,\"parent_id\":null}]" > "$TASKS_LINES"
ITEMS_LINES="$TEST_TMP/items-lines.json"
printf '%s\n' '[{"text":"第一條\n第二行   連續空白"},{"text":"second item"}]' > "$ITEMS_LINES"
STATE="$TEST_TMP/state-gaplines.json"
FAKE_FLEET_MODE=allow FAKE_SHOW_OWN_EVIDENCE=1 FAKE_ITEMS_FILE="$ITEMS_LINES" FAKE_TASKS_FILE="$TASKS_LINES" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-lines: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-lines: the close is withheld (two by_run items)"
assert_neq "0" "$(log_index "已合併，還差：驗收條件 1「第一條 第二行 連續空白」、2「second item」")" "gap-lines: the comment is ONE line — newlines and whitespace runs collapsed, both items, 驗收條件 once"
assert_contains "$TICKET_ERR" "已合併，但單還沒結，還差：驗收條件 1「第一條 第二行 連續空白」、2「second item」（task $FLEET_ID）" "gap-lines: the stderr line carries the complete flattened text, not the raw multi-line item"
assert_eq "1" "$(grep -o '驗收條件' "$FAKE_FLEET_LOG" | wc -l)" "gap-lines: 驗收條件 appears exactly once for two missing items"

# ---- 24. obsfin4-1224: only parent_task_id names a sub-task ---------------------------------
case_env gapparent
merged_fixture gapparent
impl_files 'hooks/tests/gapparent.test.sh|echo ok'
TASKS_PARENT="$TEST_TMP/tasks-parent.json"
printf '%s\n' "[{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"parent_task_id\":null,\"parent_id\":null},{\"task_id\":\"$SUB_ID\",\"state\":\"waiting\",\"parent_task_id\":\"\",\"parent_id\":\"$FLEET_ID\"},{\"task_id\":\"01M9OTHERROW00000000000000X\",\"state\":\"waiting\",\"parent_task_id\":null,\"parent_id\":\"$FLEET_ID\"}]" > "$TASKS_PARENT"
STATE="$TEST_TMP/state-gapparent.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_PARENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "gap-parent: merged run exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "gap-parent: parent_task_id empty / parent_id-only rows are NOT sub-tasks — the ticket closes"
assert_eq "" "$(state_field "$STATE" close_gap)" "gap-parent: no close_gap"

# ---- 25. obsfix5-1224 countjunk: the counter answers 1+newline+warning with exit 0 ----------
# The count itself is not a number: a counter that prints junk and still exits 0 must read
# as "the check did not run" (缺項檢查沒跑成, withheld, ONE comment) — the junk must never
# reach the -gt test. The mutant swaps the counter's write for the junk answer; the sandbox
# keeps a real WAITING sub-task on the list, so an honest counter would have said 1
# (withheld, the sub-task named) — the junk answer is distinguishable from that and from a
# close. The negative control below narrows the case label back to the empty string.
JUNK_DIR="$TEST_TMP/mutant-scripts-countjunk"
mkdir -p "$JUNK_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh) continue ;; esac
  ln -sfn "$__e" "$JUNK_DIR/scripts/$(basename "$__e")"
done
unset __e
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$JUNK_DIR/scripts/ticket-run.sh" \
  's/process\.stdout\.write(String(j\.close_gap\.length))/process.stdout.write("1\\nwarning")/'
SCRIPT="$JUNK_DIR/scripts/ticket-run.sh"
case_env gapcountjunk
merged_fixture gapcountjunk
impl_files 'hooks/tests/gapcountjunk.test.sh|echo ok'
STATE="$TEST_TMP/state-gapcountjunk.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE2"
assert_eq "0" "$TICKET_RC" "gap-countjunk: merged run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "gap-countjunk: the close is withheld — a non-numeric count is not a count"
assert_contains "$(state_field "$STATE" close_gap)" "缺項檢查沒跑成" "gap-countjunk: the result file's close_gap says 缺項檢查沒跑成"
assert_neq "0" "$(log_index "task comment $FLEET_ID 已合併，還差：缺項檢查沒跑成")" "gap-countjunk: the close_note comment names the unreadable count"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "gap-countjunk: nothing closed the ticket"

# ---- NC (countjunk): the check reverted to empty-only -> the junk count closes (red) --------
# The obsfin4-1224 check ([ -z "$gap_count" ]) accepted ANY non-empty answer: the junk count
# flows into the -gt test, bash reads it as no gap, and the ticket CLOSES — the flip this
# fix exists to prevent. The mutant is the countjunk one with the case label narrowed back
# to the empty string; the address hits only the close_merged_ticket label (the same glob
# also guards FIX_ROUND_CAP and _rf_target, mid-line, and must survive).
JUNKNC_DIR="$TEST_TMP/mutant-scripts-countjunknc"
mkdir -p "$JUNKNC_DIR/scripts"
for __e in "$REPO_ROOT"/scripts/*; do
  case "$(basename "$__e")" in ticket-run.sh) continue ;; esac
  ln -sfn "$__e" "$JUNKNC_DIR/scripts/$(basename "$__e")"
done
unset __e
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$JUNKNC_DIR/scripts/ticket-run.sh" \
  's/process\.stdout\.write(String(j\.close_gap\.length))/process.stdout.write("1\\nwarning")/'
sed_mutate "$JUNKNC_DIR/scripts/ticket-run.sh" "/^ *''|\*/s/''|\*\[!0-9\]\*/''/"
SCRIPT="$JUNKNC_DIR/scripts/ticket-run.sh"
case_env gapcountjunknc
merged_fixture gapcountjunknc
impl_files 'hooks/tests/gapcountjunknc.test.sh|echo ok'
STATE="$TEST_TMP/state-gapcountjunknc.json"
FAKE_FLEET_MODE=allow FAKE_NO_ITEMS=1 FAKE_TASKS_FILE="$TASKS_WAITING" run_ticket "$WORK" "$STATE"
SCRIPT="$__SCRIPT_SAVE2"
assert_eq "0" "$TICKET_RC" "NC countjunk: the mutant run still exits 0"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC countjunk (red): with only the empty string checked, the junk count closes the ticket"

finalize_test
