#!/usr/bin/env bash
# refill-parity.test.sh — the water-level round (dispatch-refill.sh --target N) and the seat
# sweep (refill-sweep.sh) must compute the SAME startable count for the same seat on ONE shared
# fleet snapshot, and every exclusion must name its condition (Fleet-Task
# 01MAEPGTMH2X3VW7339X0SN4PX: the 12-22 readback had the water level reading 0 while the sweep
# read 6 for the same seat).
#   one snapshot, nine tickets, one of each divergence class the readback exposed:
#     A open plain                      -> startable on both sides
#     B queued (requeue shape)          -> startable on both (the round used to accept only open)
#     C open with an EMPTIED wait {}    -> startable on both (the retired String() shape read
#                                          String({}) as "[object Object]" and stranded it)
#     D open typed wait                 -> named waiting_on on both
#     E state waiting                   -> named state_waiting on both
#     F 不可派 marker                    -> named not_dispatchable on both
#     G size L                          -> named size_requires_plan on both (the sweep used to
#                                          count it startable; the round read the pick skips)
#     H pinned to another seat          -> named pinned_to_other_seat on both
#     I size L AND typed wait           -> named waiting_on on both: the shared order puts the
#                                          typed wait before the pick skips, so the L size is
#                                          not the reported reason on either side
#   both runs are READ-ONLY: the sweep --dry-run --json inventories only, the round --dry-run
#   claims and dispatches nothing. Both are pointed at the same fake fleet (AUTOPILOT_FLEET_BIN),
#   the same sandboxed HOME/state, the same empty runs dir and the same throwaway git repo.
#   negative control: break the SHARED module (a scratch copy of dispatch-eligibility.js)
#   and point ONE entry at it — the other entry, still on the real module, keeps the count
#   while the broken one drifts by an exact, asserted amount. Each mutant is asserted to have
#   produced a row (non-empty output), so a broken mutant can never masquerade as a green control.
# 流水線執行負對照。
. "$(dirname "$0")/../../hooks/tests/lib.sh"

SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
REFILL="$REPO_ROOT/scripts/dispatch-refill.sh"
assert_file_exists "$SWEEP" 'refill-sweep.sh ships'
assert_file_exists "$REFILL" 'dispatch-refill.sh ships'
# The mutants are scratch copies of the SHARED module under $TEST_TMP: each entry resolves
# it through an env override (REFILL_SWEEP_ELIGIBILITY_JS / DISPATCH_REFILL_ELIGIBILITY_JS),
# so breaking the copy breaks only the entry pointed at it and the other entry keeps the
# real count — the drift is attributable to the shared order, not to a re-typed copy.
ELIG="$REPO_ROOT/scripts/lib/dispatch-eligibility.js"
MUT_ELIG_ROUND="$TEST_TMP/dispatch-eligibility-mutant-round.js"
MUT_ELIG_SWEEP="$TEST_TMP/dispatch-eligibility-mutant-sweep.js"
trap 'cleanup_test_tmp' EXIT

# ---- isolation: sandboxed HOME/state/TMPDIR, empty runs dir, fake fleet -------------------------------
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
export XDG_CONFIG_HOME="$TEST_TMP/home/.config"
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR" "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS" "$TEST_TMP/fake" "$TEST_TMP/repo"

# The shared snapshot: one moment of the fleet, every divergence class of the readback.
cat > "$TEST_TMP/fake/queue.json" <<'QUEUE'
[
 {"task_id":"01AAAAAAAAAAAAAAAAAAAAAAAA","state":"open","priority":"P1","title":"plain open ticket","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01BBBBBBBBBBBBBBBBBBBBBBBB","state":"queued","priority":"P1","title":"requeued ticket","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01CCCCCCCCCCCCCCCCCCCCCCCC","state":"open","priority":"P2","title":"emptied wait","created_at":"2026-12-20T00:00:00Z","waiting_on":{},"requester":"someone--else","refill_ok":true},
 {"task_id":"01DDDDDDDDDDDDDDDDDDDDDDDD","state":"open","priority":"P3","title":"blocked","created_at":"2026-12-20T00:00:00Z","waiting_on":{"kind":"task","target":"01BBBBBBBBBBBBBBBBBBBBBBBB"},"requester":"someone--else","refill_ok":true},
 {"task_id":"01EEEEEEEEEEEEEEEEEEEEEEEE","state":"waiting","priority":"P3","title":"parked","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01FFFFFFFFFFFFFFFFFFFFFFFF","state":"open","priority":"P4","title":"長期用量收件 不可派","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01GGGGGGGGGGGGGGGGGGGGGGGG","state":"open","priority":"P2","title":"big ticket","size":"L","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01HHHHHHHHHHHHHHHHHHHHHHHH","state":"open","priority":"P2","title":"another seat's","to":"other--seat","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true},
 {"task_id":"01JJJJJJJJJJJJJJJJJJJJJJJJ","state":"open","priority":"P2","title":"big and waiting","size":"L","waiting_on":{"kind":"task","target":"01BBBBBBBBBBBBBBBBBBBBBBBB"},"created_at":"2026-12-20T00:00:00Z","requester":"someone--else"}
]
QUEUE

# One fake fleet, the SAME binary for both programs: every read answers from the shared
# snapshot files. The contract form `task list --assignee` is unanswered on purpose — the
# shipped CLI does not have it, so both entries fall back to `tasks --assignee` the same way.
cat > "$TEST_TMP/fake/fleet" <<'FLEET'
#!/usr/bin/env bash
T="$PARITY_FAKE_DIR"
case "$1 $2" in
  'tasks --assignee') cat "$T/queue.json" ;;
  'task list') echo "unknown flag --assignee" >&2; exit 1 ;;
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '[]\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$TEST_TMP/fake/fleet"
export PARITY_FAKE_DIR="$TEST_TMP/fake"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fake/fleet"

cat > "$TEST_TMP/fake/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.PARITY_FAKE_DIR + '/board', 'utf8'));
BOARD
printf '%s\n' '{"gateway":{"ok":true,"total_in_use":0},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$TEST_TMP/fake/board"
export REFILL_SWEEP_BOARD_JS="$TEST_TMP/fake/board.js"

# The throwaway repo: an empty repo with origin/develop at HEAD, so neither program's
# merged-check or in-flight walk finds any branch carrying a Fleet-Task trailer.
git -C "$TEST_TMP/repo" init -q
git -C "$TEST_TMP/repo" -c user.name=test -c user.email=test commit -q --allow-empty -m initial
git -C "$TEST_TMP/repo" update-ref refs/remotes/origin/develop HEAD
printf 'alpha\t%s\n' "$TEST_TMP/repo" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"

# The --target round clamps the cap to the local gateway's free slots (01MATKAC9X5G9PBB9PMWDXQ44C).
# A wide-open stub leaves every parity count exactly as before; an unreadable read would refuse.
printf '%s\n' '{"free":99,"draining":false}' > "$TEST_TMP/fake/gw-slots.json"
export AUTOPILOT_LOCAL_SLOTS_CMD="cat \"$TEST_TMP/fake/gw-slots.json\""

# ---- the shared snapshot, both programs, read-only ---------------------------------------------------------
# The sweep dry run inventories; the water-level dry run picks and reports, dispatching nothing.
sweep_row() { # <sweep-script> -> the seat's JSON row (stdout)
  bash "$1" --seat alpha --repo-root "$TEST_TMP/repo" --dry-run --json | tail -n 1
}
round_out() { # <refill-script> -> the round's stdout+stderr (one stream: the skip lines are the contract)
  bash "$1" --seat ns/box/alpha --repo-root "$TEST_TMP/repo" --target 8 --dry-run 2>&1
}

field_of() { # <json> <field> -> the field's number, empty when absent
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s.trim().split("\n").pop());console.log(j[process.argv[1]]??"");}catch{console.log("");}})' "$2"
}
reason_ids() { # <json> -> "<id>:<reason>" per excluded ticket, sorted
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s.trim().split("\n").pop());console.log((j.reasons||[]).map(r=>r.id+":"+r.reason).sort().join("\n"));}catch{console.log("");}})'
}

row="$(sweep_row "$SWEEP")"
[ -n "$row" ] || fail 'parity: the sweep produced no row on the shared snapshot'
out="$(round_out "$REFILL")"
[ -n "$out" ] || fail 'parity: the water-level round produced no output on the shared snapshot'

sweep_startable="$(field_of "$row" startable)"
round_eligible="$(printf '%s\n' "$out" | grep -m1 -o 'eligible=[0-9]*' | cut -d= -f2)"
assert_eq "$sweep_startable" '3' 'parity: the sweep counts three startable on the shared snapshot'
assert_eq "$round_eligible" '3' 'parity: the water-level round counts the same three eligible'
assert_eq "$sweep_startable" "$round_eligible" 'parity: same seat, same snapshot, same startable count'

# Every exclusion names its condition on BOTH sides (the task's output clause: 輸出寫明差在哪個條件).
assert_eq "$(reason_ids "$row")" "$(printf '01DDDDDDDDDDDDDDDDDDDDDDDD:waiting_on\n01EEEEEEEEEEEEEEEEEEEEEEEE:state_waiting\n01FFFFFFFFFFFFFFFFFFFFFFFF:not_dispatchable\n01GGGGGGGGGGGGGGGGGGGGGGGG:size_requires_plan\n01HHHHHHHHHHHHHHHHHHHHHHHH:pinned_to_other_seat\n01JJJJJJJJJJJJJJJJJJJJJJJJ:waiting_on')" 'parity: the sweep names every excluded ticket and its condition'
for pair in \
  '01DDDDDDDDDDDDDDDDDDDDDDDD waiting_on' \
  '01EEEEEEEEEEEEEEEEEEEEEEEE state_waiting' \
  '01FFFFFFFFFFFFFFFFFFFFFFFF not_dispatchable' \
  '01GGGGGGGGGGGGGGGGGGGGGGGG size_requires_plan' \
  '01HHHHHHHHHHHHHHHHHHHHHHHH pinned_to_other_seat' \
  '01JJJJJJJJJJJJJJJJJJJJJJJJ waiting_on'; do
  set -- $pair
  assert_contains "$out" "skip task=$1 reason=$2" "parity: the round names $1 as $2"
done
# I (size L AND typed wait) must NOT be named size_requires_plan on either side: the
# shared order reports the typed wait first, so the two sides agree on the reason too.
assert_not_contains "$out" 'skip task=01JJJJJJJJJJJJJJJJJJJJJJJJ reason=size_requires_plan' 'parity: I is not reported as size on the round side'
# The three startable tickets are the SAME three on both sides.
assert_contains "$out" 'target dry-run seat=ns/box/alpha task=01AAAAAAAAAAAAAAAAAAAAAAAA' 'parity: the plain open ticket is startable on the round side'
assert_not_contains "$out" 'skip task=01AAAAAAAAAAAAAAAAAAAAAAAA' 'parity: the plain open ticket is not skipped on the round side'
assert_contains "$out" 'target dry-run seat=ns/box/alpha task=01BBBBBBBBBBBBBBBBBBBBBBBB' 'parity: the requeued (queued) ticket is startable on the round side'
assert_not_contains "$out" 'skip task=01BBBBBBBBBBBBBBBBBBBBBBBB' 'parity: the requeued (queued) ticket is not skipped on the round side'
assert_contains "$out" 'target dry-run seat=ns/box/alpha task=01CCCCCCCCCCCCCCCCCCCCCCCC' 'parity: the emptied-wait ticket is startable on the round side'
assert_not_contains "$out" 'skip task=01CCCCCCCCCCCCCCCCCCCCCCCC' 'parity: the emptied-wait ticket is not skipped on the round side'

# ---- negative control 1: break the shared module's wait class for the ROUND only ------------
# The round reads a scratch copy of dispatch-eligibility.js with the waiting_on check
# disabled. On this snapshot D becomes eligible there while the sweep (real module)
# still excludes it, so the round counts 4 while the sweep counts 3 — the parity
# assertion goes red by exactly one. J (size L AND typed wait) is now named by the
# pick skip instead: the shared order is load-bearing, so disabling one class exposes
# the next one, not a startable ticket. The mutant must still produce output.
sed_mutant "$ELIG" "$MUT_ELIG_ROUND" "s|if (state !== 'queued' && hasWait(row.waiting_on)) return { ok: false, reason: 'waiting_on' }|if (false) return { ok: false, reason: 'waiting_on' }|"
mut_out="$(DISPATCH_REFILL_ELIGIBILITY_JS="$MUT_ELIG_ROUND" round_out "$REFILL")"
[ -n "$mut_out" ] || fail 'parity-NC1: the broken mutant produced no output (a broken mutant must never masquerade as green)'
mut_round_eligible="$(printf '%s\n' "$mut_out" | grep -m1 -o 'eligible=[0-9]*' | cut -d= -f2)"
assert_eq "$mut_round_eligible" '4' 'parity-NC1: disabling waiting_on admits exactly D on the round side (3 -> 4)'
assert_contains "$mut_out" 'target dry-run seat=ns/box/alpha task=01DDDDDDDDDDDDDDDDDDDDDDDD' 'parity-NC1: the mutant round admits the typed-wait ticket'
assert_not_contains "$mut_out" 'skip task=01DDDDDDDDDDDDDDDDDDDDDDDD' 'parity-NC1: the mutant round does not skip the typed-wait ticket'
assert_contains "$mut_out" 'skip task=01JJJJJJJJJJJJJJJJJJJJJJJJ reason=size_requires_plan size=L' 'parity-NC1: the mutant round now names J by the next class (size), proving the order is shared'
# ---- negative control 2: break the shared module's pick skips for the SWEEP only ------------
# The sweep reads a scratch copy with the size/self-opened check disabled. On this
# snapshot G (size L) counts startable there while the round (real module) still
# excludes it, so the sweep counts 4 while the round counts 3 — the parity assertion
# goes red by exactly one. The mutant must still produce a row.
sed_mutant "$ELIG" "$MUT_ELIG_SWEEP" 's|const skip = refillPickSkip(row, c.refillSeat, c.selfOpenedSkipMinutes, c.nowMs)|const skip = null // mutant: pick skips disabled|'
mut_row="$(REFILL_SWEEP_ELIGIBILITY_JS="$MUT_ELIG_SWEEP" sweep_row "$SWEEP")"
[ -n "$mut_row" ] || fail 'parity-NC2: the broken mutant produced no row (a broken mutant must never masquerade as green)'
assert_eq "$(field_of "$mut_row" startable)" '4' 'parity-NC2: disabling the pick skips admits exactly G on the sweep side (3 -> 4)'

# ---- settled parity: same snapshot, an archived version, a changed version, a plain one -----
# The claim store carries a completed archive for K's old version only. K's row
# carries the NEW revision, so it must stay startable on both sides (version is
# keyed by revision); L carries the settled version and must be skipped on both.
# The real claim script writes the archive (acquire + release complete).
CLAIM="$REPO_ROOT/scripts/refill-claim.sh"
K_ID="01KKKKKKKKKKKKKKKKKKKKKKKK"
L_ID="01PPPPPPPPPPPPPPPPPPPPPPPP"
M_ID="01MMMMMMMMMMMMMMMMMMMMMMMM"
export REFILL_CLAIM_STORE="$AUTOPILOT_STATE_DIR/refill-claims"
mkdir -p "$REFILL_CLAIM_STORE"
node -e 'const fs=require("fs");const p=process.argv[1];fs.mkdirSync(p,{recursive:true});fs.writeFileSync(p+"/refill-ok.tsv","");' "$AUTOPILOT_STATE_DIR"
settle_archive() { # <id> <version> — archive one completed claim
  bash "$CLAIM" acquire --ticket "$1" --version "$2" --seat alpha --run "parity-settle:$1" --executor "$$" --ttl 600 >/dev/null
  _tok="$(node -e 'const fs=require("fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).fencing||""))' "$REFILL_CLAIM_STORE/active/$1/$2/claim.json")"
  [ -n "$_tok" ] || fail "settled-parity: acquire produced no token for $1/$2"
  bash "$CLAIM" release --ticket "$1" --version "$2" --token "$_tok" --outcome complete >/dev/null
  unset _tok
}
settle_archive "$L_ID" "rev-settled"
# K's settled archive sits under its OLD revision; the row below carries rev-new.
settle_archive "$K_ID" "rev-old"
assert_file_exists "$REFILL_CLAIM_STORE/archive/$L_ID/rev-settled/$(node -e 'const fs=require("fs");process.stdout.write(fs.readdirSync(process.argv[1])[0]||"")' "$REFILL_CLAIM_STORE/archive/$L_ID/rev-settled")/claim.json" 'settled-parity: L has a completed archive under its settled version'
cat > "$TEST_TMP/fake/queue.json" <<'QUEUE'
[
 {"task_id":"01KKKKKKKKKKKKKKKKKKKKKKKK","state":"open","priority":"P1","title":"changed version ticket","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true,"revision":"rev-new"},
 {"task_id":"01PPPPPPPPPPPPPPPPPPPPPPPP","state":"open","priority":"P1","title":"settled version ticket","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true,"revision":"rev-settled"},
 {"task_id":"01MMMMMMMMMMMMMMMMMMMMMMMM","state":"open","priority":"P2","title":"plain open ticket","created_at":"2026-12-20T00:00:00Z","requester":"someone--else","refill_ok":true}
]
QUEUE
sweep_row2="$(sweep_row "$SWEEP")"
[ -n "$sweep_row2" ] || fail 'settled-parity: the sweep produced no row on the settled snapshot'
out2="$(round_out "$REFILL")"
[ -n "$out2" ] || fail 'settled-parity: the water-level round produced no output on the settled snapshot'
sweep2_startable="$(field_of "$sweep_row2" startable)"
round2_eligible="$(printf '%s\n' "$out2" | grep -m1 -o 'eligible=[0-9]*' | cut -d= -f2)"
assert_eq "$sweep2_startable" '2' 'settled-parity: the sweep counts two startable (changed-version and plain, settled excluded)'
assert_eq "$round2_eligible" '2' 'settled-parity: the round counts the same two eligible'
assert_eq "$sweep2_startable" "$round2_eligible" 'settled-parity: same snapshot, same count on both sides'
assert_contains "$(reason_ids "$sweep_row2")" "$L_ID:settled" 'settled-parity: the sweep names the settled ticket as settled in reasons'
assert_not_contains "$(reason_ids "$sweep_row2")" "$K_ID" 'settled-parity: the changed-version ticket is not excluded on the sweep side'
assert_contains "$out2" "skip task=$L_ID reason=settled" 'settled-parity: the round names the settled ticket as settled'
assert_contains "$out2" "target dry-run seat=ns/box/alpha task=$K_ID" 'settled-parity: the changed-version ticket is startable on the round side'
assert_not_contains "$out2" "skip task=$K_ID" 'settled-parity: the changed-version ticket is not skipped on the round side'
assert_contains "$out2" "target dry-run seat=ns/box/alpha task=$M_ID" 'settled-parity: the plain ticket is startable on the round side'
# ---- negative control 3: drop the round's settled check --------------------------------------
# Mutate a scratch copy of dispatch-refill.sh with the settled branch removed.
# The mutant must still produce output (a broken mutant never masquerades as
# green), and on the settled snapshot it must admit exactly L: eligible 2 -> 3,
# so the parity assertion above would go red by exactly one.
# The mutant sits beside the REAL script on purpose: SELF_DIR (and every lib
# under it) resolves from the mutant's own directory, so a copy under
# $TEST_TMP would not find scripts/lib and could never produce output. Cleanup
# uses the literal full path only — never a variable glob.
MUT_REFILL_SETTLED="$REPO_ROOT/scripts/dispatch-refill-settled-mutant.sh"
sed_mutant "$REFILL" "$MUT_REFILL_SETTLED" 's|if ticket_is_settled "$cid" "$_crev"; then|if false; then|'
mut_out2="$(round_out "$MUT_REFILL_SETTLED")"
[ -n "$mut_out2" ] || fail 'parity-NC3: the settled mutant produced no output (a broken mutant must never masquerade as green)'
mut_round2_eligible="$(printf '%s\n' "$mut_out2" | grep -m1 -o 'eligible=[0-9]*' | cut -d= -f2)"
assert_eq "$mut_round2_eligible" '3' 'parity-NC3: dropping the settled check admits exactly the settled ticket (2 -> 3)'
assert_contains "$mut_out2" "target dry-run seat=ns/box/alpha task=$L_ID" 'parity-NC3: the mutant round admits the settled ticket'
assert_not_contains "$mut_out2" "skip task=$L_ID reason=settled" 'parity-NC3: the mutant round does not name the settled ticket'
rm -f "$REPO_ROOT/scripts/dispatch-refill-settled-mutant.sh"

finalize_test